"""Bounded controller projection and explicit archive of a closed, accepted attempt."""
from __future__ import annotations

from .active_task import resolve_active_task
from .paths import get_repo_root
from .task_move import layout_lock, require_settled_layout
from .task_workflow import _assert_delegated_record_closed, _load, _task_dir
from .worktree_delegation_contract import digest, fail, read, runtime_path, save
from .worktree_delegation_messages import agent_payload, candidate
from .worktree_delegation_transport import adapter


def _rows(root, parent_dir, parent, server_id):
    children = parent.get("children", [])
    if not isinstance(children, list) or len(children) > 128:
        fail("controller child inventory is unavailable")
    for name in children:
        child_dir = _task_dir(name)
        child, _ = _load(child_dir)
        path = runtime_path(root, child_dir.name)
        if not path.exists():
            continue
        record = read(path)
        binding = record.get("binding", {})
        if (binding.get("format_version") != 3
                or binding.get("binding_revision") != digest({k: v for k, v in binding.items() if k != "binding_revision"})
                or binding.get("parent_task_id") != parent["id"]
                or binding.get("child_task_id") != child["id"]
                or child.get("parent") not in {parent["id"], parent_dir.name}
                or record.get("control_project_id") != digest(str(root).encode())):
            fail("delegation record does not match the controller")
        native = record.get("daemon_identity") or {}
        if native.get("server_id") not in {None, server_id}:
            fail("delegation record belongs to a different daemon")
        yield child_dir, child, path, record


def _can_archive(record):
    outcome = record.get("owner_acceptance") or {}
    closure = (record.get("closure_evidence") or {}).get("native_closure", {})
    closed = (closure.get("observation") or {}).get("agent") or {}
    return (record.get("status") == "retired" and record.get("execution_permission") == "none"
            and outcome.get("attempt_id") == record.get("attempt_id")
            and outcome.get("binding_revision") == record["binding"]["binding_revision"]
            and bool(outcome.get("head_commit") and record.get("agent_id"))
            and closed.get("id") == record.get("agent_id")
            and closed.get("status") == "closed" and not closed.get("activeTurn")
            and not any(record.get(key) for key in (
                "reused_by", "quarantined", "intent", "closure_recheck_pending", "safety_intent"))
            and all(item.get("delivery") == "consumed" for item in record.get("inputs", []))
            and closure.get("queue", {}).get("items") == []
            and closure.get("background", {}).get("items") == []
            and closure.get("inputs_resolved") is True)


def _project(root, child_dir, child, record):
    attempt = record.get("attempt_id")
    status = record.get("status")
    inputs = record.get("inputs", [])
    latest = inputs[-1] if inputs else {}
    archiveable = _can_archive(record)
    result = None
    blocked = None
    if status == "retired":
        stage = "integrated" if archiveable or record.get("reused_by") and record.get("owner_acceptance") else "retained"
        result = record.get("result_evidence")
    elif record.get("quarantined") or record.get("cancel_requested") or record.get("safety_intent"):
        stage = "blocked"
    elif attempt and latest:
        if latest.get("delivery") != "consumed":
            stage = "pending"
        elif (blocked := candidate(record, "blocked", current_head=False)):
            stage = "blocked"
        elif (result := candidate(record, "result", current_head=False)):
            stage = "candidate"
        else:
            stage = "running" if record.get("execution_permission") == "implementation" else "preparing"
    else:
        stage = "preparing"
    review = None
    if result or blocked:
        report = result or blocked
        head = report.get("head_commit")
        counts = {key: len(value) if isinstance(value := report.get(key), list) else 0
                  for key in ("checks", "limitations", "remaining")}
        review = {"headCommit": head if isinstance(head, str) and len(head) in {40, 64}
                  and all(c in "0123456789abcdef" for c in head) else None,
                  **counts}
    return {"task": child_dir.name, "title": str(child.get("title") or child_dir.name)[:160],
            "attempt": attempt, "stage": stage, "evidence": str(child_dir.relative_to(root)),
            "review": review,
            "agentId": record.get("agent_id") if not record.get("reused_by") else None,
            "workspaceId": record.get("workspace_id"), "archiveable": archiveable and not record.get("archive_receipt"),
            "archived": bool(record.get("archive_receipt"))}


def capsule(args):
    root = get_repo_root().resolve()
    active_input = {"session_id": args.thread}
    # An explicit, server-resolved thread never borrows another window's active task.
    with layout_lock(root):
        require_settled_layout(root)
        active = resolve_active_task(root, active_input, "codex", allow_environment_context=False)
        if active.error or active.stale:
            fail("controller task identity is unavailable")
        if not active.task_path:
            if args.archive:
                fail("no active controller for this thread")
            return {"version": 1, "rows": []}
        parent_dir = _task_dir(active.task_path)
        parent, _ = _load(parent_dir)
        rows = list(_rows(root, parent_dir, parent, args.server_id))
        if not args.archive:
            return {"version": 1, "rows": [_project(root, child_dir, child, record)
                                          for child_dir, child, _, record in rows]}
        for child_dir, _, path, record in rows:
            if child_dir.name != args.task or record.get("attempt_id") != args.archive:
                continue
            if not _can_archive(record) or record.get("daemon_identity", {}).get("server_id") != args.server_id:
                fail("this attempt is no longer eligible for archive")
            _assert_delegated_record_closed(child_dir.name, record)
            if record.get("archive_receipt"):
                return {"version": 1, "archived": True}
            # Do not release the layout lock: reuse/bind uses the same lock, so it
            # cannot move this native Agent to a new attempt during archive.
            observed = adapter(record, "archive-agent", {
                **agent_payload(record), "workspace_id": record["workspace_id"],
                "labels": {"trellis.control": record["control_project_id"],
                           "trellis.child": record["binding"]["child_task_id"],
                           "trellis.attempt": record["attempt_id"]},
            }).get("agent") or {}
            if observed.get("id") != record["agent_id"] or not observed.get("archivedAt"):
                fail("archive outcome not confirmed; refresh the native Agent before retry")
            record["archive_receipt"] = {"archived_at": observed["archivedAt"]}
            save(path, record)
            return {"version": 1, "archived": True}
        fail("attempt is not current in the selected controller")
