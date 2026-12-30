"""Bounded controller projection for user-owned native session actions."""
from __future__ import annotations

import heapq
import time
from pathlib import Path

from .active_task import resolve_active_task
from .paths import get_repo_root
from .task_move import layout_lock, require_settled_layout
from .task_workflow import TaskWorkflowError, _load, _task_dir
from . import worktree_delegation_contract as contract
from .worktree_delegation_contract import digest, fail, read, resolve_record, runtime_path
from .worktree_delegation_messages import agent_payload, current_candidates
from .worktree_delegation_transport import adapter


def _rows(root, parent_dir, parent, server_id, invalid=None):
    children = parent.get("children", [])
    if not isinstance(children, list) or (invalid is None and len(children) > 128):
        fail("controller child inventory is unavailable")
    for name in children:
        try:
            child_dir = _task_dir(name)
            child, _ = _load(child_dir)
            record = resolve_record(root, child_dir, child)
            if record is None:
                continue
            binding = record.get("binding", {})
            if binding.get("format_version") != 3:
                from .task_workflow import _assert_delegated_record_closed
                try:
                    _assert_delegated_record_closed(child_dir.name, record)
                except TaskWorkflowError:
                    if invalid is None:
                        raise
                    invalid.append(name)
                continue
            if (binding.get("binding_revision") != digest({k: v for k, v in binding.items() if k != "binding_revision"})
                    or binding.get("parent_task_id") != parent["id"]
                    or binding.get("child_task_id") != child["id"]
                    or child.get("parent") not in {parent["id"], parent_dir.name}
                    or record.get("control_project_id") != digest(str(root).encode())):
                fail("delegation record does not match the controller")
            native = record.get("daemon_identity") or {}
            if native.get("server_id") not in {None, server_id}:
                continue
            yield child_dir, child, record
        except (TaskWorkflowError, OSError, AttributeError, TypeError, KeyError):
            if invalid is None:
                raise
            invalid.append(name)


def _closed_accepted_attempt(record):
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


def _accepted_owner_result(record):
    closure = record.get("closure_evidence") or {}
    result = closure.get("owner_result")
    outcome = record.get("owner_acceptance") or {}
    if (record.get("status") == "retired" and record.get("execution_permission") == "none"
            and closure.get("disposition") == "integrated" and outcome.get("origin") == "owner_takeover"
            and isinstance(result, dict) and outcome.get("attempt_id") == record.get("attempt_id")
            and outcome.get("binding_revision") == record["binding"]["binding_revision"]
            and bool(outcome.get("head_commit")) and outcome["head_commit"] == result.get("head_commit")
            and outcome.get("result_revision") == digest(result)):
        return result
    return None


