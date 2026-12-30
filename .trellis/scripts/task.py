#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Task Management Script.

Usage:
    python3 task.py create "<title>" --description "<desc>" [--slug <name>] [--assignee <dev>] [--priority P0|P1|P2|P3] [--parent <dir>] [--package <pkg>] [--no-start] [--force]
    python3 task.py add-context <dir> <file> <path> [reason] # Add jsonl entry
    python3 task.py validate <dir>              # Validate jsonl files
    python3 task.py list-context <dir>          # List jsonl entries
    python3 task.py start <dir>                 # Set current task; enter implementation only after phase authorization
    python3 task.py current [--source] [--json] # Show current task
    python3 task.py finish                      # Clear current task
    python3 task.py workflow <id>|--clear       # Set/clear per-task workflow selection
    python3 task.py phase <action> <task-dir>    # Read/update task phase workflow state
    python3 task.py cancel <task-dir> --reason <text> --evidence-ref <ref>  # Cancel task lifecycle
    python3 task.py reopen <task-dir> --reason <text> --evidence-ref <ref>  # Restore terminal task to planning
    python3 task.py set-branch <dir> <branch>   # Set git branch
    python3 task.py set-base-branch <dir> <branch>  # Set PR target branch
    python3 task.py set-scope <dir> <scope>     # Set scope for PR title
    python3 task.py set-meta <dir> <key> <value>  # Set a task metadata key
    python3 task.py rename <dir> <new-slug> [--dry-run]  # Rename task + references
    python3 task.py complete <task-dir>       # Complete after Delivery Review and On-Site Closeout Phase acceptance
    python3 task.py list                        # List tasks with separate open/history counts
    python3 task.py add-subtask <parent-dir> <child-dir>     # Link child to parent
    python3 task.py remove-subtask <parent-dir> <child-dir>  # Unlink child from parent
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from common.log import Colors, colored
from common.paths import (
    DEVELOPER_HINT,
    DIR_WORKFLOW,
    DIR_TASKS,
    FILE_TASK_JSON,
    get_repo_root,
    get_developer,
    get_tasks_dir,
    get_current_task,
)
from common.active_task import (
    ActiveTask,
    clear_active_task,
    resolve_active_task,
    resolve_context_key,
    session_rebind_target,
    set_active_task,
)
from common.git import current_branch_name
from common.io import (
    describe_json_read_failure,
    read_json,
    read_json_checked,
    write_json,
)
from common.task_utils import resolve_task_dir, run_task_hooks
from common.tasks import iter_active_tasks, children_progress
from common.workflow_selection import WORKFLOW_ID_RE, workflow_md_for_task, workflow_variant

# Import command handlers from split modules (also re-exports for plan.py compatibility)
from common.task_store import (
    cmd_create,
    cmd_rename,
    cmd_set_branch,
    cmd_set_base_branch,
    cmd_set_scope,
    cmd_set_meta,
    cmd_add_subtask,
    cmd_remove_subtask,
)
from common.task_context import (
    cmd_add_context,
    cmd_validate,
    cmd_list_context,
)
from common.task_workflow import (
    TaskWorkflowError,
    cmd_cancel_task,
    cmd_reopen_task,
    cmd_complete_task,
    cmd_delegate_reconcile,
    cmd_phase,
    implementation_start_ready,
)
from common.task_continuity import (
    add_continuity_commands,
    assert_task_mutation_allowed,
    continuity_capture,
    continuity_show,
    transfer_task_ownership,
)
from common.task_turn import TurnError, add_turn_commands, cli as turn_cli


# =============================================================================
# Command: start / finish
# =============================================================================

def _record_start_state(
    task_json_path: Path,
    repo_root: Path,
    label: str = "",
) -> Path:
    """Enter implementation and record its branch after current authorization.

    Planning and analysis tasks keep their lifecycle status while the active
    session pointer supports workflow context. Only the start of an authorized
    Task Implementation and Test Verification Phase changes `planning` to `in_progress`.

    Tolerant on purpose — a broken task.json does not fail `start`, because the
    session pointer is the point of the command. But the read overwrites the
    file it just read, so no failure may be silent: without a message the
    absent status line looks like the task simply was not in planning.
    """
    data, reason = read_json_checked(task_json_path)
    if data is None:
        problem, hint = describe_json_read_failure(task_json_path, reason)
        print(
            colored(f"Warning: {problem}; task.json not updated.", Colors.YELLOW),
            file=sys.stderr,
        )
        print(hint, file=sys.stderr)
        return task_json_path

    applied: list[str] = []

    try:
        implementation_ready = implementation_start_ready(data, task_json_path.parent)
    except TaskWorkflowError as error:
        print(
            colored(f"Warning: Implementation start withheld; task.json not updated: {error.code}: {error}", Colors.YELLOW),
            file=sys.stderr,
        )
        return task_json_path
    if data.get("status") == "planning" and implementation_ready:
        data["status"] = "in_progress"
        applied.append(f"✓ Status: planning → in_progress{label}")

    # Only fill an empty field: an explicit `set-branch` must survive a later
    # `start` (re-starting a task after a checkout is a normal thing to do).
    base_branch_conflict: str | None = None
    if implementation_ready and data.get("status") == "in_progress" and not data.get("branch"):
        branch = current_branch_name(repo_root)
        if branch:
            data["branch"] = branch
            applied.append(f"✓ Branch recorded: {branch}{label}")
            if branch == data.get("base_branch"):
                base_branch_conflict = branch
        else:
            print(
                colored(
                    "Note: no checked-out branch (detached HEAD, or not a git "
                    "repository); task branch not recorded.",
                    Colors.YELLOW,
                ),
                file=sys.stderr,
            )

    if not applied:
        return task_json_path

    try:
        assert_task_mutation_allowed(repo_root, task_json_path.parent, data)
    except TaskWorkflowError as error:
        print(colored(f"{error.code}: task metadata update withheld: {error}", Colors.YELLOW), file=sys.stderr)
        return task_json_path

    from common.task_move import relocate_task
    relocated = relocate_task(repo_root, task_json_path.parent, data)
    task_json_path = relocated / FILE_TASK_JSON
    if not task_json_path.is_file():
        print(
            colored(
                f"Warning: Failed to write {task_json_path}; "
                "status and branch are unchanged.",
                Colors.YELLOW,
            ),
            file=sys.stderr,
        )
        return task_json_path

    for line in applied:
        print(colored(line, Colors.GREEN))

    if base_branch_conflict:
        # Recorded anyway — the value is true, it just cannot describe a PR.
        print(
            colored(
                f"Warning: '{base_branch_conflict}' is also this task's base_branch; "
                "a PR cannot target its own branch.",
                Colors.YELLOW,
            ),
            file=sys.stderr,
        )

        print(
            f"Once you branch off, run: python3 {DIR_WORKFLOW}/scripts/task.py "
            "set-branch <task> <feature-branch>",
            file=sys.stderr,
        )

    return task_json_path


