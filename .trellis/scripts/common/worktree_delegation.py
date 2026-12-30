"""Versioned controller-only worktree delegation; Paseo owns native resources."""
from __future__ import annotations

import contextlib
import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import uuid

from .paths import get_repo_root

from . import worktree_delegation_contract as contract
from .worktree_delegation_contract import (
    assert_worktree as assert_worktree,
    attach_package as attach_package,
    checkout_claim as checkout_claim,
    clean_result as clean_result,
    current as current,
    digest as digest,
    fail as fail,
    file_ref as file_ref,
    freeze as freeze,
    git as git,
    git_paths as git_paths,
    identity as identity,
    package_admission as package_admission,
    read as read,
    resolve_record as resolve_record,
    reuse_source as reuse_source,
    runtime_path as runtime_path,
    save as save,
    source_clean as source_clean,
    task_inputs as task_inputs,
    MAX_BYTES as MAX_BYTES,
    SAFE_ID as SAFE_ID,
)


from .worktree_delegation_transport import adapter as adapter, inspection_pages as inspection_pages
from .worktree_delegation_messages import (
    agent_payload as agent_payload,
    business_target,
    candidate as candidate,
    candidate_input as candidate_input,
    current_candidates,
    input_candidates as read_input_candidates,
    close_native as close_native,
    closure_inputs_resolved,
    native_lifecycle as native_lifecycle,
    node_input,
    owner_takeover as owner_takeover,
    projection as projection,
    prove_workspace_setup_closed,
    refresh_delivery as refresh_delivery,
    reuse_timeline_boundary,
    send_input as send_input,
    workspace_absence,
)


@contextlib.contextmanager
def controller_transaction(root: Path):
    """Release only the layout lock around RPC; durable intents remain authoritative."""
    from .task_move import layout_lock, require_settled_layout
    lock = layout_lock(root)
    lock.__enter__()

    def owners(child_dir, *, safety):
        from .task_continuity import _load_owner, _ownership_path
        _, _, _, parent_dir = contract.task_inputs(child_dir, require_authorization=not safety)
        return [_load_owner(_ownership_path(root, directory.relative_to(root).as_posix()))
                for directory in (parent_dir, child_dir)]

    def rpc(record, operation, payload, *, native_record=None) -> dict:
        nonlocal lock
        path = runtime_path(root, record["control_task_name"])
        safety = operation in {"inspect", "observe", "interrupt", "queue", "withdraw", "timeline",
                               "background", "stop-background", "archive-agent", "close-agent", "wait", "writer-queue"}
        from .task_workflow import TaskWorkflowError, _task_dir
        child_dir = _task_dir(record["control_task_name"])
        latest, _ = current(root, child_dir, require_authorization=not safety)
        identity_keys = ("binding", "attempt_id", "workspace_id", "agent_id", "worktree_path")
        if any(latest.get(key) != record.get(key) for key in identity_keys):
            fail("controller mapping changed before RPC; do not overwrite it")
        if not safety and latest.get("status") == "retired":
            fail("retired package cannot allocate resources or send inputs")
        if latest.get("cancel_requested"):
            record["cancel_requested"] = True
        if not safety and record.get("cancel_requested"):
            fail("cancellation is pending; no additional business inputs may be sent")
        protected = (*identity_keys, "status", "intent", "send_pending", "safety_intent", "pending_retirement",
                     "execution_permission", "cancel_requested", "quarantined", "daemon_identity",
                     "inputs", "withdrawals", "native_closure", "queue_evidence", "timeline_epoch",
                     "independent_foreign_turns", "unresolved_foreign_inputs",
                     "agent_creation_key", "workspace_creation_key", "reuse_not_submitted",
                     "reuse_source", "reuse_session_id", "reuse_timeline_boundary", "launch_tools", "timeline_endpoint",
                     "checkout_claim_observation", "delivery_observation")
        expected = copy.deepcopy({key: record.get(key) for key in protected})
        original_owners = owners(child_dir, safety=safety)
        save(path, record)
        lock.__exit__(None, None, None)
        lock = None
        try:
            observed = adapter(native_record if native_record is not None else record, operation, payload)
        except TaskWorkflowError as error:
            observed = None
            rpc_error = error
        else:
            rpc_error = None
        finally:
            lock = layout_lock(root)
            lock.__enter__()
            require_settled_layout(root)
        evidence = observed
        if operation == "timeline" and observed is not None:
            pages = observed.get("pages", [observed])
            epoch = pages[0].get("epoch") if isinstance(pages, list) and pages and isinstance(pages[0], dict) else None
            evidence = {"pages": len(pages) if isinstance(pages, list) else None,
                        "epoch": epoch if isinstance(epoch, str) and len(epoch) <= 128 else None}
        latest = read(path)
        authority_error = None
        try:
            current(root, _task_dir(record["control_task_name"]), require_authorization=not safety)
            owner_changed = owners(_task_dir(record["control_task_name"]), safety=safety) != original_owners
        except TaskWorkflowError as error:
            authority_error = error.code
            owner_changed = True
        if (owner_changed or any(latest.get(key) != value for key, value in expected.items())
                or latest.get("status") == "retired" and record.get("status") != "retired"):
            receipt = {"operation": operation, "attempt_id": expected["attempt_id"],
                       "binding_revision": expected["binding"]["binding_revision"],
                       "intent": expected["intent"],
                       "request": {key: payload[key] for key in (
                           "agent_id", "workspace_id", "client_message_id", "previous_attempt_id", "creation_key") if key in payload},
                       "observation": evidence}
            if authority_error:
                receipt["authority_error"] = authority_error
            receipts = latest.setdefault("late_receipts", [])
            if receipt not in receipts:
                receipts.append(receipt)
            save(path, latest)
            fail("controller authority or operation changed during RPC; late receipt preserved without granting writes")
        for key, value in latest.items():
            if record.get(key) != value:
                record[key] = value
        if rpc_error is not None:
            raise rpc_error
        assert observed is not None  # The adapter validates an observation object or raises.
        record["last_rpc_receipt"] = {"operation": operation, "observation": evidence}
        save(path, record)
        return observed

    try:
        require_settled_layout(root)
        yield rpc
    finally:
        if lock is not None:
            lock.__exit__(None, None, None)


def _clear_absent_agent(root: Path, record: dict, path: Path) -> None:
    expected = {"agent_id": record.get("agent_id"), "attempt_id": record["attempt_id"],
                "binding_revision": record["binding"]["binding_revision"]}
    agent_id = expected["agent_id"]
    failed = contract.creation_failure(record, {"creation_failure": record["agent_creation_failure"]}, "agent") \
        if record.get("agent_creation_failure") else None
    if ((record.get("agent_not_submitted") != expected and failed is None) or record.get("inputs")
            or not isinstance(agent_id, str) or not SAFE_ID.fullmatch(agent_id)):
        fail("no exact absent Agent proof; preserve the creation identity")
    locator = root / ".trellis/.runtime/delegation-agents" / agent_id / "context.json"
    if locator.resolve() != locator.absolute():
        fail("redirected absent Agent locator; preserve its proof")
    if locator.exists():
        if read(locator) != {"version": 1, "kind": "delegation_agent_locator", "agent_id": agent_id,
                             "context_ref": str(path.with_name("context.json"))}:
            fail("absent Agent locator belongs to another mapping")
        locator.unlink()
    record.update(agent_id=None, intent=None, status="workspace_created")
    for field in ("agent_not_submitted", "agent_creation_failure", "agent_creation_key"):
        record.pop(field, None)
    save(path, record)