def _project(root, child_dir, child, record, server_id, observe=None):
    attempt = record.get("attempt_id")
    status = record.get("status")
    inputs = record.get("inputs", [])
    latest = inputs[-1] if inputs else {}
    result = None
    blocked = None
    owner_result = _accepted_owner_result(record) if status == "retired" else None
    if status == "retired":
        stage = "integrated" if owner_result or _closed_accepted_attempt(record) or record.get("reused_by") and record.get("owner_acceptance") else "retained"
        result = owner_result or record.get("result_evidence")
    elif (record.get("quarantined") or record.get("cancel_requested") or record.get("safety_intent")
          or record.get("independent_foreign_turns") or any(item.get("foreign_input") for item in inputs)):
        stage = "blocked"
    elif attempt and latest:
        if latest.get("delivery") != "consumed":
            stage = "pending"
        else:
            reports = current_candidates(record)
            blocked, result = reports["blocked"], reports["result"]
            ready = reports["ready"]
            if blocked:
                stage = "blocked"
            elif result:
                stage = "candidate"
                try:
                    from .worktree_delegation import _validated_input_candidates
                    authority = contract.task_authority(root, child_dir)
                    contract.require_controller_ownership(root, child_dir, authority)
                    binding = record["binding"]
                    if (contract.authorization_revision(authority[2]) != binding.get("parent_authorization_revision")
                            or authority[2]["task_route_revision"] != binding["parent_route_revision"]
                            or result.get("head_commit") != contract.git(Path(record["worktree_path"]), "rev-parse", "HEAD")
                            or result.get("remaining")):
                        fail("candidate requires current authority, HEAD and resolved remaining work")
                    for directory, ref, key in (
                            (child_dir, "prd.md", "contract_sha256"),
                            (child_dir, binding["settings_ref"], "settings_sha256"),
                            (child_dir, binding["requirements_ref"], "requirements_sha256"),
                            (root, ".trellis/agents/delegated-worktree-primary-agent.md", "role_sha256"),
                            (root, ".trellis/agents/worktree-delegation-node.md", "node_method_sha256")):
                        if digest(contract.file_ref(directory, ref).read_bytes()) != binding[key]:
                            fail("candidate source inputs changed")
                    if record["requirements"].get("setup_ref") and digest(
                            contract.file_ref(child_dir, record["requirements"]["setup_ref"]).read_bytes()) != binding["setup_sha256"]:
                        fail("candidate setup input changed")
                    checked = dict(record)
                    contract.package_admission(root, child_dir, checked, runtime_path(root, child_dir.name), authority=authority)
                    if any(checked.get(key) != record.get(key) for key in
                           ("dependency_deliveries", "dependency_heads", "dependency_commits")):
                        fail("candidate dependency basis changed")
                    _validated_input_candidates(record, runtime_path(root, child_dir.name))
                except (TaskWorkflowError, OSError, TypeError, KeyError):
                    stage = "blocked"
            elif ready and ready.get("missing"):
                stage = "blocked"
            else:
                stage = "running" if record.get("execution_permission") == "implementation" else "preparing"
    else:
        stage = "preparing"
    review = None
    report = result if result is not None else blocked
    if report is not None:
        head = report.get("head_commit")
        counts = {key: len(value) if isinstance(value := report.get(key), list) else 0
                  for key in ("checks", "limitations", "remaining")}
        review = {"headCommit": head if isinstance(head, str) and len(head) in {40, 64}
                  and all(c in "0123456789abcdef" for c in head) else None,
                  **counts}
    agent_id = record.get("agent_id") if not (record.get("reused_by") or owner_result) else None
    archived = False
    if record.get("archive_receipt") and agent_id and (record.get("daemon_identity") or {}).get("server_id") == server_id:
        try:
            native = (observe or adapter)(record, "observe", agent_payload(record)).get("agent") or {}
        except TaskWorkflowError:
            native = {}
        if native.get("id") == agent_id and native.get("workspaceId") == record.get("workspace_id"):
            archived = bool(native.get("archivedAt"))
        else:
            agent_id = None
    return {"task": child_dir.name, "title": str(child.get("title") or child_dir.name)[:160],
            "attempt": attempt, "stage": stage, "evidence": str(child_dir.relative_to(root)),
            "review": review,
            "agentId": agent_id, "workspaceId": record.get("workspace_id"),
            "archiveable": False, "archived": archived}


def capsule(args):
    pending, observations = [], []

    def collect(record, _operation, _payload):
        pending.append(record)
        return {}

    def reuse_observation(record, _operation, _payload):
        return next((value for original, value in observations if record == original), {})

    first = _capsule_snapshot(args, collect)
    if not pending:
        return first
    for record in pending:
        try:
            value = adapter(record, "observe", agent_payload(record))
        except TaskWorkflowError:
            value = {}
        observations.append((record, value))
    return _capsule_snapshot(args, reuse_observation)