def cmd_start(args: argparse.Namespace) -> int:
    """Set active task."""
    repo_root = get_repo_root()
    active = resolve_active_task(repo_root)
    rebind_session = getattr(args, "rebind_session", False)
    if active.error and not (rebind_session and active.error.get("reason") == "identity-unproven"):
        print(active.error["message"], file=sys.stderr)
        return 1
    task_input = args.dir

    if not task_input:
        print(colored("Error: task directory or name required", Colors.RED))
        return 1

    # Resolve task directory (supports task name, relative path, or absolute path)
    full_path = resolve_task_dir(task_input, repo_root)

    if full_path is None:
        # resolve_task_dir already named the exact reason on stderr. A second,
        # generic line on stdout would split one diagnosis across two streams
        # and bury the specific message.
        return 1

    if not full_path.is_dir():
        print(colored(f"Error: Task not found: {task_input}", Colors.RED))
        print("Hint: Use task name (e.g., 'my-task') or full path (e.g., '.trellis/tasks/01-31-my-task')")
        return 1

    # Convert to relative path for storage. repo_root is resolved because
    # full_path already is (resolve_task_dir only returns paths inside the
    # resolved root), so an unresolved repo_root would mismatch under a
    # symlink (e.g. /tmp on macOS) and reject a perfectly normal task.
    try:
        task_dir = full_path.relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        # resolve_task_dir already refused everything outside the repo, so
        # this is unreachable in practice. Refuse rather than fall back to
        # str(full_path) — that fallback (a lexical relative_to() paired with
        # an absolute-path fallback) is exactly the pattern that let a `..`
        # ref escape into storage before this fix.
        print(colored(f"Error: Task not found: {task_input}", Colors.RED))
        print("Hint: Use task name (e.g., 'my-task') or full path (e.g., '.trellis/tasks/01-31-my-task')")
        return 1

    task_json_path = full_path / FILE_TASK_JSON
    if not task_json_path.is_file() or task_json_path.is_symlink():
        print(f"Error: task.json not found or unsafe at {full_path}", file=sys.stderr)
        return 1
    if task_json_path.is_file():
        task_data, _ = read_json_checked(task_json_path)
        if task_data is not None and task_data.get("status") in {"completed", "cancelled"}:
            print(colored(f"TASK_PHASE_TASK_TERMINAL: task is already {task_data['status']}", Colors.RED), file=sys.stderr)
            return 1

    context_key = session_rebind_target(repo_root)[0] if rebind_session else resolve_context_key()
    if not context_key:
        # Degraded mode: no session identity available.
        # Hook didn't inject TRELLIS_CONTEXT_ID (common on Windows + Claude Code,
        # --continue resume path, fork distribution, hooks disabled, etc.). Skip
        # per-session pointer write; AI continues based on conversation context.
        print(colored(
            "ℹ Session identity not available; active-task pointer not persisted "
            "this session (degraded mode). AI continues based on conversation context.",
            Colors.YELLOW,
        ))
        print(colored(
            "Hint: run inside an AI IDE/session that exposes session identity, "
            "or set TRELLIS_CONTEXT_ID before running task.py start.",
            Colors.YELLOW,
        ))

        # Enter implementation only when the accepted phase contract authorizes it.
        if task_json_path.is_file():
            task_json_path = _record_start_state(task_json_path, repo_root, " (degraded)")
            run_task_hooks("after_start", task_json_path, repo_root)
        return 0

    if task_json_path.is_file():
        task_json_path = _record_start_state(task_json_path, repo_root)
        task_dir = task_json_path.parent.relative_to(repo_root).as_posix()
    active = set_active_task(task_dir, repo_root, rebind_session=rebind_session)
    if active:
        print(colored(f"✓ Current task set to: {task_json_path.parent.relative_to(repo_root).as_posix()}", Colors.GREEN))
        print(f"Source: {active.source}")
        print()
        print(colored("Read the current lifecycle and phase to distinguish binding from implementation start.", Colors.BLUE))

        run_task_hooks("after_start", task_json_path, repo_root)
        return 0
    else:
        print(colored("Error: Failed to set current task", Colors.RED))
        return 1