def prepare_agent(root: Path, child_dir: Path, record: dict, path: Path, *, rpc=None):
    from .task_workflow import TaskWorkflowError
    rpc = rpc or adapter
    modern = record["binding"].get("format_version") == 3
    codegraph = "codegraph" in record["requirements"].get("required_tools", [])
    tool = shutil.which("codegraph") if codegraph else None
    if codegraph and not tool:
        fail("required CodeGraph executable is unavailable to the controller")
    tool_payload = {"codegraph_command": str(Path(tool).resolve(strict=True))} if tool else {}
    record["launch_tools"] = tool_payload
    if modern and not record.get("agent_id"):
        record["agent_id"] = str(uuid.uuid4())
    if modern:
        record["agent_creation_key"] = f"trellis-delegation:{record['attempt_id']}:agent:{record['agent_id']}"
    context = projection(root, child_dir, record, path)
    role = Path(read(path.with_name("context.json"))["role_ref"]).read_text(encoding="utf8")
    if role.startswith("---\n"):
        role = role.split("\n---\n", 1)[1].lstrip("\n")
    record["intent"] = "prepare-agent"
    save(path, record)
    creation = {"agent_id": record["agent_id"], "creation_key": record["agent_creation_key"]} if modern else {"prompt": f"prepare：读取 {context}，只准备并提交 ready.json；当前 agent_id 映射由主控落盘，身份不完整时只报告阻断。"}
    try:
        observed = rpc(record, "prepare-agent", {"workspace_id": record["workspace_id"], "cwd": record["worktree_path"], "model": record["settings"]["model"], "effort": record["settings"]["effort"], "role": role, "context": str(context), **creation, "codegraph": codegraph, **tool_payload, "labels": {"trellis.control": record["control_project_id"], "trellis.child": record["binding"]["child_task_id"], "trellis.attempt": record["attempt_id"]}})
    except TaskWorkflowError as error:
        if error.code == "TASK_DELEGATE_AGENT_NOT_SUBMITTED":
            if modern:
                record["agent_not_submitted"] = {"agent_id": record["agent_id"], "attempt_id": record["attempt_id"],
                                                 "binding_revision": record["binding"]["binding_revision"]}
                save(path, record)
                _clear_absent_agent(root, record, path)
            else:
                record.update(agent_id=None, intent=None)
                save(path, record)
        raise
    failure = contract.creation_failure(record, observed, "agent") if modern else None
    if failure is not None:
        record["agent_creation_failure"] = failure
        save(path, record)
        _clear_absent_agent(root, record, path)
        fail("native Agent creation failed without a registered Agent; workspace retained; inspect before explicitly starting again")
    agent = observed.get("agent")
    if not agent or not agent.get("id") or agent.get("workspaceId") != record["workspace_id"]:
        fail("agent creation outcome unknown; preserve intent")
    if modern and agent["id"] != record["agent_id"]:
        fail("created agent does not match its preallocated identity")
    record.update({"agent_id": agent["id"], "status": "running", "intent": None})
    save(path, record)
    projection(root, child_dir, record, path)
    if modern:
        if record.get("cancel_requested"):
            close_native(record, path, cancel=True, rpc=rpc)
        else:
            send_input(root, child_dir, record, path, "prepare", rpc=rpc)


def _reuse_transfer_source(record: dict, path: Path) -> tuple[dict, Path, dict]:
    reference = record["reuse_source"]
    source_path = Path(reference["record_ref"])
    source = read(source_path)
    transferred = {"record_ref": str(path), "attempt_id": record["attempt_id"],
                   "binding_revision": record["binding"]["binding_revision"]}
    if (source.get("status") != "retired" or source.get("attempt_id") != reference["attempt_id"]
            or (source.get("binding") or {}).get("binding_revision") != reference["binding_revision"]
            or source.get("control_project_id") != record["control_project_id"]
            or digest({key: value for key, value in source.items() if key != "reused_by"}) != reference.get("source_revision")
            or source.get("owner_acceptance", {}).get("native_session_id") != record.get("reuse_session_id")
            or source.get("owner_acceptance", {}).get("timeline_endpoint") != record.get("reuse_timeline_boundary")
            or source.get("agent_id") != record["agent_id"] or source.get("workspace_id") != record["workspace_id"]
            or source.get("reused_by") not in (None, transferred)):
        fail("prior reuse source no longer matches the directly observed native transfer")
    return source, source_path, transferred


def _complete_reuse(root: Path, child_dir: Path, record: dict, path: Path) -> None:
    source, source_path, transferred = _reuse_transfer_source(record, path)
    assert_worktree(record)
    if git(Path(record["worktree_path"]), "rev-parse", "HEAD") != record["binding"]["base_commit"]:
        fail("reused checkout changed during native transfer; preserve its submitted intent")
    source_clean(record, path)
    projection(root, child_dir, record, path)
    if source.get("reused_by") != transferred:
        save(source_path, {**source, "reused_by": transferred})


def _require_reuse_binding(record: dict, agent: dict) -> None:
    target = business_target(record)
    if (agent.get("id") != record["agent_id"] or agent.get("workspaceId") != target["workspace_id"]
            or not isinstance(agent.get("cwd"), str)
            or Path(agent["cwd"]).resolve() != Path(record["worktree_path"])
            or agent.get("native_session_id") != record.get("reuse_session_id")
            or not record.get("reuse_session_id")
            or agent.get("activeTurn") or agent.get("archivedAt") or agent.get("internal") is True
            or agent.get("provider") != record["settings"]["provider"]
            or agent.get("model") != record["settings"]["model"]
            or agent.get("currentModeId") != record["settings"]["mode"]
            or (agent.get("effectiveThinkingOptionId") or agent.get("thinkingOptionId")) != record["settings"]["effort"]
            or any((agent.get("labels") or {}).get(key) != value for key, value in target["labels"].items())):
        fail("native reuse outcome is unknown; preserve the new binding and intent")


