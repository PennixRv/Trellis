#!/usr/bin/env python3
"""Session-scoped active task resolution.

The user-facing concept is a single "active task". Trellis stores that pointer
per AI session/window under `.trellis/.runtime/sessions/`; without a stable
session key there is no active task.
"""

from __future__ import annotations

import contextlib
import json
import os
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .io import JSON_READ_EMPTY, JSON_READ_MISSING, read_json as _io_read_json, read_json_checked, write_json as _io_write_json
from .session_identity import (
    NativeSessionIdentity, SessionIdentityError, legacy_session_keys,
    native_session_identity, native_session_key, normalized_session_key,
    read_native_session_identity, recorded_session_identity,
)

DIR_WORKFLOW = ".trellis"
DIR_TASKS = "tasks"
DIR_RUNTIME = ".runtime"
DIR_SESSIONS = "sessions"
DIR_SHELL_TICKETS = "shell-tickets"
# Pre-0.6.13 name, when the bridge was Cursor-only. Still read so a session that
# was mid-command across an upgrade does not silently degrade; never written.
# Tickets are 30-second ephemera, so the old directory ages out by itself —
# there is nothing to migrate, only a glob on a directory that is normally
# absent. The alternative (ignore it) would land its one lost command on the
# platform that works today.
DIR_LEGACY_CURSOR_SHELL_TICKETS = "cursor-shell"
SHELL_TICKET_TTL_SECONDS = 30
TASK_SESSION_COMMANDS = {"start", "current", "finish"}

_SESSION_KEYS = ("session_id", "sessionId", "sessionID")
_CONVERSATION_KEYS = ("conversation_id", "conversationId", "conversationID")
_TRANSCRIPT_KEYS = ("transcript_path", "transcriptPath", "transcript")
_NESTED_KEYS = ("input", "properties", "event", "hook_input", "hookInput")
_KNOWN_PLATFORMS = {
    "claude",
    "codex",
    "cursor",
    "opencode",
    "gemini",
    "droid",
    "qoder",
    "codebuddy",
    "kiro",
    "copilot",
    "pi",
    "trae",
    "grok",
    "kimi",
    "zcode",
    "snow",
    "dsh",
}