def cmd_finish(args: argparse.Namespace) -> int:
    """Clear active task."""
    repo_root = get_repo_root()
    active = clear_active_task(repo_root)
    if active.error:
        print(active.error["message"], file=sys.stderr)
        return 1
    current = active.task_path

    if not current:
        print(colored("No current task set", Colors.YELLOW))
        return 0

    remaining = resolve_active_task(repo_root)
    if remaining.context_key == active.context_key and remaining.task_path == current:
        print(colored("Error: task ownership is fenced; this session cannot clear the active task", Colors.RED))
        return 1

    # Resolve task.json path before clearing
    task_json_path = repo_root / current / FILE_TASK_JSON

    print(colored(f"✓ Cleared current task (was: {current})", Colors.GREEN))
    print(f"Source: {active.source}")

    if task_json_path.is_file():
        run_task_hooks("after_finish", task_json_path, repo_root)
    return 0


def cmd_current(args: argparse.Namespace, *, delegated: dict | None = None) -> int:
    """Show active task."""
    repo_root = Path(delegated["control_root"]) if delegated else get_repo_root()
    active = (ActiveTask(Path(delegated["control_task"]).relative_to(repo_root).as_posix(), "delegated_node")
              if delegated else resolve_active_task(repo_root))

    if getattr(args, "json", False):
        task_obj = None
        read_error = active.error
        if active.task_path:
            task_json_path = repo_root / active.task_path / FILE_TASK_JSON
            data, reason = read_json_checked(task_json_path)
            if data is None:
                # Without this, a corrupt task.json emits null for every field
                # — indistinguishable from a task whose fields really are null.
                problem, hint = describe_json_read_failure(task_json_path, reason)
                read_error = {
                    "file": str(task_json_path),
                    "reason": reason,
                    "message": f"{problem}. {hint}",
                }
                data = {}
            task_obj = {
                "dir": active.task_path,
                "id": data.get("id") or data.get("name"),
                "title": data.get("title"),
                "status": data.get("status"),
                "parent": data.get("parent"),
                "children": data.get("children", []),
                "branch": data.get("branch"),
                "base_branch": data.get("base_branch"),
            }
            meta = data.get("meta")
            phase_workflow = meta.get("task_workflow") if isinstance(meta, dict) else None
            if isinstance(phase_workflow, dict):
                current_phase_id = phase_workflow.get("current_phase_id")
                phase_map = phase_workflow.get("phases")
                phase_record = phase_map.get(current_phase_id) if isinstance(phase_map, dict) and isinstance(current_phase_id, str) else None
                task_obj["current_phase_id"] = current_phase_id
                task_obj["task_route_revision"] = phase_workflow.get("task_route_revision")
                task_obj["input_revision"] = phase_workflow.get("input_revision")
                task_obj["phase_status"] = phase_record.get("status") if isinstance(phase_record, dict) else None
        payload = {
            "current_task": task_obj,
            "source": active.source,
            "session_source": (
                f"session:{active.context_key}"
                if active.context_key
                else None
            ),
            "stale": active.stale,
        }
        # Only present when the read failed, so the healthy shape is unchanged.
        if read_error:
            payload["error"] = read_error
        print(json.dumps(payload, ensure_ascii=False))
        return 0 if active.task_path else 1

    if args.source:
        diagnostic = active.error.get("task_ref") if active.error else None
        print(f"Current task: {active.task_path or diagnostic or '(none)'}")
        print(f"Source: {f'session:{active.context_key}' if diagnostic else active.source}")
        if active.stale:
            print("State: stale")
        if active.error:
            print(active.error["message"], file=sys.stderr)
        return 0 if active.task_path or diagnostic else 1

    if active.error:
        print(active.error["message"], file=sys.stderr)
        return 1

    if active.task_path:
        print(active.task_path)
        return 0

    return 1


# =============================================================================
# Command: workflow
# =============================================================================

