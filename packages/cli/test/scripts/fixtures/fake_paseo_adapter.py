#!/usr/bin/env python3
"""Protocol fixture only: real Git resources, synthetic SDK receipts."""
import json
import os
from pathlib import Path
import subprocess
import sys

request = json.load(sys.stdin)
op, p = request["operation"], request["payload"]
root = Path(os.environ["PASEO_TEST_REPO"])
tree = root / ".paseo-worktrees" / "execution"
with open(os.environ["PASEO_TEST_CALLS"], "a") as output:
    output.write(json.dumps(request) + "\n")
calls = [json.loads(line) for line in Path(os.environ["PASEO_TEST_CALLS"]).read_text().splitlines()]
creations = [call for call in calls if call["operation"] == "prepare-agent"]
agent_id = creations[-1]["payload"]["agent_id"] if creations else "agent-test-id"
runtime_events = [call["operation"] for call in calls if call["operation"] in {"archive-agent", "close-agent", "prepare-agent", "reuse-agent"}]
closed = bool(runtime_events and runtime_events[-1] in {"archive-agent", "close-agent"})
closed |= Path(os.environ["PASEO_TEST_CALLS"] + ".closed").exists()
identity = {"server_id": "fixture-local", "home": "/fixture", "pid": 1, "started_at": "fixture"}
agent = {"id": agent_id, "workspaceId": "workspace-test-id", "cwd": str(tree), "provider": "codex", "status": "closed" if closed else "idle", "activeTurn": None,
         "backgroundWork": [], "runtimeInfo": {"model": "fixture-model", "modeId": "full-access", "thinkingOptionId": "high"},
         "labels": creations[-1]["payload"]["labels"] if creations else {}}
workspace_calls = [call for call in calls if call["operation"] == "prepare-workspace"]
workspace_id = workspace_calls[-1]["payload"].get("workspace_id", "workspace-test-id") if workspace_calls else "workspace-test-id"
agent["workspaceId"] = workspace_id
workspace = {"id": workspace_id, "workspaceDirectory": str(tree)}
observed = {"identity": identity}
if op == "capability":
    observed.update(creation_lifecycle=True, timeline_input_sources=True,
                    models=[{"id": "fixture-model", "thinkingOptions": [{"id": "high"}]}], modes=[{"id": "full-access"}],
                    features={"queue": True, "queue_management": True, "background_work": True, "runtime_close": False})
elif op in {"inspect", "resource-preview"}:
    observed.update(agents=[agent] if tree.exists() else [], workspaces=[workspace] if p.get("workspace_id") else [], lifecycle={"autoArchiveAfterMerge": False})
    if p.get("workspace_setup"):
        observed["workspace_setup"] = "completed"
    if p.get("page_size"):
        observed["page_info"] = {"next_cursor": None, "complete": True}
elif op == "prepare-workspace":
    subprocess.run(["git", "worktree", "add", "-b", p["branch"], str(tree), p["base_commit"]], cwd=root, check=True, capture_output=True)
    observed["workspace"] = workspace
elif op == "prepare-agent":
    observed["agent"] = agent
elif op in {"execute", "followup"}:
    observed.update(send_returned=True, delivery_proven=False,
                    receipt={"messageId": p["client_message_id"], "activeTurnBehavior": "queue"})
elif op == "queue":
    observed.update(held=False, items=[])
elif op == "background":
    observed["items"] = []
elif op == "timeline":
    observed.update(epoch="fixture-epoch", reset=False, stale_cursor=False, gap=False,
                    has_older=False, has_newer=False, start_cursor=None, end_cursor=None,
                    entries=[{"kind": "user_message", "turn_id": "turn-" + call["payload"]["client_message_id"],
                              "message_ids": [call["payload"]["client_message_id"]]}
                             for call in calls if call["operation"] in {"execute", "followup"}])
else:
    observed["agent"] = agent
if os.environ.get("PASEO_TEST_FAIL_OPERATION") == op:
    sys.exit(1)
print(json.dumps({"version": 1, "operation": op, "attempt_id": request.get("attempt_id"), "binding_revision": request.get("binding_revision"), "ok": True, "observations": observed}))