def recover(root: Path, child_dir: Path, record: dict, path: Path, args, *, rpc=None):
    rpc = rpc or adapter
    modern = record["binding"].get("format_version") == 3
    workspace_only = (modern and record.get("workspace_id") and not record.get("agent_id")
                      and record.get("status") == "workspace_created" and not record.get("intent"))
    if workspace_only and args.agent_id:
        fail("known workspace-only recovery cannot adopt an unallocated Agent")
    if record.get("workspace_not_submitted") is True:
        fail("workspace creation was not submitted; retain the attempt before any new binding")
    if not record.get("attempt_id") or (not record.get("intent") and not modern):
        fail("recovery requires an unresolved attempt intent")
    workspace_id = args.workspace_id or record.get("workspace_id") or record.get("workspace_creation_id")
    if not workspace_id:
        fail("explicit native workspace-id required; inspect native resources first")
    agent_id = args.agent_id or record.get("agent_id")
    payload = {"target": record["binding"]["target_locator"], "workspace_id": workspace_id}
    if agent_id:
        observed = rpc(record, "inspect", {**payload, "agent_id": agent_id})
    else:
        observed = None
        found = []
        for page in inspection_pages(record, payload, rpc=rpc):
            if observed is None:
                observed = {key: value for key, value in page.items() if key not in {"agents", "page_info"}}
            found.extend(a for a in page["agents"] if a and a.get("labels", {}).get("trellis.attempt") == record["attempt_id"])
        if observed is None:
            fail("native inspection returned no complete page")
        observed["agents"] = found
    spaces = observed.get("workspaces", [])
    if len(spaces) != 1 or spaces[0].get("id") != workspace_id or not spaces[0].get("workspaceDirectory"):
        fail("native workspace identity is unverified")
    tree = contract.workspace_checkout(record, spaces[0]) if modern else Path(spaces[0]["workspaceDirectory"]).resolve()
    adopted = copy.deepcopy(record)
    adopted.update(workspace_id=workspace_id, worktree_path=str(tree),
                   native_workspace_directory=spaces[0]["workspaceDirectory"])
    if not modern:
        assert_worktree(adopted)
    if record.get("workspace_id") and (record["workspace_id"] != workspace_id or record.get("worktree_path") != adopted["worktree_path"]):
        fail("recovery cannot switch existing workspace mappings")
    if modern and record.get("intent") == "prepare-workspace":
        if git(tree, "rev-parse", "HEAD") != record["binding"]["base_commit"]:
            fail("recovered workspace must retain the exact approved starting HEAD")
        source_clean(adopted, path)
    if modern and record.get("intent") == "prepare-agent" and not observed.get("agents"):
        fail("unknown agent creation; a missing native Agent does not prove rejection. Preserve the exact identity and intent")
    if agent_id:
        agents = [a for a in observed.get("agents", []) if a and a.get("id") == agent_id]
        if len(agents) != 1:
            fail("exact native agent-id not found; no fuzzy or prefix adoption")
        agent = agents[0]
        labels = {"trellis.attempt": record["attempt_id"], "trellis.control": record["control_project_id"]}
        if modern:
            labels["trellis.child"] = record["binding"]["child_task_id"]
        if (agent.get("workspaceId") != workspace_id or not isinstance(agent.get("cwd"), str)
                or Path(agent["cwd"]).resolve() != Path(adopted["worktree_path"])
                or any((agent.get("labels") or {}).get(key) != value for key, value in labels.items())):
            fail("native agent labels/workspace/cwd do not match the pending attempt")
        if record.get("agent_id") and record["agent_id"] != agent_id:
            fail("recovery cannot replace an existing agent")
        adopted.update({"agent_id": agent_id, "status": "running", "native_agent_cwd": agent["cwd"]})
        if record.get("intent") == "reuse-agent":
            if record.get("reuse_session_id") and record.get("reuse_source", {}).get("source_revision"):
                _require_reuse_binding(adopted, agent)
                _reuse_transfer_source(adopted, path)
                reuse_timeline_boundary({**adopted, "owner_acceptance": {
                    "timeline_endpoint": adopted.get("reuse_timeline_boundary")}}, rpc=rpc)
            else:
                adopted.update(execution_permission="none", quarantined=True)
    elif not modern and record["intent"] == "prepare-agent" and args.delivery_evidence_ref:
        if any(a and a.get("labels", {}).get("trellis.attempt") == record["attempt_id"] for a in observed.get("agents", [])):
            fail("native attempt agent exists; map its exact ID instead of asserting absence")
        file_ref(child_dir, args.delivery_evidence_ref)
        adopted["status"] = "workspace_created"
    elif record["intent"] != "prepare-workspace" and not workspace_only:
        fail("unknown agent creation must be mapped before any new agent is created")
    else:
        adopted["status"] = "workspace_created"
    evidence = {"observation": observed, "intent": record.get("intent")}
    if modern:
        assert_worktree(adopted)
        if record.get("status") == "retired":
            adopted.update({"status": "retired", "execution_permission": "none"})
        if not agent_id:
            if record.get("intent") != "prepare-workspace" and not workspace_only:
                fail("recovery requires the exact preallocated native Agent identity")
        if workspace_only:
            if git(tree, "rev-parse", "HEAD") != record["binding"]["base_commit"]:
                fail("workspace-only recovery requires its exact approved starting HEAD")
            source_clean(adopted, path)
            checkout_claim(adopted, path, check=True)
            evidence["workspace_only_scan"] = workspace_absence(
                {**adopted, "daemon_identity": observed.get("identity")},
                rpc=lambda _probe, operation, payload: rpc(record, operation, payload))
        if not args.execute:
            return {"status": "observed", "readiness": {"mapping": "verified", "delivery": "not_checked"},
                    "recovery": evidence, "adopted": adopted}
        if not args.reason or not args.approval_ref:
            fail("explicit recovery reason and existing approval reference required")
        if record.get("daemon_identity") != observed.get("identity"):
            adopted.setdefault("instance_history", []).append(record.get("daemon_identity"))
            adopted["daemon_identity"] = observed["identity"]
        if not agent_id:
            checkout_claim(adopted, path)
        save(path, adopted)
        if record.get("intent") == "send_pending":
            refresh_delivery(adopted, path, rpc=rpc)
            message_id = record["send_pending"]["client_message_id"]
            item = next(item for item in adopted.get("inputs", []) if item["id"] == message_id)
            if item.get("delivery") not in {"queued", "consumed", "withdrawn"}:
                fail("unknown send remains unproven; do not replay or erase the intent")
        elif record.get("intent") not in {None, "prepare-agent", "prepare-workspace", "reuse-agent"}:
            fail("native stopping intent requires queue/background closure, not delivery assertions")
        if record.get("intent") == "reuse-agent" and not adopted.get("quarantined"):
            _complete_reuse(root, child_dir, adopted, path)
        receipt = {**evidence, "reason": args.reason, "approval_ref": args.approval_ref}
        receipts = adopted.setdefault("recovery_receipts", [])
        if receipt not in receipts:
            receipts.append(receipt)
        adopted["intent"] = None
        adopted.pop("send_pending", None)
        save(path, adopted)
        projection(root, child_dir, adopted, path)
        return adopted
    if record["intent"] in {"send_pending", "interrupt_pending", "prepare-agent"} and (not agent_id or record["intent"] != "prepare-agent"):
        if not args.delivery_evidence_ref:
            fail("controller-owned native delivery/interrupt evidence required; idle alone cannot resolve unknown delivery")
        evidence["delivery_evidence"] = file_ref(child_dir, args.delivery_evidence_ref).read_text(encoding="utf8")
    if not args.execute:
        return {"status": "ready", "recovery": evidence, "adopted": adopted}
    if not args.reason or not args.approval_ref:
        fail("explicit recovery reason and existing approval reference required")
    adopted.setdefault("recovery_receipts", []).append({**evidence, "reason": args.reason, "approval_ref": args.approval_ref})
    adopted["intent"] = None
    save(path, adopted)
    projection(root, child_dir, adopted, path)
    return adopted


def wait_for_node(args):
    from .task_workflow import _task_dir, _task_lock
    from .task_move import layout_lock, require_settled_layout
    root = get_repo_root().resolve()
    with controller_transaction(root) as rpc:
        child_dir = _task_dir(args.child_task)
        record_path = runtime_path(root, child_dir.name)
        if record_path.exists() and read(record_path)["binding"].get("format_version") == 3:
            record, path = current(root, child_dir, require_authorization=False)
            record["control_task_name"] = child_dir.name
            if not record.get("agent_id") or record["status"] == "retired":
                fail("wait requires a current mapped agent")
            observed = rpc(record, "wait", {**agent_payload(record), "timeout_ms": args.timeout_ms})
            refresh_delivery(record, path, rpc=rpc)
            ready = candidate(record, "ready", current_head=False)
            if (ready and ready.get("missing") == [] and not record.get("intent")
                    and not record.get("cancel_requested")
                    and not record.get("pending_retirement")
                    and not any(item["stage"] != "prepare" for item in record.get("inputs", []))):
                send_input(root, child_dir, record, path, "execute", rpc=rpc)
            reports = current_candidates(record)
            print(json.dumps({"record": record, "observations": observed, "candidates": reports}, ensure_ascii=False))
            return 0
    with layout_lock(root):
        require_settled_layout(root)
        child_dir = _task_dir(args.child_task)
        with _task_lock(child_dir):
            contract.task_inputs(child_dir)
            record, _ = current(root, child_dir)
            if not record.get("agent_id") or record["status"] == "retired":
                fail("wait requires a current mapped agent")
    # Long native waits must leave the controller free to inspect or interrupt.
    observations = adapter(record, "wait", {**agent_payload(record), "timeout_ms": args.timeout_ms})
    with layout_lock(root):
        require_settled_layout(root)
        child_dir = _task_dir(args.child_task)
        with _task_lock(child_dir):
            contract.task_inputs(child_dir)
            latest, _ = current(root, child_dir)
            if any(latest.get(k) != record.get(k) for k in ["binding", "attempt_id", "agent_id", "workspace_id", "worktree_path"]) or latest["status"] == "retired":
                fail("wait target changed; inspect current binding instead of using stale observations")
            reports = current_candidates(latest)
            print(json.dumps({"record": latest, "observations": observations, "candidates": reports}, ensure_ascii=False))
    return 0