def cmd_workflow(args: argparse.Namespace) -> int:
    """Set or clear the workflow selection on the current session's active task."""
    repo_root = get_repo_root()

    if args.clear and args.id:
        print(colored("Error: pass either <id> or --clear, not both", Colors.RED))
        return 1
    if not args.clear and not args.id:
        print(colored("Error: workflow id required (or --clear)", Colors.RED))
        print("Usage: python3 task.py workflow <id> | --clear")
        return 1

    active = resolve_active_task(repo_root)
    if active.error:
        print(active.error["message"], file=sys.stderr)
        return 1
    if not active.task_path:
        print(colored("Error: No current task set", Colors.RED))
        print("Hint: run task.py start <dir> first")
        return 1

    task_dir = repo_root / active.task_path
    task_json_path = task_dir / FILE_TASK_JSON
    if not task_json_path.is_file():
        print(colored(f"Error: task.json not found at {task_dir}", Colors.RED))
        return 1

    data = read_json(task_json_path)
    if not data:
        print(colored(f"Error: failed to read {task_json_path}", Colors.RED))
        return 1

    try:
        assert_task_mutation_allowed(repo_root, task_dir, data)
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1

    if args.clear:
        if "workflow" not in data:
            print(colored("No workflow selection set on this task", Colors.YELLOW))
        else:
            data.pop("workflow")
            if not write_json(task_json_path, data):
                print(colored("Error: failed to update task.json", Colors.RED))
                return 1
            print(colored("✓ Workflow selection cleared", Colors.GREEN))
    else:
        workflow_id = args.id
        if not WORKFLOW_ID_RE.match(workflow_id):
            print(colored(
                f"Error: invalid workflow id '{workflow_id}' (allowed: letters, digits, '-', '_')",
                Colors.RED,
            ))
            return 1
        try:
            workflow_variant(repo_root, workflow_id)
        except (OSError, ValueError) as error:
            print(f"TASK_WORKFLOW_SOURCE_REJECTED: {error}", file=sys.stderr)
            return 1
        data["workflow"] = workflow_id
        if not write_json(task_json_path, data):
            print(colored("Error: failed to update task.json", Colors.RED))
            return 1
        print(colored(f"✓ Workflow set to: {workflow_id}", Colors.GREEN))

    # workflow_md_for_task warns on stderr itself when the selected variant
    # file is missing (it can be saved later via `trellis workflow --save`).
    try:
        effective = workflow_md_for_task(repo_root, task_dir)
    except (OSError, ValueError) as error:
        print(f"Warning: workflow selection saved, but the effective source is unavailable: {error}", file=sys.stderr)
        return 0
    try:
        effective_display = effective.relative_to(repo_root).as_posix()
    except ValueError:
        effective_display = str(effective)
    print(f"Effective workflow: {effective_display}")
    return 0


# =============================================================================
# Command: list
# =============================================================================

def _display_status(t, all_statuses: dict) -> str:
    """Return the status label to show for a task in `list` output.

    A parent task's stored status stays "planning" until someone runs
    `task.py start` on the parent directly, even while its children are
    actively being worked — a misleading label for anyone scanning the
    list (#399 item 3). Show "active" instead when at least one child is
    past planning; the stored status.json value is left untouched.
    """
    if t.status == "planning" and t.children:
        child_in_flight = any(
            all_statuses.get(c) == "in_progress" for c in t.children
        )
        if child_in_flight:
            return "active"
    return t.status


def cmd_list(args: argparse.Namespace) -> int:
    """List matching tasks with separate open/history counts."""
    repo_root = get_repo_root()
    tasks_dir = get_tasks_dir(repo_root)
    current_task = get_current_task(repo_root)
    developer = get_developer(repo_root)
    filter_mine = args.mine
    filter_status = args.status
    as_json = getattr(args, "json", False)

    # Single pass: collect all tasks via shared iterator
    all_tasks = {t.dir_name: t for t in iter_active_tasks(tasks_dir)}
    all_statuses = {name: t.status for name, t in all_tasks.items()}

    if as_json:
        if filter_mine and not developer:
            print(
                json.dumps({"error": "No developer set", "hint": DEVELOPER_HINT}),
                file=sys.stderr,
            )
            return 1

        items = []
        for dir_name in sorted(all_tasks.keys()):
            t = all_tasks[dir_name]
            if filter_mine and (t.assignee or "-") != developer:
                continue
            if filter_status and t.status != filter_status:
                continue
            items.append({
                "dir": t.directory.relative_to(repo_root).as_posix(),
                "id": t.raw.get("id") or dir_name,
                "title": t.title,
                "status": t.status,
                "display_status": _display_status(t, all_statuses),
                "priority": t.priority,
                "assignee": t.assignee or None,
                "parent": t.parent,
                "children": list(t.children),
                "package": t.package,
            })
        print(json.dumps({"tasks": items}, ensure_ascii=False))
        return 0

    if filter_mine:
        if not developer:
            print(colored("Error: No developer set. Run init_developer.py first", Colors.RED), file=sys.stderr)
            print(DEVELOPER_HINT, file=sys.stderr)
            return 1
        print(colored(f"My tasks (assignee: {developer}):", Colors.BLUE))
    else:
        print(colored("Tasks:", Colors.BLUE))
    print()

    # Display tasks hierarchically
    count = 0
    open_count = 0

    def _print_task(dir_name: str, indent: int = 0) -> None:
        nonlocal count, open_count
        t = all_tasks[dir_name]

        if ((filter_mine and (t.assignee or "-") != developer)
                or (filter_status and t.status != filter_status)):
            for child_name in t.children:
                if child_name in all_tasks:
                    _print_task(child_name, indent)
            return

        relative_path = t.directory.relative_to(repo_root).as_posix()
        marker = ""
        if relative_path == current_task:
            marker = f" {colored('<- current', Colors.GREEN)}"

        # Children progress
        progress = children_progress(t.children, all_statuses)
        status_label = _display_status(t, all_statuses)

        # Package tag
        pkg_tag = f" @{t.package}" if t.package else ""

        prefix = "  " * indent + "  - "

        if filter_mine:
            print(f"{prefix}{dir_name}/ ({status_label}){pkg_tag}{progress}{marker}")
        else:
            print(f"{prefix}{dir_name}/ ({status_label}){pkg_tag}{progress} [{colored(t.assignee or '-', Colors.CYAN)}]{marker}")
        count += 1
        if t.status in {"planning", "in_progress"}:
            open_count += 1

        # Print children indented
        for child_name in t.children:
            if child_name in all_tasks:
                _print_task(child_name, indent + 1)

    # Display only top-level tasks: those without a parent, plus orphans
    # whose recorded parent is not (or no longer) in the active set — a
    # dangling parent ref must still render flat instead of disappearing.
    for dir_name in sorted(all_tasks.keys()):
        parent = all_tasks[dir_name].parent
        if not parent or parent not in all_tasks:
            _print_task(dir_name)

    if count == 0:
        if filter_mine:
            print("  (no tasks assigned to you)")
        else:
            print("  (no matching tasks)")

    print()
    print(f"Total: {count} task(s) (open: {open_count}, history: {count - open_count})")
    return 0