def _capsule_snapshot(args, observe):
    root = get_repo_root().resolve()
    active_input = {"session_id": args.thread}
    version = getattr(args, "view_version", 1)
    history_page = getattr(args, "history_page", None)
    if history_page is not None and (version != 2 or type(history_page) is not int or not 1 <= history_page <= 10000):
        fail("history page requires activity version 2 and a page from 1 to 10000")
    def projected(controller, rows, coverage, more=False, *, active_coverage="complete",
                  history_coverage="complete", current_more=False, history_more=False):
        return {"version": 2, "owner": args.thread, "serverId": args.server_id,
                "controller": controller, "observedAt": time.time_ns() // 1_000_000,
                "coverage": coverage, "rows": rows, "more": more,
                "activeCoverage": active_coverage, "historyCoverage": history_coverage,
                "currentMore": current_more, "historyMore": history_more,
                **({"historyPage": history_page} if history_page is not None else {})}

    # An explicit, server-resolved thread never borrows another window's active task.
    with layout_lock(root):
        require_settled_layout(root)
        active = resolve_active_task(root, active_input, "codex", allow_environment_context=False)
        if active.error or active.stale:
            fail("controller task identity is unavailable")
        if not active.task_path:
            if args.archive:
                fail("no active controller for this thread")
            return projected(None, [], "complete") if version == 2 else {"version": 1, "rows": []}
        parent_dir = _task_dir(active.task_path)
        parent, _ = _load(parent_dir)
        if args.archive:
            # The native public archive operation cannot atomically check for a newer turn.
            fail("Use the native Paseo menu to archive the session; no archive was sent")
        if version == 1:
            return {"version": 1, "rows": [_project(root, child_dir, child, record, args.server_id, observe)
                                          for child_dir, child, record in _rows(root, parent_dir, parent, args.server_id)]}
        rows, current, coverage = [], [], "complete"
        invalid = []
        def keyed(child, record, row):
            native = record.get("daemon_identity") or {}
            binding = record["binding"]
            package = binding.get("package_id")
            if package is not None and (not isinstance(package, str) or not package):
                fail("delegation package identity is invalid")
            return {**row, "childId": child["id"], "control": record["control_project_id"],
                    "binding": binding["binding_revision"], "serverId": native.get("server_id"),
                    "reconciling": bool(record.get("pending_retirement") or record.get("closure_recheck_pending")
                                        or record.get("safety_intent") or record.get("intent")),
                    **({"packageId": package} if package is not None else {})}
        try:
            current = sorted(_rows(root, parent_dir, parent, args.server_id, invalid),
                             key=lambda entry: entry[2].get("status") == "retired")
            for child_dir, child, record in current:
                try:
                    row = _project(root, child_dir, child, record, args.server_id, observe)
                    if row["stage"] == "running":
                        latest = record["inputs"][-1]
                        turn = latest.get("turn_id")
                        if (latest.get("stage") in {"execute", "followup"} and latest.get("foreign_input") is False
                                and isinstance(turn, str) and 0 < len(turn) <= 512):
                            row["executionTurnId"] = turn
                    rows.append(keyed(child, record, row))
                except (TaskWorkflowError, OSError, AttributeError, TypeError, KeyError):
                    coverage = "partial"
        except (TaskWorkflowError, OSError):
            coverage = "partial"
        if invalid:
            coverage = "partial"
        terminal = lambda row: row["stage"] in {"integrated", "retained"} and not row["reconciling"]
        active_rows = [row for row in rows if not terminal(row)]
        history_coverage = coverage
        def history_rows():
            nonlocal history_coverage
            seen = set()
            remaining = 8 * 1024 * 1024
            def unique(row):
                key = (row["childId"], row["binding"], row["attempt"])
                if key in seen:
                    return False
                seen.add(key)
                return True
            for row in rows:
                if terminal(row) and unique(row):
                    yield row
            for child_dir, child, record in current:
                path = runtime_path(root, child_dir.name)
                try:
                    entries = path.parent.glob("retired-*.json")
                    for historical in entries:
                        try:
                            size = historical.lstat().st_size
                            if size > remaining:
                                history_coverage = "partial"
                                return
                            remaining -= size
                            previous = read(historical)
                            binding = previous.get("binding") or {}
                            if (binding.get("format_version") != 3 or previous.get("status") != "retired"
                                    or not previous.get("attempt_id")):
                                continue
                            if (binding.get("child_task_id") != child["id"] or binding.get("parent_task_id") != parent["id"]
                                    or previous.get("control_project_id") != record["control_project_id"]
                                    or binding.get("binding_revision") != digest({k: v for k, v in binding.items() if k != "binding_revision"})):
                                fail("retired attempt does not match the controller")
                            native = previous.get("daemon_identity") or {}
                            if native.get("server_id") not in {None, args.server_id}:
                                continue
                            row = _project(root, child_dir, child, {**previous, "agent_id": None}, args.server_id)
                            if _closed_accepted_attempt(previous):
                                row["stage"] = "integrated"
                            row = keyed(child, previous, row)
                            row["reconciling"] = False
                            if unique(row):
                                yield row
                        except (TaskWorkflowError, OSError, AttributeError, TypeError, KeyError):
                            history_coverage = "partial"
                except OSError:
                    history_coverage = "partial"
        offset = ((history_page or 1) - 1) * 128
        past = heapq.nsmallest(offset + 129, history_rows(), key=lambda row: (
            row["childId"], row.get("packageId", ""), row["binding"], row["attempt"] or ""))
        current_more = len(active_rows) > 128
        active_coverage = "partial" if current_more else coverage
        if history_page is not None:
            visible = past[offset:offset + 128]
            history_more = len(past) > offset + 128
            return projected(parent["id"], visible, history_coverage, history_more,
                             active_coverage=active_coverage, history_coverage=history_coverage,
                             current_more=current_more, history_more=history_more)
        visible = active_rows[:128]
        available = 128 - len(visible)
        history_more = len(past) > available
        visible.extend(past[:available])
        return projected(parent["id"], visible, "partial" if "partial" in (active_coverage, history_coverage) else "complete",
                         current_more or history_more, active_coverage=active_coverage,
                         history_coverage=history_coverage, current_more=current_more, history_more=history_more)