def run(args):
    from .task_workflow import TaskWorkflowError, _task_dir
    root = get_repo_root().resolve()
    with controller_transaction(root) as rpc:
        child_dir = _task_dir(args.child_task)
        path = runtime_path(root, child_dir.name)
        operation = args.command.removeprefix("delegate-")
        if operation == "inspect":
            from .task_workflow import _load

            child, _ = _load(child_dir)
            if child.get("status") in {"completed", "cancelled"} and not path.exists():
                record = resolve_record(root, child_dir, child)
                print(json.dumps({"record": record, "historical": True,
                                  "observations": {}, "candidates": {}}, ensure_ascii=False))
                return 0
        if operation == "bind":
            if getattr(args, "result_path", None):
                fail("legacy --result-path cannot start protocol v1; reconcile old attempts first")
            child, _, _, _ = contract.task_inputs(child_dir)
            previous = resolve_record(root, child_dir, child)
            if previous and previous.get("status") != "retired":
                fail("an existing attempt is not retired; inspect/reconcile instead of rebinding")
            if not args.target_repo or not args.integration_branch or not args.settings_ref or not args.requirements_ref:
                fail("explicit --target-repo, --integration-branch, --settings-ref and --requirements-ref required")
            record = freeze(root, child_dir, Path(args.target_repo).resolve(), child.get("branch"), args.integration_branch, args.settings_ref, args.requirements_ref,
                            target_mode=getattr(args, "target_mode", "worktree"))
            attach_package(child_dir, record, args.package_ref, getattr(args, "package_id", None))
            if getattr(args, "reuse_task", None):
                source, source_path = reuse_source(root, args.reuse_task, record)
                if source_path == path:
                    source_path = path.with_name(f"retired-{source['attempt_id']}.json")
                record["reuse_source"] = {"task": args.reuse_task, "record_ref": str(source_path),
                                          "attempt_id": source["attempt_id"],
                                          "binding_revision": source["binding"]["binding_revision"],
                                          "source_revision": digest({key: value for key, value in source.items() if key != "reused_by"})}
            record.update({"status": "bound", "control_project_id": digest(str(root).encode()), "execution_permission": "preparation"})
            if previous:
                previous_id = previous.get("attempt_id") or previous["binding"]["binding_revision"]
                save(path.with_name(f"retired-{previous_id}.json"), previous)
            record["control_task_name"] = child_dir.name
            save(path, record)
        else:
            safety_control = operation in {"inspect", "observe", "interrupt"} or (operation == "reconcile" and (args.recover or args.disposition == "retained"))
            _, _, state, _ = contract.task_inputs(child_dir, require_authorization=not safety_control)
            if operation == "start":
                admission = state.get("route_dependency_admission") or {}
                if admission.get("admission_state") != "ready":
                    raise TaskWorkflowError("TASK_DELEGATE_ADMISSION_REQUIRED", "current route dependency admission is not ready")
            record, path = current(root, child_dir, require_authorization=not safety_control)
            record["control_task_name"] = child_dir.name
            if (record.get("agent_not_submitted") or record.get("agent_creation_failure")) and (
                    operation == "start" or operation == "reconcile" and not args.recover and args.disposition == "retained"):
                _clear_absent_agent(root, record, path)
            b = record["binding"]
            reuse_preflight = (record.get("intent") == "preflight-reuse"
                               or bool(record.get("reuse_not_submitted")))
            if reuse_preflight and operation not in {"inspect", "reconcile"}:
                fail("reuse was not submitted; retain the new attempt without interrupting its accepted predecessor")
            if reuse_preflight and operation == "inspect":
                print(json.dumps({"record": record, "observations": {}, "candidates": {}}, ensure_ascii=False))
                return 0
            if record.get("pending_retirement") and operation not in {"inspect", "reconcile"}:
                fail("retirement is pending; reconcile before starting or sending any other action")
            if operation == "start":
                if record.get("cancel_requested") or record.get("quarantined"):
                    fail("cancelled preparation cannot resume; close and retain its existing resources")
                if b.get("format_version") != 3:
                    fail("legacy attempts support safe observation/closeout only; retire before a new approved binding")
                if record["status"] == "running" and record.get("agent_id") and not record.get("intent"):
                    package_admission(root, child_dir, record, path)
                    if not record.get("inputs"):
                        send_input(root, child_dir, record, path, "prepare", rpc=rpc)
                    else:
                        refresh_delivery(record, path, rpc=rpc)
                        ready = candidate(record, "ready")
                        if ready and ready.get("missing") == [] and not any(item["stage"] != "prepare" for item in record["inputs"]):
                            send_input(root, child_dir, record, path, "execute", rpc=rpc)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                if record["status"] == "workspace_created" and not record.get("intent"):
                    assert_worktree(record)
                    package_admission(root, child_dir, record, path)
                    checkout_claim(record, path)
                    prepare_agent(root, child_dir, record, path, rpc=rpc)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                if record["status"] != "bound":
                    fail("attempt already exists; use inspect/observe/reconcile without creating another writer")
                _, _, state, _ = contract.task_inputs(child_dir)
                admission = state.get("route_dependency_admission") or {}
                if admission.get("admission_state") != "ready" or admission.get("task_route_revision") != state["task_route_revision"] or not admission.get("evidence_refs") or not {"pennix-lifecycle", "paseo", "git"}.issubset(admission.get("dependencies", [])):
                    fail("current evidenced Lifecycle/Paseo/Git admission is required")
                package_admission(root, child_dir, record, path, allocate=True)
                observed = rpc(record, "capability", {"cwd": b["target_locator"]})
                record["daemon_identity"] = observed["identity"]
                if observed.get("creation_lifecycle") is not True or observed.get("timeline_input_sources") is not True:
                    fail("native creation lifecycle and complete input-source projection are required before allocating resources")
                record["timeline_input_sources"] = True
                if observed.get("timeline_batch") is True:
                    record["timeline_batch"] = True
                if observed.get("features") != {"queue": True, "queue_management": True, "background_work": True, "runtime_close": True}:
                    fail("native queue, withdrawal, background-work and runtime-only close capabilities are required")
                models = observed.get("models", [])
                modes = observed.get("modes", [])
                if isinstance(models, dict):
                    models = models.get("models", [])
                if isinstance(modes, dict):
                    modes = modes.get("modes", [])
                selected = next((m for m in models if m.get("id") == record["settings"]["model"]), None)
                if not selected or not any(m.get("id") == "full-access" for m in modes):
                    fail("requested Codex model/full-access mode is not available")
                options = selected.get("thinkingOptions", [])
                if not any(o.get("id") == record["settings"]["effort"] for o in options):
                    fail("requested effort is not supported by the selected model")
                known_closed = {}
                for other in path.parent.parent.glob("*/*.json"):
                    if other == path:
                        continue
                    if other.name != "record.json" and not other.name.startswith("retired-"):
                        continue
                    item = read(other)
                    if item.get("target_identity") != record["target_identity"] or item.get("binding", {}).get("execution_branch") != b["execution_branch"]:
                        continue
                    if item.get("status") not in {"bound", "retired"}:
                        fail("another controller record owns this target branch")
                    closure = item.get("native_closure") or (item.get("closure_evidence") or {}).get("native_closure") or {}
                    if (item.get("status") == "retired" and item.get("daemon_identity") == record["daemon_identity"]
                            and closure.get("observation", {}).get("identity") == record["daemon_identity"]
                            and closure.get("observation", {}).get("agent", {}).get("status") == "closed"
                            and not closure.get("observation", {}).get("agent", {}).get("activeTurn")
                            and closure.get("observation", {}).get("agent", {}).get("id") == item.get("agent_id")
                            and closure.get("background", {}).get("items") == []
                            and closure.get("queue", {}).get("items") == []
                            and closure.get("inputs_resolved") is True
                            and item.get("agent_id")):
                        known_closed.setdefault(item["agent_id"], []).append(item)
                checkouts = {}
                for existing in inspection_pages(record, {"target": b["target_locator"]}, rpc=rpc):
                    if existing.get("lifecycle", {}).get("autoArchiveAfterMerge") is not False:
                        fail("native autoArchiveAfterMerge must be explicitly disabled before delegation; preserve worktrees until owner closeout")
                    for agent in existing["agents"]:
                        if not (agent and isinstance(agent.get("cwd"), str)):
                            continue
                        checkout = Path(agent["cwd"]).resolve()
                        if checkout not in checkouts:
                            checkouts[checkout] = contract.writer_overlaps(record, checkout)
                        if not checkouts[checkout]:
                            continue
                        archived_verified = (agent.get("archivedAt") and agent.get("backgroundWork") is None and any(
                                             previous.get("checkout_git_dir") == git(checkout, "rev-parse", "--absolute-git-dir")
                                             and agent.get("workspaceId") == previous.get("workspace_id")
                                             and agent.get("cwd") == previous.get("worktree_path")
                                             and all((agent.get("labels") or {}).get(key) == value
                                                     for key, value in business_target(previous)["labels"].items())
                                             for previous in known_closed.get(agent.get("id"), [])))
                        if (agent.get("status") != "closed" or agent.get("activeTurn")
                                or (agent.get("backgroundWork") != [] and not archived_verified)):
                            fail("another target writer is active or its background work is unverified; reconcile before starting")
                        if not archived_verified:
                            queue = rpc(record, "writer-queue", {"agent_id": agent["id"], "cwd": agent["cwd"],
                                                                 "workspace_id": agent["workspaceId"]})
                            if type(queue.get("held")) is not bool or queue.get("items") != []:
                                fail("another target writer still has queued input or its queue is unverified")
                if b.get("target_mode") != "directory" and not record.get("reuse_source") and subprocess.run(["git", "show-ref", "--verify", "--quiet", f"refs/heads/{b['execution_branch']}"], cwd=b["target_locator"]).returncode != 1:
                    fail("execution branch already exists; do not create or reset it")
                # Capability and writer inspection release the layout lock. Reserve
                # capacity against the latest sibling state before any new RPC.
                package_admission(root, child_dir, record, path, allocate=True)
                record.update({"attempt_id": uuid.uuid4().hex, "status": "starting", "intent": "prepare-workspace"})
                record.pop("workspace_not_submitted", None)
                if record.get("reuse_source"):
                    reference = record["reuse_source"]
                    source, source_path = reuse_source(root, reference["task"], record)
                    if (str(source_path) != reference["record_ref"] or source["attempt_id"] != reference["attempt_id"]
                            or source["binding"]["binding_revision"] != reference["binding_revision"]):
                        fail("previous accepted package changed after the explicit reuse binding")
                    record.update({"agent_id": source["agent_id"], "workspace_id": source["workspace_id"],
                                   "worktree_path": source["worktree_path"], "intent": "preflight-reuse"})
                    for key in ("native_agent_cwd", "native_workspace_directory"):
                        if key in source:
                            record[key] = source[key]
                    if git(Path(record["worktree_path"]), "rev-parse", "HEAD") != b["base_commit"]:
                        fail("reused checkout is not at the new approved starting HEAD")
                    source_clean(record, path)
                    record["checkout_git_dir"] = git(Path(record["worktree_path"]), "rev-parse", "--absolute-git-dir")
                    codegraph = "codegraph" in record["requirements"].get("required_tools", [])
                    tool = shutil.which("codegraph") if codegraph else None
                    if codegraph and not tool:
                        fail("required CodeGraph executable is unavailable to the controller")
                    launch_tools = {"codegraph_command": str(Path(tool).resolve(strict=True))} if tool else {}
                    if launch_tools != source.get("launch_tools"):
                        fail("original launch tools changed; create a new Agent instead of reusing its session")
                    record["launch_tools"] = launch_tools
                    record["reuse_session_id"] = source["owner_acceptance"]["native_session_id"]
                    save(path, record)
                    record["reuse_timeline_boundary"] = reuse_timeline_boundary(
                        source, rpc=lambda old, operation, payload: rpc(record, operation, payload, native_record=old))
                    if read(source_path) != source or record.get("cancel_requested"):
                        fail("accepted reuse source or cancellation changed while reading its timeline")
                    checkout_claim(record, path)
                    record["intent"] = "reuse-agent"
                    save(path, record)
                    try:
                        agent = rpc(record, "reuse-agent", {**agent_payload(record), "workspace_id": record["workspace_id"],
                            "previous_attempt_id": reference["attempt_id"],
                            "previous_labels": business_target(source)["labels"],
                            "previous_session_id": record["reuse_session_id"],
                            "previous_timeline_endpoint": record["reuse_timeline_boundary"],
                            "model": record["settings"]["model"], "effort": record["settings"]["effort"],
                            "labels": {"trellis.control": record["control_project_id"], "trellis.child": b["child_task_id"],
                                       "trellis.attempt": record["attempt_id"]}})["agent"]
                    except TaskWorkflowError as error:
                        if error.code == "TASK_DELEGATE_REUSE_NOT_SUBMITTED":
                            record["reuse_not_submitted"] = True
                            save(path, record)
                        raise
                    _require_reuse_binding(record, agent)
                    _complete_reuse(root, child_dir, record, path)
                    record.update({"status": "running", "intent": None})
                    save(path, record)
                    send_input(root, child_dir, record, path, "prepare", rpc=rpc)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                if b.get("target_mode") == "directory":
                    record["workspace_not_submitted"] = True
                    save(path, record)
                    tree = Path(b["target_locator"])
                    if git(tree, "rev-parse", "HEAD") != b["base_commit"]:
                        fail("directory entry requires the exact approved HEAD")
                    source_clean(record, path)
                    record["checkout_git_dir"] = git(tree, "rev-parse", "--absolute-git-dir")
                    save(path, record)
                    checkout_claim(record, path)
                    record.pop("workspace_not_submitted")
                record["workspace_creation_id"] = str(uuid.uuid4())
                record["workspace_creation_key"] = f"trellis-delegation:{record['attempt_id']}:workspace:{record['workspace_creation_id']}"
                save(path, record)
                try:
                    created = rpc(record, "prepare-workspace", {"target": b["target_locator"], "target_mode": b.get("target_mode", "worktree"), "branch": b["execution_branch"], "base_commit": b["base_commit"], "title": f"trellis-{record['attempt_id']}", "workspace_id": record["workspace_creation_id"], "creation_key": record["workspace_creation_key"]})
                except TaskWorkflowError as error:
                    if error.code != "TASK_DELEGATE_WORKSPACE_NOT_SUBMITTED":
                        raise
                    record["workspace_not_submitted"] = True
                    save(path, record)
                    raise
                failure = contract.creation_failure(record, created, "workspace")
                if failure is not None:
                    record["workspace_creation_failure"] = failure
                    save(path, record)
                    fail("native workspace creation failed without a registered workspace; retain this exact attempt before rebinding")
                workspace = created.get("workspace")
                if not isinstance(workspace, dict) or not workspace.get("id") or not workspace.get("workspaceDirectory"):
                    fail("workspace creation outcome unknown; preserve intent")
                tree = contract.workspace_checkout(record, workspace)
                if git(tree, "rev-parse", "HEAD") != b["base_commit"]:
                    fail("created workspace must retain the exact approved starting HEAD")
                source_clean({**record, "worktree_path": str(tree)}, path)
                record.update({"workspace_id": workspace["id"], "worktree_path": str(tree),
                               "native_workspace_directory": workspace["workspaceDirectory"],
                               "status": "workspace_created", "intent": None})
                save(path, record)
                assert_worktree(record)
                if b.get("target_mode") != "directory":
                    checkout_claim(record, path)
                    save(path, record)
                if record.get("cancel_requested"):
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                package_admission(root, child_dir, record, path)
                prepare_agent(root, child_dir, record, path, rpc=rpc)
            elif operation in {"inspect", "observe", "interrupt"}:
                if operation == "interrupt" and record.get("agent_id") and (
                        getattr(args, "expected_agent", None) != record.get("agent_id")
                        or getattr(args, "expected_attempt", None) != record.get("attempt_id")
                        or getattr(args, "expected_binding", None) != b.get("binding_revision")):
                    fail("approved stop target changed; inspect the current binding and confirm the exact Agent again")
                if b.get("format_version") == 3 and operation == "interrupt":
                    if not record.get("agent_id") or record.get("intent") in {"prepare-workspace", "prepare-agent"}:
                        if record.get("intent"):
                            record.update({"cancel_requested": True, "quarantined": True, "execution_permission": "none"})
                            save(path, record)
                            print(json.dumps(record, ensure_ascii=False))
                            return 0
                        fail("no mapped agent to interrupt; retain an unstarted binding")
                    was_retired = record.get("status") == "retired"
                    if was_retired:
                        if record.get("reused_by"):
                            fail("native Agent was transferred to another approved package; use its current owner")
                        observed = rpc(record, "inspect", {"agent_id": record["agent_id"]})
                        matches = [agent for agent in observed.get("agents", []) if agent.get("id") == record["agent_id"]]
                        if (len(matches) != 1 or matches[0].get("labels", {}).get("trellis.attempt") != record["attempt_id"]
                                or matches[0].get("labels", {}).get("trellis.control") != record["control_project_id"]):
                            fail("historical resource is no longer owned by this attempt")
                        checkout_claim(record, path)
                        record["closure_recheck_pending"] = True
                        save(path, record)
                    close_native(record, path, cancel=True, rpc=rpc)
                    if was_retired:
                        checkout_claim(record, path, release=True)
                        record["closure_evidence"]["native_closure"] = record["native_closure"]
                        record.pop("closure_recheck_pending", None)
                        save(path, record)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                if operation == "interrupt":
                    if not record.get("agent_id"):
                        fail("no mapped agent to interrupt; retain an unstarted binding")
                    close_native(record, path, cancel=True, rpc=rpc)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                observations = rpc(record, "observe" if record.get("agent_id") else "inspect", agent_payload(record) if record.get("agent_id") else {"target": b["target_locator"], **({"workspace_id": record["workspace_id"]} if record.get("workspace_id") else {})})
                if b.get("format_version") == 3 and record.get("agent_id"):
                    refresh_delivery(record, path, rpc=rpc)
                reports = current_candidates(record) if record.get("worktree_path") else {}
                print(json.dumps({"record": record, "observations": observations, "candidates": reports}, ensure_ascii=False))
                return 0
            elif operation in {"execute", "followup"}:
                if record.get("status") != "running" or not record.get("agent_id") or not record.get("workspace_id"):
                    fail("execute/followup requires a current running attempt; retired attempts cannot send")
                if record.get("intent"):
                    fail("prior creation/send outcome unresolved; inspect and reconcile first")
                if b.get("format_version") == 3:
                    refresh_delivery(record, path, rpc=rpc)
                    instructions = file_ref(child_dir, args.instructions_ref).read_text(encoding="utf8") if operation == "followup" else ""
                    stage = operation
                    if operation == "followup" and not any(item["stage"] != "prepare" for item in record.get("inputs", [])):
                        if not record.get("inputs"):
                            fail("preparation input must exist before a clarification")
                        stage = "prepare"
                    send_input(root, child_dir, record, path, stage, instructions, rpc=rpc)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                fail("legacy inputs have no message-scoped contract; retain before rebinding")
            elif operation == "reconcile":
                if reuse_preflight:
                    if args.recover or args.disposition != "retained":
                        fail("unsubmitted reuse can only retain the new attempt; the predecessor remains untouched")
                    evidence = {"disposition": "retained", "resource_absent": True,
                                "reuse_not_submitted": {"source": record["reuse_source"],
                                    "agent_id": record["agent_id"], "workspace_id": record["workspace_id"],
                                    "intent": record["intent"]}}
                    if not args.execute:
                        print(json.dumps({"status": "ready", "evidence": evidence}, ensure_ascii=False))
                        return 0
                    if not args.reason or not args.approval_ref:
                        fail("explicit reason and existing approval reference required")
                    checkout_claim(record, path, release=True, retirement_pending=True)
                    record.update(status="retired", intent=None, agent_id=None, workspace_id=None,
                                  execution_permission="none", retirement_request={key: getattr(args, key, None)
                                      for key in ("disposition", "reason", "approval_ref", "writer_evidence_ref", "acceptance_ref")},
                                  closure_evidence={**evidence, "reason": args.reason, "approval_ref": args.approval_ref})
                    record.pop("reuse_not_submitted", None)
                    save(path, record)
                    print(json.dumps(record, ensure_ascii=False))
                    return 0
                if args.recover:
                    print(json.dumps(recover(root, child_dir, record, path, args, rpc=rpc), ensure_ascii=False))
                    return 0
                retirement_request = {key: getattr(args, key, None) for key in (
                    "disposition", "reason", "approval_ref", "writer_evidence_ref", "acceptance_ref")}
                if record.get("pending_retirement"):
                    if not args.execute or record["pending_retirement"] != retirement_request:
                        fail("retirement is pending; retry the same approved reconciliation request")
                    owned = checkout_claim(record, path, check=True, retirement_pending=True)
                    _recheck_pending_retirement(record, path, child_dir, rpc=rpc)
                    contract.task_inputs(child_dir, require_authorization=False)
                    record["closure_evidence"]["retirement_recheck"] = {
                        "scope": "held_checkout" if owned else "approved_snapshot",
                        "claim": record["checkout_claim_observation"],
                    }
                    if args.disposition == "integrated":
                        current(root, child_dir)
                        if b.get("format_version") == 3:
                            package_admission(root, child_dir, record, path)
                        expected = record["owner_acceptance"]
                        selected = {key: expected[key] for key in (
                            "version", "attempt_id", "binding_revision", "head_commit", "result_revision")}
                        if "input_candidates_revision" in expected:
                            selected["input_candidates_revision"] = expected["input_candidates_revision"]
                        for key in ("integration", "integration_review"):
                            if key in expected:
                                selected[key] = expected[key]
                        if read(file_ref(child_dir, args.acceptance_ref)) != selected:
                            fail("owner acceptance changed; preserve the pending retirement")
                    _finish_retirement(record, path)
                    print(json.dumps(record, ensure_ascii=False)); return 0
                if record.get("status") == "retired":
                    if b.get("format_version") == 3 and getattr(args, "owner_result_ref", None):
                        print(json.dumps(owner_takeover(root, record, path, child_dir, args, rpc=rpc), ensure_ascii=False))
                        return 0
                    legacy_refresh = (b.get("format_version") == 2 and args.disposition == "retained"
                                      and record.get("agent_id")
                                      and record.get("closure_evidence", {}).get("observation", {}).get("agent", {}).get("status") != "closed")
                    if not legacy_refresh:
                        if record.get("retirement_request") is not None:
                            matches = (record["retirement_request"] == retirement_request if args.execute
                                       else record["retirement_request"]["disposition"] == args.disposition)
                            if not matches:
                                fail("retired attempt has a different approved disposition or evidence")
                        elif record["closure_evidence"].get("disposition") != args.disposition:
                            fail("retired attempt has a different disposition")
                        print(json.dumps(record, ensure_ascii=False)); return 0
                never_started = record.get("status") == "bound" and not any(
                    record.get(key) for key in ("intent", "attempt_id", "workspace_id", "agent_id"))
                no_submission = (record.get("workspace_not_submitted") is True
                                 and record.get("intent") == "prepare-workspace"
                                 and not record.get("workspace_id") and not record.get("agent_id"))
                failure = contract.creation_failure(record, {
                    "creation_failure": record["workspace_creation_failure"]}, "workspace") \
                    if record.get("workspace_creation_failure") else None
                absent = (failure is not None and record.get("intent") == "prepare-workspace"
                          and not record.get("workspace_id") and not record.get("agent_id"))
                if never_started or no_submission or absent:
                    if args.disposition != "retained":
                        fail("unstarted binding can only be retained, not accepted as integrated")
                    evidence = {"disposition": "retained", "resource_absent": True}
                    if absent:
                        evidence["creation_failure"] = failure
                    if not args.execute:
                        print(json.dumps({"status": "ready", "evidence": evidence}, ensure_ascii=False)); return 0
                    if not args.reason or not args.approval_ref:
                        fail("explicit reason and existing approval reference required")
                    if ((no_submission or absent) and record.get("checkout_git_dir")
                            and checkout_claim(record, path, check=True, retirement_pending=True)):
                        _retire_with_claim(record, path, retirement_request, evidence)
                    else:
                        record.update({"status": "retired", "intent": None, "execution_permission": "none",
                                       "closure_evidence": {**evidence, "reason": args.reason, "approval_ref": args.approval_ref}})
                        save(path, record)
                    print(json.dumps(record, ensure_ascii=False)); return 0
                if record.get("intent"):
                    fail("unresolved native intent requires explicit recovery before retirement")
                if not record.get("agent_id"):
                    if b.get("format_version") == 3 and args.disposition == "retained" and record.get("workspace_id"):
                        scan = workspace_absence(record, rpc=rpc)
                        tree = Path(record["worktree_path"])
                        evidence = {"disposition": "retained", "native_agent_absent": True,
                                    "agent_scan": scan,
                                    "preserved_worktree": str(tree), "source_state": "present" if tree.exists() else "missing",
                                    "head_commit": git(tree, "rev-parse", "HEAD") if tree.exists() else None,
                                    "git_status": git(tree, "status", "--porcelain", "--untracked-files=all") if tree.exists() else None}
                        if not args.execute:
                            print(json.dumps({"status": "ready", "evidence": evidence}, ensure_ascii=False))
                            return 0
                        if not args.reason or not args.approval_ref or not args.writer_evidence_ref:
                            fail("workspace-only retention requires explicit approval and external-writer evidence")
                        contract.task_inputs(child_dir, require_authorization=False)
                        evidence.update(contract.writer_evidence(child_dir, args.writer_evidence_ref))
                        _retire_with_claim(record, path, retirement_request, evidence)
                        print(json.dumps(record, ensure_ascii=False))
                        return 0
                    fail("partial creation requires explicit native resource mapping before retirement; preserve intent")
                observation = rpc(record, "observe", agent_payload(record))
                agent = observation["agent"]
                if (not agent or agent.get("id") != record["agent_id"] or agent.get("activeTurn")
                        or agent.get("status") != "closed"):
                    fail(f"Agent {record['agent_id']} is not confirmed closed; reconciliation does not stop it. "
                         f"Wait for the turn to finish and confirm runtime closure in Paseo. "
                         f"To stop dispatch and withdraw owned queued inputs, use task.py delegate-interrupt {child_dir.name} "
                         f"--expected-agent {record['agent_id']} --expected-attempt {record['attempt_id']} "
                         f"--expected-binding {b['binding_revision']}")
                preview_closed = None
                input_candidates: list[dict] | None = None
                if b.get("format_version") == 3:
                    if not args.execute:
                        preview_closed = close_native(record, path, cancel=False, retain=args.disposition == "retained",
                                                      rpc=rpc, verify_only=True)
                    else:
                        refresh_delivery(record, path, rpc=rpc)
                    if record["queue_evidence"]["items"]:
                        fail("queued inputs remain; finish or explicitly interrupt them before reconciliation")
                    if args.disposition == "integrated":
                        native_lifecycle(record, rpc=rpc)
                        input_candidates = _validated_input_candidates(record, path)
                result = candidate(record, "result") if args.disposition == "integrated" else None
                if not result and args.disposition != "retained":
                    fail("bounded result and preserved source evidence required before retirement")
                if result:
                    if b.get("format_version") == 3:
                        package_admission(root, child_dir, record, path)
                    clean_result(record, result, path)
                    contract.require_package_checks(record, result)
                    if result.get("remaining"):
                        fail("unresolved result work remains; retain or request an authorized followup")
                if args.disposition == "integrated":
                    if result is None:
                        fail("integrated closure requires a result")
                    git(Path(b["target_locator"]), "merge-base", "--is-ancestor", result["head_commit"],
                        contract.integration_branch_ref(b))
                tree = assert_worktree(record) if args.disposition == "integrated" else Path(record["worktree_path"])
                if args.disposition == "retained" and tree.exists() and identity(tree)["common_dir"] != record["target_identity"]["common_dir"]:
                    fail("retained checkout belongs to a different Git repository; preserve the native mapping")
                evidence = {"result": result, "observation": observation, "disposition": args.disposition,
                            "preserved_worktree": str(tree), "source_state": "present" if tree.exists() else "missing",
                            "head_commit": git(tree, "rev-parse", "HEAD") if tree.exists() else None,
                            "git_status": git(tree, "status", "--porcelain", "--untracked-files=all") if tree.exists() else None}
                if getattr(args, "writer_evidence_ref", None):
                    evidence.update(contract.writer_evidence(child_dir, args.writer_evidence_ref))
                if b.get("format_version") == 3 and result:
                    evidence["acceptance_candidate"] = {"version": 1, "attempt_id": record["attempt_id"],
                                                        "binding_revision": b["binding_revision"],
                                                        "head_commit": result["head_commit"], "result_revision": digest(result),
                                                        "input_candidates_revision": digest(input_candidates),
                                                        "integration": contract.integration_snapshot(record, result)}
                    evidence["integration_review_required"] = contract.integration_review_required(
                        record, result, evidence["acceptance_candidate"]["integration"])
                if not args.execute:
                    if b.get("format_version") == 3:
                        assert preview_closed is not None
                        evidence["native_closure"] = preview_closed
                        prospective = copy.deepcopy(record)
                        prospective.update(result_evidence=result, native_closure=preview_closed)
                        if result:
                            prospective["owner_acceptance"] = {
                                **evidence["acceptance_candidate"], "source_commits": result["source_commits"],
                                "acceptance_ref": getattr(args, "acceptance_ref", None),
                                "timeline_endpoint": preview_closed.get("timeline_endpoint"),
                                "native_session_id": preview_closed["observation"].get("agent", {}).get("native_session_id")}
                        prospective_evidence = {key: value for key, value in evidence.items() if key != "result"}
                        prospective_evidence.update(result_revision=digest(result) if result else None)
                        if result:
                            prospective_evidence["input_candidates_revision"] = digest(input_candidates)
                        _retirement_projection(prospective, path, retirement_request, prospective_evidence)
                    status = "review_required" if evidence.get("integration_review_required") else "ready"
                    print(json.dumps({"status": status, "evidence": evidence}, ensure_ascii=False)); return 0
                if not args.reason or not args.approval_ref or not args.writer_evidence_ref:
                    fail("reason, approval-ref and controller-owned writer-evidence-ref required; idle/cancel alone do not prove background writers stopped")
                if b.get("format_version") == 2:
                    close_native(record, path, cancel=False, retain=args.disposition == "retained", rpc=rpc,
                                 verify_only=True)
                if "writer_evidence_revision" not in evidence:
                    evidence.update(contract.writer_evidence(child_dir, args.writer_evidence_ref))
                if record.get("status") == "retired":
                    record["prior_closure_evidence"] = record.get("closure_evidence")
                    record["prior_result_evidence"] = record.get("result_evidence")
                if b.get("format_version") == 3:
                    owner_acceptance = None
                    acceptance_ref, expected = None, None
                    if result:
                        acceptance_ref = getattr(args, "acceptance_ref", None)
                        acceptance = read(file_ref(child_dir, acceptance_ref))
                        expected = evidence["acceptance_candidate"]
                        if "integration_review" in acceptance:
                            expected = {**expected, "integration_review": acceptance["integration_review"]}
                        contract.require_integration_review(record, result, expected["integration"],
                                                            acceptance.get("integration_review"))
                        if acceptance != expected:
                            fail("owner acceptance must identify the exact current result candidate")
                        owner_acceptance = {**expected, "source_commits": result["source_commits"],
                                            "acceptance_ref": acceptance_ref}
                    evidence["native_closure"] = close_native(
                        record, path, cancel=False, retain=args.disposition == "retained", rpc=rpc, verify_only=True)
                    if owner_acceptance is not None:
                        owner_acceptance.update(
                            timeline_endpoint=evidence["native_closure"].get("timeline_endpoint"),
                            native_session_id=evidence["native_closure"]["observation"].get("agent", {}).get("native_session_id"))
                    contract.task_inputs(child_dir, require_authorization=bool(result))
                    if result:
                        current(root, child_dir)
                        if b.get("format_version") == 3:
                            package_admission(root, child_dir, record, path)
                        if read(file_ref(child_dir, acceptance_ref)) != expected:
                            fail("owner acceptance changed during native observation; preserve the checkout claim")
                        final_result = candidate(record, "result")
                        if final_result != result:
                            fail("source candidate changed during native closure; preserve its claim for owner review")
                        if input_candidates is None or _validated_input_candidates(record, path) != input_candidates:
                            fail("input candidates changed during native closure; preserve the checkout claim")
                        clean_result(record, result, path)
                        git(Path(b["target_locator"]), "merge-base", "--is-ancestor",
                            result["head_commit"], contract.integration_branch_ref(b))
                        assert expected is not None
                        if contract.integration_snapshot(record, result) != expected["integration"]:
                            fail("integration tip or tree changed during native closure; review the current tree again")
                    if tree.exists() and identity(tree)["common_dir"] != record["target_identity"]["common_dir"]:
                        fail("checkout changed during native observation; preserve the native mapping")
                    contract.verify_writer_evidence(child_dir, evidence)
                    evidence.update(source_state="present" if tree.exists() else "missing",
                                    head_commit=git(tree, "rev-parse", "HEAD") if tree.exists() else None,
                                    git_status=git(tree, "status", "--porcelain", "--untracked-files=all") if tree.exists() else None)
                    if owner_acceptance is not None:
                        record["owner_acceptance"] = owner_acceptance
                    evidence["result_revision"] = digest(result) if result else None
                    if result:
                        evidence["input_candidates_revision"] = digest(input_candidates)
                    evidence.pop("result", None)
                    record["result_evidence"] = result
                    record["native_closure"] = evidence["native_closure"]
                    _retire_with_claim(record, path, retirement_request, evidence)
                else:
                    contract.verify_writer_evidence(child_dir, evidence)
                    record.update({"status": "retired", "intent": None, "execution_permission": "none",
                                   "result_evidence": result, "closure_evidence": {**evidence, "reason": args.reason, "approval_ref": args.approval_ref}})
                    save(path, record)
            else:
                fail("unsupported delegation operation")
        print(json.dumps(record, ensure_ascii=False))
        return 0


