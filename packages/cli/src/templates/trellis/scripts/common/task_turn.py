"""Codex turn exit evidence; not a task lifecycle or permission authority."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys
import time
import unicodedata
import uuid

from .active_task import _context_path, _write_json, resolve_context_key
from .session_identity import SessionIdentityError, native_session_identity, recorded_session_identity
from .io import JSON_READ_MISSING, read_json_checked, write_json
from .task_move import layout_lock, require_settled_layout
from .task_utils import resolve_task_dir
from .task_workflow import (
    DESIGN_REVIEW_REF, PHASE_IDS, TaskWorkflowError, _state,
    assess_step, design_preflight, require_design_review,
)

KINDS = ("bounded_reply", "task_complete", "waiting_authorization",
         "waiting_input", "external_block", "user_stop")
SCOPES = ("independent_task_intake",)
CANDIDATE_REVIEW_SCOPE = "candidate_review"
MAX_PROMPT_CHARS = 1024 * 1024
NATIVE_TASKLESS_REPLY = "native_taskless_reply"
NATIVE_REPLY = "native_reply"
TICKET_ID = re.compile(r"[0-9a-f]{32}\Z")
MAX_CORRECTIONS = 2
TICKET_SECONDS = 30
DESIGN_QUESTION_ID = "trellis_design_accept"
DESIGN_ACCEPT_CHOICE = "Accept this candidate"
DESIGN_CONTINUE_CHOICE = "Keep reviewing"
DESIGN_ACCEPT_AND_AUTHORIZE_CHOICE = "Accept and authorize implementation (Recommended)"
IMPLEMENTATION_QUESTION_ID = "trellis_implementation_authorize"
IMPLEMENTATION_AUTHORIZE_CHOICE = "Authorize implementation (Recommended)"
APPROVAL_QUESTION_IDS = (DESIGN_QUESTION_ID, IMPLEMENTATION_QUESTION_ID)
STEP_APPROVAL_PREFIX = "trellis_step_approval:"


class TurnError(ValueError):
    pass


def is_guarded_question(question: object) -> bool:
    if not isinstance(question, dict):
        return False
    question_id = question.get("id")
    return isinstance(question_id, str) and (
        question_id in APPROVAL_QUESTION_IDS or question_id.startswith(STEP_APPROVAL_PREFIX)
    )


def _require_reserved_step(root: Path, current_task: str | None, ref: str) -> None:
    task_path, sep, step = ref.rpartition(":")
    if not sep or not current_task or task_path != current_task:
        raise TurnError("TASK_TURN_WITHHELD: step approval requires the exact session-bound task path")
    task_dir = resolve_task_dir(task_path, root)
    if task_dir is None or task_dir.relative_to(root).as_posix() != task_path:
        raise TurnError("TASK_TURN_WITHHELD: verify the current task before asking about a step")
    data = _read(task_dir / "task.json")
    try:
        result = assess_step(root, task_dir, data, _state(data["meta"]), step)
    except (TaskWorkflowError, KeyError, TypeError) as error:
        raise TurnError(f"TASK_TURN_WITHHELD: invalid step approval reference: {ref}") from error
    status = result["status"]
    if status != "reserved":
        raise TurnError(f"TASK_TURN_WITHHELD: step {step} is {status}; do not request step approval")


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def _text(value: object, name: str, limit: int = 512) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise TurnError(f"TASK_TURN_INVALID: missing or invalid {name}")
    return value


def _instruction_digest(args: argparse.Namespace, turn: dict, *, allow_empty: bool = False) -> str:
    instruction = args.user_instruction
    if args.user_instruction_file is not None:
        path = Path(args.user_instruction_file)
        try:
            if not stat.S_ISREG(path.lstat().st_mode):
                raise TurnError("TASK_TURN_INVALID: user instruction must be a regular UTF-8 file")
            with path.open("rb") as stream:
                data = stream.read(4 * MAX_PROMPT_CHARS + 1)
            if len(data) > 4 * MAX_PROMPT_CHARS:
                raise TurnError("TASK_TURN_INVALID: user instruction file is too large")
            instruction = data.decode("utf-8")
        except (OSError, UnicodeError) as error:
            raise TurnError("TASK_TURN_INVALID: cannot read user instruction UTF-8 file") from error
    if (not isinstance(instruction, str) or len(instruction) > MAX_PROMPT_CHARS
            or not allow_empty and not instruction.strip()):
        raise TurnError("TASK_TURN_INVALID: provide the complete current user instruction")
    digest = _digest(instruction)
    if digest != turn["prompt_digest"]:
        raise TurnError("TASK_TURN_WITHHELD: user instruction does not match this native turn")
    return digest


def _request_bound(evidence: dict, turn: dict) -> bool:
    length = evidence.get("final_text_length")
    return (evidence.get("user_prompt_digest") == turn["prompt_digest"]
            and isinstance(evidence.get("final_text_digest"), str)
            and re.fullmatch(r"[0-9a-f]{64}", evidence["final_text_digest"]) is not None
            and type(length) is int and 0 < length <= 512)


def _valid_evidence_ref(ref: object) -> bool:
    return (isinstance(ref, str) and 0 < len(ref) <= 512
            and not any(char.isspace() or unicodedata.category(char).startswith("C") for char in ref))


def _pending_question(turn: dict) -> bool:
    return any(answer["status"] == "pending" for answer in turn["answers"].values())


def _taskless_eligible(context: dict, turn: dict, snapshot: dict | None) -> bool:
    return (context.get("taskless_turn") == {
                "session_id": turn["session_id"], "turn_id": turn["turn_id"],
                "prompt_digest": turn["prompt_digest"]}
            and snapshot is None and context.get("current_task") is None
            and turn["observed_task"] is None and context.get("current_run") is None
            and not any(context.get(key) is not None
                        for key in ("approval_wait", "approval_answer", "design_acceptance"))
            and not _pending_question(turn))


def _runtime_path(root: Path, path: Path) -> Path:
    runtime = root / ".trellis/.runtime"
    path.relative_to(runtime)
    if runtime.is_symlink():
        raise TurnError("TASK_TURN_WITHHELD: redirected runtime")
    current = runtime
    for part in path.relative_to(runtime).parts:
        current = current / part
        if current.is_symlink():
            raise TurnError("TASK_TURN_WITHHELD: redirected runtime")
    if path.exists() and not path.is_file():
        raise TurnError("TASK_TURN_WITHHELD: runtime record is not a regular file")
    return path


def _read(path: Path, *, missing: bool = False) -> dict:
    value, reason = read_json_checked(path)
    if value is None:
        if missing and reason == JSON_READ_MISSING:
            return {}
        raise TurnError("TASK_TURN_WITHHELD: runtime record is " + str(reason))
    return value


def _session(root: Path, key: str, session: str | None = None) -> tuple[Path, dict]:
    identity = native_session_identity("codex", "session", session) if session is not None else None
    try:
        path = _runtime_path(root, _context_path(root, key, identity))
        context = _read(path, missing=True)
        if context and identity is not None and recorded_session_identity(context) != identity:
            raise SessionIdentityError(f"Stored native identity conflicts at {path}; preserve the original state")
        return path, context
    except SessionIdentityError as error:
        raise TurnError(f"TASK_TURN_WITHHELD: {error}") from error


def _save(path: Path, context: dict) -> None:
    if not _write_json(path, context):
        raise TurnError("TASK_TURN_WRITE_FAILED: could not save session")


def _turn(context: dict, session: str | None = None, turn_id: str | None = None) -> dict:
    value = context.get("turn")
    if (not isinstance(value, dict)
            or set(value) - {"approval_source", "foreground_wait_at_start"} != {
                "schema_version", "session_id", "turn_id", "prompt_digest", "corrections",
                "evidence", "answers", "interrupted", "observed_task"}
            or type(value.get("schema_version")) is not int
            or value["schema_version"] != 1
            or type(value.get("corrections")) is not int
            or not 0 <= value["corrections"] <= MAX_CORRECTIONS
            or not isinstance(value.get("answers"), dict)
            or not isinstance(value.get("interrupted"), bool)
            or not isinstance(value.get("session_id"), str) or not value["session_id"]
            or not isinstance(value.get("turn_id"), str) or not value["turn_id"]
            or not re.fullmatch(r"[0-9a-f]{64}", str(value.get("prompt_digest")))
            or session is not None and value.get("session_id") != session
            or turn_id is not None and value.get("turn_id") != turn_id):
        raise TurnError("TASK_TURN_WITHHELD: missing, stale or incompatible turn")
    for call_id, answer in value["answers"].items():
        if (not isinstance(call_id, str) or not call_id
                or not isinstance(answer, dict) or set(answer) != {"input_digest", "response_digest", "status"}
                or not re.fullmatch(r"[0-9a-f]{64}", str(answer["input_digest"]))
                or answer["response_digest"] is not None and not re.fullmatch(r"[0-9a-f]{64}", str(answer["response_digest"]))
                or not isinstance(answer["status"], str)
                or answer["status"] not in {"pending", "complete", "incomplete"}):
            raise TurnError("TASK_TURN_WITHHELD: incompatible answer observation")
    return value


def _identity(event: dict, root: Path) -> tuple[str, str, str]:
    session = _text(event.get("session_id"), "native session_id")
    turn_id = _text(event.get("turn_id"), "native turn_id")
    try:
        key = resolve_context_key(event, platform="codex", allow_environment_context=False, repo_root=root)
    except SessionIdentityError as error:
        raise TurnError(f"TASK_TURN_WITHHELD: {error}") from error
    if key is None:
        raise TurnError("TASK_TURN_WITHHELD: direct Codex identity is required")
    return key, session, turn_id


def _snapshot(root: Path, context: dict, turn: dict) -> dict | None:
    ref = context.get("current_task") or turn.get("observed_task")
    if ref is None:
        return None
    if not isinstance(ref, str):
        raise TurnError("TASK_TURN_WITHHELD: invalid task pointer")
    from .paths import resolve_task_ref
    directory = resolve_task_ref(ref, root)
    if directory is None:
        raise TurnError("TASK_TURN_WITHHELD: task is missing or ambiguous")
    task = _read(directory / "task.json")
    meta = task.get("meta", {})
    if not isinstance(meta, dict):
        raise TurnError("TASK_TURN_WITHHELD: invalid task metadata")
    state = _state(meta) if meta.get("task_workflow") is not None else None
    artifacts = {}
    if state:
        for phase, record in state["phases"].items():
            if record["status"] != "not_started":
                artifacts[phase] = record["artifact_revision"]
    phase_id = state["current_phase_id"] if state else None
    phase = state["phases"][phase_id] if state and phase_id else {}
    accepted_contract = (phase_id == PHASE_IDS[2] and phase.get("status") == "accepted"
                         and phase.get("outcome_kind") == "implementation_contract")
    omitted_contract = state and phase_id == PHASE_IDS[3] and PHASE_IDS[2] in state["skip_records"]
    return {"id": task.get("id") or task.get("name"),
            "path": directory.relative_to(root).as_posix(), "status": task.get("status"),
            "record_digest": _digest(task), "artifacts": artifacts,
            "phase_id": phase_id,
            "phase_status": phase.get("status"),
            "route_revision": state["task_route_revision"] if state else None,
            "input_revision": state["input_revision"] if state else None,
            "closeout": state.get("closeout_disposition") if state else None,
            "accepted_contract": bool(accepted_contract and state and not state.get("implementation_authorization")),
            "approval_purpose": (
                "authorize" if state and (accepted_contract or omitted_contract)
                and not state.get("implementation_authorization") and phase.get("status") in {"active", "accepted", "waiting_user"}
                else "accept" if phase_id == PHASE_IDS[2] and phase.get("status") in {"active", "waiting_user"}
                else None
            )}


def begin(root: Path, event: dict) -> dict:
    key, session, turn_id = _identity(event, root)
    prompt = event.get("prompt")
    # Codex projects only text parts here; an attachment-only UserPromptSubmit
    # has a real session and turn but can carry an empty prompt.
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT_CHARS:
        raise TurnError("TASK_TURN_INVALID: missing or invalid prompt")
    prompt_digest = _digest(prompt)
    with layout_lock(root):
        require_settled_layout(root)
        path, context = _session(root, key, session)
        previous = _turn(context) if "turn" in context else None
        if previous and previous["session_id"] != session:
            raise TurnError("TASK_TURN_WITHHELD: stored native session identity conflicts; original state retained")
        identity = native_session_identity("codex", "session", session)
        recorded_identity = recorded_session_identity(context)
        if recorded_identity is not None and recorded_identity != identity:
            raise TurnError("TASK_TURN_WITHHELD: stored native identity conflicts; original state retained")
        if context and recorded_identity is None:
            raise TurnError("TASK_TURN_WITHHELD: session identity is unproven; preserve and repair the original identity record before retrying")
        context["native_identity"] = identity
        if previous and previous["turn_id"] == turn_id:
            if previous["prompt_digest"] != prompt_digest:
                raise TurnError("TASK_TURN_WITHHELD: the same native turn has different prompt content; original state retained")
            _turn(context, session, turn_id)
            return previous
        turn = {"schema_version": 1, "session_id": session, "turn_id": turn_id,
                "prompt_digest": prompt_digest,
                "corrections": 0,
                "evidence": None, "answers": {}, "interrupted": False,
                "approval_source": None,
                "foreground_wait_at_start": bool(_foreground_wait_hint(root, session)),
                }
        snapshot = _snapshot(root, context, {})
        turn["observed_task"] = snapshot["path"] if snapshot else None
        for name in ("approval_wait", "approval_answer", "design_acceptance"):
            source = context.get(name)
            if (not snapshot or snapshot["approval_purpose"] is None
                    or not isinstance(source, dict) or source.get("task_path") != snapshot["path"]):
                context.pop(name, None)
        context.pop("taskless_turn", None)
        if (snapshot is None and context.get("current_task") is None
                and context.get("current_run") is None
                and not any(context.get(name) is not None
                            for name in ("approval_wait", "approval_answer", "design_acceptance"))):
            context["taskless_turn"] = {
                "session_id": session, "turn_id": turn_id, "prompt_digest": prompt_digest}
        waiting = context.get("approval_wait")
        native = context.get("design_acceptance")
        if (not isinstance(native, dict) or native.get("answer_status") != "complete"
                or native.get("declined") is True):
            context.pop("design_acceptance", None)
        if (prompt.strip() and isinstance(waiting, dict) and snapshot
                and waiting.get("session_id") == session and waiting.get("task_id") == snapshot["id"]
                and waiting.get("task_path") == snapshot["path"]
                and waiting.get("purpose") == snapshot["approval_purpose"]):
            turn["approval_source"] = {**waiting, "answer_turn": turn_id, "answer_digest": prompt_digest}
        elif prompt.strip() and snapshot and snapshot["approval_purpose"]:
            # Capture provenance, not assent; the phase caller interprets the real text.
            try:
                review = _read(root / snapshot["path"] / DESIGN_REVIEW_REF)
                candidate = review.get("candidate")
                if (isinstance(candidate, dict)
                        and candidate.get("route_revision") == snapshot["route_revision"]
                        and candidate.get("input_revision") == snapshot["input_revision"]
                        and candidate.get("artifact_revision") == snapshot["artifacts"].get(PHASE_IDS[2])):
                    turn["approval_source"] = {
                        "session_id": session, "task_id": snapshot["id"], "task_path": snapshot["path"],
                        "purpose": snapshot["approval_purpose"], "candidate_digest": _digest(candidate),
                        "answer_turn": turn_id, "answer_digest": prompt_digest,
                    }
            except (TurnError, OSError):
                # An unavailable formal candidate must not prevent ordinary input.
                pass
        source = turn["approval_source"]
        if isinstance(source, dict):
            prior = context.get("approval_answer")
            sources = {}
            if isinstance(prior, dict) and all(prior.get(field) == source[field] for field in (
                    "session_id", "task_id", "task_path", "purpose", "candidate_digest")):
                sources = dict(prior.get("sources", {}))
                if isinstance(prior.get("answer_digest"), str):
                    sources[prior["answer_digest"]] = prior["answer_turn"]
            sources[prompt_digest] = turn_id
            context["approval_answer"] = {**source, "sources": sources}
        context["turn"] = turn
        _save(path, context)
        return turn


def _invocation(root: Path, command: str) -> tuple[list[str], str | None, list[str]]:
    if os.name != "posix":
        raise TurnError("TASK_TURN_UNSUPPORTED: invocation rewriting requires a verified POSIX shell")
    # Only single-quoted literals can contain shell expansion characters.
    outside_literals = re.sub(r"""(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.)""",
                              lambda match: "" if match[0].startswith("'") else match[0], command)
    if any(c in command for c in ("\n", "\r", "\0")) or any(c in outside_literals for c in ("$", "`", "#")):
        raise TurnError("TASK_TURN_WITHHELD: expansions and multiline shell commands are unsupported")
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    tokens = list(lexer)
    if any(token and all(c in ";&|<>()" for c in token) for token in tokens):
        raise TurnError("TASK_TURN_WITHHELD: use one direct Python task.py turn command")
    if len(tokens) < 4 or (tokens[0] not in {"python", "python3"} and
            (not Path(tokens[0]).is_absolute() or Path(tokens[0]).resolve() != Path(sys.executable).resolve())):
        raise TurnError("TASK_TURN_WITHHELD: use Python directly")
    index = 3 if tokens[1:3] == ["-X", "utf8"] else 1
    if (len(tokens) <= index + 2 or (root / tokens[index]).resolve() != (root / ".trellis/scripts/task.py").resolve()
            or tokens[index + 1] != "turn" or tokens[index + 2] not in {"show", "record", "--help", "-h"}):
        raise TurnError("TASK_TURN_WITHHELD: not a native turn invocation")
    argv = tokens[index + 2:]
    ticket = None
    if "--invocation-ticket" in argv:
        if len(argv) < 3 or argv[-2] != "--invocation-ticket" or argv.count("--invocation-ticket") != 1:
            raise TurnError("TASK_TURN_WITHHELD: invalid invocation ticket argument")
        ticket = argv[-1]
        argv = argv[:-2]
    return argv, ticket, tokens[:index + 2]


def _ticket_path(root: Path, ticket_id: str) -> Path:
    if not TICKET_ID.fullmatch(ticket_id):
        raise TurnError("TASK_TURN_WITHHELD: invalid invocation ticket")
    return _runtime_path(root, root / ".trellis/.runtime/shell-tickets" / f"turn-{ticket_id}.json")


def _expire_tickets(root: Path) -> None:
    directory = root / ".trellis/.runtime/shell-tickets"
    for path in directory.glob("turn-*.json"):
        if not TICKET_ID.fullmatch(path.stem[5:]):
            continue
        try:
            ticket = _read(_runtime_path(root, path))
        except TurnError:
            continue
        if (set(ticket) == {"schema_version", "context_key", "session_id", "turn_id", "tool_use_id",
                            "cwd", "argv_digest", "snapshot_digest", "expires_at_epoch", "used"}
                and type(ticket.get("schema_version")) is int and ticket["schema_version"] == 1
                and ticket.get("cwd") == str(root.resolve())
                and type(ticket.get("used")) is bool
                and type(ticket.get("expires_at_epoch")) in (int, float)
                and ticket["expires_at_epoch"] < time.time()):
            path.unlink()


def ticket_input(root: Path, event: dict) -> dict | None:
    tool_input = event.get("tool_input")
    if not isinstance(tool_input, dict):
        raise TurnError("TASK_TURN_WITHHELD: invalid Bash input")
    command = _text(tool_input.get("command"), "Bash command", 16384)
    argv, existing, prefix = _invocation(root, command)
    if not existing and (argv == ["show"] or argv in [
            ["--help"], ["-h"], ["record", "--help"], ["record", "-h"],
            ["show", "--help"], ["show", "-h"]]):
        return None
    key, session, turn_id = _identity(event, root)
    call_id = _text(event.get("tool_use_id"), "tool_use_id")
    cwd = Path(_text(event.get("cwd"), "cwd", 4096)).resolve()
    if cwd != root.resolve():
        raise TurnError("TASK_TURN_WITHHELD: run turn commands from the project root")
    with layout_lock(root):
        require_settled_layout(root)
        path, context = _session(root, key, session)
        turn = _turn(context, session, turn_id)
        if turn["interrupted"]:
            raise TurnError("TASK_TURN_WITHHELD: user interrupted this turn")
        if argv[0] == "record":
            # Choosing an explicit exit must not fall back to auto-observation on failure.
            context.pop("taskless_turn", None)
            _save(path, context)
        snapshot = _digest(_snapshot(root, context, turn))
        if existing:
            ticket = _read(_ticket_path(root, existing))
            _check_ticket(ticket, root, argv, turn)
            if ticket.get("tool_use_id") != call_id:
                raise TurnError("TASK_TURN_WITHHELD: rewritten call identity changed")
            return {**tool_input, "command": shlex.join([*prefix, *argv, "--invocation-ticket", existing])}
        _expire_tickets(root)
        ticket_id = uuid.uuid4().hex
        ticket = {"schema_version": 1, "context_key": key, "session_id": session,
                  "turn_id": turn_id, "tool_use_id": call_id, "cwd": str(root.resolve()),
                  "argv_digest": _digest(argv), "snapshot_digest": snapshot,
                  "expires_at_epoch": time.time() + TICKET_SECONDS, "used": False}
        ticket_path = _ticket_path(root, ticket_id)
        ticket_path.parent.mkdir(parents=True, exist_ok=True)
        if ticket_path.exists():
            raise TurnError("TASK_TURN_WITHHELD: invocation ticket collision")
        if not write_json(ticket_path, ticket):
            raise TurnError("TASK_TURN_WRITE_FAILED: could not issue invocation ticket")
    return {**tool_input, "command": shlex.join([*prefix, *argv, "--invocation-ticket", ticket_id])}


def _check_ticket(ticket: dict, root: Path, argv: list[str], turn: dict) -> None:
    if (ticket.get("schema_version") != 1 or ticket.get("used") is not False
            or ticket.get("cwd") != str(root.resolve())
            or ticket.get("session_id") != turn["session_id"] or ticket.get("turn_id") != turn["turn_id"]
            or ticket.get("argv_digest") != _digest(argv)
            or type(ticket.get("expires_at_epoch")) not in (int, float)
            or not 0 <= ticket["expires_at_epoch"] - time.time() <= TICKET_SECONDS):
        raise TurnError("TASK_TURN_WITHHELD: expired, replayed or mismatched invocation")


def _reviewed_candidate(root: Path, snapshot: dict, outcome: str | None = None,
                        ref: str | None = None, revision: str | None = None) -> dict:
    task_dir = root / snapshot["path"]
    state = _state(_read(task_dir / "task.json")["meta"])
    if snapshot["accepted_contract"]:
        accepted_ref = state["phases"][PHASE_IDS[2]]["result_ref"]
        if ref is not None and ref != accepted_ref:
            raise TurnError("TASK_TURN_WITHHELD: only the accepted contract can be authorized")
        return design_preflight(task_dir, state, "implementation_contract", accepted_ref, revision)
    candidate = design_preflight(task_dir, state, outcome, ref, revision)
    require_design_review(task_dir, state, candidate)
    return candidate


def _evidence(root: Path, args: argparse.Namespace, turn: dict, snapshot: dict | None,
              current_task: str | None) -> dict:
    refs = args.evidence_ref or []
    if not refs:
        raise TurnError("TASK_TURN_INVALID: nonempty evidence references are required")
    for index, ref in enumerate(refs, start=1):
        if not _valid_evidence_ref(ref):
            raise TurnError(f"TASK_TURN_INVALID: invalid --evidence-ref at position {index}; "
                            "use 1-512 characters without whitespace or control characters")
    kind = args.kind
    if kind not in KINDS:
        raise TurnError("TASK_TURN_INVALID: unsupported exit kind")
    if args.scope is not None and not (
            kind == "bounded_reply" and args.scope == CANDIDATE_REVIEW_SCOPE
            or kind == "waiting_authorization" and args.scope == "independent_task_intake"):
        raise TurnError("TASK_TURN_INVALID: scope is only for candidate review or independent task intake")
    result = {"kind": kind, "evidence_refs": refs, "snapshot_digest": _digest(snapshot)}
    bounded = kind == "bounded_reply" and args.scope is None
    if args.result is not None and not bounded:
        raise TurnError("TASK_TURN_INVALID: --result requires an ordinary bounded reply")
    supplied_instruction = args.user_instruction is not None or args.user_instruction_file is not None
    if supplied_instruction and kind == "task_complete":
        raise TurnError("TASK_TURN_INVALID: task completion is verified from native terminal state")
    if args.step is not None:
        if kind != "waiting_authorization" or args.scope is not None:
            raise TurnError("TASK_TURN_INVALID: --step requires a task-bound authorization wait")
        _require_reserved_step(root, current_task, args.step)
        result["step"] = args.step
    presentation = kind == "bounded_reply" and args.scope == CANDIDATE_REVIEW_SCOPE
    text = ""
    if kind == "bounded_reply":
        result["scope"] = args.scope
    if bounded or presentation or kind in {"waiting_authorization", "waiting_input", "external_block"}:
        if not bounded:
            result["no_independent_work"] = args.no_independent_work
        result["scope"] = args.scope
        if bounded:
            text = _text(args.result, "visible bounded result")
            result["user_prompt_digest"] = _instruction_digest(args, turn, allow_empty=True)
        elif presentation:
            text = _text(args.presentation, "visible candidate presentation")
            result["user_prompt_digest"] = _instruction_digest(args, turn)
        elif kind == "external_block":
            text = _text(args.blocker, "explicit final blocker")
        else:
            text = _text(args.question, "explicit final question")
        if not bounded and not presentation and (supplied_instruction or args.scope == "independent_task_intake"):
            result["user_prompt_digest"] = _instruction_digest(args, turn, allow_empty=True)
        result.update(final_text_digest=_digest(text), final_text_length=len(text))
    if presentation or any(value is not None for value in (args.approval_result_ref, args.approval_artifact_revision, args.approval_outcome)):
        if (snapshot is None or not snapshot["approval_purpose"]
                or not (presentation or kind == "waiting_authorization" and args.scope is None)):
            raise TurnError("TASK_TURN_WITHHELD: candidate markers need a current task-bound approval entry")
        ref = _text(args.approval_result_ref, "approval result reference")
        revision = _text(args.approval_artifact_revision, "approval artifact revision")
        try:
            candidate = _reviewed_candidate(root, snapshot, args.approval_outcome, ref, revision)
        except TaskWorkflowError as error:
            raise TurnError(f"{error.code}: {error}") from error
        if presentation and (ref not in text or not re.search(r"(?<!\d)" + candidate["input_revision"] + r"(?!\d)", text)):
            raise TurnError("TASK_TURN_WITHHELD: the presentation must identify the result reference and input revision")
        result["approval_candidate"] = {"digest": _digest(candidate), "result_ref": ref,
                                        "artifact_revision": revision, "outcome": args.approval_outcome}
    elif kind == "user_stop":
        result["user_prompt_digest"] = _instruction_digest(args, turn)
    if kind == "task_complete" and snapshot is None:
        raise TurnError("TASK_TURN_WITHHELD: no task was observed for this turn; completion cannot be recorded")
    if not _valid_exit(result, snapshot, turn):
        raise TurnError("TASK_TURN_WITHHELD: exit evidence does not match native task, scope or user input")
    return result


def _valid_exit(evidence: object, snapshot: dict | None, turn: dict) -> bool:
    if not isinstance(evidence, dict) or evidence.get("kind") not in KINDS or evidence.get("snapshot_digest") != _digest(snapshot):
        return False
    refs = evidence.get("evidence_refs")
    if not isinstance(refs, list) or not refs or not all(_valid_evidence_ref(ref) for ref in refs):
        return False
    kind = evidence["kind"]
    if kind != "user_stop" and _pending_question(turn):
        return False
    if kind == "bounded_reply":
        if evidence.get("scope") == CANDIDATE_REVIEW_SCOPE:
            return (snapshot is not None and snapshot["approval_purpose"] is not None
                    and snapshot["phase_status"] in {"active", "accepted"}
                    and _request_bound(evidence, turn)
                    and "approval_candidate" in evidence)
        return evidence.get("scope") is None and _request_bound(evidence, turn)
    if kind == "task_complete":
        return snapshot is not None and snapshot["status"] in {"completed", "cancelled"}
    if kind == "user_stop":
        return evidence.get("user_prompt_digest") == turn["prompt_digest"]
    if evidence.get("no_independent_work") is not True:
        return False
    scope = evidence.get("scope")
    if scope is not None:
        return (scope == "independent_task_intake" and kind == "waiting_authorization"
                and _request_bound(evidence, turn))
    if ("approval_candidate" not in evidence and "step" not in evidence
            and _request_bound(evidence, turn)):
        # A separate bounded request must not freeze the session's unrelated task.
        return True
    if snapshot is None:
        return kind in {"waiting_input", "waiting_authorization", "external_block"}
    if snapshot["status"] in {"completed", "cancelled"}:
        return False
    if kind == "external_block":
        return (snapshot["phase_status"] == "blocked" or
                snapshot["phase_id"] is None and snapshot["closeout"] in {"delivery_ready", "no_go", "cancelled"})
    return (snapshot["phase_status"] == "waiting_user"
            or kind == "waiting_authorization" and snapshot["phase_status"] == "accepted" and snapshot["accepted_contract"])


def cli(root: Path, args: argparse.Namespace, argv: list[str]) -> dict:
    with layout_lock(root):
        require_settled_layout(root)
        ticket_id = args.invocation_ticket
        if ticket_id is None:
            if args.turn_action == "record":
                raise TurnError("TASK_TURN_WITHHELD: record requires the exact PreToolUse invocation ticket")
            key = resolve_context_key(repo_root=root)
            if key is None:
                return {"status": "unavailable", "reason": "no direct session identity"}
            _, context = _session(root, key)
            return {"status": "observed" if "turn" in context else "absent",
                    "turn": _turn(context) if "turn" in context else None}
        ticket_path = _ticket_path(root, ticket_id)
        ticket = _read(ticket_path)
        key = _text(ticket.get("context_key"), "ticket context_key")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", key):
            raise TurnError("TASK_TURN_WITHHELD: invalid ticket context key")
        path, context = _session(root, key, _text(ticket.get("session_id"), "ticket session_id"))
        turn = _turn(context)
        _check_ticket(ticket, root, argv, turn)
        direct = resolve_context_key(allow_environment_context=True, repo_root=root)
        if direct is not None and direct != key:
            raise TurnError("TASK_TURN_WITHHELD: native session and ticket disagree")
        if turn["interrupted"]:
            raise TurnError("TASK_TURN_WITHHELD: interrupted turn")
        snapshot = _snapshot(root, context, turn)
        if ticket.get("snapshot_digest") != _digest(snapshot):
            raise TurnError("TASK_TURN_WITHHELD: task or artifact revision changed")
        evidence = _evidence(root, args, turn, snapshot, context.get("current_task")) if args.turn_action == "record" else None
        if evidence and "approval_candidate" in evidence and (
                snapshot is None or context.get("current_task") != snapshot["path"]):
            raise TurnError("TASK_TURN_WITHHELD: bind the intended task before recording a candidate")
        # Burn first: a crash can withhold evidence, never reuse a successful call.
        ticket["used"] = True
        if not write_json(ticket_path, ticket):
            raise TurnError("TASK_TURN_WRITE_FAILED: could not consume invocation ticket")
        if evidence is not None:
            turn["evidence"] = evidence
            if snapshot:
                turn["observed_task"] = snapshot["path"]
            _save(path, context)
        result = {"status": "recorded" if evidence is not None else "observed", "turn": turn}
        if evidence is not None and args.result is not None:
            result["required_final_text"] = args.result
        return result


def observe(root: Path, event: dict) -> dict:
    if event.get("tool_name") != "request_user_input":
        return {}
    key, session, turn_id = _identity(event, root)
    with layout_lock(root):
        path, context = _session(root, key, session)
        turn = _turn(context, session, turn_id)
        snapshot = _snapshot(root, context, turn)
        if snapshot:
            turn["observed_task"] = snapshot["path"]
        call_id = _text(event.get("tool_use_id"), "tool_use_id")
        input_digest = _digest(event.get("tool_input"))
        response_digest = _digest(event.get("tool_response"))
        prior = turn["answers"].get(call_id)
        if not isinstance(prior, dict) or prior.get("input_digest") != input_digest:
            turn["evidence"] = None
            context.pop("taskless_turn", None)
            context.pop("design_acceptance", None)
            _save(path, context)
            raise TurnError("TASK_TURN_WITHHELD: answer has no matching native question invocation")
        if prior.get("status") != "pending":
            if prior.get("response_digest") != response_digest:
                turn["evidence"] = None
                context.pop("taskless_turn", None)
                context.pop("design_acceptance", None)
                _save(path, context)
                raise TurnError("TASK_TURN_WITHHELD: conflicting duplicate answer")
            return {}
        response = event.get("tool_response")
        if isinstance(response, str):
            try:
                response = json.loads(response)
            except ValueError:
                response = None
        tool_input = event.get("tool_input")
        questions = tool_input.get("questions") if isinstance(tool_input, dict) else None
        questions = questions if isinstance(questions, list) else []
        answers = response.get("answers") if isinstance(response, dict) else None
        ids = [q.get("id") if isinstance(q, dict) else None for q in questions]
        valid_batch = (0 < len(ids) <= 3 and all(isinstance(i, str) and i for i in ids)
                       and len(set(ids)) == len(ids) and isinstance(answers, dict)
                       and set(answers) <= set(ids)
                       and all(isinstance(q, dict) and isinstance(q.get("question"), str) and q["question"].strip()
                               for q in questions))
        answered = []
        if valid_batch and isinstance(answers, dict):
            for index, question_id in enumerate(ids, start=1):
                values = answers.get(question_id)
                values = values.get("answers") if isinstance(values, dict) else None
                if isinstance(values, list) and values and all(isinstance(v, str) and v.strip() for v in values):
                    answered.append(index)
        complete = valid_batch and len(answered) == len(ids)
        turn["answers"][call_id] = {"input_digest": input_digest, "response_digest": response_digest,
                                   "status": "complete" if complete else "incomplete"}
        requested = context.get("design_acceptance")
        if isinstance(requested, dict) and requested.get("call_id") == call_id:
            context.pop("approval_answer", None)
            turn["approval_source"] = None
            question_id = requested.get("question_id", DESIGN_QUESTION_ID)
            choice = answers[question_id]["answers"] if complete and ids == [question_id] and isinstance(answers, dict) else []
            combined = (question_id == DESIGN_QUESTION_ID and requested.get("offers_implementation_authorization") is True
                        and choice == [DESIGN_ACCEPT_AND_AUTHORIZE_CHOICE])
            accepted = question_id == DESIGN_QUESTION_ID and (choice == [DESIGN_ACCEPT_CHOICE] or combined)
            authorized = question_id == IMPLEMENTATION_QUESTION_ID and choice == [IMPLEMENTATION_AUTHORIZE_CHOICE]
            # A native free-form reply carries provenance, not a choice's semantics.
            free_text = (len(choice) == 1 and choice[0] not in {
                DESIGN_ACCEPT_CHOICE, DESIGN_CONTINUE_CHOICE, DESIGN_ACCEPT_AND_AUTHORIZE_CHOICE,
                IMPLEMENTATION_AUTHORIZE_CHOICE,
            })
            if (accepted or authorized or free_text) and snapshot and _native_task_matches(requested, snapshot):
                requested["response_digest"] = response_digest
                requested["answer_status"] = "complete"
                if combined or authorized:
                    requested["implementation_authorized"] = True
                if free_text:
                    requested["text_digest"] = _digest(choice[0])
            else:
                # Keep a newer formal refusal/cancellation ahead of older text.
                requested["response_digest"] = response_digest
                requested["answer_status"] = "complete" if complete else "incomplete"
                requested["declined"] = True
                context.pop("approval_answer", None)
                turn["approval_source"] = None
        turn["evidence"] = None
        _save(path, context)
        if answered and not complete and not any(question_id in ids for question_id in APPROVAL_QUESTION_IDS):
            positions = ", ".join(str(index) for index in answered)
            return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext":
                    f"Ordinary question batch incomplete; answer present at position(s) {positions}. "
                    "Record only the actual decisions from the tool response. Do not repeat answered items; "
                    "ask only what remains necessary. This receipt is not formal approval."}}
        return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext":
                "A real answer returned. Record its meaning and continue authorized work. "
                "Resume only an existing phase wait that the answer actually resolves."
                if complete else "No complete answer is established. Do not invent a choice; follow the host cancellation/empty-answer contract and continue independent authorized work."}}


def _native_task_matches(approval: dict, snapshot: dict) -> bool:
    if approval.get("task_path") != snapshot["path"]:
        return False
    if "task_id" in approval:
        return approval["task_id"] == snapshot["id"]
    previous_shape = {key: value for key, value in snapshot.items() if key != "approval_purpose"}
    return approval.get("snapshot_digest") == _digest(previous_shape)


def question_started(root: Path, event: dict) -> None:
    key, session, turn_id = _identity(event, root)
    call_id = _text(event.get("tool_use_id"), "tool_use_id")
    input_digest = _digest(event.get("tool_input"))
    with layout_lock(root):
        path, context = _session(root, key, session)
        turn = _turn(context, session, turn_id)
        tool_input = event.get("tool_input")
        questions = tool_input.get("questions") if isinstance(tool_input, dict) else None
        prior = turn["answers"].get(call_id)
        if prior is not None:
            if not isinstance(prior, dict) or prior.get("input_digest") != input_digest:
                turn["evidence"] = None
                _save(path, context)
                raise TurnError("TASK_TURN_WITHHELD: question invocation identity changed")
            if isinstance(questions, list) and len(questions) == 1 and is_guarded_question(questions[0]):
                question_id = questions[0]["id"]
                if question_id.startswith(STEP_APPROVAL_PREFIX):
                    _require_reserved_step(root, context.get("current_task"), question_id[len(STEP_APPROVAL_PREFIX):])
                else:
                    formal = context.get("design_acceptance")
                    if isinstance(formal, dict) and formal.get("call_id") == call_id:
                        snapshot = _snapshot(root, context, turn)
                        if not snapshot or formal.get("task_path") != context.get("current_task") or (
                                "task_id" in formal and not _native_task_matches(formal, snapshot)):
                            raise TurnError("TASK_TURN_WITHHELD: in-flight question belongs to a different task")
            return
        if isinstance(questions, list) and any(is_guarded_question(q) for q in questions):
            if len(questions) != 1:
                raise TurnError("TASK_TURN_WITHHELD: ask for formal approval separately from ordinary choices")
            question_id = questions[0]["id"]
            if question_id.startswith(STEP_APPROVAL_PREFIX):
                _require_reserved_step(root, context.get("current_task"), question_id[len(STEP_APPROVAL_PREFIX):])
            else:
                _start_formal_question(root, context, turn, questions[0], call_id)
        turn["answers"][call_id] = {"input_digest": input_digest, "response_digest": None, "status": "pending"}
        turn["evidence"] = None
        _save(path, context)


def _start_formal_question(root: Path, context: dict, turn: dict, question: dict, call_id: str) -> None:
    question_id = question["id"]
    purpose = "accept" if question_id == DESIGN_QUESTION_ID else "authorize"
    if not context.get("current_task"):
        raise TurnError("TASK_TURN_WITHHELD: no task bound to this session; check task.py current --json "
                        "and bind the intended planning task before asking")
    snapshot = _snapshot(root, context, turn)
    if (not snapshot or snapshot["approval_purpose"] != purpose
            or snapshot["phase_status"] not in {"active", "accepted"}):
        raise TurnError("TASK_TURN_WITHHELD: the bound task is not at the required approval entry; "
                        "check task.py current --json before asking")
    task_dir = root / snapshot["path"]
    state = _state(_read(task_dir / "task.json")["meta"])
    if not state.get("require_design_review"):
        return
    if snapshot["accepted_contract"]:
        actual = _reviewed_candidate(root, snapshot)
    else:
        review = _read(task_dir / DESIGN_REVIEW_REF)
        expected = review.get("candidate")
        if not isinstance(expected, dict):
            raise TurnError("TASK_TURN_WITHHELD: complete the detached review before asking")
        actual = _reviewed_candidate(root, snapshot, expected.get("outcome_kind"),
                                     expected.get("result_ref"), expected.get("artifact_revision"))
    options = question.get("options")
    labels = [option.get("label") if isinstance(option, dict) else None
              for option in options] if isinstance(options, list) else []
    offers_authorization = purpose == "accept" and actual["outcome_kind"] == "implementation_contract"
    affirmative = (IMPLEMENTATION_AUTHORIZE_CHOICE if purpose == "authorize"
                   else DESIGN_ACCEPT_AND_AUTHORIZE_CHOICE if offers_authorization else DESIGN_ACCEPT_CHOICE)
    if labels != [affirmative, DESIGN_CONTINUE_CHOICE]:
        raise TurnError("TASK_TURN_WITHHELD: use the declared formal choices for this candidate")
    context["design_acceptance"] = {
        "call_id": call_id, "turn_id": turn["turn_id"], "session_id": turn["session_id"],
        "question_id": question_id, "candidate_digest": _digest(actual),
        "task_id": snapshot["id"], "task_path": snapshot["path"],
        "offers_implementation_authorization": offers_authorization,
    }


def _foreground_wait_hint(root: Path, session: str) -> str:
    directory = root / ".trellis/.runtime/teamwork-waits" / hashlib.sha256(session.encode()).hexdigest()
    if not directory.exists() and not directory.is_symlink():
        return ""
    prefix = ("An outstanding Teamwork foreground locator remains. Continue the original host wait handle; "
              "if unavailable, observe the same frozen batch without redispatching or adopting FIFO.")
    try:
        _runtime_path(root, directory / "locator.json")
        if not directory.is_dir():
            return prefix + " Its locator directory requires native inspection."
        for index, file in enumerate(directory.glob("*.json")):
            if index >= 64:
                return prefix + " Too many locators; inspect the original native batch records."
            _runtime_path(root, file)
            if not stat.S_ISREG(file.lstat().st_mode) or file.stat().st_size > 65536:
                return prefix + " Its locator is unreadable; preserve the original plan and task."
            with file.open("rb") as stream:
                content = stream.read(65537)
            if len(content) > 65536:
                return prefix + " Its locator is unreadable; preserve the original plan and task."
            value = json.loads(content.decode("utf-8"))
            if not isinstance(value, dict):
                return prefix + " Its locator identity requires native inspection."
            identity = f"{value.get('sessionId')}:{value.get('batchId')}"
            if (value.get("schemaVersion") != 1 or value.get("state") != "waiting"
                    or file.stem != hashlib.sha256(identity.encode()).hexdigest()):
                return prefix + " Its locator identity requires native inspection."
            from .task_move import _safe_path

            plan = _safe_path(root, Path(value["planPath"]).relative_to(root).as_posix())
            task = _safe_path(root, Path(value["taskRoot"]).relative_to(root).as_posix())
            task.relative_to(root / ".trellis/tasks")
            plan.relative_to(task)
            return prefix + f" Recovery: trellis teamwork reconcile {shlex.quote(str(plan))} --task {shlex.quote(str(task))} --wait 30."
    except (OSError, ValueError, KeyError, TypeError):
        return prefix + " Its locator is unreadable; preserve the original plan and task for native reconcile."
    return ""


def stop(root: Path, event: dict) -> dict:
    key, session, turn_id = _identity(event, root)
    with layout_lock(root):
        path, context = _session(root, key, session)
        turn = _turn(context, session, turn_id)
        if turn["interrupted"]:
            return {"continue": False, "systemMessage": "Trellis: user interruption preserved; no automatic continuation."}
        evidence = turn.get("evidence")
        snapshot = _snapshot(root, context, turn)
        wait_hint = _foreground_wait_hint(root, session)
        bounded_input = turn.get("foreground_wait_at_start") is True
        if ((not wait_hint or bounded_input)
                and (evidence is None or isinstance(evidence, dict) and evidence.get("kind") in {NATIVE_TASKLESS_REPLY, NATIVE_REPLY})
                and not _pending_question(turn) and context.get("current_run") is None
                and (_taskless_eligible(context, turn, snapshot)
                     or snapshot is not None and turn.get("observed_task") == snapshot["path"])):
            message = event.get("last_assistant_message")
            if isinstance(message, str) and message.strip() and len(message) <= 65536:
                turn["evidence"] = {
                    "kind": NATIVE_TASKLESS_REPLY if snapshot is None else NATIVE_REPLY,
                    "evidence_refs": ["native:Stop"],
                    "snapshot_digest": _digest(snapshot), "user_prompt_digest": turn["prompt_digest"],
                    "final_text_digest": _digest(message), "final_text_length": len(message),
                }
                _save(path, context)
                return {}
        valid = _valid_exit(evidence, snapshot, turn)
        if not isinstance(evidence, dict):
            problem = "No valid exit evidence has been recorded for this turn."
        elif evidence.get("snapshot_digest") != _digest(snapshot):
            problem = "Task state or bound artifacts changed after exit evidence was recorded."
        else:
            problem = "Recorded exit evidence no longer matches the current turn."
        if valid and isinstance(evidence, dict) and isinstance(evidence.get("step"), str):
            try:
                _require_reserved_step(root, context.get("current_task"), evidence["step"])
            except TurnError as error:
                valid = False
                problem = str(error)
        guarded_approval = None
        if valid and snapshot is not None and isinstance(evidence, dict) and "approval_candidate" in evidence:
            expected = evidence["approval_candidate"]
            try:
                task_dir = root / snapshot["path"]
                state = _state(_read(task_dir / "task.json")["meta"])
                candidate = _reviewed_candidate(root, snapshot, expected["outcome"], expected["result_ref"], expected["artifact_revision"])
                valid = (expected["digest"] == _digest(candidate) and snapshot["approval_purpose"] is not None
                         and snapshot["path"] == context.get("current_task"))
                if valid and state.get("require_design_review"):
                    guarded_approval = {
                        "session_id": session, "task_id": snapshot["id"], "task_path": snapshot["path"],
                        "candidate_digest": expected["digest"], "purpose": snapshot["approval_purpose"],
                    }
            except (TaskWorkflowError, TurnError, KeyError, TypeError):
                valid = False
            if not valid:
                problem = "The recorded approval candidate is no longer valid for this turn."
        if valid and isinstance(evidence, dict) and "final_text_digest" in evidence:
            message = event.get("last_assistant_message")
            length = evidence.get("final_text_length")
            valid = (isinstance(message, str) and len(message) <= 65536 and type(length) is int
                     and 0 < length <= 512 and any(_digest(message[i:i + length]) == evidence["final_text_digest"]
                                                  for i in range(len(message) - length + 1)))
            if not valid:
                problem = ("The proposed final reply does not contain the recorded candidate presentation."
                           if evidence.get("scope") == CANDIDATE_REVIEW_SCOPE
                           else "The proposed final reply does not contain the recorded bounded result."
                           if evidence.get("kind") == "bounded_reply"
                           else "The proposed final reply does not contain the recorded question or external blocker.")
                if evidence.get("kind") == "bounded_reply" and evidence.get("scope") is None:
                    problem += (" Your previous final reply has already been delivered. Do not repeat the full reply "
                                "or completed operations. If no work remains and the evidence is still correct, "
                                "supply only the missing recorded result verbatim; reuse this evidence instead of recording it again.")
        if wait_hint and not (isinstance(evidence, dict) and (
                evidence.get("kind") == "user_stop"
                or bounded_input and evidence.get("kind") == "bounded_reply")):
            valid = False
            problem = wait_hint
        if valid:
            if guarded_approval is not None:
                context["approval_wait"] = guarded_approval
                _save(path, context)
            return {}
        if turn["corrections"] >= MAX_CORRECTIONS:
            return {"continue": False, "systemMessage": "TASK_TURN_PROTECTION_FAILED: correction limit reached; task remains unfinished. Inspect turn evidence before continuing manually." + (" " + wait_hint if wait_hint else "")}
        reason = (f"Trellis turn guard: {problem} Continue independent authorized work. If a necessary choice is ready "
                  "and native synchronous input is allowed, ask directly without recording a wait. "
                  "Use native task.py turn evidence only when ending the turn; for a required text fallback "
                  "with no independent work left, record the wait and ask once in the final response. "
                  "Ordinary replies need actual nonempty reply text, not manual turn evidence. "
                  "Do not treat a local batch, status answer or matching digest as the agreed endpoint. "
                  "This feedback is not a user answer or approval. "
                  "Correction " + str(turn["corrections"] + 1) + " of " + str(MAX_CORRECTIONS) + ".")
        turn["corrections"] += 1
        _save(path, context)
        return {"decision": "block", "reason": reason}


def interrupt(root: Path, event: dict) -> None:
    key, session, turn_id = _identity(event, root)
    with layout_lock(root):
        path, context = _session(root, key, session)
        turn = _turn(context, session, turn_id)
        turn.update(interrupted=True, evidence=None)
        context.pop("approval_answer", None)
        context.pop("design_acceptance", None)
        _save(path, context)


def require_phase_answer(root: Path, task_dir: Path, candidate: dict, purpose: str, answer: str | None,
                         *, text_only: bool = False, accepted_candidate: dict | None = None,
                         require_combined: bool = False) -> None:
    # Input digests prove provenance only; the formal caller interprets the actual text.
    key = resolve_context_key(repo_root=root)
    if key:
        try:
            _, context = _session(root, key)
            turn = _turn(context)
            observed = context.get("approval_answer")
            snapshot = _snapshot(root, context, turn)
            if (not turn["interrupted"] and snapshot
                    and snapshot["path"] == context.get("current_task") == task_dir.relative_to(root).as_posix()):
                native = context.get("design_acceptance")
                if (isinstance(native, dict) and _native_task_matches(native, snapshot)
                        and native.get("candidate_digest") == _digest(candidate)
                        and (native.get("declined") is True or not native.get("response_digest"))):
                    raise TurnError("TASK_TURN_WITHHELD: the newer formal decision is not approval")
                for source in (turn.get("approval_source"), observed):
                    if (isinstance(source, dict) and isinstance(answer, str)
                            and answer.strip() and len(answer) <= MAX_PROMPT_CHARS
                            and source.get("session_id") == turn["session_id"]
                            and source.get("task_id") == snapshot["id"]
                            and source.get("task_path") == snapshot["path"]
                            and source.get("purpose") == purpose
                            and (source.get("answer_digest") == _digest(answer)
                                 or isinstance(source.get("sources"), dict)
                                 and isinstance(source["sources"].get(_digest(answer)), str))
                            and source.get("candidate_digest") == _digest(candidate)):
                        return
                if (isinstance(native, dict)
                        and native.get("session_id") == turn["session_id"]
                        and (_native_task_matches(native, snapshot) or
                             purpose == "authorize" and "task_id" not in native and native.get("task_path") == snapshot["path"])):
                    question_id = native.get("question_id", DESIGN_QUESTION_ID)
                    response = turn["answers"].get(native.get("call_id"), {})
                    if not (native.get("answer_status") == "complete" and native.get("response_digest")) and (
                            native.get("turn_id") != turn["turn_id"]
                            or response.get("status") != "complete"
                            or response.get("response_digest") != native.get("response_digest")):
                        raise TurnError("TASK_TURN_WITHHELD: no matching completed native answer")
                    if "text_digest" in native:
                        question_purpose = "accept" if question_id == DESIGN_QUESTION_ID else "authorize"
                        if (purpose == question_purpose and native.get("candidate_digest") == _digest(candidate)
                                and isinstance(answer, str) and answer.strip() and len(answer) <= 1024 * 1024
                                and native["text_digest"] == _digest(answer)):
                            return
                        raise TurnError("TASK_TURN_WITHHELD: no matching native text answer")
                    accepting = (purpose == "accept" and question_id == DESIGN_QUESTION_ID
                                 and native.get("candidate_digest") == _digest(candidate)
                                 and (not require_combined or native.get("implementation_authorized") is True))
                    authorizing = (purpose == "authorize" and snapshot["approval_purpose"] == "authorize"
                                   and native.get("implementation_authorized") is True and (
                                       question_id == IMPLEMENTATION_QUESTION_ID
                                       and native.get("candidate_digest") == _digest(candidate)
                                       or question_id == DESIGN_QUESTION_ID and accepted_candidate is not None
                                       and native.get("candidate_digest") == _digest(accepted_candidate)))
                    if not text_only and (accepting or authorizing):
                        return
        except TurnError:
            pass
    raise TaskWorkflowError("TASK_PHASE_APPROVAL_ANSWER_REQUIRED",
                            "no matching approval source for this candidate: verify the original human answer and candidate; "
                            "a missing source is not a missing user decision and must not trigger a duplicate approval request")


def add_turn_commands(subparsers: argparse._SubParsersAction) -> None:
    parser = subparsers.add_parser("turn", help="Observe or record native current-turn exit evidence")
    actions = parser.add_subparsers(dest="turn_action", required=True)
    show = actions.add_parser("show", help="Read current native turn; missing identity never grants exit evidence")
    show.add_argument("--invocation-ticket")
    record = actions.add_parser("record", help="Record exit evidence using the exact hook-issued invocation")
    record.add_argument("--invocation-ticket")
    record.add_argument("--kind", choices=KINDS, required=True)
    record.add_argument("--scope", choices=(*SCOPES, CANDIDATE_REVIEW_SCOPE))
    record.add_argument("--evidence-ref", action="append", required=True)
    record.add_argument("--no-independent-work", action="store_true")
    record.add_argument("--question")
    record.add_argument("--step", help="Current task-relative path and step ID separated by a colon")
    record.add_argument("--presentation")
    record.add_argument("--result", help="Exact bounded-result text that will appear in the final reply")
    record.add_argument("--blocker")
    record.add_argument("--approval-result-ref")
    record.add_argument("--approval-artifact-revision")
    record.add_argument("--approval-outcome", choices=("implementation_contract", "analysis_conclusion", "no_go"))
    instruction = record.add_mutually_exclusive_group()
    instruction.add_argument("--user-instruction", help="Complete current native user instruction")
    instruction.add_argument("--user-instruction-file", help="UTF-8 file containing the complete instruction, including newlines")