# Every name below records how it was checked. Do NOT add a name by analogy
# with a neighbour: a 2026-08-05 audit of the then-current 21 platforms found
# 12 declared names had never existed anywhere — they were pattern-guessed from
# `<PLATFORM>_SESSION_ID` shape no vendor agreed to, and the uniformity was the
# only "evidence" behind them. A platform with no verified name belongs in no
# table; it resolves through TRELLIS_CONTEXT_ID or its hook/plugin bridge.
_ENV_SESSION_KEYS: tuple[tuple[str, tuple[str, ...]], ...] = (
    # REAL (reported 2026-08-13 against DSH 0.1.0-rc.6 by @SajoLuo, from a live
    # run: DSH exports DSH_SESSION_ID plus DSH_SHELL=1 into its managed shell).
    # MUST STAY FIRST. A DSH session can inherit an outer host's identity — a
    # DSH launched from Codex still carries CODEX_THREAD_ID — and the untargeted
    # lookup below walks this table in order, so any earlier entry would claim
    # the session and write a foreign `codex_<thread>` pointer for DSH work.
    # DSH_SESSION_ID is the only name here no other vendor sets, so first place
    # is safe: it cannot mis-claim a non-DSH session.
    ("dsh", ("DSH_SESSION_ID",)),
    # REAL, undocumented (verified 2026-08-05 in a live Claude Code 2.1.221 bash
    # child; absent from code.claude.com/docs/en/env-vars). CLAUDE_SESSION_ID
    # was removed here — verified absent from that same live environment.
    ("claude", ("CLAUDE_CODE_SESSION_ID",)),
    # REAL, undocumented (verified 2026-08-05: injected by codex-cli 0.146.0
    # into shell children, absent from the parent env; openai/codex#19937).
    # CODEX_SESSION_ID was removed — absent from a live `codex exec` env.
    ("codex", ("CODEX_THREAD_ID",)),
    # REAL but HOOK-SCOPE ONLY (verified 2026-08-05): set by Gemini's
    # hookRunner.ts. Its shell tool builds the child env in
    # shellExecutionService.ts and adds only GEMINI_CLI/TERM/PAGER/GIT_PAGER, so
    # this never reaches a bash child — it resolves only inside a hook process.
    ("gemini", ("GEMINI_SESSION_ID",)),
    # REAL but HOOK-SCOPE ONLY (verified 2026-08-05): docs.qoder.com/zh/
    # extensions/hooks documents it as injected during hook execution by the
    # Qoder *IDE plugin*. Absent from the Qoder CLI hook docs and from Lingma.
    ("qoder", ("QODER_SESSION_ID",)),
    # UNVERIFIED (2026-08-05): absent from kiro.dev/docs/hooks/, but Dynatrace
    # dtctl, oh-my-agent and gastown all key agent detection on it and one notes
    # it is "set in both interactive and --no-interactive". Kept because that is
    # absence of evidence, not evidence of absence. To settle: run
    # `env | grep KIRO` from a Kiro shell-tool call on a machine with Kiro.
    ("kiro", ("KIRO_SESSION_ID",)),
    # UNVERIFIED (2026-08-05): absent from docs.github.com/en/copilot/reference/
    # hooks-reference and from the CLI programmatic reference. To settle: run
    # `copilot help environment` (the authoritative list per those docs) — not
    # runnable here, the CLI is not installed and copilot-cli ships no source.
    ("copilot", ("COPILOT_SESSION_ID", "COPILOT_SESSIONID")),
    # REASONED, UNVERIFIED (2026-08-05): ZCode is closed-source and not
    # installable here. It mirrors Claude's naming elsewhere (CLAUDE_PLUGIN_ROOT
    # / CLAUDE_PLUGIN_DATA compat aliases are in its docs), and the previously
    # declared CLAUDE_SESSION_ID does not exist on Claude Code either — so the
    # name ZCode would actually reuse is CLAUDE_CODE_SESSION_ID. Try that first,
    # keep the historical name as a fallback: if neither exists nothing changes.
    # Platform-scoped lookup (_iter_env_keys filters by platform name), so the
    # entry only fires once the resolver detected "zcode" — no collision with
    # the claude entry above.
    ("zcode", ("CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID")),
    # REAL by vendor design (verified 2026-08-05): Snow's sessionIdentityEnv.ts
    # exports SNOW_SESSION_ID into hook/terminal/sub-agent children and names
    # Trellis in its source header. TRELLIS_CONTEXT_ID stays the preferred
    # override — Snow sets that too.
    ("snow", ("SNOW_SESSION_ID",)),
)
_ENV_CONVERSATION_KEYS: tuple[tuple[str, tuple[str, ...]], ...] = (
    # REAL in cursor-agent (CLI), undocumented (verified 2026-08-05: the value
    # matches ~/.cursor/chats/<ws>/<id>). The Cursor *IDE* is unverified — a
    # 2026-05 forum request for it drew no staff reply. The invented
    # CURSOR_SESSION_ID was removed from the session table: empty in a live
    # cursor-agent shell. Cursor's other path is the shell ticket below
    # (_lookup_shell_ticket_context_key), which is not Cursor-specific.
    ("cursor", ("CURSOR_CONVERSATION_ID", "CURSOR_CONVERSATIONID")),
)
_ENV_TRANSCRIPT_KEYS: tuple[tuple[str, tuple[str, ...]], ...] = (
    # REAL but HOOK-SCOPE ONLY (verified 2026-08-05): documented for Cursor hook
    # scripts; empty in the agent's own shell env.
    ("cursor", ("CURSOR_TRANSCRIPT_PATH",)),
    # UNVERIFIED — never researched. The 2026-08-05 audit covered the session
    # table only, so do not infer these are real *or* fake from that work
    # (CLAUDE_/CODEX_TRANSCRIPT_PATH were removed because those two *were*
    # checked: absent from docs and from live envs). To settle each: run
    # `env | grep _TRANSCRIPT_PATH` inside a hook and inside a shell-tool call.
    ("gemini", ("GEMINI_TRANSCRIPT_PATH",)),
    ("droid", ("FACTORY_TRANSCRIPT_PATH", "DROID_TRANSCRIPT_PATH")),
    ("qoder", ("QODER_TRANSCRIPT_PATH",)),
    ("codebuddy", ("CODEBUDDY_TRANSCRIPT_PATH",)),
)
_ENV_PLATFORM_ALIASES = {
    "claude-code": "claude",
    "factory": "droid",
    "factory-ai": "droid",
    "github-copilot": "copilot",
}


@dataclass(frozen=True)
class ActiveTask:
    """Resolved active task state."""

    task_path: str | None
    source_type: str
    context_key: str | None = None
    stale: bool = False
    error: dict[str, str] | None = None

    @property
    def source(self) -> str:
        """Human-readable source label."""
        if self.source_type == "session" and self.context_key:
            return f"session:{self.context_key}"
        if self.source_type == "session-fallback" and self.context_key:
            return f"session-fallback:{self.context_key}"
        if self.source_type == "session-error" and self.context_key:
            return f"session-error:{self.context_key}"
        return self.source_type


def normalize_task_ref(task_ref: str) -> str:
    """Normalize a task ref for stable storage and comparison."""
    normalized = task_ref
    if not normalized:
        return ""

    path_obj = Path(normalized)
    if path_obj.is_absolute():
        return str(path_obj)

    normalized = normalized.replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]

    if normalized.startswith(f"{DIR_TASKS}/"):
        return f"{DIR_WORKFLOW}/{normalized}"

    return normalized


def resolve_task_ref(task_ref: str, repo_root: Path) -> Path | None:
    """Use the canonical status-layout resolver shared by all task readers."""
    from .paths import resolve_task_ref as resolve

    return resolve(task_ref, repo_root)


def _runtime_sessions_dir(repo_root: Path) -> Path:
    return repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SESSIONS