def _retirement_projection(record: dict, path: Path, request: dict, evidence: dict) -> dict:
    pending = {**record, "pending_retirement": request, "retirement_request": request,
               "execution_permission": "none",
               "closure_evidence": {**evidence, "reason": request["reason"], "approval_ref": request["approval_ref"]}}
    contract.check_json_size(path, pending)
    final = copy.deepcopy(pending)
    final.update(status="retired", intent=None,
                 checkout_claim_observation={"state": "released", "release_proven": True})
    final.pop("pending_retirement")
    final["closure_evidence"]["claim_release"] = final["checkout_claim_observation"]
    contract.check_json_size(path, final)
    return pending


def _retire_with_claim(record: dict, path: Path, request: dict, evidence: dict) -> None:
    checkout_claim(record, path, check=True)
    record.update(_retirement_projection(record, path, request, evidence))
    save(path, record)
    _finish_retirement(record, path)


def _validated_input_candidates(record: dict, path: Path) -> list[dict]:
    if record.get("quarantined") or not record.get("inputs"):
        fail("quarantined or inputless attempt cannot be accepted as integrated")
    for item in record["inputs"]:
        contract.frozen_input(record, path, item)
    reports = read_input_candidates(record)
    if preparation := candidate_input(record, "ready"):
        ready = reports.get(preparation["id"])
        if not ready or ready["kind"] != "ready" or ready.get("missing") != []:
            fail("latest preparation must be ready before acceptance")
        contract.require_preparation(record, ready)
    candidates = []
    for item in record["inputs"]:
        report = reports.get(item["id"])
        if not report:
            fail("every consumed input batch needs its own candidate before acceptance")
        if item["stage"] != "prepare":
            git(Path(record["worktree_path"]), "merge-base", "--is-ancestor", report["head_commit"], "HEAD")
            if report["kind"] == "result":
                clean_result(record, report, path)
        candidates.append(report)
    return candidates


