"""Bounded public adapter transport and complete native inspection pagination."""
from __future__ import annotations

import json
import subprocess

from .worktree_delegation_contract import MAX_BYTES, fail


def adapter(record: dict, operation: str, payload: dict):
    request = {"version": 1, "operation": operation, "attempt_id": record.get("attempt_id"), "binding_revision": record.get("binding", {}).get("binding_revision"), "daemon_selector": {"home": record["settings"].get("daemon_home")} if record["settings"].get("daemon_home") else {}, "payload": payload}
    if record.get("daemon_identity"):
        request["daemon_selector"]["home"] = record["daemon_identity"]["home"]
    if record.get("daemon_identity") and operation != "inspect":
        request["daemon_selector"]["server_id"] = record["daemon_identity"]["server_id"]
        if operation in {"prepare-workspace", "prepare-agent", "execute", "followup", "reuse-agent", "writer-queue",
                         "interrupt", "withdraw", "stop-background", "close-agent", "archive-agent"}:
            request["daemon_selector"]["pid"] = record["daemon_identity"]["pid"]
            request["daemon_selector"]["started_at"] = record["daemon_identity"]["started_at"]
    try:
        # A regular temp file bounds what the controller reads even if a broken
        # adapter emits excessive output. Never execute candidate-report commands.
        import tempfile
        with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
            result = subprocess.run(["trellis-paseo-adapter"], input=json.dumps(request).encode(), stdout=output, stderr=errors, timeout=3700 if operation == "wait" else 120)
            output.seek(0)
            raw = output.read(MAX_BYTES + 1)
        value = json.loads(raw) if len(raw) <= MAX_BYTES else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        fail("adapter unavailable or outcome unknown; preserve intent and reconcile; install/check trellis-paseo-adapter through Lifecycle")
    if not isinstance(value, dict) or value.get("version") != 1 or value.get("operation") != operation or value.get("attempt_id") != request["attempt_id"] or value.get("binding_revision") != request["binding_revision"]:
        fail("adapter response identity/shape unknown; preserve intent and reconcile")
    if result.returncode or value.get("ok") is not True or not isinstance(value.get("observations"), dict):
        category = value.get("error", {}).get("category", "outcome_unknown")
        if (operation == "prepare-workspace" and result.returncode == 1 and value.get("ok") is False
                and category == "workspace_not_submitted"):
            from .task_workflow import TaskWorkflowError
            raise TaskWorkflowError("TASK_DELEGATE_WORKSPACE_NOT_SUBMITTED", "Paseo did not receive a workspace creation request")
        if (operation == "prepare-agent" and result.returncode == 1 and value.get("ok") is False
                and category == "agent_not_submitted"):
            from .task_workflow import TaskWorkflowError
            raise TaskWorkflowError("TASK_DELEGATE_AGENT_NOT_SUBMITTED", "Paseo did not receive an Agent creation request")
        if (operation == "reuse-agent" and result.returncode == 1 and value.get("ok") is False
                and category == "reuse_not_submitted"):
            from .task_workflow import TaskWorkflowError
            raise TaskWorkflowError("TASK_DELEGATE_REUSE_NOT_SUBMITTED", "Paseo did not receive a reuse mutation")
        fail(f"adapter {category}; inspect native resources before retry")
    observed = value["observations"]
    if record.get("daemon_identity") and observed.get("identity") != record["daemon_identity"] and (
            operation != "inspect" or observed.get("identity", {}).get("home") != record["daemon_identity"]["home"]):
        fail("daemon identity changed; reconcile before continuing")
    return observed


def inspection_pages(record: dict, payload: dict, *, rpc=None):
    rpc = rpc or adapter
    cursor, seen, identity = None, set(), None
    while True:
        observed = rpc(record, "inspect", {**payload, "page_size": 100, **({"cursor": cursor} if cursor else {})})
        page = observed.get("page_info")
        if not isinstance(page, dict) or type(page.get("complete")) is not bool or "next_cursor" not in page:
            fail("adapter inspection pagination is unavailable or incomplete; update the optional adapter")
        following = page["next_cursor"]
        if (following is not None and (not isinstance(following, str) or not following or following in seen)
                or page["complete"] != (following is None) or not isinstance(observed.get("agents"), list)):
            fail("adapter inspection pagination is inconsistent; preserve native resources")
        if identity is not None and observed.get("identity") != identity:
            fail("daemon identity changed during inspection")
        identity = observed.get("identity")
        yield observed
        if following is None:
            return
        seen.add(following)
        cursor = following