# =============================================================================
# Help
# =============================================================================

def show_usage() -> None:
    """Show usage help."""
    print("""Task Management Script

Usage:
  python3 task.py create <title> --description <desc>  Create new task directory (both required, non-empty)
  python3 task.py create <title> --description <desc> --package <pkg>   Create task for a specific package
  python3 task.py create <title> --description <desc> --parent <dir>    Create task as child of parent
  python3 task.py create <title> --description <desc> --no-start        Create without making it active in this session
  python3 task.py create <title> --description <desc> --workflow <id>   Create task pinned to a workflow variant
  python3 task.py add-context <dir> <jsonl> <path> [reason]  Add entry to jsonl
  python3 task.py validate <dir>                     Validate jsonl files
  python3 task.py list-context <dir>                 List jsonl entries
  python3 task.py start <dir>                        Set current task; enter implementation only after phase authorization
  python3 task.py current [--source]                 Show current task
  python3 task.py finish                             Clear current task
  python3 task.py workflow <id>                      Select the workflow for the current task
  python3 task.py workflow --clear                   Clear selection (use default resolution)
  python3 task.py set-branch <dir> <branch>          Set git branch
  python3 task.py set-base-branch <dir> <branch>     Set PR target branch
  python3 task.py set-scope <dir> <scope>            Set scope for PR title
  python3 task.py set-meta <dir> <key> <value>       Set/overwrite a task metadata key
  python3 task.py rename <dir> <new-slug>            Rename task, identity fields and references
  python3 task.py complete <task-dir>                 Complete after Delivery Review and On-Site Closeout Phase acceptance
  python3 task.py add-subtask <parent> <child>       Link child task to parent
  python3 task.py remove-subtask <parent> <child>    Unlink child from parent
  python3 task.py list [--mine] [--status <status>] [--json]  List tasks

Monorepo options:
  --package <pkg>      Package name (validated against config.yaml packages)

Rename options:
  --dry-run            Print the change set without writing anything

List options:
  --mine, -m           Show only tasks assigned to current developer
  --status, -s <s>     Filter by status (planning, in_progress, completed, cancelled)
  --json               Output machine-readable JSON (also available on `current`)

Examples:
  python3 task.py create "Add login feature" --description "Email + password sign-in" --slug add-login
  python3 task.py create "Add login feature" --description "Email + password sign-in" --slug add-login --package cli
  python3 task.py create "Add login feature" --description "Email + password sign-in" --meta linear=ENG-123 --meta epic=auth
  python3 task.py create "Child task" --description "Session cookie handling" --slug child --parent .trellis/tasks/01-21-parent
  python3 task.py add-context <dir> implement .trellis/spec/index.md "Project guidelines"
  python3 task.py set-branch <dir> task/add-login
  python3 task.py start .trellis/tasks/01-21-add-login
  python3 task.py current --source
  python3 task.py finish
  python3 task.py rename add-login add-sso --dry-run  # Preview the change set
  python3 task.py rename add-login add-sso
  python3 task.py complete add-login
  python3 task.py add-subtask parent-task child-task  # Link existing tasks
  python3 task.py remove-subtask parent-task child-task
  python3 task.py list                               # List tasks and open/history counts
  python3 task.py list --mine                        # List my tasks only
  python3 task.py list --mine --status in_progress   # List my in-progress tasks
""")


# =============================================================================
# Main Entry
# =============================================================================