def _recheck_pending_retirement(record: dict, path: Path, child_dir: Path, *, rpc) -> None:
    evidence = record["closure_evidence"]
    if evidence.get("writer_evidence_revision"):
        contract.verify_writer_evidence(child_dir, evidence)
    if evidence.get("resource_absent") is True and not record.get("agent_id") and not record.get("workspace_id") and (
            record.get("workspace_not_submitted") is True or record.get("workspace_creation_failure")
            and contract.creation_failure(record, {"creation_failure": record["workspace_creation_failure"]}, "workspace")):
        return
    tree = Path(record["worktree_path"])
    if record.get("agent_id"):
        payload = agent_payload(record)
        labels = business_target(record)["labels"]

        def require_closed():
            observed = rpc(record, "observe", payload).get("agent") or {}
            if (observed.get("id") != record["agent_id"] or observed.get("status") != "closed"
                    or observed.get("workspaceId") != record["workspace_id"]
                    or any((observed.get("labels") or {}).get(key) != value for key, value in labels.items())
                    or observed.get("activeTurn")):
                fail("native writer reopened or is unknown; preserve the checkout claim")

        require_closed()
        refresh_delivery(record, path, rpc=rpc)
        background = rpc(record, "background", payload)
        if (record["queue_evidence"]["items"] or background.get("items") != []
                or not closure_inputs_resolved(record, allow_retained=evidence["disposition"] == "retained")):
            fail("native input or background work changed; preserve the checkout claim")
        require_closed()
        if record["binding"].get("target_mode") == "worktree":
            prove_workspace_setup_closed(record, rpc=rpc)
    else:
        if workspace_absence(record, rpc=rpc)["identity"] != evidence["agent_scan"]["identity"]:
            fail("native workspace ownership changed; preserve the checkout claim")
    if (tree.exists() != (evidence["source_state"] == "present")
            or tree.exists() and (
                git(tree, "rev-parse", "--absolute-git-dir") != record["checkout_git_dir"]
                or git(tree, "rev-parse", "HEAD") != evidence["head_commit"]
                or git(tree, "status", "--porcelain", "--untracked-files=all") != evidence["git_status"])):
        fail("source changed since retirement was approved; preserve the checkout claim")
    if evidence["disposition"] == "integrated":
        result = candidate(record, "result")
        if not result or result != record["result_evidence"]:
            fail("source candidate changed since retirement was approved; preserve the checkout claim")
        inputs = _validated_input_candidates(record, path)
        if evidence.get("input_candidates_revision") and digest(inputs) != evidence["input_candidates_revision"]:
            fail("input candidates changed since retirement was approved; preserve the checkout claim")
        clean_result(record, result, path)
        git(Path(record["binding"]["target_locator"]), "merge-base", "--is-ancestor",
            result["head_commit"], contract.integration_branch_ref(record["binding"]))
        contract.verify_integrated_delivery(record, result)
    if evidence.get("writer_evidence_revision"):
        contract.verify_writer_evidence(child_dir, evidence)


