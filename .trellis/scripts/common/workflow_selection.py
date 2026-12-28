#!/usr/bin/env python3
"""
Per-task workflow selection.

Resolves which workflow markdown file consumers should read. A task may pin
a workflow variant by storing `"workflow": "<id>"` in its task.json; the
variant body lives at `.trellis/workflows/<id>.md` (user-managed library).

Resolution precedence: per-task pin, personal override, team default, global.
Only unset layers fall through. Missing, invalid or rejected selected sources
are diagnosed rather than silently replaced. Guidance is live; its source and
revision do not replace accepted task artifacts or implementation authorization.

Provides:
    workflow_md_for_task - Full precedence for an already-resolved task dir
    resolve_workflow_md  - Session-aware wrapper via the active task resolver
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from .paths import DIR_WORKFLOW, FILE_TASK_JSON

# Workflow variant library directory under .trellis/ (plural on purpose:
# `.trellis/workflow/` is reserved by the YAML-manifest migration).
DIR_WORKFLOWS = "workflows"

# Workflow ids must be plain slugs; anything else (path separators, dots)
# is rejected so a task.json value can never escape .trellis/workflows/.
WORKFLOW_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def workflow_source_notice(path: Path, content: str) -> str:
    """Identify live guidance without pinning it or changing task authority."""
    revision = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return (
        f"Guidance source: {path.as_posix()}\nGuidance revision (sha256): {revision}\n"
        "Guidance may update at the same workflow ID; compare source and revision. "
        "Accepted task artifacts and implementation authorization remain authoritative. "
        "If scope, behavior, acceptance or authorization must change, use task.py phase return "
        "to the earliest affected phase (contract_change); wording-only updates do not require replanning."
    )


def _read_current_workflow(candidate: Path) -> str:
    """Validate the exact text the consumer will use."""
    try:
        content = candidate.read_bytes().decode("utf-8")
    except UnicodeError as error:
        raise ValueError(f"{candidate}: invalid UTF-8: {error}") from error
    if re.search(
        r"planning-inline|in_progress-inline|<codex-mode>|已配置时可使用宿主原生 agent 路径",
        content,
    ):
        raise ValueError(f"Retired native workflow cannot be activated: {candidate}")
    return content


def _variant_path(repo_root: Path, workflow_id: str | None) -> Path | None:
    """Map a workflow id to its library file if valid and present, else None.

    Shared by every layer (per-task pin, personal, team). An id with path
    separators/dots/blanks, or one whose `.trellis/workflows/<id>.md` file does
    not exist, returns None for the caller to diagnose.
    """
    if workflow_id is None or workflow_id == "":
        return None
    if not isinstance(workflow_id, str) or not WORKFLOW_ID_RE.match(workflow_id):
        return None
    variant = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / f"{workflow_id}.md"
    return variant if variant.is_file() else None


def workflow_variant(repo_root: Path, workflow_id: str | None) -> Path | None:
    candidate = _variant_path(repo_root, workflow_id)
    if candidate is not None:
        _read_current_workflow(candidate)
    return candidate


def _developer_workflow_id(repo_root: Path) -> str | None:
    """Personal override; only an absent or blank selection is unset."""
    from .paths import get_developer_workflow

    return get_developer_workflow(repo_root)


def _config_default_id(repo_root: Path) -> str | None:
    """Team default; do not erase source errors into a different policy."""
    from .config import get_default_workflow

    return get_default_workflow(repo_root)


def _default_workflow_md(repo_root: Path) -> Path:
    """Resolve personal -> team -> global; only unset layers fall through."""
    for get_id in (_developer_workflow_id, _config_default_id):
        workflow_id = get_id(repo_root)
        variant = _variant_path(repo_root, workflow_id)
        if variant is not None:
            return variant
        if workflow_id:
            raise ValueError(
                f"Workflow source unavailable for configured default {workflow_id!r}; "
                f"restore {repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / (workflow_id + '.md')} "
                "or explicitly change the workflow default. No fallback guidance was loaded."
            )
    candidate = repo_root / DIR_WORKFLOW / "workflow.md"
    if not candidate.is_file():
        raise FileNotFoundError(f"Workflow source unavailable: {candidate}; restore the source. No fallback guidance was loaded.")
    return candidate


def _task_pin_variant(repo_root: Path, task_dir: Path | None, *, task_record: dict | None = None) -> Path | None:
    """Return the selected path, or None only when no task pin is set."""
    if task_dir is None:
        return None

    raw = task_record
    if raw is None:
        task_file = task_dir / FILE_TASK_JSON
        try:
            raw = json.loads(task_file.read_bytes().decode("utf-8"))
        except (OSError, ValueError) as error:
            raise ValueError(f"{task_file}: {error}") from error
    if not isinstance(raw, dict):
        raise ValueError(f"{task_dir / FILE_TASK_JSON}: expected a task object")
    workflow_id = raw.get("workflow")
    if "workflow" not in raw or workflow_id == "":
        return None
    if not isinstance(workflow_id, str) or not WORKFLOW_ID_RE.match(workflow_id):
        raise ValueError(f"{task_dir / FILE_TASK_JSON} has invalid workflow id {workflow_id!r}; explicitly select a valid workflow with task.py workflow. No fallback guidance was loaded.")
    variant = _variant_path(repo_root, workflow_id)
    if variant is None:
        raise ValueError(f"Task '{task_dir.name}' selects workflow '{workflow_id}' but "
                         f"{repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / (workflow_id + '.md')} is missing; "
                         "restore that source or explicitly change/clear the selection with task.py workflow. "
                         "No fallback guidance was loaded; accepted task contracts remain unchanged.")
    return variant


def read_workflow_for_task(repo_root: Path, task_dir: Path | None, *, task_record: dict | None = None) -> tuple[Path, str]:
    """Read the selected workflow once for an already-resolved task.

    Applies the full precedence documented in the module docstring:
    per-task pin -> personal (.developer) -> team (config.yaml) -> global.
    A present rejected source raises instead of loading a different policy.
    """
    try:
        pin = _task_pin_variant(repo_root, task_dir, task_record=task_record)
        path = pin if pin is not None else _default_workflow_md(repo_root)
        return path, _read_current_workflow(path)
    except (OSError, ValueError) as error:
        raise ValueError(f"Workflow source unavailable: {error}. No fallback guidance was loaded.") from error


def workflow_md_for_task(repo_root: Path, task_dir: Path | None, *, task_record: dict | None = None) -> Path:
    return read_workflow_for_task(repo_root, task_dir, task_record=task_record)[0]


def resolve_workflow_md(
    repo_root: Path,
    input_data: dict | None = None,
    platform: str | None = None,
) -> Path:
    return resolve_workflow(repo_root, input_data, platform)[0]


def resolve_workflow(
    repo_root: Path,
    input_data: dict | None = None,
    platform: str | None = None,
) -> tuple[Path, str]:
    """Resolve the session-aware active task, then apply the resolution rule.

    ``input_data`` is the raw hook payload (session/conversation identity);
    CLI callers may omit it — the active-task resolver then falls back to
    environment context. Workflow source rejections propagate to the caller.
    """
    from .active_task import resolve_active_task, resolve_task_ref

    active = resolve_active_task(repo_root, input_data, platform)
    if active.error or active.stale:
        raise ValueError(f"Workflow source unavailable for {active.source}: {active.error or active.task_path}; inspect task.py current and repair the session pointer. No fallback guidance was loaded.")
    task_dir: Path | None = None
    if active.task_path:
        task_dir = resolve_task_ref(active.task_path, repo_root)
    return read_workflow_for_task(repo_root, task_dir)