def main() -> int:
    """CLI entry point."""
    # Deprecation guard: `init-context` was removed in v0.5.0-beta.12.
    # Detect early so argparse doesn't mask the real reason with a generic
    # "invalid choice" error.
    if len(sys.argv) >= 2 and sys.argv[1] == "init-context":
        print(
            colored(
                "Error: `task.py init-context` was removed in v0.5.0-beta.12.",
                Colors.RED,
            ),
            file=sys.stderr,
        )
        print(
            "implement.jsonl / check.jsonl are optional; use `task.py add-context`",
            file=sys.stderr,
        )
        print(
            "to add explicitly selected spec/research context when needed.",
            file=sys.stderr,
        )
        print("See .trellis/workflow.md planning artifact guidance or run:", file=sys.stderr)
        print(
            "  python3 ./.trellis/scripts/get_context.py --mode phase --step 1",
            file=sys.stderr,
        )
        print(
            "Use `task.py add-context <dir> implement|check <path> <reason>` to append entries.",
            file=sys.stderr,
        )
        return 2

    parser = argparse.ArgumentParser(
        description="Task Management Script",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    subparsers = parser.add_subparsers(dest="command", help="Commands")

    # create
    p_create = subparsers.add_parser("create", help="Create new task")
    p_create.add_argument("title", help="Task title (required, non-empty)")
    p_create.add_argument("--slug", "-s", help="Task slug without the MM-DD date prefix")
    p_create.add_argument("--assignee", "-a", help="Assignee developer")
    p_create.add_argument("--priority", "-p", default="P2", help="Priority (P0-P3)")
    p_create.add_argument(
        "--description",
        "-d",
        help="Task description (required, non-empty — an empty one cannot be completed)",
    )
    p_create.add_argument("--parent", help="Parent task directory (establishes subtask link)")
    p_create.add_argument("--package", help="Package name for monorepo projects")
    p_create.add_argument(
        "--base-branch",
        help="PR target branch (overrides origin/HEAD detection and the checked-out-branch fallback)",
    )
    p_create.add_argument(
        "--meta",
        action="append",
        help="Task metadata key=value (repeatable)",
    )
    p_create.add_argument(
        "--no-start",
        action="store_true",
        help="Create the task without making it active in this session",
    )
    p_create.add_argument(
        "--workflow",
        help="Workflow variant id for this task (.trellis/workflows/<id>.md)",
    )
    p_create.add_argument(
        "--force",
        action="store_true",
        help="Overwrite task.json when the task directory already exists",
    )

    # add-context
    p_add = subparsers.add_parser("add-context", help="Add context entry")
    p_add.add_argument("dir", help="Task directory")
    p_add.add_argument("file", help="JSONL file (implement|check)")
    p_add.add_argument("path", help="File path to add")
    p_add.add_argument("reason", nargs="?", help="Reason for adding")

    # validate
    p_validate = subparsers.add_parser("validate", help="Validate context files")
    p_validate.add_argument("dir", help="Task directory")

    # list-context
    p_listctx = subparsers.add_parser("list-context", help="List context entries")
    p_listctx.add_argument("dir", help="Task directory")

    # start
    p_start = subparsers.add_parser("start", help="Set current task")
    p_start.add_argument("dir", help="Task directory")
    p_start.add_argument("--rebind-session", action="store_true",
                         help="Bind the native session to a new identity-proven pointer; preserve an ambiguous legacy record without copying its authority or turn evidence")
    # current
    p_current = subparsers.add_parser("current", help="Show current task")
    p_current.add_argument("--source", action="store_true",
                           help="Show current task source")
    p_current.add_argument("--json", action="store_true",
                           help="Output machine-readable JSON")

    # finish
    subparsers.add_parser("finish", help="Clear current task")

    # workflow
    p_workflow = subparsers.add_parser("workflow", help="Set/clear per-task workflow selection")
    p_workflow.add_argument("id", nargs="?", help="Workflow id (.trellis/workflows/<id>.md)")
    p_workflow.add_argument("--clear", action="store_true",
                            help="Remove the workflow selection (use default resolution)")

    # Business-phase task workflow state.
    p_phase = subparsers.add_parser("phase", help="Read or update task phase state")
    p_phase.add_argument(
        "phase_action",
        choices=("init", "show", "verify", "preflight", "assess", "artifact", "accept", "skip", "wait", "block", "resume", "return", "route", "authorize", "admission"),
    )
    p_phase.add_argument("task_dir", help="Task directory or task name")
    p_phase.add_argument("--step", help="Read business coverage for this progression step (assess)")
    p_phase.add_argument("--expected-route-revision", help="Current task_route_revision required for mutation")
    p_phase.add_argument("--expected-input-revision", help="Input revision from the preflight shown for acceptance")
    p_phase.add_argument("--task-kind", help="analysis | implementation | combined (init / route)")
    p_phase.add_argument("--complexity", help="simple | standard | complex (init / route)")
    p_phase.add_argument("--project-context", help="new | existing (init / route)")
    p_phase.add_argument("--phase-ids", help="Comma-separated phase route (init / route)")
    p_phase.add_argument("--route-reason", help="Reason when initialization omits one or more phases")
    p_phase.add_argument("--route-evidence-ref", action="append", help="Evidence supporting an abbreviated initial route")
    p_phase.add_argument("--target-phase", help="Earlier phase to revisit, or first affected phase for route change")
    p_phase.add_argument("--enable-coverage", action="store_true", help="Opt an existing task in by returning to requirements during phase route")
    p_phase.add_argument("--require-design-review", action="store_true", help="Require a detached design review for a new complex route")
    p_phase.add_argument("--approval-text", help="Exact current human reply to the verified text question")
    p_phase.add_argument("--includes-implementation-approval", action="store_true",
                         help="For design acceptance only: the verified text reply also explicitly approves implementation")
    p_phase.add_argument("--return-kind", choices=("contract_change", "execution_rework", "withdrawal"), default="contract_change", help="Classify a return or explicitly record user withdrawal")
    p_phase.add_argument("--artifact-ref", action="append", help="Task-relative path to a current phase artifact")
    p_phase.add_argument("--artifact-revision", help="Current artifact_revision required for acceptance")
    p_phase.add_argument("--result-ref", help="Task result artifact reference")
    p_phase.add_argument("--outcome-kind", help="Phase result kind; pending phase outcomes may accompany wait/block")
    p_phase.add_argument("--evidence-ref", action="append", help="Evidence reference (repeatable)")
    p_phase.add_argument("--reason", help="Reason for skip, block, return, route change, or cancellation")
    p_phase.add_argument("--contract-ref", help="Accepted implementation contract reference")
    p_phase.add_argument("--approval-ref", help="Explicit implementation authorization reference")
    p_phase.add_argument("--closeout-disposition", help="delivery_ready | no_go | cancelled (Delivery Review and On-Site Closeout Phase)")
    p_phase.add_argument("--child-disposition", action="append", help="Child task disposition as <task-id>=integrated|continue|independent|cancelled (repeatable at closeout)")
    p_phase.add_argument("--dependency", action="append", help="Route dependency identifier (admission)")
    p_phase.add_argument("--admission-state", choices=("ready", "missing", "stale", "incompatible", "blocked"), help="Dependency admission result")

    p_capsule = subparsers.add_parser("delegate-capsule", help="Project one Paseo controller's current delegation attempts")
    p_capsule.add_argument("--thread", required=True)
    p_capsule.add_argument("--server-id", required=True)
    p_capsule.add_argument("--view-version", type=int, choices=(1, 2), default=1)
    p_capsule.add_argument("--history-page", type=int, help="Read one version 2 history page")
    p_capsule.add_argument("--task")
    p_capsule.add_argument("--archive", help="Retired option; archive manually from the native Paseo menu")
    p_delegate = subparsers.add_parser("delegate-start", help="Start an authorized child task in a Paseo worktree")
    p_delegate.add_argument("child_task", help="Linked child task directory or name")
    p_delegate_bind = subparsers.add_parser("delegate-bind", help="Freeze a linked child contract within current parent authorization")
    p_delegate_bind.add_argument("child_task")
    p_delegate_bind.add_argument("--result-path", help="Assigned artifact under .trellis/delegated-results/")
    p_delegate_bind.add_argument("--target-repo")
    p_delegate_bind.add_argument("--integration-branch")
    p_delegate_bind.add_argument("--settings-ref")
    p_delegate_bind.add_argument("--requirements-ref")
    p_delegate_bind.add_argument("--target-mode", choices=("worktree", "directory"), default="worktree")
    p_delegate_bind.add_argument("--package-ref", default="delegation-packages.json",
                                 help="Parent-relative package attachment included in its accepted contract artifact")
    p_delegate_bind.add_argument("--package-id", help="Exact package ID when more than one package selects this child")
    p_delegate_bind.add_argument("--reuse-task", help="Explicitly reuse a normally accepted and closed same-checkout agent")
    p_delegate_reconcile = subparsers.add_parser("delegate-reconcile", help="Inspect or explicitly retire a verified delegated execution")
    p_delegate_reconcile.add_argument("child_task")
    p_delegate_reconcile.add_argument("--execute", action="store_true")
    p_delegate_reconcile.add_argument("--reason")
    p_delegate_reconcile.add_argument("--approval-ref", help="Disposition/recovery audit reference; does not grant implementation authority")
    p_delegate_reconcile.add_argument("--disposition", choices=("integrated", "retained"), default="integrated")
    p_delegate_reconcile.add_argument("--writer-evidence-ref", help="Nonempty controller-reviewed external-writer evidence in the child task")
    p_delegate_reconcile.add_argument("--acceptance-ref", help="Child-relative owner acceptance of the exact current result candidate")
    p_delegate_reconcile.add_argument("--owner-result-ref", help="Exact owner-produced source result after retained takeover")
    p_delegate_reconcile.add_argument("--recover", action="store_true", help="Adopt verified existing resources; never replay an unknown create/send")
    p_delegate_reconcile.add_argument("--workspace-id")
    p_delegate_reconcile.add_argument("--agent-id")
    p_delegate_reconcile.add_argument("--delivery-evidence-ref")
    for operation in ("inspect", "execute", "followup", "observe", "wait", "interrupt"):
        command = subparsers.add_parser(f"delegate-{operation}", help="Protocol v1 controller operation; see trellis-worktree-delegation")
        command.add_argument("child_task")
        if operation == "followup":
            command.add_argument("--instructions-ref", required=True)
        if operation == "wait":
            command.add_argument("--timeout-ms", type=int, default=3600000)
        if operation == "interrupt":
            command.add_argument("--expected-agent", required=True)
            command.add_argument("--expected-attempt", required=True)
            command.add_argument("--expected-binding", required=True)

    add_continuity_commands(subparsers)

    # cancel task lifecycle independently of phase transitions
    p_cancel = subparsers.add_parser("cancel", help="Cancel task lifecycle")
    p_cancel.add_argument("task_dir", help="Task directory or task name")
    p_cancel.add_argument("--reason", required=True, help="Why the task is cancelled")
    p_cancel.add_argument("--evidence-ref", action="append", required=True, help="Task-relative cancellation evidence")

    p_reopen = subparsers.add_parser("reopen", help="Recover a terminal task to planning without implementation authorization")
    p_reopen.add_argument("task_dir", help="Task directory or task name")
    p_reopen.add_argument("--reason", required=True, help="Why the same task must continue")
    p_reopen.add_argument("--evidence-ref", action="append", required=True, help="Recovery decision evidence")

    # set-branch
    p_branch = subparsers.add_parser("set-branch", help="Set git branch")
    p_branch.add_argument("dir", help="Task directory")
    p_branch.add_argument("branch", help="Branch name")

    # set-base-branch
    p_base = subparsers.add_parser("set-base-branch", help="Set PR target branch")
    p_base.add_argument("dir", help="Task directory")
    p_base.add_argument("base_branch", help="Base branch name (PR target)")

    # set-scope
    p_scope = subparsers.add_parser("set-scope", help="Set scope")
    p_scope.add_argument("dir", help="Task directory")
    p_scope.add_argument("scope", help="Scope name")

    # set-meta
    p_setmeta = subparsers.add_parser("set-meta", help="Set/overwrite a task metadata key")
    p_setmeta.add_argument("dir", help="Task directory")
    p_setmeta.add_argument("key", help="Metadata key")
    p_setmeta.add_argument("value", help="Metadata value")

    # rename
    p_rename = subparsers.add_parser("rename", help="Rename task and its references")
    p_rename.add_argument("name", help="Task directory or name")
    p_rename.add_argument("new_slug", help="New slug without the MM-DD date prefix")
    p_rename.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the change set without writing anything",
    )

    # list
    p_list = subparsers.add_parser("list", help="List tasks")
    p_list.add_argument("--mine", "-m", action="store_true", help="My tasks only")
    p_list.add_argument("--status", "-s", help="Filter by status")
    p_list.add_argument("--json", action="store_true", help="Output machine-readable JSON")

    # add-subtask
    p_addsub = subparsers.add_parser("add-subtask", help="Link child task to parent")
    p_addsub.add_argument("parent_dir", help="Parent task directory")
    p_addsub.add_argument("child_dir", help="Child task directory")

    # remove-subtask
    p_rmsub = subparsers.add_parser("remove-subtask", help="Unlink child task from parent")
    p_rmsub.add_argument("parent_dir", help="Parent task directory")
    p_rmsub.add_argument("child_dir", help="Child task directory")

    # complete task lifecycle
    p_complete = subparsers.add_parser("complete", help="Complete after Delivery Review and On-Site Closeout Phase acceptance")
    p_complete.add_argument("task_dir", help="Task directory or task name")

    p_migrate = subparsers.add_parser("migrate-layout", help="Preview or explicitly apply task status directory migration")
    migration_mode = p_migrate.add_mutually_exclusive_group()
    migration_mode.add_argument("--apply", action="store_true", help="Recheck and apply the migration")
    migration_mode.add_argument("--recover", action="store_true", help="Roll back an interrupted relocation")

    p_runtime = subparsers.add_parser("runtime", help="Preview retired Trellis task projections and anchors")
    p_runtime.add_argument("dir", nargs="?", help="Optional existing task scope")
    p_runtime.add_argument("--confirm", help="Exact digest from a fresh native preview")

    add_turn_commands(subparsers)
    args = parser.parse_args()

    if os.environ.get("TRELLIS_DELEGATION_CONTEXT") and args.command not in {"current", "list", "list-context", "validate"}:
        print("TASK_DELEGATE_NODE_READ_ONLY: delegated nodes cannot mutate controller tasks; use the assigned candidate files", file=sys.stderr)
        return 1
    if os.environ.get("TRELLIS_DELEGATION_CONTEXT"):
        from common.worktree_delegation import node_context
        try:
            delegated = node_context()
            if args.command == "current":
                return cmd_current(args, delegated=delegated)
        except (ValueError, OSError, KeyError, TaskWorkflowError) as error:
            print(f"TASK_DELEGATE_NODE_READ_ONLY: delegated query blocked: {error}", file=sys.stderr)
            return 1

    if not args.command:
        show_usage()
        return 1

    from common.task_move import cmd_migrate_layout, layout_lock, require_settled_layout
    from common.task_runtime import cmd_runtime

    commands = {
        "create": cmd_create,
        "add-context": cmd_add_context,
        "validate": cmd_validate,
        "list-context": cmd_list_context,
        "start": cmd_start,
        "current": cmd_current,
        "finish": cmd_finish,
        "workflow": cmd_workflow,
        "phase": cmd_phase,
        "delegate-reconcile": cmd_delegate_reconcile,
        "complete": cmd_complete_task,
        "cancel": cmd_cancel_task,
        "reopen": cmd_reopen_task,
        "set-branch": cmd_set_branch,
        "set-base-branch": cmd_set_base_branch,
        "set-scope": cmd_set_scope,
        "set-meta": cmd_set_meta,
        "rename": cmd_rename,
        "add-subtask": cmd_add_subtask,
        "remove-subtask": cmd_remove_subtask,
        "list": cmd_list,
        "migrate-layout": cmd_migrate_layout,
        "runtime": cmd_runtime,
    }

    try:
        if args.command == "delegate-capsule":
            from common.worktree_delegation_capsule import capsule
            print(json.dumps(capsule(args), ensure_ascii=False))
            return 0
        if args.command == "delegate-wait":
            from common.worktree_delegation import wait_for_node
            return wait_for_node(args)
        if args.command.startswith("delegate-"):
            from common.worktree_delegation import run, runtime_path
            child = resolve_task_dir(args.child_task, get_repo_root())
            if args.command != "delegate-reconcile" or (child and runtime_path(get_repo_root(), child.name).exists()):
                return run(args)
        with layout_lock(get_repo_root()):
            if args.command != "migrate-layout":
                require_settled_layout(get_repo_root())
            if args.command == "continuity":
                return continuity_show(args) if args.continuity_action == "show" else continuity_capture(args)
            if args.command == "transfer":
                return transfer_task_ownership(args)
            if args.command == "turn":
                turn_argv = sys.argv[2:]
                if len(turn_argv) >= 2 and turn_argv[-2] == "--invocation-ticket":
                    turn_argv = turn_argv[:-2]
                print(json.dumps(turn_cli(get_repo_root(), args, turn_argv), ensure_ascii=False))
                return 0
            if args.command in commands:
                return commands[args.command](args)
            if args.command.startswith("delegate-"):
                from common.worktree_delegation import run
                return run(args)
            show_usage()
            return 1
    except TurnError as error:
        print(str(error), file=sys.stderr)
        return 1
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1
    except (ValueError, OSError) as error:
        print(f"TASK_LAYOUT_WITHHELD: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