def _finish_retirement(record: dict, path: Path) -> None:
    checkout_claim(record, path, release=True, retirement_pending=True)
    record["closure_evidence"]["claim_release"] = record["checkout_claim_observation"]
    record.update(status="retired", intent=None)
    record.pop("pending_retirement")
    save(path, record)


def node_context(*, input_boundary: bool = False) -> dict | None:
    raw = os.environ.get("TRELLIS_DELEGATION_CONTEXT")
    if not raw:
        return None
    context = read(Path(raw))
    if context.get("kind") == "delegation_agent_locator":
        if context.get("version") != 1 or context.get("agent_id") != os.environ.get("PASEO_AGENT_ID"):
            fail("stable agent locator does not match the native agent")
        context = read(Path(context["context_ref"]))
    record = read(Path(context["record_ref"]))
    if context.get("version") not in {1, 2} or record.get("status") == "retired" or record.get("pending_retirement") or record.get("cancel_requested") or record.get("quarantined") or context.get("attempt_id") != record.get("attempt_id") or context.get("binding_revision") != record.get("binding", {}).get("binding_revision") or context.get("agent_id") != os.environ.get("PASEO_AGENT_ID") or not context.get("agent_id") or git(Path.cwd(), "rev-parse", "--show-toplevel") != str(Path(context.get("target", "")).resolve()):
        fail("delegated context/resource/cwd is missing, stale or mismatched; do not enter ordinary controller workflow")
    assert_worktree(record)
    if record["binding"].get("format_version") == 3:
        if not record.get("checkout_git_dir"):
            fail("delegated checkout has no original ownership claim")
        checkout_claim(record, Path(context["record_ref"]), check=True)
    if context.get("execution_permission") != record.get("execution_permission") or context.get("binding") != record.get("binding") or context.get("target") != record.get("worktree_path"):
        fail("delegated execution projection is stale")
    from .task_utils import resolve_task_dir
    control = resolve_task_dir(Path(context["control_task"]).name, Path(context["control_root"]))
    if control is None:
        fail("current delegated task is missing")
    authority = contract.task_authority(Path(context["control_root"]), control)
    child, parent, state, parent_dir = authority
    from .task_continuity import ContinuityError, _load_owner, _ownership_path
    for directory, data in ((parent_dir, parent), (control, child)):
        relative = directory.relative_to(Path(context["control_root"])).as_posix()
        try:
            owner = _load_owner(_ownership_path(Path(context["control_root"]), relative))
        except ContinuityError as error:
            fail(f"delegated controller ownership is unverified: {error.code}")
        if owner and (owner["task_id"] != (data.get("id") or data.get("name")) or owner["task_path"] != relative
                      or owner["status"] != "consumed"):
            fail("controller ownership is pending or in safety recovery; stop delegated business tools")
    b = record["binding"]
    auth = state.get("implementation_authorization") or {}
    if (parent.get("id") != b["parent_task_id"] or child.get("id") != b["child_task_id"]
            or parent.get("status") != "in_progress" or state.get("current_phase_id") != "task_implementation"
            or state.get("task_route_revision") != b["parent_route_revision"]
            or auth.get("contract_revision") != b["parent_contract_revision"]
            or auth.get("approval_ref") != b["approval_ref"]):
        fail("parent authorization changed; stop delegated implementation")
    if b.get("format_version") not in {2, 3}:
        fail("incomplete legacy binding; stop and ask the controller to retain/rebind")
    if b["format_version"] == 3:
        if (b.get("parent_task_name") != parent_dir.name or b.get("child_task_name") != control.name
                or b.get("parent_authorization_revision") != contract.authorization_revision(state)):
            fail("accepted parent basis or exact child identity changed; stop delegated implementation")
        if not b.get("package_ref"):
            fail("current format-3 node requires its accepted package attachment")
        frozen = contract.accepted_package(parent_dir, state, {"binding": dict(b)}, b["package_ref"], b["package_id"])
        if any(frozen[key] != record.get(key) for key in frozen):
            fail("accepted package changed; wait for controller revalidation")
        checked = dict(record)
        contract.package_admission(Path(context["control_root"]), control, checked,
                                   Path(context["record_ref"]), authority=authority)
        if any(checked.get(key) != record.get(key) for key in (
                "dependency_deliveries", "dependency_heads", "dependency_commits")):
            fail("business dependency evidence changed; wait for controller revalidation")
    inputs = [(control, "prd.md", "contract"), (control, b["settings_ref"], "settings"), (control, b["requirements_ref"], "requirements"), (Path(context["control_root"]), ".trellis/agents/delegated-worktree-primary-agent.md", "role"), (Path(context["control_root"]), ".trellis/agents/worktree-delegation-node.md", "node_method")]
    if record["requirements"].get("setup_ref"):
        inputs.append((control, record["requirements"]["setup_ref"], "setup"))
    for directory, ref, name in inputs:
        key = f"{name}_sha256"
        if digest(file_ref(directory, ref).read_bytes()) != b[key]:
            fail("delegated input changed; wait for controller revalidation")
        if name not in {"settings", "requirements"}:
            expected = Path(context["record_ref"]).parent / "inputs" / record["attempt_id"] / f"{name}.md"
            if context.get(f"{name}_ref") != str(expected) or digest(file_ref(expected.parent, expected.name).read_bytes()) != b[key]:
                fail("delegated frozen snapshot is missing, redirected or stale")
    if context.get("requirements") != record["requirements"] or context.get("settings") != record["settings"]:
        fail("delegated inline inputs are stale")
    if b["format_version"] == 3:
        if not record.get("inputs"):
            if record.get("execution_permission") != "preparation":
                fail("delegated implementation has no frozen assigned input")
            return context
        context = {**context, **node_input(copy.deepcopy(record), Path(context["record_ref"]),
                                          input_boundary=input_boundary, rpc=adapter)}
    return context