def _as_dict(value: Any) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _identity_string_value(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _lookup_string(data: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        value = _identity_string_value(data.get(key))
        if value:
            return value

    for nested_key in _NESTED_KEYS:
        nested = _as_dict(data.get(nested_key))
        if not nested:
            continue
        value = _lookup_string(nested, keys)
        if value:
            return value

    return None


def _detect_platform(platform_input: dict[str, Any] | None, platform: str | None) -> str:
    if platform:
        return platform
    if platform_input:
        for key in ("_trellis_platform", "trellis_platform", "platform", "source"):
            value = _identity_string_value(platform_input.get(key))
            if value:
                return value
        if _string_value(platform_input.get("cursor_version")):
            return "cursor"
    return "session"


def _iter_env_keys(
    env_keys: tuple[tuple[str, tuple[str, ...]], ...],
    platform_name: str | None,
) -> tuple[tuple[str, tuple[str, ...]], ...]:
    """Narrow an env-key table to one platform, or return all of it.

    A platform with no entry yields an empty tuple, and the caller's `for` loop
    simply does not run. That is the normal case, not an error: platforms with
    no verified env var name are deliberately absent from these tables.
    """
    if not platform_name:
        return env_keys
    matched = tuple((name, keys) for name, keys in env_keys if name == platform_name)
    return matched


def _env_platform_name(platform_name: str | None) -> str | None:
    if not platform_name or platform_name == "session":
        return None
    return _ENV_PLATFORM_ALIASES.get(platform_name, platform_name)


def _lookup_env_identity(platform_name: str | None) -> NativeSessionIdentity | None:
    """Resolve a context key from platform-provided environment variables.

    Hooks pass `TRELLIS_CONTEXT_ID` to subprocesses they launch, but an AI-run
    shell command can only see session identity if the host platform exports it
    in the command environment. These names are best-effort adapters; if none
    are present, there is no session-scoped active task.
    """
    env_platform_name = _env_platform_name(platform_name)

    for name, keys in _iter_env_keys(_ENV_SESSION_KEYS, env_platform_name):
        for key in keys:
            value = _identity_string_value(os.environ.get(key))
            if value:
                return native_session_identity(name, "session", value)

    for name, keys in _iter_env_keys(_ENV_CONVERSATION_KEYS, env_platform_name):
        for key in keys:
            value = _identity_string_value(os.environ.get(key))
            if value:
                return native_session_identity(name, "conversation", value)

    for name, keys in _iter_env_keys(_ENV_TRANSCRIPT_KEYS, env_platform_name):
        for key in keys:
            value = _identity_string_value(os.environ.get(key))
            if value:
                return native_session_identity(name, "transcript", value)

    return None


def _find_repo_root_from_cwd() -> Path | None:
    current = Path.cwd().resolve()
    while True:
        if (current / DIR_WORKFLOW).is_dir():
            return current
        if current == current.parent:
            return None
        current = current.parent


def _shell_ticket_dirs(repo_root: Path) -> tuple[Path, ...]:
    runtime_dir = repo_root / DIR_WORKFLOW / DIR_RUNTIME
    return (
        runtime_dir / DIR_SHELL_TICKETS,
        runtime_dir / DIR_LEGACY_CURSOR_SHELL_TICKETS,
    )


def _remove_file(path: Path) -> bool:
    try:
        path.unlink()
        return True
    except OSError:
        return False


def _task_refs_match(left: str | None, right: str | None, repo_root: Path) -> bool:
    if not left or not right:
        return False
    left_path = resolve_task_ref(left, repo_root)
    right_path = resolve_task_ref(right, repo_root)
    if left_path is not None and right_path is not None:
        return left_path == right_path
    return normalize_task_ref(left) == normalize_task_ref(right)


def _pending_ticket_matches_args(ticket: dict[str, Any], repo_root: Path) -> bool:
    if Path(sys.argv[0]).name != "task.py":
        return False
    args = tuple(sys.argv[1:])
    if not args:
        return False

    command_name = args[0]
    if command_name not in TASK_SESSION_COMMANDS:
        return False

    subcommands = ticket.get("subcommands")
    if not isinstance(subcommands, list):
        return False

    for subcommand in subcommands:
        if not isinstance(subcommand, dict):
            continue
        if _string_value(subcommand.get("name")) != command_name:
            continue
        if command_name != "start":
            return True
        task_ref = args[1] if len(args) > 1 else None
        if _task_refs_match(_string_value(subcommand.get("task_ref")), task_ref, repo_root):
            return True

    return False


def _ticket_is_fresh(ticket: dict[str, Any], ticket_path: Path, now: float) -> bool:
    expires_at = ticket.get("expires_at_epoch")
    if isinstance(expires_at, (int, float)) and expires_at < now:
        _remove_file(ticket_path)
        return False

    created_at = ticket.get("created_at_epoch")
    if isinstance(created_at, (int, float)):
        if now - created_at <= SHELL_TICKET_TTL_SECONDS:
            return True
        _remove_file(ticket_path)
        return False
    return True


def _ticket_cwd_matches_repo(ticket: dict[str, Any], repo_root: Path) -> bool:
    cwd = _string_value(ticket.get("cwd"))
    if not cwd:
        return True
    try:
        Path(cwd).resolve().relative_to(repo_root)
    except ValueError:
        return False
    return True


def _matching_ticket_context(
    ticket_path: Path,
    repo_root: Path,
    now: float,
) -> tuple[str, NativeSessionIdentity | None] | None:
    """Accept a ticket on its merits, never on which platform wrote it.

    The `platform` field a ticket carries is debugging metadata; gating on it
    was what kept this bridge invisible to every platform but Cursor.
    """
    ticket = _read_json(ticket_path)
    if ticket is None:
        return None
    if not _ticket_is_fresh(ticket, ticket_path, now):
        return None
    if not _ticket_cwd_matches_repo(ticket, repo_root):
        return None
    if not _pending_ticket_matches_args(ticket, repo_root):
        return None
    key = _identity_string_value(ticket.get("context_key"))
    if key is None:
        return None
    key = normalized_session_key(key)
    identity = read_native_session_identity(ticket["native_identity"]) if "native_identity" in ticket else None
    if identity is not None and key not in (native_session_key(identity), *legacy_session_keys(identity)):
        raise SessionIdentityError(f"Shell ticket identity disagrees with its address: {ticket_path}")
    if key.startswith("ctx2_") and identity is None:
        raise SessionIdentityError(f"Shell ticket lacks its original native identity: {ticket_path}")
    return key, identity


def _lookup_shell_ticket_context() -> tuple[str | None, NativeSessionIdentity | None]:
    """Resolve session identity from a short-lived shell ticket.

    No researched platform exports its session id into a shell child, but every
    hook-capable one hands that id to a hook. So the hook that runs just before
    a shell command writes a ticket, and this reads it back. A ticket counts
    only when it is fresh, was written for this repo, and matches the `task.py`
    subcommand now running — and only when exactly one fresh context key
    matches. Two concurrent windows therefore both degrade rather than one
    inheriting the other's pointer.
    """
    repo_root = _find_repo_root_from_cwd()
    if repo_root is None:
        return None, None

    now = time.time()
    candidates: dict[tuple[str, str], tuple[str, NativeSessionIdentity | None]] = {}
    for ticket_dir in _shell_ticket_dirs(repo_root):
        if not ticket_dir.is_dir():
            continue
        for ticket_path in ticket_dir.glob("*.json"):
            context = _matching_ticket_context(ticket_path, repo_root, now)
            if context:
                key, identity = context
                candidates[(key, json.dumps(identity, sort_keys=True))] = context

    if len(candidates) == 1:
        return next(iter(candidates.values()))
    return None, None


def _resolve_session_context(
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    allow_environment_context: bool = True,
) -> tuple[str | None, NativeSessionIdentity | None]:
    """Resolve a stable session/window context key, if one is available.

    `TRELLIS_CONTEXT_ID` is an explicit context-key override used by CLI
    scripts and subprocesses. It does not store the task itself.
    """
    if allow_environment_context:
        # The optional dsh-trellis plugin contributes this managed DSH_* value
        # per shell execution from the current DSH session header. DSH scrubs
        # ambient DSH_* values before rebuilding that namespace, so this value
        # cannot be inherited from an outer Claude/Codex Trellis session. It
        # must outrank the generic override below, which ordinary child
        # processes inherit indiscriminately.
        dsh_override = _identity_string_value(os.environ.get("DSH_TRELLIS_CONTEXT_ID"))
        if dsh_override:
            return normalized_session_key(dsh_override), None

        # A real DSH managed shell rebuilds the complete DSH_* namespace: the
        # paired sentinel and session id cannot be inherited from an outer
        # Trellis host. Prefer that canonical env-table identity over
        # a generic override that ordinary process inheritance may carry in.
        if (
            _string_value(os.environ.get("DSH_SHELL")) == "1"
            and _string_value(os.environ.get("DSH_SESSION_ID"))
        ):
            dsh_identity = _lookup_env_identity("dsh")
            if dsh_identity:
                return native_session_key(dsh_identity), dsh_identity

        override = _identity_string_value(os.environ.get("TRELLIS_CONTEXT_ID"))
        if override:
            key = normalized_session_key(override)
            raw_identity = os.environ.get("TRELLIS_NATIVE_IDENTITY")
            if raw_identity in (None, ""):
                return key, None
            identity = read_native_session_identity(json.loads(raw_identity))
            if key not in (native_session_key(identity), *legacy_session_keys(identity)):
                raise SessionIdentityError("Forwarded native identity and normalized session key disagree; no session was claimed")
            return key, identity

    data = _as_dict(platform_input)
    platform_name = _detect_platform(data, platform) if data or platform else None

    if data:
        session_id = _lookup_string(data, _SESSION_KEYS)
        if session_id:
            identity = native_session_identity(platform_name or "session", "session", session_id)
            return native_session_key(identity), identity

        conversation_id = _lookup_string(data, _CONVERSATION_KEYS)
        if conversation_id:
            identity = native_session_identity(platform_name or "session", "conversation", conversation_id)
            return native_session_key(identity), identity

        transcript_path = _lookup_string(data, _TRANSCRIPT_KEYS)
        if transcript_path:
            identity = native_session_identity(platform_name or "session", "transcript", transcript_path)
            return native_session_key(identity), identity

    if allow_environment_context:
        env_identity = _lookup_env_identity(platform_name)
        if env_identity:
            return native_session_key(env_identity), env_identity

    # Last in the chain on purpose: a platform that genuinely exports identity
    # into the shell outranks a ticket, and no platform name gates the lookup.
    if allow_environment_context:
        return _lookup_shell_ticket_context()
    return None, None


def resolve_session_context(
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    allow_environment_context: bool = True,
    repo_root: Path | None = None,
) -> tuple[str | None, NativeSessionIdentity | None]:
    key, identity = _resolve_session_context(
        platform_input, platform, allow_environment_context=allow_environment_context,
    )
    root = repo_root or _find_repo_root_from_cwd()
    if key is not None and identity is not None and root is not None:
        # Proven historical addresses retain continuity/ownership session IDs.
        key = _context_path(root, key, identity).stem
    return key, identity


def resolve_context_key(
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    allow_environment_context: bool = True,
    repo_root: Path | None = None,
) -> str | None:
    return resolve_session_context(
        platform_input, platform, allow_environment_context=allow_environment_context, repo_root=repo_root,
    )[0]


def _read_json(path: Path) -> dict[str, Any] | None:
    """Tolerant read of a session runtime file, non-objects included."""
    data = _io_read_json(path)
    return data if isinstance(data, dict) else None


def is_empty_session_projection(path: Path, data: dict[str, Any]) -> bool:
    """Only known, empty business fields may retire a session projection."""
    if set(data) - {"current_task", "current_run", "platform", "last_seen_at", "native_identity"}:
        return False
    if data.get("current_task") not in (None, "") or data.get("current_run") is not None:
        return False
    if any(data.get(key) is not None and not isinstance(data[key], str) for key in ("platform", "last_seen_at")):
        return False
    if "native_identity" in data or path.stem.startswith("ctx2_"):
        try:
            identity = recorded_session_identity(data)
            return (
                identity is not None
                and path.stem in (native_session_key(identity), *legacy_session_keys(identity))
                and data.get("platform", identity["platform"]) == identity["platform"]
            )
        except SessionIdentityError:
            return False
    return True


def _write_json(path: Path, data: dict[str, Any]) -> bool:
    """Write a session runtime file atomically, creating the runtime dir.

    Routes through io.write_json so session pointers get the same
    temp-file-then-rename treatment as task.json (#429). A plain write_text
    truncates the target first, so a crash mid-write would leave a session
    file that reads back as no active task.
    """
    if path.stem.startswith("ctx2_"):
        try:
            identity = recorded_session_identity(data)
            if identity is None or native_session_key(identity) != path.stem:
                raise SessionIdentityError("a new-format session requires its matching original identity")
        except SessionIdentityError as error:
            print(f"SESSION_IDENTITY_WITHHELD: {path}: {error}", file=sys.stderr)
            return False
    task = data.get("current_task")
    turn = data.get("turn")
    if task and isinstance(turn, dict):
        # Persist the association before any native clear can make the pointer empty.
        turn["observed_task"] = task
        data.pop("taskless_turn", None)
    if is_empty_session_projection(path, data):
        return not path.exists() or _remove_file(path)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        return False
    return _io_write_json(path, data)


def _canonical_task_ref(task_path: str, repo_root: Path) -> str | None:
    normalized = normalize_task_ref(task_path)
    if not normalized:
        return None
    full_path = resolve_task_ref(normalized, repo_root)
    if full_path is None or not full_path.is_dir():
        return None
    try:
        return full_path.relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        # resolve_task_ref already refused everything outside the repo, so this
        # is unreachable. Refuse rather than fall back to an absolute path —
        # that fallback is how an out-of-repo ref used to reach the session
        # pointer and get replayed on every later turn.
        return None


def _relative_task_ref(task_path: str, repo_root: Path) -> str:
    """Repo-relative posix ref for a task path that need not exist.

    `_canonical_task_ref` resolves through the filesystem and so refuses a task
    directory that has been moved away. Rename needs to name both sides of the
    move, one of which is always absent.
    """
    normalized = normalize_task_ref(task_path)
    if not normalized:
        return ""
    candidate = Path(normalized)
    if not candidate.is_absolute():
        return normalized
    try:
        resolved = candidate.resolve()
        root = repo_root.resolve()
        workflow_real = (root / DIR_WORKFLOW).resolve()
    except OSError:
        return ""
    try:
        return resolved.relative_to(root).as_posix()
    except ValueError:
        pass
    # Same dual-base containment as resolve_task_ref: a path through a
    # symlinked `.trellis` (#567) maps back to its in-repo form; anything
    # outside both bases is refused rather than stored as an absolute pointer.
    try:
        rel = resolved.relative_to(workflow_real)
    except ValueError:
        return ""
    return (Path(DIR_WORKFLOW) / rel).as_posix()


def _active_from_ref(
    task_ref: str | None,
    repo_root: Path,
    source_type: str,
    context_key: str | None = None,
) -> ActiveTask | None:
    if not task_ref:
        return None
    resolved = resolve_task_ref(task_ref, repo_root)
    if (resolved is None or not resolved.is_dir() or not (resolved / "task.json").is_file()
            or (resolved / "task.json").is_symlink()):
        return ActiveTask(None, "session-error", context_key, stale=True, error={
            "file": str(_runtime_sessions_dir(repo_root) / f"{context_key}.json"),
            "reason": "stale-task",
            "task_ref": task_ref,
            "message": f"Invalid session task pointer or task.json: {task_ref!r}. Preserve the file and rebind an existing task.",
        })
    return ActiveTask(resolved.relative_to(repo_root.resolve()).as_posix(), source_type, context_key, False)


def _session_record(
    repo_root: Path, context_key: str, identity: NativeSessionIdentity | None = None,
) -> tuple[Path, dict | None, dict[str, str] | None]:
    context_key = normalized_session_key(context_key)
    if identity is None:
        current_key, current_identity = _resolve_session_context()
        if current_key == context_key or current_identity is not None and context_key in legacy_session_keys(current_identity):
            identity = current_identity
    if identity is not None and context_key not in (native_session_key(identity), *legacy_session_keys(identity)):
        raise SessionIdentityError("Native identity and session address disagree; preserve the original session")
    path = _runtime_sessions_dir(repo_root) / f"{context_key}.json"
    if identity is None:
        context, error = _read_session_context(path)
        return path, context, error
    context, error = _read_session_context(path)
    if error:
        raise SessionIdentityError(error["message"], filename=error["file"])
    if context is not None:
        try:
            proof = recorded_session_identity(context) if context is not None else None
        except SessionIdentityError as error:
            raise SessionIdentityError(f"{path}: {error}", filename=str(path)) from error
        if context is not None and proof != identity:
            raise SessionIdentityError(f"Session identity is unproven or conflicts at {path}; preserve and repair the original identity record before retrying", filename=str(path))
        return path, context, None
    previous_paths = [
        _runtime_sessions_dir(repo_root) / f"{legacy}.json"
        for legacy in legacy_session_keys(identity)
    ]
    previous_records = []
    for old in previous_paths:
        previous, error = _read_session_context(old)
        if error:
            raise SessionIdentityError(error["message"], filename=error["file"])
        if previous is not None:
            previous_records.append((old, previous))
    previous_paths = [old for old, _ in previous_records]
    if not previous_paths:
        return path, None, None
    if len(previous_paths) > 1:
        raise SessionIdentityError(
            f"Multiple legacy session records: {', '.join(map(str, previous_paths))}; preserve them "
            "and explicitly use task.py start <task> --rebind-session",
            filename=str(previous_paths[0]),
        )
    old_path, context = previous_records[0]
    try:
        proof = recorded_session_identity(context) if context is not None else None
    except SessionIdentityError as error:
        raise SessionIdentityError(f"{old_path}: {error}", filename=str(old_path)) from error
    if proof != identity:
        raise SessionIdentityError(f"Legacy session identity is unproven or conflicts at {old_path}; preserve the record and explicitly use task.py start <task> --rebind-session under the native host bridge", filename=str(old_path))
    # A proven old path stays put so continuity and live invocations keep their evidence.
    return old_path, context, None


def _context_path(
    repo_root: Path, context_key: str, identity: NativeSessionIdentity | None = None,
) -> Path:
    """Select the proven address; mutations independently re-read under the lock."""
    path, _, error = _session_record(repo_root, context_key, identity)
    if error and error["reason"] == "unsafe-path":
        raise SessionIdentityError(error["message"], filename=error["file"])
    return path


def _read_session_context(context_path: Path) -> tuple[dict | None, dict[str, str] | None]:
    """Keep an absent session distinct from an unreadable or malformed pointer."""
    from .task_move import _safe_path

    try:
        root = context_path.parents[3]
        _safe_path(root, context_path.relative_to(root).as_posix())
    except (OSError, ValueError) as error:
        return None, {
            "file": str(context_path), "reason": "unsafe-path",
            "message": f"Session pointer path unavailable: {context_path}: {error}; preserve the original record",
        }
    context, reason = read_json_checked(context_path)
    if reason == JSON_READ_MISSING:
        return None, None
    # Clearing a minimal pointer can leave a valid session with no other fields.
    if reason == JSON_READ_EMPTY and not context_path.stem.startswith("ctx2_"):
        return {}, None
    if context is not None:
        task_ref = context.get("current_task")
        if task_ref is None or isinstance(task_ref, str):
            if context_path.stem.startswith("ctx2_"):
                try:
                    identity = recorded_session_identity(context)
                    if identity is None or native_session_key(identity) != context_path.stem:
                        raise SessionIdentityError("missing or mismatching native identity")
                except SessionIdentityError:
                    reason = "identity-unproven"
                else:
                    return context, None
            else:
                return context, None
        else:
            reason = "invalid-current-task"
    return None, {
        "file": str(context_path),
        "reason": reason or "invalid",
        "message": (
            f"Invalid session pointer {context_path}: {reason}. "
            "Preserve the file and restore a valid session JSON object with current_task "
            "set to the intended task path or null; then retry."
        ),
    }


def _active_from_session(
    repo_root: Path, context_key: str, source_type: str,
    identity: NativeSessionIdentity | None = None,
) -> ActiveTask | None:
    try:
        path, context, error = _session_record(repo_root, context_key, identity)
    except SessionIdentityError as error:
        return ActiveTask(None, "session-error", context_key, stale=True, error={
            "file": error.filename or str(_runtime_sessions_dir(repo_root) / f"{context_key}.json"),
            "reason": "identity-unproven", "message": str(error),
        })
    context_key = path.stem
    if error:
        return ActiveTask(None, "session-error", context_key, stale=True, error=error)
    return _active_from_ref(
        context.get("current_task") if context else None,
        repo_root, source_type, context_key,
    )


@contextlib.contextmanager
def _session_file_lock(context_path: Path):
    """Serialize pointer changes with task moves and ownership transactions."""
    from .task_move import layout_lock

    with layout_lock(context_path.parents[3]):
        yield


def resolve_active_task(
    repo_root: Path,
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    allow_single_session_fallback: bool = False,
    allow_environment_context: bool = True,
) -> ActiveTask:
    """Resolve the active task from session runtime state only.

    A stale session task is returned as stale. Missing context identity or a
    Missing or unmatched session identity does not infer ownership from the
    number of session files. Pull-based child-agent callers that cannot inherit
    a parent identity must opt into the compatibility fallback explicitly.
    """
    try:
        context_key, identity = _resolve_session_context(
            platform_input,
            platform,
            allow_environment_context=allow_environment_context,
        )
    except (SessionIdentityError, json.JSONDecodeError) as error:
        return ActiveTask(None, "session-error", stale=True, error={
            "file": "environment:TRELLIS_CONTEXT_ID/TRELLIS_NATIVE_IDENTITY",
            "reason": "invalid-identity", "message": str(error),
        })
    if context_key:
        active = _active_from_session(repo_root, context_key, "session", identity)
        if active:
            return active

    if allow_single_session_fallback:
        fallback = _resolve_single_session_fallback(repo_root)
        if fallback is not None:
            return fallback

    return ActiveTask(None, "none", context_key)


def _resolve_single_session_fallback(repo_root: Path) -> ActiveTask | None:
    """Return the task pointed at by the sole session file, if exactly one exists.

    Used when context-key resolution fails (typical for class-2 platform
    sub-agents). Returns None if 0 or ≥2 session files are present — refuses
    to pick across windows so 04-21's multi-session isolation contract holds.
    """
    sessions_dir = _runtime_sessions_dir(repo_root)
    if not sessions_dir.is_dir():
        return None

    session_files = sorted(sessions_dir.glob("*.json"))
    if len(session_files) != 1:
        return None

    session_file = session_files[0]
    return _active_from_session(repo_root, session_file.stem, "session-fallback")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _context_metadata(
    platform_input: dict[str, Any] | None,
    platform: str | None,
    context_key: str | None = None,
) -> dict[str, Any]:
    data = _as_dict(platform_input) or {}
    platform_name = _detect_platform(data, platform)
    if platform_name == "session" and context_key:
        prefix = context_key.split("_", 1)[0]
        if prefix in _KNOWN_PLATFORMS:
            platform_name = prefix
    metadata: dict[str, Any] = {
        "platform": platform_name,
        "last_seen_at": _utc_now(),
    }
    resolved_key, identity = _resolve_session_context(platform_input, platform)
    if identity is not None and context_key in (resolved_key, *legacy_session_keys(identity)):
        metadata["native_identity"] = identity
        metadata["platform"] = identity["platform"]
    for key in (*_SESSION_KEYS, *_CONVERSATION_KEYS, *_TRANSCRIPT_KEYS):
        value = _lookup_string(data, (key,))
        if value:
            metadata[key] = value
    return metadata


def session_rebind_target(repo_root: Path) -> tuple[str, NativeSessionIdentity, Path]:
    """Preflight an explicit new binding; never copy or retire ambiguous history."""
    _, identity = _resolve_session_context()
    if identity is None:
        raise SessionIdentityError("Explicit session rebind requires a native identity, not an unproven normalized key")
    key = native_session_key(identity)
    path = _runtime_sessions_dir(repo_root) / f"{key}.json"
    if path.exists() or path.is_symlink():
        raise SessionIdentityError(f"Session rebind will not replace {path}; preserve and repair the existing record")
    return key, identity, path


def set_active_task(
    task_path: str,
    repo_root: Path,
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    rebind_session: bool = False,
) -> ActiveTask | None:
    """Set the active task in session scope.

    Returns None when no context key is available; callers should surface a
    user-facing error that explains how to provide session identity.
    """
    canonical = _canonical_task_ref(task_path, repo_root)
    if canonical is None:
        return None

    if rebind_session:
        context_key, identity, context_path = session_rebind_target(repo_root)
    else:
        context_key, identity = resolve_session_context(platform_input, platform, repo_root=repo_root)
        context_path = _context_path(repo_root, context_key, identity) if context_key else None
    if not context_key:
        return None
    assert context_path is not None
    from .task_continuity import active_task_change_guard

    with active_task_change_guard(repo_root, context_key, canonical, clearing=False) as allowed:
        if not allowed:
            return None
        with _session_file_lock(context_path):
            context, error = _read_session_context(context_path)
            if error:
                print(error["message"], file=sys.stderr)
                return None
            if context and identity is not None and recorded_session_identity(context) != identity:
                raise SessionIdentityError(f"Session identity changed at {context_path}; preserve the original record")
            context = context or {}
            context.update(_context_metadata(platform_input, platform, context_key))
            context["current_task"] = canonical
            context.setdefault("current_run", None)
            if not _write_json(context_path, context):
                return None
    return ActiveTask(canonical, "session", context_key)


def compare_and_set_active_task(
    repo_root: Path,
    context_key: str,
    expected_task: str | None,
    task_path: str | None,
) -> bool:
    """Change one direct session pointer only when its current value matches."""
    try:
        context_path = _context_path(repo_root, context_key)
    except SessionIdentityError:
        return False
    with _session_file_lock(context_path):
        context, error = _read_session_context(context_path)
        if context is None and error is None:
            if expected_task is not None or task_path is None:
                return False
            context = {}
            if context_key.startswith("ctx2_"):
                key, identity = _resolve_session_context()
                if key != context_key or identity is None:
                    return False
                context["native_identity"] = identity
        elif not context:
            return False
        current = context.get("current_task")
        current_ref = _canonical_task_ref(current, repo_root) if current else None
        expected_ref = _canonical_task_ref(expected_task, repo_root) if expected_task else None
        if current_ref != expected_ref:
            return False
        if task_path is None:
            context.pop("current_task", None)
        else:
            canonical = _canonical_task_ref(task_path, repo_root)
            if canonical is None:
                return False
            context["current_task"] = canonical
            context.setdefault("current_run", None)
        return _write_json(context_path, context)


def clear_active_task_if_matches(repo_root: Path, context_key: str, expected_task: str) -> bool:
    """Clear one session pointer when it still references the expected task."""
    try:
        context_path = _context_path(repo_root, context_key)
    except SessionIdentityError:
        return False
    with _session_file_lock(context_path):
        context, error = _read_session_context(context_path)
        if context is None:
            return error is None
        if not context:
            return False
        current = context.get("current_task")
        current_ref = _canonical_task_ref(current, repo_root) if current else None
        expected_ref = _canonical_task_ref(expected_task, repo_root)
        if current_ref != expected_ref:
            return True
        context.pop("current_task", None)
        return _write_json(context_path, context)


def clear_active_task(
    repo_root: Path,
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
) -> ActiveTask:
    """Clear the task pointer while preserving other session data."""
    context_key = resolve_context_key(platform_input, platform, repo_root=repo_root)
    if not context_key:
        return ActiveTask(None, "none")

    previous = resolve_active_task(repo_root, platform_input, platform)
    if not previous.task_path or not previous.context_key:
        return previous

    context_path = _context_path(repo_root, previous.context_key)
    from .task_continuity import active_task_change_guard

    with active_task_change_guard(repo_root, previous.context_key, previous.task_path, clearing=True) as allowed:
        if not allowed:
            return ActiveTask(previous.task_path, "session", previous.context_key)
        with _session_file_lock(context_path):
            context, _ = read_json_checked(context_path)
            if context is not None:
                current = context.get("current_task")
                if _task_refs_match(current, previous.task_path, repo_root):
                    context.pop("current_task", None)
                    _write_json(context_path, context)
    return previous


def clear_task_from_sessions(task_path: str, repo_root: Path) -> int:
    """Clear matching task pointers, preserving runs and unknown fields."""
    target = _canonical_task_ref(task_path, repo_root) or normalize_task_ref(task_path)
    if not target:
        return 0

    cleared = 0
    sessions_dir = _runtime_sessions_dir(repo_root)
    if not sessions_dir.is_dir():
        return cleared

    for session_path in sessions_dir.glob("*.json"):
        with _session_file_lock(session_path):
            context, _ = read_json_checked(session_path)
            if context is None:
                continue
            current = context.get("current_task")
            if not current:
                continue
            current_ref = _canonical_task_ref(current, repo_root) or normalize_task_ref(current)
            if current_ref != target:
                continue
            context.pop("current_task", None)
            if _write_json(session_path, context):
                cleared += 1

    return cleared


def repoint_task_in_sessions(old_path: str, new_path: str, repo_root: Path) -> int:
    """Move every session pointer from `old_path` to `new_path`.

    Rename is the one lifecycle step where the task survives under a different
    name, so clearing the pointers would be wrong: the user
    would silently lose their active task and have to run `task.py start`
    again to get context injection back. Repointing keeps the session valid
    across the rename.
    """
    # Not `_canonical_task_ref`: the caller repoints *after* moving the
    # directory, so `old_path` no longer exists and canonicalization — which
    # requires an existing directory — would return None for exactly the ref we
    # need to match.
    target = _relative_task_ref(old_path, repo_root)
    replacement = _relative_task_ref(new_path, repo_root)
    if not target or not replacement:
        return 0

    moved = 0
    sessions_dir = _runtime_sessions_dir(repo_root)
    if not sessions_dir.is_dir():
        return moved

    for session_path in sorted(sessions_dir.glob("*.json")):
        with _session_file_lock(session_path):
            context = _read_json(session_path)
            if not context:
                continue
            current = context.get("current_task")
            if not current:
                continue
            current_ref = _canonical_task_ref(current, repo_root) or _relative_task_ref(
                current, repo_root
            )
            if current_ref != target:
                continue
            context["current_task"] = replacement
            if _write_json(session_path, context):
                moved += 1

    return moved


def get_current_task_source(
    repo_root: Path,
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
) -> tuple[str, str | None, str | None]:
    """Return (`source_type`, `context_key`, `task_path`) for compatibility."""
    active = resolve_active_task(repo_root, platform_input, platform)
    return active.source_type, active.context_key, active.task_path
