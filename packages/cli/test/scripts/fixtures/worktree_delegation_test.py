"""Real Git/filesystem boundaries; native phase authorization is tested separately."""
import argparse
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(sys.argv.pop(1)).resolve()))
from common import worktree_delegation as d
from common import worktree_delegation_contract as contract
from common import worktree_delegation_messages as messages
from common import worktree_delegation_transport as transport
from common import worktree_delegation_capsule as capsule
from common import task_continuity as continuity
from common.task_workflow import TaskWorkflowError, _assert_delegated_record_closed


class Delegation(unittest.TestCase):
    def test_inspection_consumes_every_page_and_rejects_incomplete_or_repeated_cursors(self):
        record = {"settings": {}}
        pages = [
            {"identity": {"pid": 1}, "agents": [], "page_info": {"next_cursor": "next", "complete": False}},
            {"identity": {"pid": 1}, "agents": [{"id": "late-writer"}], "page_info": {"next_cursor": None, "complete": True}},
        ]
        with patch.object(transport, "adapter", side_effect=pages) as native:
            results = list(d.inspection_pages(record, {}))
            self.assertEqual(results[-1]["agents"][0]["id"], "late-writer")
            self.assertEqual(native.call_args.args[2], {"page_size": 100, "cursor": "next"})
        for invalid in ({"agents": [], "page_info": {}},
                        {"agents": [], "page_info": {"next_cursor": "next", "complete": True}},
                        {**pages[1], "identity": {"pid": 2}}, pages[0]):
            with self.subTest(invalid=invalid), patch.object(transport, "adapter", side_effect=[pages[0], invalid]), self.assertRaises(TaskWorkflowError):
                list(d.inspection_pages(record, {}))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.target = self.root / "independent source"
        self.target.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.com")
        (self.target / "source.py").write_text("value = 1\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "base")
        self.child = self.root / ".trellis/tasks/planning/11-09-child"
        self.child.mkdir(parents=True)
        (self.child / "prd.md").write_text("contract\n")
        (self.child / "settings.json").write_text(json.dumps({"version": 1, "provider": "codex", "model": "native-model", "effort": "high", "mode": "full-access"}))
        (self.child / "requirements.json").write_text(json.dumps({"version": 1, "allowed_paths": ["source.py"], "required_tools": ["codegraph"]}))
        role = self.root / ".trellis/agents/delegated-worktree-primary-agent.md"
        role.parent.mkdir(parents=True)
        role.write_text("stable role\n")
        role.with_name("worktree-delegation-node.md").write_text("stable node method\n")
        self.auth = {"task_route_revision": "1", "implementation_authorization": {"contract_revision": "approved", "approval_ref": "approval.md"}}
        self.parent = {"id": "parent"}
        self.inputs = patch.object(contract, "task_inputs", return_value=({"id": "child"}, self.parent, self.auth, self.child.parent))
        self.inputs.start()
        self.addCleanup(self.inputs.stop)

    def git(self, *args, cwd=None):
        return subprocess.check_output(["git", *args], cwd=cwd or self.target, stderr=subprocess.PIPE, text=True).strip()

    def record(self):
        record = d.freeze(self.root, self.child, self.target, "node-branch", "main", "settings.json", "requirements.json")
        tree = self.root / "execution"
        self.git("worktree", "add", "-b", "node-branch", str(tree), "HEAD")
        record.update({"attempt_id": "a" * 32, "workspace_id": "workspace", "agent_id": "agent", "worktree_path": str(tree), "status": "running", "control_project_id": d.digest(str(self.root).encode()), "execution_permission": "preparation"})
        return record

    def report(self, record, kind="result"):
        report = {"version": 1, "kind": kind, "attempt_id": record["attempt_id"], "binding_revision": record["binding"]["binding_revision"], "base_commit": record["binding"]["base_commit"], "workspace_id": "workspace", "agent_id": "agent", "head_commit": self.git("rev-parse", "HEAD", cwd=record["worktree_path"]), "observations": {}, "limitations": [], "changed_paths": [], "source_commits": [], "checks": [], "remaining": []}
        directory = Path(record["worktree_path"]) / ".trellis-delegation" / record["attempt_id"]
        directory.mkdir(parents=True, exist_ok=True)
        (directory / f"{kind}.json").write_text(json.dumps(report))
        return report

    def modern_record(self):
        record = d.freeze(self.root, self.child, self.target, "main", "main",
                          "settings.json", "requirements.json", target_mode="directory")
        record.update({"attempt_id": "a" * 32, "agent_id": "11111111-1111-4111-8111-111111111111",
                       "workspace_id": "workspace", "worktree_path": str(self.target), "status": "running",
                       "control_project_id": d.digest(str(self.root).encode()), "control_task_name": self.child.name,
                       "execution_permission": "preparation", "inputs": [], "timeline_input_sources": True})
        return record

    def accepted_reuse_record(self):
        requirements = json.loads((self.child / "requirements.json").read_text())
        requirements.update(required_tools=[], reuse_history_visibility="accepted_chain")
        d.save(self.child / "requirements.json", requirements)
        previous = self.modern_record()
        previous.update(status="retired", launch_tools={},
                        checkout_git_dir=self.git("rev-parse", "--absolute-git-dir"),
                        owner_acceptance={"head_commit": previous["binding"]["base_commit"],
                            "timeline_endpoint": {"epoch": "epoch", "seq": 10}, "native_session_id": "native-session"},
                        closure_evidence={"disposition": "integrated", "native_closure": {
                            "observation": {"agent": {"status": "closed", "activeTurn": None}},
                            "queue": {"items": []}, "background": {"items": []}, "inputs_resolved": True}})
        return previous

    def agent_binding(self, record, *, agent_id=None):
        return {"id": agent_id or record["agent_id"], "workspaceId": record["workspace_id"],
                "cwd": record["worktree_path"], "labels": {
                    "trellis.attempt": record["attempt_id"], "trellis.control": record["control_project_id"],
                    "trellis.child": record["binding"]["child_task_id"]}}

    def native_inspection(self, record):
        return {"lifecycle": {"autoArchiveAfterMerge": False},
                "agents": [{**self.agent_binding(record), "provider": "codex", "status": "idle",
                            "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                            "thinkingOptionId": record["settings"]["effort"]}}],
                "workspaces": [{"id": record["workspace_id"], "workspaceDirectory": record["worktree_path"]}]}

    def modern_report(self, record, item, kind, batch=None):
        for current in record.get("inputs", []):
            if current["id"] not in (batch or [item["id"]]) or current.get("context_sha256"):
                continue
            directory = d.runtime_path(self.root, self.child.name).parent / "inputs" / record["attempt_id"] / current["id"]
            d.save(directory / "context.json", {
                "input_id": current["id"], "stage": current["stage"], "binding": record["binding"],
                "attempt_id": record["attempt_id"], "agent_id": record["agent_id"],
                "workspace_id": record["workspace_id"], "target": record["worktree_path"],
                "execution_permission": "preparation" if current["stage"] == "prepare" else "implementation",
                **({"candidate_policy": current["candidate_policy"]} if current.get("candidate_policy") else {})})
            (directory / "prompt.txt").write_text("fixture assigned input: " + current["id"])
            current.update(context_ref=str(directory / "context.json"), prompt_ref=str(directory / "prompt.txt"),
                           context_sha256=d.digest((directory / "context.json").read_bytes()),
                           prompt_sha256=d.digest((directory / "prompt.txt").read_bytes()))
        value = {"version": 2, "kind": kind, "attempt_id": record["attempt_id"],
                 "binding_revision": record["binding"]["binding_revision"],
                 "base_commit": record["binding"]["base_commit"], "head_commit": self.git("rev-parse", "HEAD"),
                 "workspace_id": "workspace", "agent_id": record["agent_id"], "observations": {},
                 "limitations": [], "input_ids": batch or [item["id"]], "missing": [],
                 "changed_paths": [], "source_commits": [], "checks": [], "remaining": []}
        if kind == "ready":
            value["observations"] = self.preparation_observations(record)
        path = self.target / ".trellis-delegation" / record["attempt_id"] / item["id"] / f"{kind}.json"
        d.save(path, value)
        return value

    def preparation_observations(self, record):
        tree = str(Path(record["worktree_path"]).resolve())
        observations = {
            "git": {"checkout": tree, "head_commit": record["binding"]["base_commit"]},
            "settings": {key: record["settings"][key] for key in ("provider", "model", "effort", "mode")},
        }
        for requirement, group in (("required_rules", "rules"), ("required_skills", "skills"),
                                   ("required_tools", "tools")):
            observations[group] = {
                key: {"status": "passed", "locator": "fixture:isolated-observation",
                      "summary": "Synthetic preparation result.",
                      **({"checkout": tree, "probe": "fixture query at the approved checkout"} if group == "tools" else {})}
                for key in record["requirements"].get(requirement, [])}
        return observations

    def native_creation_failure(self, record, kind):
        return {"kind": kind, "idempotencyKey": record[f"{kind}_creation_key"], "revision": 2,
                "phase": "failed", "failedStage": kind, "outcomeUnknown": False,
                "agentId": record.get("agent_id") if kind == "agent" else None,
                "workspaceId": record.get("workspace_id") if kind == "agent" else record["workspace_creation_id"]}

    def test_capsule_pages_current_rows_and_prioritizes_active_over_retired(self):
        record = self.modern_record()
        children = []
        for i in range(129):
            child = self.child.with_name(f"child-{i}")
            children.append((child, {"id": child.name}, {**record,
                "status": "retired" if i < 128 else "running", "attempt_id": f"{i:032x}"}))
        active = SimpleNamespace(error=None, stale=False, task_path=str(self.child))
        view = SimpleNamespace(thread="controller", server_id="same-host", archive=None, view_version=2)
        with patch.object(capsule, "get_repo_root", return_value=self.root), \
                patch.object(capsule, "_task_dir", return_value=self.child), \
                patch.object(capsule, "_load", return_value=({"id": "parent"}, {})), \
                patch.object(capsule, "resolve_active_task", return_value=active), \
                patch.object(capsule, "_rows", return_value=children):
            result = capsule.capsule(view)
        self.assertTrue(result["more"])
        self.assertEqual(len(result["rows"]), 128)
        self.assertEqual(result["rows"][0]["childId"], "child-128")
        self.assertEqual(result["activeCoverage"], "complete")
        self.assertFalse(result["currentMore"])
        self.assertTrue(result["historyMore"])

    def test_capsule_pages_201_history_rows_without_obscuring_current_activity(self):
        record = self.modern_record()
        children = []
        for i in range(202):
            child = self.child.with_name(f"child-{i:03}")
            binding = {**record["binding"], "child_task_id": child.name, "package_id": f"package-{i:03}"}
            binding["binding_revision"] = d.digest({k: v for k, v in binding.items() if k != "binding_revision"})
            children.append((child, {"id": child.name}, {**record, "binding": binding,
                "status": "running" if i == 201 else "retired", "attempt_id": f"{i:032x}"}))
        active = SimpleNamespace(error=None, stale=False, task_path=str(self.child))
        view = SimpleNamespace(thread="controller", server_id="same-host", archive=None, view_version=2)
        with patch.object(capsule, "get_repo_root", return_value=self.root), \
                patch.object(capsule, "_task_dir", return_value=self.child), \
                patch.object(capsule, "_load", return_value=({"id": "parent"}, {})), \
                patch.object(capsule, "resolve_active_task", return_value=active), \
                patch.object(capsule, "_rows", return_value=children):
            current = capsule.capsule(view)
            first = capsule.capsule(SimpleNamespace(**vars(view), history_page=1))
            second = capsule.capsule(SimpleNamespace(**vars(view), history_page=2))
            self.assertEqual(current["activeCoverage"], "complete")
            self.assertFalse(current["currentMore"])
            self.assertEqual(current["rows"][0]["packageId"], "package-201")
            self.assertEqual((len(first["rows"]), first["historyMore"], first["historyPage"]), (128, True, 1))
            self.assertEqual((len(second["rows"]), second["historyMore"], second["historyPage"]), (73, False, 2))
            self.assertTrue(all(row["stage"] == "retained" for row in first["rows"] + second["rows"]))
            self.assertEqual(len({row["packageId"] for row in first["rows"] + second["rows"]}), 201)
            for page in (0, 10001, True):
                with self.assertRaisesRegex(TaskWorkflowError, "history page"):
                    capsule.capsule(SimpleNamespace(**vars(view), history_page=page))
            for child, meta, current_record in children:
                current_record["status"] = "running"
            current = capsule.capsule(view)
            self.assertEqual((len(current["rows"]), current["activeCoverage"], current["currentMore"]),
                             (128, "partial", True))

    def test_capsule_history_scopes_hosts_and_keeps_history_budget_failure_out_of_current_coverage(self):
        record = self.modern_record()
        record["daemon_identity"] = {"server_id": "same-host"}
        binding = {**record["binding"], "package_id": "old-package"}
        binding["binding_revision"] = d.digest({k: v for k, v in binding.items() if k != "binding_revision"})
        previous = {**record, "status": "retired", "binding": binding, "attempt_id": "b" * 32}
        location = d.runtime_path(self.root, self.child.name).with_name("retired-" + "b" * 32 + ".json")
        d.save(location, {**previous, "daemon_identity": {"server_id": "another-host"}})
        active = SimpleNamespace(error=None, stale=False, task_path=str(self.child))
        view = SimpleNamespace(thread="controller", server_id="same-host", archive=None, view_version=2)
        with patch.object(capsule, "get_repo_root", return_value=self.root), \
                patch.object(capsule, "_task_dir", return_value=self.child), \
                patch.object(capsule, "_load", return_value=({"id": "parent"}, {})), \
                patch.object(capsule, "resolve_active_task", return_value=active), \
                patch.object(capsule, "_rows", return_value=[(self.child, {"id": "child"}, record)]):
            self.assertEqual(capsule.capsule(SimpleNamespace(**vars(view), history_page=1))["rows"], [])
            d.save(location, previous)
            matching = capsule.capsule(SimpleNamespace(**vars(view), history_page=1))
            self.assertEqual(matching["rows"][0]["packageId"], "old-package")
            self.assertEqual(matching["rows"][0]["serverId"], "same-host")
            self.assertIsNone(matching["rows"][0]["agentId"])
            with location.open("wb") as stream:
                stream.truncate(8 * 1024 * 1024 + 1)
            current = capsule.capsule(view)
            self.assertEqual(current["activeCoverage"], "complete")
            self.assertEqual(current["historyCoverage"], "partial")
            self.assertEqual(len(current["rows"]), 1)

    def test_capsule_projects_current_native_state_and_leaves_archive_to_the_user(self):
        record = self.modern_record()
        closure = {"observation": {"agent": {"id": record["agent_id"], "status": "closed"}},
                   "queue": {"items": []}, "background": {"items": []}, "inputs_resolved": True}
        record.update({"status": "retired", "execution_permission": "none",
                       "daemon_identity": {"server_id": "same-host"},
                       "closure_evidence": {"native_closure": closure},
                       "result_evidence": {"head_commit": "a" * 40, "checks": [{"raw_log": "private"}],
                                           "limitations": [], "remaining": []},
                       "owner_acceptance": {"attempt_id": record["attempt_id"],
                                            "binding_revision": record["binding"]["binding_revision"], "head_commit": "head"}})
        parent = self.child.with_name("11-09-parent")
        parent.mkdir()
        d.save(parent / "task.json", {"id": "parent", "children": [self.child.name], "meta": {}})
        d.save(self.child / "task.json", {"id": "child", "parent": parent.name, "title": "fixture", "meta": {}})
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        view = SimpleNamespace(thread="controller", server_id="same-host", task=None, archive=None)
        active = SimpleNamespace(error=None, stale=False, task_path=str(parent))
        with patch.object(capsule, "get_repo_root", return_value=self.root), \
                patch("common.task_workflow.get_repo_root", return_value=self.root), \
                patch.object(capsule, "resolve_active_task", return_value=active) as resolve, \
                patch.object(capsule, "adapter") as native:
            out = capsule.capsule(view)
            self.assertEqual(out["rows"][0]["stage"], "integrated")
            self.assertFalse(out["rows"][0]["archiveable"])
            self.assertNotIn("daemon_identity", json.dumps(out))
            self.assertNotIn("private", json.dumps(out))
            self.assertEqual(out["rows"][0]["review"], {"headCommit": "a" * 40, "checks": 1,
                                                         "limitations": 0, "remaining": 0})
            activity = capsule.capsule(SimpleNamespace(**vars(view), view_version=2))
            self.assertEqual((activity["version"], activity["owner"], activity["controller"], activity["coverage"]),
                             (2, "controller", "parent", "complete"))
            projected = activity["rows"][0]
            self.assertEqual((projected["childId"], projected["binding"], projected["serverId"]),
                             ("child", record["binding"]["binding_revision"], "same-host"))
            self.assertFalse(projected["reconciling"])
            for stage, delivery, foreign, expected in (
                ("execute", "consumed", False, "this-turn"),
                ("prepare", "consumed", False, None),
                ("followup", "queued", False, None),
                ("execute", "consumed", True, None),
            ):
                item = {"id": "input", "stage": stage, "delivery": delivery,
                        "foreign_input": foreign, "turn_id": "this-turn"}
                d.save(path, {**record, "status": "running", "execution_permission": "implementation", "inputs": [item]})
                active_row = capsule.capsule(SimpleNamespace(**vars(view), view_version=2))["rows"][0]
                self.assertEqual(active_row.get("executionTurnId"), expected)
                self.assertNotIn("executionTurnId", capsule.capsule(view)["rows"][0])
            for fields, stage, reconciling in (
                ({"intent": "prepare-workspace"}, "preparing", True),
                ({"intent": "send_pending", "inputs": [{"id": "first", "delivery": "queued"}]}, "pending", True),
                ({"cancel_requested": True, "pending_retirement": {"disposition": "integrated"}}, "blocked", True),
            ):
                d.save(path, {**record, "status": "starting", **fields})
                activity = capsule.capsule(SimpleNamespace(**vars(view), view_version=2))
                row = activity["rows"][0]
                self.assertEqual((row["stage"], row["reconciling"]), (stage, reconciling))
            d.save(path, record)
            old_id = "b" * 32
            old_closure = {**closure, "observation": {"agent": {"id": "old-agent", "status": "closed"}}}
            d.save(path.with_name(f"retired-{old_id}.json"), {
                **record, "attempt_id": old_id, "agent_id": "old-agent",
                "closure_evidence": {"native_closure": old_closure},
                "owner_acceptance": {**record["owner_acceptance"], "attempt_id": old_id},
            })
            history = capsule.capsule(SimpleNamespace(**vars(view), view_version=2))["rows"][1]
            self.assertEqual((history["attempt"], history["stage"], history["agentId"]), (old_id, "integrated", None))
            resolve.assert_called_with(self.root, {"session_id": "controller"}, "codex", allow_environment_context=False)
            archive = SimpleNamespace(**{**vars(view), "task": self.child.name, "archive": "b" * 32})
            with self.assertRaises(TaskWorkflowError):
                capsule.capsule(archive)
            archive.archive = record["attempt_id"]
            resolve.return_value = SimpleNamespace(error=None, stale=False, task_path=None)
            try:
                with self.assertRaises(TaskWorkflowError):
                    capsule.capsule(archive)
            finally:
                resolve.return_value = active
            with self.assertRaisesRegex(TaskWorkflowError, "Use the native Paseo menu"):
                capsule.capsule(archive)
            native.assert_not_called()
            with_history = {**record, "archive_receipt": {"archived_at": "old"}}
            d.save(path, with_history)
            current = {"id": record["agent_id"], "workspaceId": record["workspace_id"], "archivedAt": None}
            native.return_value = {"agent": current}
            self.assertEqual(capsule.capsule(view)["rows"][0]["agentId"], record["agent_id"])
            self.assertFalse(capsule.capsule(view)["rows"][0]["archived"])
            native.return_value = {"agent": {**current, "archivedAt": "current"}}
            self.assertTrue(capsule.capsule(view)["rows"][0]["archived"])
            d.save(path, {**with_history, "daemon_identity": {"server_id": "other-host"}})
            self.assertEqual(capsule.capsule(view)["rows"], [])
            self.assertTrue(all(call.args[1] == "observe" for call in native.call_args_list))

    def test_capsule_does_not_erase_unclosed_legacy_runtime_or_metadata(self):
        record = self.modern_record()
        record["binding"]["format_version"] = 2
        parent = self.child.with_name("11-09-parent")
        parent.mkdir()
        d.save(parent / "task.json", {"id": "parent", "children": [self.child.name], "meta": {}})
        active = SimpleNamespace(error=None, stale=False, task_path=str(parent))
        view = SimpleNamespace(thread="controller", server_id="same-host", archive=None, view_version=2)
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(capsule, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch.object(capsule, "resolve_active_task", return_value=active):
            for storage in ("runtime", "metadata"):
                for state in ("running", "retired", None):
                    path.unlink(missing_ok=True)
                    legacy = {**record, "status": state,
                              "closure_evidence": {"observation": {"agent": {"status": "closed"}}}}
                    child = {"id": "child", "parent": parent.name, "meta": {}}
                    if state is not None:
                        if storage == "runtime":
                            d.save(path, legacy)
                        else:
                            child["meta"]["delegated_worktree_execution_record"] = legacy
                    d.save(self.child / "task.json", child)
                    with self.subTest(storage=storage, state=state):
                        result = capsule.capsule(view)
                        self.assertEqual(result["rows"], [])
                        self.assertEqual(result["coverage"], "partial" if state == "running" else "complete")

    def native_delivery(self, record, *, turn="turn", queued=(), foreign=False):
        def native(_record, operation, payload):
            if operation == "queue":
                return {"held": False, "items": [{"id": key} for key in queued]}
            if operation == "timeline":
                entries = [{"kind": "user_message", "message_ids": [item["id"]], "seq_start": index,
                            "turn_id": turn or item.get("turn_id") or item["id"]}
                           for index, item in enumerate(record.get("inputs", [])) if item["id"] not in queued]
                if foreign:
                    entries.append({"kind": "user_message", "message_ids": ["foreign"], "turn_id": turn})
                return {"epoch": "epoch", "entries": entries, "reset": False, "stale_cursor": False,
                        "gap": False, "has_older": False, "has_newer": False}
            if operation in {"execute", "followup"}:
                return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}
            raise AssertionError(operation)
        return native

    def closed_native(self, record, observation):
        def native(current, operation, payload):
            if operation in {"timeline", "queue"}:
                return self.native_delivery(record)(current, operation, payload)
            if operation == "background":
                return {"items": []}
            return observation
        return native

    def test_package_attachment_binds_exact_child_and_rejects_unapproved_or_cyclic_packages(self):
        record = self.modern_record()
        binding = record["binding"]
        item = {"id": "package", "child_task_id": "child", "target_repo": str(self.target),
                **{key: binding[key] for key in ("target_mode", "execution_branch", "integration_branch",
                                                  "contract_sha256", "requirements_sha256")},
                "dependencies": []}
        attachment = self.child.parent / "delegation-packages.json"
        manifest = {"version": 1, "packages": [item], "max_active": 2}
        d.save(attachment, manifest)
        self.auth["phases"] = {"solution_design_and_convergence": {
            "status": "accepted", "artifact_refs": [attachment.name]}}
        d.attach_package(self.child, record, attachment.name)
        self.assertEqual(record["binding"]["package_id"], "package")
        self.assertEqual(record["package_manifest"], manifest)
        for change, expected in (
            ({"target_repo": "/other"}, "do not match"),
            ({"dependencies": ["missing"]}, "unknown identity"),
            ({"dependencies": ["package"]}, "cycle"),
        ):
            d.save(attachment, {"version": 1, "packages": [{**item, **change}]})
            with self.subTest(change=change), self.assertRaisesRegex(TaskWorkflowError, expected):
                d.attach_package(self.child, record, attachment.name)
        second = {**item, "id": "second", "dependencies": ["package"]}
        d.save(attachment, {"version": 1, "packages": [item, second]})
        with self.assertRaisesRegex(TaskWorkflowError, "same child"):
            d.attach_package(self.child, record, attachment.name, "second")
        second["dependencies"] = []
        d.save(attachment, {"version": 1, "packages": [item, second]})
        d.attach_package(self.child, record, attachment.name, "second")
        self.assertEqual(record["binding"]["package_id"], "second")
        d.save(attachment, manifest)
        self.auth["phases"] = {"goal_exploration_and_requirements": {
            "status": "accepted", "artifact_refs": [attachment.name]}}
        d.attach_package(self.child, record, attachment.name)
        self.assertEqual(record["binding"]["package_id"], "package")
        self.auth["phases"]["solution_design_and_convergence"] = {
            "status": "skipped", "artifact_refs": ["unaccepted.json"]}
        d.attach_package(self.child, record, attachment.name)
        with self.assertRaisesRegex(TaskWorkflowError, "accepted parent"):
            d.attach_package(self.child, record, "unaccepted.json")
        self.auth["phases"]["solution_design_and_convergence"]["status"] = "accepted"
        with self.assertRaisesRegex(TaskWorkflowError, "accepted parent"):
            d.attach_package(self.child, record, attachment.name)
        self.auth["phases"]["solution_design_and_convergence"]["status"] = "active"
        with self.assertRaisesRegex(TaskWorkflowError, "accepted parent"):
            d.attach_package(self.child, record, attachment.name)
        self.auth["phases"] = {}
        with self.assertRaisesRegex(TaskWorkflowError, "accepted parent"):
            d.attach_package(self.child, record, attachment.name)

    def test_binding_covers_the_whole_accepted_basis_but_not_implementation_progress(self):
        self.auth["phases"] = {
            "solution_design_and_convergence": {
                "status": "accepted", "artifact_revision": "a" * 64, "result_revision": "1"},
            "task_implementation": {"status": "active", "input_revision": "3"},
        }
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        self.auth["input_revision"] = "4"
        self.auth["phases"]["task_implementation"]["input_revision"] = "4"
        self.assertEqual(d.current(self.root, self.child)[0], record)
        for phase_change in ({"artifact_revision": "b" * 64}, {"result_revision": "2"}):
            original = dict(self.auth["phases"]["solution_design_and_convergence"])
            self.auth["phases"]["solution_design_and_convergence"].update(phase_change)
            with self.subTest(change=phase_change), self.assertRaisesRegex(TaskWorkflowError, "frozen input"):
                d.current(self.root, self.child)
            self.auth["phases"]["solution_design_and_convergence"] = original
        self.auth["implementation_authorization"]["approval_ref"] = "another-approval.md"
        with self.assertRaisesRegex(TaskWorkflowError, "frozen input"):
            d.current(self.root, self.child)

    def test_same_slug_on_different_dates_cannot_substitute_for_an_approved_child(self):
        parent = {"id": "parent", "children": [self.child.name]}
        d.save(self.child / "task.json", {"id": "child", "meta": {}})
        self.assertEqual(contract.approved_children(self.root, parent), {"child": self.child})
        duplicate = self.child.with_name("11-10-child")
        duplicate.mkdir()
        d.save(duplicate / "task.json", {"id": "child", "meta": {}})
        parent["children"].append(duplicate.name)
        with self.assertRaisesRegex(TaskWorkflowError, "ambiguous"):
            contract.approved_children(self.root, parent)

    def test_checkout_claim_excludes_another_control_root_and_does_not_release_on_idle(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        original_git_dir = record["checkout_git_dir"]
        record["worktree_path"] = str(self.root)
        with self.assertRaises(TaskWorkflowError):
            d.checkout_claim(record, path, check=True)
        record["worktree_path"] = str(self.target)
        self.assertEqual(record["checkout_git_dir"], original_git_dir)
        foreign = copy.deepcopy(record)
        foreign["control_project_id"] = "another-controller"
        foreign["status"] = "idle"
        with self.assertRaisesRegex(TaskWorkflowError, "another controller"):
            d.checkout_claim(foreign, path)
        d.checkout_claim(record, path, release=True)
        self.assertEqual(record["checkout_claim_observation"], {"state": "released", "release_proven": True})
        self.assertFalse(d.checkout_claim(record, path, check=True, retirement_pending=True))
        self.assertEqual(record["checkout_claim_observation"]["release_proven"], True)
        d.checkout_claim(foreign, path)
        self.assertFalse(d.checkout_claim(record, path, check=True, retirement_pending=True))
        self.assertEqual(record["checkout_claim_observation"], {"state": "foreign", "release_proven": True})

    def test_missing_claim_does_not_become_a_release_receipt_or_delete_a_foreign_claim(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        claim = Path(record["checkout_git_dir"]) / "trellis-delegation-owner.json"
        claim.unlink()
        self.assertFalse(d.checkout_claim(record, path, check=True, retirement_pending=True))
        self.assertEqual(record["checkout_claim_observation"], {"state": "missing", "release_proven": False})
        foreign = {**record, "attempt_id": "another-owner"}
        d.checkout_claim(foreign, path)
        saved = claim.read_bytes()
        self.assertFalse(d.checkout_claim(record, path, release=True, retirement_pending=True))
        self.assertEqual(record["checkout_claim_observation"], {"state": "foreign", "release_proven": False})
        self.assertEqual(claim.read_bytes(), saved)

    def test_package_dependencies_capacity_and_resources_have_distinct_admission(self):
        record, upstream, upstream_child, commit = self.dependency_fixture()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        other = d.runtime_path(self.root, upstream_child.name)
        with self.assertRaisesRegex(TaskWorkflowError, "owner-accepted"):
            d.package_admission(self.root, self.child, record, path)
        upstream["closure_evidence"]["disposition"] = "retained"
        d.save(other, upstream)
        with self.assertRaisesRegex(TaskWorkflowError, "owner-accepted"):
            d.package_admission(self.root, self.child, record, path)
        upstream["closure_evidence"]["disposition"] = "integrated"
        d.save(other, upstream)
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_commits"], [commit])
        upstream["owner_acceptance"]["head_commit"] = "0" * 40
        d.save(other, upstream)
        with self.assertRaisesRegex(TaskWorkflowError, "acceptance does not identify"):
            d.package_admission(self.root, self.child, record, path)
        upstream["owner_acceptance"]["head_commit"] = commit
        d.save(other, upstream)
        self.git("update-ref", "refs/heads/main", upstream["binding"]["base_commit"])
        with self.assertRaisesRegex(TaskWorkflowError, "merge-base"):
            d.package_admission(self.root, self.child, record, path)
        self.git("update-ref", "refs/heads/main", commit)
        active = copy.deepcopy(upstream)
        active.update(status="running", package={"exclusive_resources": ["db"]})
        d.save(d.runtime_path(self.root, "active"), active)
        with self.assertRaisesRegex(TaskWorkflowError, "capacity"):
            d.package_admission(self.root, self.child, record, path, allocate=True)
        record["package_manifest"].pop("max_active")
        with self.assertRaisesRegex(TaskWorkflowError, "exclusive resource"):
            d.package_admission(self.root, self.child, record, path, allocate=True)
        self.auth["route_dependency_admission"]["admission_state"] = "blocked"
        with self.assertRaisesRegex(TaskWorkflowError, "admission"):
            d.package_admission(self.root, self.child, record, path)

    def dependency_fixture(self, *, other_repo=False):
        producer = self.modern_record()
        target = self.target
        if other_repo:
            target = self.root / "producer"
            target.mkdir()
            for args in (("init", "-b", "main"), ("config", "user.name", "Fixture"),
                         ("config", "user.email", "fixture@example.com")):
                self.git(*args, cwd=target)
            (target / "source.py").write_text("producer = 1\n")
            self.git("add", "source.py", cwd=target)
            self.git("-c", "commit.gpgsign=false", "commit", "-m", "producer base", cwd=target)
            producer["binding"].update(target_locator=str(target), base_commit=self.git("rev-parse", "HEAD", cwd=target))
            producer["target_identity"] = d.identity(target)
        (target / "source.py").write_text("value = 2\n")
        self.git("add", "source.py", cwd=target)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "upstream delivery", cwd=target)
        commit = self.git("rev-parse", "HEAD", cwd=target)
        record = self.modern_record()
        upstream_child = self.child.with_name("11-09-upstream")
        upstream_child.mkdir()
        d.save(upstream_child / "task.json", {"id": "upstream", "meta": {}})
        d.save(self.child / "task.json", {"id": "child", "meta": {}})
        self.parent["children"] = [self.child.name, upstream_child.name]
        def package(binding, key, child):
            return {"id": key, "child_task_id": child, "target_repo": binding["target_locator"],
                    **{name: binding[name] for name in ("target_mode", "execution_branch", "integration_branch",
                                                        "contract_sha256", "requirements_sha256")},
                    "dependencies": ["up"] if key == "down" else [], "exclusive_resources": ["db"]}
        up = package(producer["binding"], "up", "upstream")
        down = package(record["binding"], "down", "child")
        manifest = {"version": 1, "packages": [up, down], "max_active": 1}
        for current, item, child in ((producer, up, upstream_child), (record, down, self.child)):
            current.update(package=item, package_manifest=copy.deepcopy(manifest))
            current["binding"].update(child_task_id=item["child_task_id"], child_task_name=child.name,
                                      package_id=item["id"], package_ref="packages.json", package_sha256=d.digest(manifest))
            current["binding"]["binding_revision"] = d.digest({key: value for key, value in current["binding"].items() if key != "binding_revision"})
        source = {"version": 1, "kind": "owner_result", "attempt_id": producer["attempt_id"],
                  "binding_revision": producer["binding"]["binding_revision"], "head_commit": commit,
                  "remaining": [], "source_commits": [commit]}
        d.save(upstream_child / "owner-result.json", source)
        producer.update(status="retired", closure_evidence={"disposition": "integrated", "owner_result": source,
            "native_closure": {"observation": {"agent": {"status": "closed"}},
                               "queue": {"items": []}, "background": {"items": []}, "inputs_resolved": True}},
            owner_acceptance={"version": 1, "origin": "owner_takeover", "attempt_id": producer["attempt_id"],
                              "binding_revision": producer["binding"]["binding_revision"], "head_commit": commit,
                              "result_revision": d.digest(source), "source_commits": [commit],
                              "acceptance_ref": "owner-result.json"})
        self.auth["route_dependency_admission"] = {"admission_state": "ready", "task_route_revision": "1",
                                                  "evidence_refs": ["native.md"],
                                                  "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        return record, producer, upstream_child, commit

    def test_cross_repository_delivery_grants_no_git_scope_exemption(self):
        record, upstream, child, _ = self.dependency_fixture(other_repo=True)
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        d.save(d.runtime_path(self.root, child.name), upstream)
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_heads"], [])
        self.assertEqual(record["dependency_commits"], [])

    def test_current_dependency_tree_rejects_reverts_but_keeps_authorized_consumer_changes(self):
        record, upstream, child, commit = self.dependency_fixture()
        integration = contract.integration_snapshot(upstream, upstream["closure_evidence"]["owner_result"])
        upstream["owner_acceptance"]["integration"] = integration
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        d.save(d.runtime_path(self.root, child.name), upstream)
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_deliveries"][0]["integration"], integration)
        (self.target / "source.py").write_text("value = 'authorized downstream update'\n")
        self.git("add", "source.py")
        self.git("commit", "-m", "downstream update")
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_heads"], [commit])
        fresh = {**record, "dependency_deliveries": None}
        fresh.pop("dependency_deliveries")
        with self.assertRaisesRegex(TaskWorkflowError, "no longer preserves"):
            d.package_admission(self.root, self.child, fresh, path)
        record["requirements"]["allowed_paths"] = ["another.py"]
        with self.assertRaisesRegex(TaskWorkflowError, "authorized paths"):
            d.package_admission(self.root, self.child, record, path)
        record["requirements"]["allowed_paths"] = ["source.py"]
        consumer = copy.deepcopy(record)
        self.git("worktree", "add", "-b", "downstream-frozen", str(self.root / "downstream"), "HEAD")
        consumer["worktree_path"] = str(self.root / "downstream")
        consumer["binding"]["target_mode"] = "worktree"
        consumer["binding"]["execution_branch"] = "downstream-frozen"
        consumer["binding"]["execution_ref"] = "refs/heads/downstream-frozen"
        (self.target / "source.py").write_text("external revert must not borrow downstream approval\n")
        self.git("add", "source.py")
        self.git("commit", "-m", "external divergence")
        with self.assertRaisesRegex(TaskWorkflowError, "no longer preserves"):
            contract.verify_integrated_delivery(upstream, upstream["closure_evidence"]["owner_result"], consumer=consumer)

    def test_integration_tree_requires_explicit_review_for_changed_tree_or_resolved_paths(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        (tree / "source.py").write_text("value = 'delivered'\n")
        self.git("add", "source.py", cwd=tree)
        self.git("commit", "-m", "source delivery", cwd=tree)
        source = self.report(record)
        head = source["head_commit"]
        self.git("merge", "--ff-only", head)
        snapshot = contract.integration_snapshot(record, source)
        contract.require_integration_review(record, source, snapshot, None)
        record["owner_acceptance"] = {"integration": snapshot}
        for invalid in ({}, [], {"head_commit": head, "tree": "not-a-tree"}):
            record["owner_acceptance"]["integration"] = invalid
            with self.subTest(invalid=invalid), self.assertRaisesRegex(TaskWorkflowError, "identity is malformed"):
                contract.verify_integrated_delivery(record, source)
        record["owner_acceptance"]["integration"] = snapshot
        (self.target / "independent.md").write_text("Unrelated integration change\n")
        self.git("add", "independent.md")
        self.git("commit", "-m", "unrelated successor")
        contract.verify_integrated_delivery(record, source)
        snapshot = contract.integration_snapshot(record, source)
        self.assertEqual(snapshot["different_source_paths"], [])
        with self.assertRaisesRegex(TaskWorkflowError, "passing integration checks required"):
            contract.require_integration_review(record, source, snapshot, None)
        check = {"name": "native integration check", "status": "passed"}
        contract.require_integration_review(record, source, snapshot, {"resolutions": {}, "checks": [check]})
        (self.target / "source.py").write_text("value = 1\n")
        self.git("add", "source.py")
        self.git("commit", "-m", "partial revert with ancestry retained")
        self.git("merge-base", "--is-ancestor", head, "refs/heads/main")
        with self.assertRaisesRegex(TaskWorkflowError, "no longer preserves"):
            contract.verify_integrated_delivery(record, source)
        snapshot = contract.integration_snapshot(record, source)
        self.assertEqual(snapshot["different_source_paths"], ["source.py"])
        with self.assertRaisesRegex(TaskWorkflowError, "resolve every differing"):
            contract.require_integration_review(record, source, snapshot, {"resolutions": {}, "checks": [check]})
        contract.require_integration_review(record, source, snapshot, {
            "resolutions": {"source.py": "Explicitly reviewed integration adaptation"}, "checks": [check]})

    def test_dependency_identity_does_not_match_another_attachment_route_or_child(self):
        record, upstream, child, _ = self.dependency_fixture()
        path = d.runtime_path(self.root, self.child.name)
        other = d.runtime_path(self.root, child.name)
        for key, changed in (("package_ref", "other.json"), ("package_sha256", "b" * 64),
                             ("parent_route_revision", "2"), ("parent_authorization_revision", "b" * 64),
                             ("approval_ref", "other-approval"), ("child_task_name", "11-10-upstream"),
                             ("child_task_id", "different-child")):
            changed_record = copy.deepcopy(upstream)
            changed_record["binding"][key] = changed
            d.save(other, changed_record)
            with self.subTest(field=key), self.assertRaisesRegex(TaskWorkflowError, "owner-accepted"):
                d.package_admission(self.root, self.child, record, path)
        d.save(other, upstream)
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_deliveries"][0]["attempt_id"], upstream["attempt_id"])

    def test_dependency_freezes_its_delivery_and_can_read_only_that_retired_history(self):
        record, upstream, child, _ = self.dependency_fixture()
        path = d.runtime_path(self.root, self.child.name)
        other = d.runtime_path(self.root, child.name)
        d.save(other, upstream)
        d.package_admission(self.root, self.child, record, path)
        original = copy.deepcopy(record["dependency_deliveries"])
        d.save(other.with_name(f"retired-{upstream['attempt_id']}.json"), upstream)
        d.save(other, {**upstream, "status": "bound"})
        d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_deliveries"], original)
        source = upstream["closure_evidence"]["owner_result"]
        changed = {**source, "attempt_id": "b" * 32}
        d.save(child / "owner-result-new.json", changed)
        replacement = copy.deepcopy(upstream)
        replacement.update(attempt_id="b" * 32)
        replacement["closure_evidence"]["owner_result"] = changed
        replacement["owner_acceptance"].update(attempt_id="b" * 32, result_revision=d.digest(changed),
                                                acceptance_ref="owner-result-new.json")
        d.save(other, replacement)
        with self.assertRaisesRegex(TaskWorkflowError, "replaced"):
            d.package_admission(self.root, self.child, record, path)
        self.assertEqual(record["dependency_deliveries"], original)

    def test_preparation_requires_actual_sources_probes_and_the_approved_checkout(self):
        record = self.modern_record()
        record["requirements"].update(required_rules=["AGENTS.md"], required_skills=["cmake"])
        ready = {"observations": self.preparation_observations(record), "missing": []}
        contract.require_preparation(record, ready)
        for invalid in (
                {},
                {**ready["observations"], "rules": {}},
                {**ready["observations"], "skills": {}},
                {**ready["observations"], "tools": {"codegraph": {"status": "passed", "locator": "/bin/codegraph"}}},
                {**ready["observations"], "tools": {"codegraph": {
                    **ready["observations"]["tools"]["codegraph"], "checkout": str(self.root / "sibling")}}},
                {**ready["observations"], "settings": {**record["settings"], "model": "other"}},
        ):
            with self.subTest(observations=invalid), self.assertRaises(TaskWorkflowError):
                contract.require_preparation(record, {"observations": invalid, "missing": []})

    def test_empty_ready_and_pending_retirement_cannot_send_business_input(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "turn"}
        record["inputs"] = [prep]
        ready = self.modern_report(record, prep, "ready")
        file = self.target / ".trellis-delegation" / record["attempt_id"] / "prep/ready.json"
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "idle", "runtimeInfo": {
            "model": record["settings"]["model"], "modeId": "full-access", "thinkingOptionId": "high"}}
        with patch.object(messages, "package_admission"), \
                patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
            for invalid in ("empty", "sibling", "retiring"):
                candidate = copy.deepcopy(ready)
                if invalid == "empty":
                    candidate["observations"] = {}
                elif invalid == "sibling":
                    candidate["observations"]["tools"]["codegraph"]["checkout"] = str(self.root / "sibling")
                else:
                    record["pending_retirement"] = {"disposition": "integrated"}
                d.save(file, candidate)
                def unexpected(*_):
                    self.fail("invalid preparation must not send or probe native input")
                with self.subTest(case=invalid), self.assertRaises(TaskWorkflowError):
                    d.send_input(self.root, self.child, record, path, "execute", rpc=unexpected)
                self.assertEqual(record["inputs"], [prep])
                self.assertEqual(record["execution_permission"], "preparation")

    def test_one_check_record_cannot_count_as_two_approved_checks_via_aliases(self):
        record = {"requirements": {"checks": ["lint", "test"]}}
        with self.assertRaisesRegex(TaskWorkflowError, "two distinct"):
            contract.require_package_checks(record, {"checks": [
                {"command": "lint", "name": "test", "status": "passed"}]})
        contract.require_package_checks(record, {"checks": [
            {"command": "lint", "name": "lint", "status": "passed"},
            {"command": "runner --test", "name": "test", "status": "passed"}]})

    def test_wait_only_observes_pending_retirement_and_cannot_execute_after_revocation(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "turn"}
        record["inputs"] = [prep]
        self.modern_report(record, prep, "ready")
        path = d.runtime_path(self.root, self.child.name)
        record["pending_retirement"] = {"disposition": "retained"}
        d.save(path, record)
        calls = []
        def native(_record, operation, _payload):
            calls.append(operation)
            return {"agent": {"id": record["agent_id"], "status": "idle"}}
        args = argparse.Namespace(child_task=str(self.child), timeout_ms=1)
        with patch.object(d, "get_repo_root", return_value=self.root), \
                patch("common.task_workflow._task_dir", return_value=self.child), \
                patch.object(d, "controller_transaction", return_value=contextlib.nullcontext(native)), \
                patch.object(d, "current", return_value=(record, path)), \
                patch.object(d, "refresh_delivery"), \
                patch.object(messages, "package_admission", side_effect=TaskWorkflowError("WITHHELD", "authority withdrawn")) as admission, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(d.wait_for_node(args), 0)
            admission.assert_not_called()
            record.pop("pending_retirement")
            with self.assertRaisesRegex(TaskWorkflowError, "authority withdrawn"):
                d.wait_for_node(args)
        self.assertEqual(calls, ["wait", "wait"])
        self.assertEqual(record["inputs"], [prep])

    def test_native_batch_candidates_do_not_reuse_same_head_results(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        first = {"id": "first", "stage": "execute", "delivery": "unknown"}
        second = {"id": "second", "stage": "followup", "delivery": "unknown"}
        record["inputs"] = [first]
        self.modern_report(record, first, "result")
        with self.assertRaisesRegex(TaskWorkflowError, "consumption evidence"):
            d.candidate(record, "result")
        d.refresh_delivery(record, path, rpc=self.native_delivery(record))
        self.assertIsNotNone(d.candidate(record, "result"))
        record["inputs"].append(second)
        self.assertIsNone(d.candidate(record, "result"), "same HEAD must not expose the old input's report")
        d.refresh_delivery(record, path, rpc=self.native_delivery(record))
        self.modern_report(record, second, "result", ["first", "second"])
        # Two conflicting reports cannot claim the same native batch.
        with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
            d.candidate(record, "result", input_id="first")
        with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
            d.candidate(record, "result", input_id="second")
        (self.target / ".trellis-delegation" / record["attempt_id"] / "first/result.json").unlink()
        self.assertEqual(d.candidate(record, "result", input_id="first")["input_ids"], ["first", "second"])
        d.refresh_delivery(record, path, rpc=self.native_delivery(record, foreign=True))
        with self.assertRaisesRegex(TaskWorkflowError, "consumption evidence"):
            d.candidate(record, "result")

    def test_new_candidate_batches_require_one_file_at_the_verified_native_last_input(self):
        record = self.modern_record()
        first = {"id": "first", "stage": "execute", "delivery": "unknown", "candidate_policy": "batch_last"}
        second = {"id": "second", "stage": "followup", "delivery": "unknown", "candidate_policy": "batch_last"}
        record["inputs"] = [first, second]
        path = d.runtime_path(self.root, self.child.name)
        d.refresh_delivery(record, path, rpc=self.native_delivery(record, turn="batch"))
        self.modern_report(record, first, "result", ["first", "second"])
        first_path = Path(contract.candidate_paths(record, "first")["result_path"])
        second_path = Path(contract.candidate_paths(record, "second")["result_path"])
        with self.assertRaisesRegex(TaskWorkflowError, "native last input"):
            d.candidate(record, "result")
        self.modern_report(record, second, "result", ["first", "second"])
        with self.assertRaisesRegex(TaskWorkflowError, "one report"):
            d.candidate(record, "result")
        legacy = copy.deepcopy(record)
        for item in legacy["inputs"]:
            item.pop("candidate_policy")
        self.assertEqual(d.candidate(legacy, "result")["input_ids"], ["first", "second"])
        first_path.unlink()
        self.assertEqual(d.candidate(record, "result")["input_ids"], ["first", "second"])
        second_path.unlink()
        first["consumption"]["position"]["seq"] = 20
        self.modern_report(record, first, "result", ["first", "second"])
        self.assertEqual(d.candidate(record, "result")["input_ids"], ["first", "second"])
        second["consumption"].pop("position")
        with self.assertRaisesRegex(TaskWorkflowError, "verified native input order"):
            d.candidate(record, "result")

    def test_delivery_does_not_reuse_stale_turn_or_accept_mixed_input(self):
        record = self.modern_record()
        first = {"id": "first", "stage": "execute", "delivery": "consumed", "turn_id": "turn"}
        second = {"id": "second", "stage": "followup", "delivery": "unknown"}
        record["inputs"] = [first, second]
        path = d.runtime_path(self.root, self.child.name)
        delivery = self.native_delivery({**record, "inputs": [second]})

        def native(current, operation, payload):
            result = delivery(current, operation, payload)
            if operation == "timeline":
                result["entries"][0]["message_ids"].append("unrelated-input")
            return result

        d.refresh_delivery(record, path, rpc=native)
        self.assertEqual(first["delivery"], "unknown")
        self.assertNotIn("turn_id", first)
        self.assertEqual(second["turn_id"], "turn")
        self.assertTrue(second["foreign_input"])
        self.modern_report(record, second, "result")
        with self.assertRaisesRegex(TaskWorkflowError, "uncontaminated native consumption"):
            d.candidate(record, "result")

    def test_empty_queue_does_not_resolve_an_unknown_send_and_gap_never_becomes_delivery(self):
        record = self.modern_record()
        record["inputs"] = [{"id": "missing", "stage": "execute", "delivery": "unknown"}]
        path = d.runtime_path(self.root, self.child.name)
        native = self.native_delivery({**record, "inputs": []})
        d.refresh_delivery(record, path, rpc=native)
        self.assertEqual(record["inputs"][0]["delivery"], "unknown")

        def gapped(_record, operation, payload):
            value = native(_record, operation, payload)
            return {**value, "gap": True} if operation == "timeline" else value

        with self.assertRaisesRegex(TaskWorkflowError, "gap"):
            d.refresh_delivery(record, path, rpc=gapped)

    def test_native_turn_reassignment_cannot_relabel_an_old_candidate_across_or_within_epochs(self):
        for replacement in ("epoch", "replacement"):
            record = self.modern_record()
            item = {"id": "input", "stage": "execute", "delivery": "unknown"}
            record["inputs"] = [item]
            path = d.runtime_path(self.root, self.child.name)
            d.refresh_delivery(record, path, rpc=self.native_delivery(record, turn="original-turn"))
            self.modern_report(record, item, "result")
            original = copy.deepcopy(item["consumption"])
            delivery = self.native_delivery(record, turn="different-turn")

            def native(current, operation, payload):
                observed = delivery(current, operation, payload)
                if operation == "timeline":
                    observed["epoch"] = replacement
                return observed

            with self.subTest(epoch=replacement):
                d.refresh_delivery(record, path, rpc=native)
                self.assertEqual(item["delivery"], "unknown")
                self.assertEqual(item["consumption"], original)
                self.assertNotIn("turn_id", item)
                self.assertEqual(item["delivery_conflict"]["observed_turn"], "different-turn")
                with self.assertRaisesRegex(TaskWorkflowError, "consumption evidence"):
                    d.candidate(record, "result")
                d.refresh_delivery(record, path, rpc=self.native_delivery(record, turn="original-turn"))
                self.assertEqual(item["delivery"], "unknown", "a later projection cannot erase known conflicting delivery")
        record = self.modern_record()
        item = {"id": "same", "stage": "execute", "delivery": "unknown"}
        record["inputs"] = [item]
        path = d.runtime_path(self.root, self.child.name)
        d.refresh_delivery(record, path, rpc=self.native_delivery(record, turn="same-turn"))
        result = self.modern_report(record, item, "result")
        delivery = self.native_delivery(record, turn="same-turn")

        def same(current, operation, payload):
            observed = delivery(current, operation, payload)
            if operation == "timeline":
                observed["epoch"] = "replacement"
            return observed

        d.refresh_delivery(record, path, rpc=same)
        self.assertEqual(d.candidate(record, "result"), result)

    def test_reuse_boundary_distinguishes_prior_history_from_external_turn_before_first_input(self):
        record = self.modern_record()
        record.update(reuse_timeline_boundary={"epoch": "epoch", "seq": 10},
                      inputs=[{"id": "ours", "stage": "execute", "delivery": "unknown"}])
        path = d.runtime_path(self.root, self.child.name)
        epoch = "epoch"

        def native(_record, operation, _payload):
            if operation == "queue":
                return {"held": False, "items": []}
            entries = [
                {"kind": "user_message", "turn_id": turn, "message_ids": [message], "seq_start": seq}
                for turn, message, seq in [("prior", "old", 10), ("external", "other", 11), ("controlled", "ours", 12)]
            ]
            return {"epoch": epoch, "entries": entries, "reset": False, "stale_cursor": False,
                    "gap": False, "has_older": False, "has_newer": False}

        d.refresh_delivery(record, path, rpc=native)
        self.assertEqual(record["independent_foreign_turns"], ["external"])
        self.assertFalse(record["inputs"][0]["foreign_input"])
        self.modern_report(record, record["inputs"][0], "result")
        with self.assertRaisesRegex(TaskWorkflowError, "separate foreign turn"):
            d.candidate(record, "result")
        epoch = "replacement"
        d.refresh_delivery(record, path, rpc=native)
        self.assertEqual(record["independent_foreign_turns"], ["external", "prior"])

    def test_batched_history_proves_the_same_old_input_in_two_calls_and_rejects_a_gap(self):
        pages = [
            {"epoch": "long", "entries": [{"kind": "user_message", "turn_id": "controlled",
                "message_ids": ["input"], "seq_start": 1}] if first == 1 else [],
             "reset": False, "stale_cursor": False, "gap": False,
             "has_older": first > 1, "has_newer": first < 901, "start_cursor": {"epoch": "long", "seq": first}}
            for first in range(901, 0, -100)
        ]
        path = d.runtime_path(self.root, self.child.name)
        for batched, expected_calls in ((False, 10), (True, 2)):
            record = self.modern_record()
            record.update(timeline_batch=batched, inputs=[{"id": "input", "stage": "execute", "delivery": "unknown"}])
            calls = []

            def native(_record, operation, payload):
                if operation == "queue":
                    return {"held": False, "items": []}
                calls.append(operation)
                cursor = payload.get("cursor")
                start = 0 if cursor is None else next(i + 1 for i, page in enumerate(pages) if page["start_cursor"] == cursor)
                return {"pages": pages[start:start+8]} if payload.get("batch_before") else pages[start]

            d.refresh_delivery(record, path, rpc=native)
            self.assertEqual(len(calls), expected_calls)
            self.assertEqual(record["timeline_pages"], 10)
            self.assertEqual(record["inputs"][0]["turn_id"], "controlled")
        pages[-1]["gap"] = True
        with self.assertRaisesRegex(TaskWorkflowError, "gap"):
            d.refresh_delivery(record, path, rpc=native)

    def test_modern_recovery_reidentifies_a_restart_and_resolves_only_exact_native_delivery(self):
        record = self.modern_record()
        old_identity = {"home": "/same-home", "server_id": "old", "pid": 1}
        record.update(intent="send_pending", daemon_identity=old_identity,
                      send_pending={"client_message_id": "input", "stage": "execute"})
        record["inputs"] = [{"id": "input", "stage": "execute", "delivery": "unknown"}]
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(workspace_id=None, agent_id=None, delivery_evidence_ref=None,
                                  execute=True, reason="exact native restart recovery", approval_ref="existing approval")
        calls = []
        delivery = self.native_delivery(record)

        def native(_record, operation, payload):
            calls.append(operation)
            if operation == "inspect":
                return {"identity": {"home": "/same-home", "server_id": "new", "pid": 2},
                        "workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                        "agents": [self.agent_binding(record)]}
            return delivery(_record, operation, payload)

        args.execute = False
        preview = d.recover(self.root, self.child, record, path, args, rpc=native)
        self.assertEqual(preview["status"], "observed")
        self.assertEqual(preview["readiness"]["delivery"], "not_checked")
        self.assertEqual(d.read(path), record)
        self.assertEqual(calls, ["inspect"])
        calls.clear()
        args.execute = True
        recovered = d.recover(self.root, self.child, record, path, args, rpc=native)
        self.assertEqual(recovered["daemon_identity"]["pid"], 2)
        self.assertEqual(recovered["instance_history"], [old_identity])
        self.assertEqual(recovered["inputs"][0]["delivery"], "consumed")
        self.assertIsNone(recovered["intent"])
        self.assertEqual(calls, ["inspect", "timeline", "queue"])
        record["inputs"][0] = {"id": "input", "stage": "execute", "delivery": "unknown"}
        delivery = self.native_delivery({**record, "inputs": []})
        d.save(path, record)
        for _ in range(3):
            with self.assertRaisesRegex(TaskWorkflowError, "unknown send remains"):
                d.recover(self.root, self.child, d.read(path), path, args, rpc=native)
        self.assertEqual(d.read(path)["intent"], "send_pending")
        self.assertNotIn("recovery_receipts", d.read(path))

    def test_identical_native_recovery_receipts_do_not_grow_without_a_new_fact(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        observed = {"workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                    "agents": [self.agent_binding(record)]}
        args = argparse.Namespace(workspace_id=None, agent_id=None, execute=True, reason="same observation",
                                  approval_ref="approved")
        for _ in range(3):
            with patch.object(d, "adapter", return_value=observed):
                d.recover(self.root, self.child, d.read(path), path, args)
        self.assertEqual(len(d.read(path)["recovery_receipts"]), 1)

    def test_known_workspace_only_restart_recovery_rechecks_identity_claim_and_complete_absence(self):
        old = {"home": "/same-home", "server_id": "old", "pid": 1}
        new = {"home": "/same-home", "server_id": "new", "pid": 2}
        record = self.modern_record()
        record.update(status="workspace_created", intent=None, daemon_identity=old)
        record.pop("agent_id")
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        d.save(path, record)
        args = argparse.Namespace(workspace_id=None, agent_id=None, execute=False,
                                  reason="mapped workspace restart", approval_ref="approved")
        occupied = False
        calls = []
        def native(current, operation, _payload):
            calls.append(operation)
            self.assertEqual(operation, "inspect")
            self.assertEqual(current["daemon_identity"], old)
            return {"identity": new, "workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                    "agents": [self.agent_binding({**record, "agent_id": "neighbor"})] if occupied else [],
                    "page_info": {"complete": True, "next_cursor": None}}
        preview = d.recover(self.root, self.child, record, path, args, rpc=native)
        self.assertEqual(preview["status"], "observed")
        self.assertEqual(preview["recovery"]["workspace_only_scan"]["identity"], new)
        self.assertEqual(d.read(path), record)
        occupied = True
        with self.assertRaisesRegex(TaskWorkflowError, "still contains an Agent"):
            d.recover(self.root, self.child, record, path, args, rpc=native)
        occupied = False
        dirty = self.target / "source.py"
        original = dirty.read_text()
        dirty.write_text("changed\n")
        with self.assertRaisesRegex(TaskWorkflowError, "unpreserved changes"):
            d.recover(self.root, self.child, record, path, args, rpc=native)
        dirty.write_text(original)
        args.execute = True
        recovered = d.recover(self.root, self.child, record, path, args, rpc=native)
        self.assertEqual(recovered["status"], "workspace_created")
        self.assertEqual(recovered["daemon_identity"], new)
        self.assertEqual(recovered["instance_history"], [old])
        self.assertIsNone(recovered["intent"])
        self.assertNotIn("agent_id", recovered)
        self.assertEqual(recovered.get("inputs", []), [])
        self.assertEqual(set(calls), {"inspect"})
        d.checkout_claim(recovered, path, check=True)

    def test_explicit_reuse_requires_normal_acceptance_and_a_stable_same_configuration_locator(self):
        previous = self.accepted_reuse_record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, previous)
        d.projection(self.root, self.child, previous, path)
        next_record = self.modern_record()
        with patch("common.task_workflow._task_dir", return_value=self.child):
            source, _ = d.reuse_source(self.root, self.child.name, next_record)
            self.assertEqual(source["agent_id"], previous["agent_id"])
            next_record["settings"]["model"] = "different-model"
            with self.assertRaisesRegex(TaskWorkflowError, "identical runtime"):
                d.reuse_source(self.root, self.child.name, next_record)
            next_record["settings"]["model"] = previous["settings"]["model"]
            for field in ("reuse_history_visibility", "allowed_paths", "required_tools", "forbidden_paths", "teamwork_permission"):
                changed = copy.deepcopy(next_record)
                changed["requirements"][field] = None if field == "reuse_history_visibility" else (
                    "read_only" if field == "teamwork_permission" else ["different"])
                with self.subTest(field=field), self.assertRaisesRegex(TaskWorkflowError, "original session/endpoint"):
                    d.reuse_source(self.root, self.child.name, changed)
            for field in ("timeline_endpoint", "native_session_id"):
                changed = copy.deepcopy(previous)
                changed["owner_acceptance"].pop(field)
                d.save(path, changed)
                with self.subTest(field=field), self.assertRaisesRegex(TaskWorkflowError, "original session/endpoint"):
                    d.reuse_source(self.root, self.child.name, next_record)
            previous["quarantined"] = True
            d.save(path, previous)
            with self.assertRaisesRegex(TaskWorkflowError, "normally accepted"):
                d.reuse_source(self.root, self.child.name, next_record)

    def test_same_task_rebind_reuses_the_accepted_archive_not_its_new_current_record(self):
        previous = self.accepted_reuse_record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, previous)
        d.projection(self.root, self.child, previous, path)
        contract.task_inputs(self.child)[0]["branch"] = "main"
        self.auth["route_dependency_admission"] = {
            "admission_state": "ready", "task_route_revision": "1", "evidence_refs": ["native.md"],
            "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        bind = argparse.Namespace(command="delegate-bind", child_task=str(self.child), result_path=None,
            target_repo=str(self.target), integration_branch="main", settings_ref="settings.json",
            requirements_ref="requirements.json", target_mode="directory", package_ref=None,
            reuse_task=self.child.name)
        calls = []

        def native(_record, operation, payload):
            calls.append(operation)
            if operation == "capability":
                return {"identity": {"pid": 1}, "creation_lifecycle": True, "timeline_input_sources": True,
                    "features": dict.fromkeys(("queue", "queue_management", "background_work", "runtime_close"), True),
                    "models": [{"id": "native-model", "thinkingOptions": [{"id": "high"}]}],
                    "modes": [{"id": "full-access"}]}
            if operation == "inspect":
                return {"identity": {"pid": 1}, "agents": [], "lifecycle": {"autoArchiveAfterMerge": False},
                        "page_info": {"next_cursor": None, "complete": True}}
            if operation == "timeline":
                self.assertEqual(payload["direction"], "tail")
                self.assertEqual(_record["attempt_id"], previous["attempt_id"])
                self.assertEqual(_record["binding"]["binding_revision"], previous["binding"]["binding_revision"])
                return {"epoch": "epoch", "entries": [{"seq_end": 10}], "end_cursor": {"epoch": "epoch", "seq": 10},
                        "reset": False, "stale_cursor": False, "gap": False, "has_older": True, "has_newer": False}
            if operation == "reuse-agent":
                self.assertEqual(payload["previous_session_id"], "native-session")
                self.assertEqual(payload["previous_labels"], d.business_target(previous)["labels"])
                self.assertEqual(payload["previous_timeline_endpoint"], previous["owner_acceptance"]["timeline_endpoint"])
                return {"agent": {"id": previous["agent_id"], "workspaceId": previous["workspace_id"],
                                  "cwd": str(self.target), "labels": payload["labels"], "native_session_id": "native-session",
                                  "provider": "codex", "model": "native-model", "currentModeId": "full-access",
                                  "effectiveThinkingOptionId": "high"}}
            raise AssertionError(operation)

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "attach_package"), patch.object(d, "package_admission"), \
             patch.object(d, "send_input") as send, patch.object(d, "adapter", side_effect=native), \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(d.run(bind), 0)
            bound = d.read(path)
            archive = path.with_name(f"retired-{previous['attempt_id']}.json")
            self.assertEqual(bound["reuse_source"]["record_ref"], str(archive))
            self.assertEqual(d.read(archive), previous)
            for invalid_ref in (str(self.root / "foreign.json"), str(archive) + ".other"):
                changed = copy.deepcopy(bound)
                changed["reuse_source"]["record_ref"] = invalid_ref
                with self.assertRaisesRegex(TaskWorkflowError, "exact current or retired"):
                    d.reuse_source(self.root, self.child.name, changed)
            for wrong in ("missing", "foreign", "reused", "binding"):
                saved = copy.deepcopy(previous)
                if wrong == "missing":
                    archive.unlink()
                else:
                    if wrong == "foreign":
                        saved["control_project_id"] = "foreign"
                    elif wrong == "reused":
                        saved["reused_by"] = {"attempt_id": "another"}
                    else:
                        saved["binding"]["binding_revision"] = "wrong"
                    d.save(archive, saved)
                with self.subTest(wrong=wrong), self.assertRaises(TaskWorkflowError):
                    d.reuse_source(self.root, self.child.name, bound)
                d.save(archive, previous)
            self.assertEqual(d.run(argparse.Namespace(
                command="delegate-start", child_task=str(self.child))), 0)
            current = d.read(path)
            self.assertEqual(current["agent_id"], previous["agent_id"])
            self.assertEqual(current["workspace_id"], previous["workspace_id"])
            self.assertNotEqual(current["attempt_id"], previous["attempt_id"])
            self.assertEqual(current["execution_permission"], "preparation")
            self.assertEqual(d.read(archive)["reused_by"]["attempt_id"], current["attempt_id"])
            self.assertEqual(calls, ["capability", "inspect", "timeline", "reuse-agent"])
            self.assertEqual(current["reuse_timeline_boundary"], {"epoch": "epoch", "seq": 10})
            send.assert_called_once()

    def test_reuse_requires_the_owner_accepted_endpoint_not_an_arbitrary_new_tail(self):
        record = self.accepted_reuse_record()
        def native(_record, operation, _payload):
            self.assertEqual(operation, "timeline")
            return {"epoch": "epoch", "entries": [{"seq_end": seq}],
                    "end_cursor": {"epoch": "epoch", "seq": seq}, "reset": False,
                    "stale_cursor": False, "gap": False, "has_older": True, "has_newer": False}
        seq = 10
        self.assertEqual(d.reuse_timeline_boundary(record, rpc=native), {"epoch": "epoch", "seq": 10})
        seq = 11
        with self.assertRaisesRegex(TaskWorkflowError, "changed after owner acceptance"):
            d.reuse_timeline_boundary(record, rpc=native)
        record["owner_acceptance"]["timeline_endpoint"] = {"epoch": "old-epoch", "seq": 11}
        with self.assertRaisesRegex(TaskWorkflowError, "changed after owner acceptance"):
            d.reuse_timeline_boundary(record, rpc=native)

    def test_unsubmitted_reuse_retains_only_the_new_attempt_without_touching_its_predecessor(self):
        previous = self.accepted_reuse_record()
        path = d.runtime_path(self.root, self.child.name)
        archive = path.with_name(f"retired-{previous['attempt_id']}.json")
        d.save(archive, previous)
        d.projection(self.root, self.child, previous, path)
        locator = self.root / ".trellis/.runtime/delegation-agents" / previous["agent_id"] / "context.json"
        original_locator = d.read(locator)
        for submitted_proof in (False, True):
            record = copy.deepcopy(previous)
            record.update(attempt_id="b" * 32, status="starting", owner_acceptance=None,
                intent="reuse-agent" if submitted_proof else "preflight-reuse",
                reuse_source={"task": self.child.name, "record_ref": str(archive),
                    "attempt_id": previous["attempt_id"], "binding_revision": previous["binding"]["binding_revision"]})
            if submitted_proof:
                record["reuse_not_submitted"] = True
            d.save(path, record)
            d.checkout_claim(record, path)
            args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child), recover=False,
                disposition="retained", execute=True, reason="not submitted", approval_ref="approved")
            with patch.object(d, "get_repo_root", return_value=self.root), \
                 patch("common.task_workflow._task_dir", return_value=self.child), \
                 patch.object(d, "adapter") as native, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(d.run(args), 0)
                native.assert_not_called()
            retained = d.read(path)
            self.assertEqual(retained["status"], "retired")
            self.assertIsNone(retained["agent_id"])
            self.assertIsNone(retained["workspace_id"])
            self.assertEqual(d.read(archive), previous)
            self.assertEqual(d.read(locator), original_locator)
            self.assertFalse((self.target / ".git/trellis-delegation-owner.json").exists())
            _assert_delegated_record_closed(self.child.name, retained)

    def test_reuse_start_persists_the_exact_preflight_or_submitted_boundary(self):
        previous = self.accepted_reuse_record()
        path = d.runtime_path(self.root, self.child.name)
        archive = path.with_name(f"retired-{previous['attempt_id']}.json")
        d.save(archive, previous)
        locator = d.projection(self.root, self.child, previous, path)
        original_locator = d.read(locator)
        self.auth["route_dependency_admission"] = {
            "admission_state": "ready", "task_route_revision": "1", "evidence_refs": ["native.md"],
            "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        for outcome in ("preflight", "not_submitted", "unknown"):
            bound = self.modern_record()
            for key in ("attempt_id", "agent_id", "workspace_id", "worktree_path"):
                bound.pop(key)
            bound.update(status="bound", reuse_source={"task": self.child.name, "record_ref": str(archive),
                "attempt_id": previous["attempt_id"], "binding_revision": previous["binding"]["binding_revision"],
                "source_revision": d.digest(previous)})
            d.save(path, bound)
            calls = []
            def native(_record, operation, _payload):
                calls.append(operation)
                if operation == "capability":
                    return {"identity": {"pid": 1}, "creation_lifecycle": True, "timeline_input_sources": True,
                        "features": dict.fromkeys(("queue", "queue_management", "background_work", "runtime_close"), True),
                        "models": [{"id": "native-model", "thinkingOptions": [{"id": "high"}]}],
                        "modes": [{"id": "full-access"}]}
                if operation == "inspect":
                    return {"identity": {"pid": 1}, "agents": [], "lifecycle": {"autoArchiveAfterMerge": False},
                        "page_info": {"next_cursor": None, "complete": True}}
                if operation == "timeline":
                    if outcome == "preflight":
                        raise TaskWorkflowError("TASK_DELEGATE_UNSAFE", "fixture: readonly preflight failed")
                    return {"epoch": "epoch", "entries": [{}], "end_cursor": {"epoch": "epoch", "seq": 10},
                        "reset": False, "stale_cursor": False, "gap": False, "has_older": True, "has_newer": False}
                if operation == "reuse-agent":
                    raise TaskWorkflowError("TASK_DELEGATE_REUSE_NOT_SUBMITTED" if outcome == "not_submitted"
                        else "TASK_DELEGATE_UNSAFE", "fixture: transfer did not complete")
                raise AssertionError(operation)
            with patch.object(d, "get_repo_root", return_value=self.root), \
                 patch("common.task_workflow._task_dir", return_value=self.child), \
                 patch.object(d, "package_admission"), patch.object(d, "adapter", side_effect=native), \
                 self.subTest(outcome=outcome), self.assertRaisesRegex(TaskWorkflowError, "fixture:"):
                d.run(argparse.Namespace(command="delegate-start", child_task=str(self.child)))
            saved = d.read(path)
            self.assertEqual(saved["intent"], "preflight-reuse" if outcome == "preflight" else "reuse-agent")
            self.assertEqual(saved.get("reuse_not_submitted") is True, outcome == "not_submitted")
            self.assertEqual(calls[-1], "timeline" if outcome == "preflight" else "reuse-agent")
            self.assertEqual(d.read(archive), previous)
            self.assertEqual(d.read(locator), original_locator)
            if outcome != "preflight":
                d.checkout_claim(saved, path, release=True)

    def test_reuse_recovery_requires_exact_child_before_transferring_the_locator(self):
        previous = self.accepted_reuse_record()
        record = self.modern_record()
        record["attempt_id"] = "b" * 32
        record["intent"] = "reuse-agent"
        record["reuse_session_id"] = "native-session"
        record["reuse_timeline_boundary"] = {"epoch": "epoch", "seq": 10}
        path = d.runtime_path(self.root, self.child.name)
        archive = path.with_name(f"retired-{previous['attempt_id']}.json")
        d.save(archive, previous)
        record["reuse_source"] = {"record_ref": str(archive), "attempt_id": previous["attempt_id"],
            "binding_revision": previous["binding"]["binding_revision"], "source_revision": d.digest(previous)}
        d.save(path, record)
        args = argparse.Namespace(workspace_id=None, agent_id=None, execute=False)
        agent = self.agent_binding(record)
        agent.update(native_session_id="native-session", provider="codex", model="native-model",
                     currentModeId="full-access", effectiveThinkingOptionId="high")

        def inspect(_record, operation, _payload):
            if operation == "timeline":
                return {"epoch": "epoch", "entries": [{}], "end_cursor": {"epoch": "epoch", "seq": 10},
                        "reset": False, "stale_cursor": False, "gap": False, "has_older": True, "has_newer": False}
            self.assertEqual(operation, "inspect")
            return {"workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                    "agents": [agent]}

        agent["labels"]["trellis.child"] = "unrelated-child"
        with self.assertRaisesRegex(TaskWorkflowError, "labels/workspace/cwd"):
            d.recover(self.root, self.child, record, path, args, rpc=inspect)
        self.assertEqual(d.read(path), record)
        agent = self.agent_binding(record)
        agent.update(native_session_id="native-session", provider="codex", model="native-model",
                     currentModeId="full-access", effectiveThinkingOptionId="high")
        preview = d.recover(self.root, self.child, record, path, args, rpc=inspect)
        self.assertEqual(preview["status"], "observed")
        self.assertEqual(preview["readiness"], {"mapping": "verified", "delivery": "not_checked"})
        self.assertEqual(d.read(path), record)

    def test_legacy_pending_reuse_can_recover_exact_mapping_for_safety_only(self):
        record = self.modern_record()
        record.update(intent="reuse-agent", execution_permission="implementation")
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        observed = {"workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                    "agents": [self.agent_binding(record)]}
        args = argparse.Namespace(workspace_id=None, agent_id=None, execute=True, reason="legacy safety",
                                  approval_ref="approved")
        with patch.object(d, "adapter", return_value=observed) as native:
            recovered = d.recover(self.root, self.child, record, path, args)
        self.assertEqual(recovered["execution_permission"], "none")
        self.assertTrue(recovered["quarantined"])
        self.assertIsNone(recovered["intent"])
        self.assertEqual([call.args[1] for call in native.call_args_list], ["inspect"])

    def test_historical_recovery_never_resurrects_permission_and_transferred_agents_cannot_be_interrupted(self):
        record = self.modern_record()
        record.update(status="retired", intent=None, execution_permission="implementation",
                      closure_evidence={"disposition": "retained", "native_closure": {
                          "observation": {"agent": {"status": "closed"}}, "queue": {"items": []},
                          "background": {"items": []}, "inputs_resolved": True}})
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        observation = {"identity": {"home": "/home", "server_id": "new", "pid": 2},
                       "workspaces": [{"id": "workspace", "workspaceDirectory": str(self.target)}],
                       "agents": [self.agent_binding(record)]}
        args = argparse.Namespace(workspace_id=None, agent_id=None, delivery_evidence_ref=None,
                                  execute=True, reason="safety reidentification", approval_ref="existing approval")
        recovered = d.recover(self.root, self.child, record, path, args, rpc=lambda *_: observation)
        self.assertEqual(recovered["status"], "retired")
        self.assertEqual(recovered["execution_permission"], "none")
        recovered["reused_by"] = {"record_ref": "/new-owner/record.json"}
        d.save(path, recovered)
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter") as native, \
             self.assertRaisesRegex(TaskWorkflowError, "current owner"):
            d.run(argparse.Namespace(command="delegate-interrupt", child_task=str(self.child),
                expected_agent=recovered["agent_id"], expected_attempt=recovered["attempt_id"],
                expected_binding=recovered["binding"]["binding_revision"]))
        native.assert_not_called()
        self.assertFalse((self.target / ".git/trellis-delegation-owner.json").exists())

    def test_owner_takeover_accepts_preserved_source_without_inventing_agent_delivery(self):
        admission = patch.object(messages, "package_admission")
        admission.start()
        self.addCleanup(admission.stop)
        record = self.modern_record()
        self.git("tag", "main")
        (self.target / "source.py").write_text("partial preserved work\n")
        record.update(status="retired", execution_permission="none", quarantined=True, closure_evidence={"disposition": "retained",
            "head_commit": self.git("rev-parse", "HEAD"),
            "git_status": d.git(self.target, "status", "--porcelain", "--untracked-files=all"),
            "native_closure": {"observation": {"agent": {"status": "closed", "activeTurn": None}},
                               "queue": {"items": []}, "background": {"items": []}, "inputs_resolved": True}})
        retained = copy.deepcopy(record["closure_evidence"])
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        (self.target / "source.py").write_text("value = 'owner completed'\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "owner completed")
        head = self.git("rev-parse", "HEAD")
        d.save(self.child / "owner.json", {"version": 1, "kind": "owner_result", "attempt_id": record["attempt_id"],
            "binding_revision": record["binding"]["binding_revision"], "base_commit": record["binding"]["base_commit"],
            "head_commit": head, "changed_paths": ["source.py"], "source_commits": [head],
            "checks": ["owner check passed"], "remaining": []})
        (self.child / "writer.md").write_text("No external writer.")
        args = argparse.Namespace(owner_result_ref="owner.json", disposition="integrated", execute=False,
                                  reason="reviewed owner source", approval_ref="existing approval",
                                  writer_evidence_ref="writer.md")

        def native(_record, operation, payload):
            if operation == "observe":
                return {"agent": {"id": record["agent_id"], "status": "closed", "activeTurn": None}}
            if operation in {"queue", "timeline"}:
                return self.native_delivery(record)(_record, operation, payload)
            return {"items": []}

        owner_path = self.child / "owner.json"
        owner = d.read(owner_path)
        large = {**owner, "observations": ""}
        large["observations"] = "x" * (d.MAX_BYTES - len(json.dumps(large, indent=2).encode()) - 10)
        d.save(owner_path, large)
        with self.assertRaisesRegex(TaskWorkflowError, "bounded JSON output"):
            d.owner_takeover(self.root, record, path, self.child, args, rpc=native)
        self.assertEqual(d.read(path)["closure_evidence"], retained)
        d.save(owner_path, owner)
        self.assertEqual(d.owner_takeover(self.root, record, path, self.child, args, rpc=native)["status"], "ready")
        self.assertEqual(d.read(path)["closure_evidence"]["disposition"], "retained")
        foreign = {**record, "attempt_id": "neighbor"}
        d.checkout_claim(foreign, path)
        claim = self.target / ".git/trellis-delegation-owner.json"
        neighbor = claim.read_bytes()
        with self.assertRaisesRegex(TaskWorkflowError, "new implementation owner"):
            d.owner_takeover(self.root, record, path, self.child, args, rpc=native)
        self.assertEqual(claim.read_bytes(), neighbor)
        d.checkout_claim(foreign, path, release=True)
        args.execute = True
        accepted = d.owner_takeover(self.root, record, path, self.child, args, rpc=native)
        self.assertEqual(accepted["owner_acceptance"]["origin"], "owner_takeover")
        self.assertEqual(accepted["owner_acceptance"]["head_commit"], head)
        self.assertNotIn("turn_id", accepted["owner_acceptance"])
        self.assertEqual(accepted["closure_evidence"]["disposition"], "integrated")
        self.assertEqual(accepted["retained_evidence"], retained)
        self.assertNotEqual(accepted["retained_evidence"]["head_commit"], head)
        self.assertIn("source.py", accepted["retained_evidence"]["git_status"])
        self.assertEqual(accepted["closure_evidence"]["head_commit"], head)
        self.assertEqual(accepted["closure_evidence"]["git_status"], "")
        self.assertEqual(d.owner_takeover(self.root, record, path, self.child, args, rpc=native), accepted)
        from common.worktree_delegation_capsule import _project
        for agent_id in (accepted["agent_id"], None):
            row = _project(self.root, self.child, {}, {**accepted, "agent_id": agent_id}, "test-server")
            self.assertEqual(row["stage"], "integrated")
            self.assertEqual(row["review"]["headCommit"], head)
            self.assertIsNone(row["agentId"])
        stale = {**accepted, "owner_acceptance": {**accepted["owner_acceptance"], "attempt_id": "other"}}
        self.assertEqual(_project(self.root, self.child, {}, stale, "test-server")["stage"], "retained")

    def test_legacy_integration_uses_branch_not_a_same_named_tag(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        (tree / "source.py").write_text("value = 2\n")
        self.git("add", "source.py", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "candidate", cwd=tree)
        report = self.report(record)
        report.update(changed_paths=["source.py"], source_commits=[report["head_commit"]])
        d.save(tree / ".trellis-delegation" / record["attempt_id"] / "result.json", report)
        self.git("tag", "main", report["head_commit"])
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                                  recover=False, disposition="integrated", execute=False)
        observation = {"agent": {"id": "agent", "activeTurn": None, "status": "closed"}}
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter", return_value=observation), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(TaskWorkflowError, "merge-base"):
                d.run(args)
            self.git("update-ref", "refs/heads/main", report["head_commit"])
            self.git("tag", "-f", "main", record["binding"]["base_commit"])
            self.assertEqual(d.run(args), 0)
            self.git("update-ref", "-d", "refs/heads/main")
            with self.assertRaises(TaskWorkflowError):
                d.run(args)

    def test_integration_ref_preserves_qualified_legacy_branches(self):
        legacy = d.freeze(self.root, self.child, self.target, "node-branch", "refs/heads/main",
                          "settings.json", "requirements.json")
        self.assertNotIn("integration_ref", legacy["binding"])
        self.assertEqual(contract.integration_branch_ref(legacy["binding"]), "refs/heads/main")
        modern = self.modern_record()["binding"]
        self.assertEqual(contract.integration_branch_ref(modern), "refs/heads/main")

    def test_first_business_input_requires_verified_worktree_setup_not_directory_setup(self):
        directory_record = self.modern_record()
        worktree_record = self.record()
        worktree_record["binding"]["target_mode"] = "worktree"
        for mode, setup in (
            ("worktree", "running"), ("worktree", "failed"),
            ("worktree", None), ("worktree", "completed"), ("directory", None),
        ):
            with self.subTest(mode=mode, setup=setup):
                record = worktree_record if mode == "worktree" else directory_record
                agent = self.native_inspection(record)["agents"][0]

                def native(_record, operation, payload):
                    self.assertEqual(operation, "inspect")
                    self.assertEqual(payload.get("workspace_setup", False), mode == "worktree")
                    return {**self.native_inspection(record), "workspace_setup": setup}

                if mode == "worktree" and setup != "completed":
                    with self.assertRaisesRegex(TaskWorkflowError, "wait for confirmed successful setup"):
                        messages.native_lifecycle(record, require_setup=True, rpc=native)
                else:
                    self.assertEqual(messages.native_lifecycle(record, require_setup=True, rpc=native)["agents"], [agent])

    def test_directory_claim_failure_proves_no_submission_without_releasing_foreign_claim(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        other = {**record, "control_project_id": "other"}
        d.checkout_claim(other, path)
        for key in ("attempt_id", "workspace_id", "agent_id", "worktree_path"):
            record.pop(key)
        record["status"] = "bound"
        d.save(path, record)
        self.auth["route_dependency_admission"] = {
            "admission_state": "ready", "task_route_revision": "1", "evidence_refs": ["native.md"],
            "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        capability = {"identity": {"pid": 1}, "creation_lifecycle": True, "timeline_input_sources": True,
                      "features": dict.fromkeys(("queue", "queue_management", "background_work", "runtime_close"), True),
                      "models": [{"id": "native-model", "thinkingOptions": [{"id": "high"}]}],
                      "modes": [{"id": "full-access"}]}
        inventory = {"identity": {"pid": 1}, "agents": [], "lifecycle": {"autoArchiveAfterMerge": False},
                     "page_info": {"next_cursor": None, "complete": True}}
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "package_admission"), \
             patch.object(d, "adapter", side_effect=[capability, inventory]) as native, \
             contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(TaskWorkflowError, "another controller"):
                d.run(argparse.Namespace(command="delegate-start", child_task=str(self.child)))
            self.assertTrue(d.read(path)["workspace_not_submitted"])
            with self.assertRaisesRegex(TaskWorkflowError, "not submitted"):
                d.run(argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                    recover=True, workspace_id="unrelated", agent_id=None))
            self.assertEqual(d.run(argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                recover=False, disposition="retained", execute=True, reason="claim unavailable", approval_ref="approved")), 0)
            self.assertEqual([call.args[1] for call in native.call_args_list], ["capability", "inspect"])
        self.assertTrue(d.read(path)["closure_evidence"]["resource_absent"])
        d.checkout_claim(other, path, check=True)

    def test_only_confirmed_unsent_workspace_can_be_retained_without_native_identity(self):
        record = self.modern_record()
        record.update(status="starting", intent="prepare-workspace")
        for key in ("workspace_id", "agent_id", "worktree_path"):
            record.pop(key, None)
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        d.save(path, record)
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                                  recover=False, disposition="retained", execute=True,
                                  reason="confirmed request was not sent", approval_ref="existing approval")
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter") as native, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(TaskWorkflowError, "unresolved native intent"):
                d.run(args)
            d.checkout_claim(record, path, check=True)
            record["workspace_not_submitted"] = True
            d.save(path, record)
            self.assertEqual(d.run(args), 0)
            native.assert_not_called()
        retired = d.read(path)
        self.assertIsNone(retired["intent"])
        self.assertTrue(retired["closure_evidence"]["resource_absent"])
        _assert_delegated_record_closed(self.child.name, retired)
        self.assertFalse((self.target / ".git/trellis-delegation-owner.json").exists())

    def test_missing_creation_or_input_source_capability_refuses_before_any_workspace_allocation(self):
        record = d.freeze(self.root, self.child, self.target, "main", "main",
                          "settings.json", "requirements.json", target_mode="directory")
        record.update(status="bound", control_project_id=d.digest(str(self.root).encode()))
        path = d.runtime_path(self.root, self.child.name)
        self.auth["route_dependency_admission"] = {
            "admission_state": "ready", "task_route_revision": "1", "evidence_refs": ["native.md"],
            "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        for missing in ("creation_lifecycle", "timeline_input_sources"):
            d.save(path, record)
            observed = {"identity": {"pid": 1}, "creation_lifecycle": True, "timeline_input_sources": True}
            observed[missing] = False
            with self.subTest(missing=missing), patch.object(d, "get_repo_root", return_value=self.root), \
                    patch("common.task_workflow._task_dir", return_value=self.child), \
                    patch.object(d, "package_admission"), patch.object(d, "adapter", return_value=observed) as native, \
                    self.assertRaisesRegex(TaskWorkflowError, "required before allocating resources"):
                d.run(argparse.Namespace(command="delegate-start", child_task=str(self.child)))
            self.assertEqual([call.args[1] for call in native.call_args_list], ["capability"])
            self.assertNotIn("attempt_id", d.read(path))
            self.assertFalse((self.target / ".git/trellis-delegation-owner.json").exists())

    def test_modern_integration_qualifies_both_preclose_and_postclose_ancestry(self):
        admission = patch.object(d, "package_admission")
        admission.start()
        self.addCleanup(admission.stop)
        record = self.modern_record()
        prep = {"id": "prepare", "stage": "prepare", "delivery": "consumed", "turn_id": "preparation-turn"}
        record["inputs"] = [prep]
        ready = self.modern_report(record, prep, "ready")
        self.git("tag", "main")
        (self.target / "source.py").write_text("value = 2\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "candidate")
        item = {"id": "execute", "stage": "execute", "delivery": "consumed", "turn_id": "turn"}
        record["inputs"].append(item)
        result = self.modern_report(record, item, "result")
        result.update(changed_paths=["source.py"], source_commits=[result["head_commit"]])
        d.save(self.target / ".trellis-delegation" / record["attempt_id"] / "execute/result.json", result)
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        d.save(path, record)
        acceptance = {"version": 1, "attempt_id": record["attempt_id"],
                      "binding_revision": record["binding"]["binding_revision"],
                      "head_commit": result["head_commit"], "result_revision": d.digest(result),
                      "input_candidates_revision": d.digest(d._validated_input_candidates(record, path)),
                      "integration": contract.integration_snapshot(record, result)}
        d.save(self.child / "accept.json", acceptance)
        (self.child / "writer.md").write_text("No external writer.")
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                                  recover=False, disposition="integrated", execute=True,
                                  acceptance_ref="accept.json", reason="reviewed",
                                  approval_ref="approved", writer_evidence_ref="writer.md")
        delivery = self.native_delivery(record)

        def native(_record, operation, payload):
            if operation in {"queue", "timeline"}:
                observed = delivery(_record, operation, payload)
                if operation == "timeline":
                    observed["end_cursor"] = {"epoch": "epoch", "seq": 10}
                    turns = {item["id"]: item["turn_id"] for item in record["inputs"]}
                    for entry in observed["entries"]:
                        entry["turn_id"] = turns[entry["message_ids"][0]]
                return observed
            if operation == "inspect":
                return self.native_inspection(record)
            if operation == "observe":
                return {"agent": {**self.agent_binding(record), "activeTurn": None, "status": "closed",
                                  "native_session_id": "accepted-session"}}
            if operation == "background":
                return {"items": []}
            raise AssertionError(operation)

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter", side_effect=native), \
             patch.object(d, "package_admission"), \
             patch.object(d, "git", wraps=d.git) as checked, contextlib.redirect_stdout(io.StringIO()):
            args.execute = False
            result_path = Path(d.contract.candidate_paths(record, item["id"])["result_path"])
            large = {**result, "observations": {"large": ""}}
            large["observations"]["large"] = "x" * (d.MAX_BYTES -
                len(json.dumps(large, indent=2, ensure_ascii=False).encode()) - 10)
            d.save(result_path, large)
            with self.assertRaisesRegex(TaskWorkflowError, "bounded JSON output"):
                d.run(args)
            self.assertNotIn("native_closure", d.read(path))
            self.assertEqual(d.read(path)["status"], "running")
            d.save(result_path, result)
            args.execute = True
            writer_path = self.child / "writer.md"
            writer = writer_path.read_bytes()
            writer_path.write_bytes(b"x" * (d.MAX_BYTES - 10))
            with self.assertRaisesRegex(TaskWorkflowError, "bounded JSON output"):
                d.run(args)
            self.assertNotIn("native_closure", d.read(path))
            self.assertNotIn("owner_acceptance", d.read(path))
            self.assertTrue((self.target / ".git/trellis-delegation-owner.json").exists())
            writer_path.write_bytes(writer)
            ready_path = self.target / ".trellis-delegation" / record["attempt_id"] / "prepare/ready.json"
            d.save(ready_path, {**ready, "limitations": ["Changed after owner preview"]})
            with self.assertRaisesRegex(TaskWorkflowError, "exact current result candidate"):
                d.run(args)
            self.assertTrue((self.target / ".git/trellis-delegation-owner.json").exists())
            d.save(ready_path, ready)
            checked.reset_mock()
            self.assertEqual(d.run(args), 0)
        ancestry = [call.args[-1] for call in checked.call_args_list if "merge-base" in call.args]
        self.assertEqual(ancestry, ["HEAD", "refs/heads/main", "HEAD", "refs/heads/main"])
        accepted = d.read(path)
        self.assertEqual(accepted["closure_evidence"]["disposition"], "integrated")
        self.assertEqual(accepted["owner_acceptance"]["result_revision"], d.digest(result))
        self.assertEqual(accepted["owner_acceptance"]["timeline_endpoint"], {"epoch": "epoch", "seq": 10})
        self.assertEqual(accepted["owner_acceptance"]["native_session_id"], "accepted-session")

        for change, error in (
            ("approval", "parent authorization was withdrawn"),
            ("acceptance", "owner acceptance changed"),
            ("checkout", "unpreserved untracked files"),
            ("writers", "external-writer evidence changed"),
            ("empty-writers", "external-writer evidence must be nonempty"),
        ):
            with self.subTest(change=change):
                path.unlink()
                d.checkout_claim(record, path)
                d.save(path, record)
                d.save(self.child / "accept.json", acceptance)
                writers = self.child / "writer.md"
                original_writers = writers.read_bytes()
                dirty = self.target / "not-in-result.py"
                background_read = False
                real_current = d.current

                def changing_native(_record, operation, payload):
                    nonlocal background_read
                    response = native(_record, operation, payload)
                    if operation == "background":
                        background_read = True
                        if change == "acceptance":
                            d.save(self.child / "accept.json", {**acceptance, "head_commit": "0" * 40})
                        elif change == "checkout":
                            dirty.write_text("unexpected change\n")
                        elif change == "writers":
                            writers.write_text("different reviewed writer evidence\n")
                        elif change == "empty-writers":
                            writers.write_text(" \n")
                    return response

                def checked_current(root, child, *, require_authorization=True):
                    if change == "approval" and background_read and require_authorization:
                        raise TaskWorkflowError("TEST_REVOKED", "parent authorization was withdrawn")
                    return real_current(root, child, require_authorization=require_authorization)

                try:
                    with patch.object(d, "get_repo_root", return_value=self.root), \
                         patch("common.task_workflow._task_dir", return_value=self.child), \
                         patch.object(d, "adapter", side_effect=changing_native), \
                         patch.object(d, "current", side_effect=checked_current), \
                         contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(TaskWorkflowError, error):
                        d.run(args)
                    persisted = d.read(path)
                    self.assertNotIn("owner_acceptance", persisted)
                    self.assertNotEqual(persisted["status"], "retired")
                    d.checkout_claim(persisted, path, check=True)
                finally:
                    dirty.unlink(missing_ok=True)
                    writers.write_bytes(original_writers)

    def test_recovered_blocked_batches_survive_normal_integration_and_closure(self):
        record = self.modern_record()
        stages = [("prepare-blocked", "prepare", "blocked"), ("prepare-ready", "prepare", "ready"),
                  ("execute-blocked", "execute", "blocked"), ("followup-result", "followup", "result")]
        record["inputs"] = [{"id": key, "stage": stage, "delivery": "consumed", "turn_id": key}
                            for key, stage, _ in stages]
        reports = {}
        for item, (_, _, kind) in zip(record["inputs"], stages):
            report = self.modern_report(record, item, kind)
            reports[kind if kind != "blocked" else item["id"]] = report
        directory = self.target / ".trellis-delegation" / record["attempt_id"]
        path = d.runtime_path(self.root, self.child.name)
        d.checkout_claim(record, path)
        d.save(path, record)
        (self.child / "writer.md").write_text("All inputs consumed; no external writer.")
        result = reports["result"]
        d.save(self.child / "accept.json", {
            "version": 1, "attempt_id": record["attempt_id"],
            "binding_revision": record["binding"]["binding_revision"],
            "head_commit": result["head_commit"], "result_revision": d.digest(result),
            "input_candidates_revision": d.digest(d._validated_input_candidates(record, path)),
            "integration": contract.integration_snapshot(record, result)})
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                                  recover=False, disposition="integrated", execute=False,
                                  acceptance_ref="accept.json", reason="reviewed recovery",
                                  approval_ref="approved", writer_evidence_ref="writer.md")
        closed = True
        reopened = False
        remapped = False
        queued = []
        background = []

        def native(_record, operation, payload):
            if operation == "queue":
                return {"held": False, "items": queued}
            if operation == "timeline":
                return {"epoch": "epoch", "entries": [
                    {"kind": "user_message", "message_ids": [item["id"]], "turn_id": item["id"]}
                    for item in record["inputs"]], "reset": False, "stale_cursor": False,
                    "gap": False, "has_older": False, "has_newer": False}
            if operation == "inspect":
                return self.native_inspection(record)
            if operation == "observe":
                agent = self.agent_binding(record)
                if remapped:
                    agent["labels"]["trellis.child"] = "different-child"
                return {"agent": {**agent, "activeTurn": None,
                                  "status": "idle" if reopened or not closed else "closed"}}
            if operation == "background":
                return {"items": background}
            raise AssertionError(operation)

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "package_admission"), \
             patch.object(d, "adapter", side_effect=native), contextlib.redirect_stdout(io.StringIO()):
            closed = False
            with self.assertRaisesRegex(TaskWorkflowError, "delegate-interrupt"):
                d.run(args)
            self.assertEqual(d.read(path)["status"], "running")
            self.assertTrue((self.target / ".git/trellis-delegation-owner.json").exists())
            closed = True
            self.assertEqual(d.run(args), 0)
            ready_path = directory / "prepare-ready/ready.json"
            blocked_path = directory / "prepare-blocked/blocked.json"
            result_path = directory / "followup-result/result.json"
            for target, invalid, error in (
                (ready_path, {**reports["ready"], "missing": ["owner reference"]}, "latest preparation"),
                (blocked_path, None, "every consumed input batch"),
                (blocked_path, {**reports["prepare-blocked"], "input_ids": ["wrong"]}, "input batch"),
                (blocked_path, {**reports["prepare-blocked"], "agent_id": "wrong"}, "identity"),
                (result_path, None, "every consumed input batch"),
            ):
                original = d.read(target)
                if invalid is None:
                    target.unlink()
                else:
                    d.save(target, invalid)
                try:
                    with self.subTest(error=error), self.assertRaisesRegex(TaskWorkflowError, error):
                        d.run(args)
                finally:
                    d.save(target, original)
            result_path.unlink()
            self.modern_report(record, record["inputs"][-1], "blocked")
            with self.assertRaisesRegex(TaskWorkflowError, "bounded result"):
                d.run(args)
            (directory / "followup-result/blocked.json").unlink()
            d.save(result_path, result)
            args.execute = True
            finish = d._finish_retirement

            with patch.object(d, "_finish_retirement", side_effect=RuntimeError("before claim release")), \
                 self.assertRaisesRegex(RuntimeError, "before claim release"):
                d.run(args)
            pending = d.read(path)
            claim = Path(pending["checkout_git_dir"]) / "trellis-delegation-owner.json"
            self.assertTrue(claim.exists())
            writers = self.child / "writer.md"
            original_writers = writers.read_bytes()
            writers.write_text("replacement writer statement\n")
            with self.assertRaisesRegex(TaskWorkflowError, "external-writer evidence changed"):
                d.run(args)
            self.assertTrue(claim.exists())
            writers.write_bytes(original_writers)

            reopened = True
            with self.assertRaisesRegex(TaskWorkflowError, "writer reopened"):
                d.run(args)
            reopened = False
            remapped = True
            with self.assertRaisesRegex(TaskWorkflowError, "writer reopened"):
                d.run(args)
            remapped = False
            queued.append({"id": "late-input"})
            with self.assertRaisesRegex(TaskWorkflowError, "background work changed"):
                d.run(args)
            queued.clear()
            background.append({"id": "late-writer"})
            with self.assertRaisesRegex(TaskWorkflowError, "background work changed"):
                d.run(args)
            background.clear()
            source = self.target / "source.py"
            original = source.read_bytes()
            source.write_bytes(original + b"# external change\n")
            with self.assertRaisesRegex(TaskWorkflowError, "source changed"):
                d.run(args)
            source.write_bytes(original)
            self.assertEqual(d.read(path)["pending_retirement"], pending["pending_retirement"])
            self.assertTrue(claim.exists())

            def after_release(record, path):
                d.checkout_claim(record, path, release=True, retirement_pending=True)
                raise RuntimeError("interrupted after claim release")

            with patch.object(d, "_finish_retirement", side_effect=after_release), \
                 self.assertRaisesRegex(RuntimeError, "after claim release"):
                d.run(args)
            pending = d.read(path)
            self.assertEqual(pending["pending_retirement"]["disposition"], "integrated")
            claim = Path(pending["checkout_git_dir"]) / "trellis-delegation-owner.json"
            self.assertFalse(claim.exists())
            other = {**pending, "attempt_id": "new-writer"}
            d.checkout_claim(other, path)
            other_claim = d.read(claim)
            args.reason = "different request"
            with self.assertRaisesRegex(TaskWorkflowError, "retry the same"):
                d.run(args)
            args.reason = "reviewed recovery"
            self.assertIs(d._finish_retirement, finish)
            reopened = True
            with self.assertRaisesRegex(TaskWorkflowError, "writer reopened"):
                d.run(args)
            reopened = False
            original = source.read_bytes()
            source.write_bytes(original + b"# after release\n")
            with self.assertRaisesRegex(TaskWorkflowError, "source changed"):
                d.run(args)
            source.write_bytes(original)
            self.assertEqual(d.read(claim), other_claim)
            self.assertEqual(d.run(args), 0)
            self.assertEqual(d.read(claim), other_claim)
            closure = d.read(path)["closure_evidence"]
            self.assertEqual(closure["retirement_recheck"], {
                "scope": "approved_snapshot", "claim": {"state": "foreign", "release_proven": True}})
            self.assertEqual(d.run(args), 0)
            args.disposition = "retained"
            with self.assertRaisesRegex(TaskWorkflowError, "different approved disposition"):
                d.run(args)
        accepted = d.read(path)
        self.assertTrue(closed)
        self.assertEqual(accepted["closure_evidence"]["disposition"], "integrated")
        self.assertEqual(accepted["owner_acceptance"]["result_revision"], d.digest(result))
        self.assertTrue(accepted["native_closure"]["inputs_resolved"])
        for key, _, kind in stages:
            self.assertEqual(d.read(directory / key / f"{kind}.json"),
                             reports[kind if kind != "blocked" else key])

    def test_new_input_is_durable_before_send_and_reuses_one_native_message_identity(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        seen = []

        def native(_record, operation, payload):
            if operation in {"timeline", "queue"}:
                return self.native_delivery(record)(_record, operation, payload)
            saved = d.read(path)
            self.assertEqual(saved["intent"], "send_pending")
            self.assertEqual(saved["inputs"][-1]["id"], payload["client_message_id"])
            self.assertEqual(saved["send_pending"]["client_message_id"], payload["client_message_id"])
            self.assertEqual(Path(saved["inputs"][-1]["prompt_ref"]).read_text(), payload["prompt"])
            seen.append(payload["client_message_id"])
            return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}

        with patch.object(messages, "package_admission"), \
                patch.object(messages, "native_lifecycle", return_value=self.native_inspection(record)):
            d.send_input(self.root, self.child, record, path, "prepare", rpc=native)
        self.assertEqual(len(seen), 1)
        self.assertIsNone(record["intent"])
        self.assertEqual(record["inputs"][0]["delivery"], "unknown")
        locator = d.read(self.root / ".trellis/.runtime/delegation-agents" / record["agent_id"] / "context.json")
        self.assertEqual(locator["agent_id"], record["agent_id"])
        with patch.object(messages, "package_admission"), patch.object(messages, "native_lifecycle"), self.assertRaisesRegex(TaskWorkflowError, "already exists"):
            d.send_input(self.root, self.child, record, path, "prepare", rpc=native)

    def test_first_prepare_checks_actual_configuration_and_completed_creation_before_sending(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        for change in ("initializing", "running", "active-turn", "archived", "provider", "missing", "model", "mode", "effort"):
            observed = self.native_inspection(record)
            agent = observed["agents"][0]
            if change in {"initializing", "running"}:
                agent["status"] = change
            elif change == "active-turn":
                agent["activeTurn"] = {"id": "foreign-turn"}
            elif change == "archived":
                agent["archivedAt"] = "fixture:archived"
            elif change == "provider":
                agent["provider"] = "other-provider"
            elif change == "missing":
                agent["runtimeInfo"] = {}
            else:
                agent["runtimeInfo"][{"model": "model", "mode": "modeId", "effort": "thinkingOptionId"}[change]] = "different"
            with self.subTest(change=change), patch.object(messages, "package_admission"), \
                    patch.object(messages, "native_lifecycle", return_value=observed), \
                    patch.object(messages, "adapter") as native, self.assertRaises(TaskWorkflowError):
                d.send_input(self.root, self.child, record, path, "prepare")
            native.assert_not_called()
            self.assertEqual(record["inputs"], [])
        record.pop("timeline_input_sources")
        with patch.object(messages, "package_admission"), \
                patch.object(messages, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, "source-aware"):
            d.send_input(self.root, self.child, record, path, "prepare")
        native.assert_not_called()

    def test_agent_identity_and_locator_are_saved_before_preparation_can_run(self):
        record = self.modern_record()
        record.pop("agent_id")
        path = d.runtime_path(self.root, self.child.name)
        calls = []

        def native(_record, operation, payload):
            calls.append(operation)
            saved = d.read(path)
            self.assertEqual(saved["agent_id"], record["agent_id"])
            if operation == "prepare-agent":
                self.assertNotIn("prompt", payload)
                self.assertEqual(payload["agent_id"], saved["agent_id"])
                locator = d.read(Path(payload["context"]))
                context = d.read(Path(locator["context_ref"]))
                self.assertEqual(context["agent_id"], saved["agent_id"])
                return {"agent": {"id": saved["agent_id"], "workspaceId": "workspace"}}
            if operation == "inspect":
                return {**self.native_inspection(record),
                        "agents": [{**self.native_inspection(record)["agents"][0], "id": saved["agent_id"]}]}
            if operation in {"timeline", "queue"}:
                return self.native_delivery(record)(_record, operation, payload)
            self.assertEqual(saved["inputs"][0]["id"], payload["client_message_id"])
            return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}

        with patch.object(messages, "package_admission"), patch.object(d.shutil, "which", return_value=sys.executable):
            d.prepare_agent(self.root, self.child, record, path, rpc=native)
        self.assertEqual(calls, ["prepare-agent", "inspect", "timeline", "queue", "execute"])
        self.assertEqual(record["inputs"][0]["stage"], "prepare")

    def test_local_preflight_and_confirmed_unsent_creation_do_not_leave_unused_agent_locators(self):
        record = self.modern_record()
        record.pop("agent_id")
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(d.shutil, "which", return_value=None), \
                patch.object(d, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, "CodeGraph executable"):
            d.prepare_agent(self.root, self.child, record, path)
        native.assert_not_called()
        self.assertNotIn("agent_id", record)
        self.assertFalse((self.root / ".trellis/.runtime/delegation-agents").exists())
        for known in (True, False):
            record = self.modern_record()
            record.pop("agent_id")
            record["status"] = "workspace_created"
            locators = []

            def native(current, operation, payload):
                self.assertEqual(operation, "prepare-agent")
                locators.append(Path(payload["context"]))
                self.assertTrue(locators[-1].is_file())
                raise TaskWorkflowError("TASK_DELEGATE_AGENT_NOT_SUBMITTED" if known else "unknown", "fixture outcome")

            with self.subTest(known=known), patch.object(d.shutil, "which", return_value=sys.executable), \
                    self.assertRaisesRegex(TaskWorkflowError, "fixture outcome"):
                d.prepare_agent(self.root, self.child, record, path, rpc=native)
            self.assertEqual(locators[0].exists(), not known)
            saved = d.read(path)
            if known:
                self.assertIsNone(saved["agent_id"])
                self.assertIsNone(saved["intent"])
                self.assertEqual(saved["status"], "workspace_created")
            else:
                self.assertEqual(saved["agent_id"], record["agent_id"])
                self.assertEqual(saved["intent"], "prepare-agent")

    def test_unsent_locator_cleanup_failure_preserves_exact_proof_for_safe_retry(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        locator = d.projection(self.root, self.child, record, path)
        record.update(intent="prepare-agent", agent_not_submitted={
            "agent_id": record["agent_id"], "attempt_id": record["attempt_id"],
            "binding_revision": record["binding"]["binding_revision"]})
        d.save(path, record)
        unlink = Path.unlink

        def blocked(file, *args, **kwargs):
            if file == locator:
                raise PermissionError("fixture: locator retained")
            return unlink(file, *args, **kwargs)

        with patch.object(Path, "unlink", blocked), self.assertRaisesRegex(PermissionError, "locator retained"):
            d._clear_absent_agent(self.root, record, path)
        saved = d.read(path)
        self.assertEqual(saved["agent_not_submitted"]["agent_id"], record["agent_id"])
        self.assertTrue(locator.is_file())
        d._clear_absent_agent(self.root, saved, path)
        self.assertFalse(locator.exists())
        self.assertIsNone(d.read(path)["agent_id"])
        self.assertIsNone(d.read(path)["intent"])

    def test_native_agent_creation_failure_is_distinct_from_an_unsubmitted_or_unknown_request(self):
        for outcome in ("exact", "key", "unknown"):
            record = self.modern_record()
            record.pop("agent_id")
            record["status"] = "workspace_created"
            path = d.runtime_path(self.root, self.child.name)
            seen = []

            def native(current, operation, payload):
                self.assertEqual(operation, "prepare-agent")
                self.assertEqual(payload["creation_key"], d.read(path)["agent_creation_key"])
                seen.append(Path(payload["context"]))
                proof = self.native_creation_failure(current, "agent")
                if outcome == "key":
                    proof["idempotencyKey"] = "another-request"
                elif outcome == "unknown":
                    proof["outcomeUnknown"] = True
                return {"creation_failure": proof}

            with self.subTest(outcome=outcome), patch.object(d.shutil, "which", return_value=sys.executable), \
                    self.assertRaises(TaskWorkflowError):
                d.prepare_agent(self.root, self.child, record, path, rpc=native)
            saved = d.read(path)
            self.assertEqual(seen[0].exists(), outcome != "exact")
            self.assertNotIn("agent_not_submitted", saved)
            if outcome == "exact":
                self.assertIsNone(saved["agent_id"])
                self.assertIsNone(saved["intent"])
                self.assertEqual(saved["status"], "workspace_created")
            else:
                self.assertEqual(saved["intent"], "prepare-agent")
                self.assertEqual(saved["agent_id"], record["agent_id"])

    def test_exact_failed_workspace_terminal_can_retain_without_adopting_or_recreating_resources(self):
        record = d.freeze(self.root, self.child, self.target, "main", "main",
                          "settings.json", "requirements.json", target_mode="directory")
        record.update(status="bound", control_project_id=d.digest(str(self.root).encode()))
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        self.auth["route_dependency_admission"] = {
            "admission_state": "ready", "task_route_revision": "1", "evidence_refs": ["native.md"],
            "dependencies": ["pennix-lifecycle", "paseo", "git"]}
        calls = []

        def native(current, operation, payload):
            calls.append(operation)
            if operation == "capability":
                return {"identity": {"pid": 1}, "creation_lifecycle": True, "timeline_input_sources": True,
                        "features": dict.fromkeys(("queue", "queue_management", "background_work", "runtime_close"), True),
                        "models": [{"id": "native-model", "thinkingOptions": [{"id": "high"}]}],
                        "modes": [{"id": "full-access"}]}
            if operation == "inspect":
                return {"identity": {"pid": 1}, "agents": [], "lifecycle": {"autoArchiveAfterMerge": False},
                        "page_info": {"next_cursor": None, "complete": True}}
            self.assertEqual(operation, "prepare-workspace")
            self.assertEqual(payload["creation_key"], d.read(path)["workspace_creation_key"])
            self.assertEqual(payload["workspace_id"], current["workspace_creation_id"])
            return {"creation_failure": self.native_creation_failure(current, "workspace")}

        with patch.object(d, "get_repo_root", return_value=self.root), \
                patch("common.task_workflow._task_dir", return_value=self.child), \
                patch.object(d, "package_admission"), patch.object(d, "adapter", side_effect=native), \
                contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(TaskWorkflowError, "failed without a registered workspace"):
                d.run(argparse.Namespace(command="delegate-start", child_task=str(self.child)))
            failed = d.read(path)
            self.assertEqual(failed["intent"], "prepare-workspace")
            self.assertIsNot(failed.get("workspace_not_submitted"), True)
            self.assertTrue((self.target / ".git/trellis-delegation-owner.json").exists())
            args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child), recover=False,
                                      disposition="retained", execute=True, reason="exact failed native terminal",
                                      approval_ref="fixture:existing")
            self.assertEqual(d.run(args), 0)
        retained = d.read(path)
        self.assertEqual(calls, ["capability", "inspect", "prepare-workspace"])
        self.assertEqual(retained["status"], "retired")
        self.assertTrue(retained["closure_evidence"]["resource_absent"])
        self.assertFalse((self.target / ".git/trellis-delegation-owner.json").exists())
        self.assertEqual((self.target / "source.py").read_text(), "value = 1\n")

    def test_interrupt_never_replays_an_unknown_withdrawal_or_stops_a_replacement_turn(self):
        record = self.modern_record()
        record["inputs"] = [{"id": "queued", "stage": "execute", "delivery": "queued"}]
        path = d.runtime_path(self.root, self.child.name)
        calls = []
        turn = "A"
        delivery = self.native_delivery(record, queued=["queued"])

        def native(_record, operation, payload):
            calls.append(operation)
            if operation == "observe":
                return {"agent": {"id": record["agent_id"], "status": "running", "activeTurn": {"id": turn}}}
            if operation == "withdraw":
                raise TaskWorkflowError("unknown", "reply lost")
            return delivery(_record, operation, payload)

        with self.assertRaisesRegex(TaskWorkflowError, "reply lost"):
            d.close_native(record, path, cancel=True, rpc=native)
        saved = d.read(path)
        self.assertEqual(saved["safety_intent"]["turn_id"], "A")
        self.assertEqual(saved["safety_intent"]["queue_ids"], ["queued"])
        turn = "B"
        with self.assertRaisesRegex(TaskWorkflowError, "without replaying"):
            d.close_native(saved, path, cancel=True, rpc=native)
        self.assertEqual(calls.count("withdraw"), 1)
        self.assertFalse({"interrupt", "close-agent", "stop-background"}.intersection(calls))
        self.assertNotIn("native_closure", saved)

    def test_concurrent_withdrawal_during_observation_cannot_be_replayed(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        intent = {"operation": "withdraw", "input_id": "queued"}

        def native(current, operation, payload):
            self.assertEqual(operation, "observe")
            current["safety_intent"] = intent
            d.save(path, current)
            return {"agent": {"id": current["agent_id"], "status": "running"}}

        with self.assertRaisesRegex(TaskWorkflowError, "without replaying"):
            d.close_native(record, path, cancel=True, rpc=native)
        self.assertEqual(d.read(path)["safety_intent"], intent)

    def test_turn_replacement_during_background_inventory_blocks_stop(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        calls = []
        delivery = self.native_delivery(record)

        def native(_record, operation, payload):
            calls.append(operation)
            if operation == "observe":
                turn = "B" if "background" in calls else "A"
                return {"agent": {"id": record["agent_id"], "status": "running", "activeTurn": {"id": turn}}}
            if operation == "background":
                return {"items": [{"id": "writer", "can_stop": True, "stop_token": "exact"}]}
            return delivery(_record, operation, payload)

        with self.assertRaisesRegex(TaskWorkflowError, "native turn changed"):
            d.close_native(record, path, cancel=True, rpc=native)
        self.assertEqual(d.read(path)["interrupt_boundary"]["turn_id"], "A")
        self.assertFalse({"interrupt", "close-agent", "stop-background"}.intersection(calls))

    def test_cancellation_withdraws_owned_inputs_but_preserves_unattributed_background_work(self):
        for withdrawal in ("withdrawn", "already_dispatching", "not_found"):
            with self.subTest(withdrawal=withdrawal):
                record = self.modern_record()
                record["inputs"] = [{"id": "queued", "stage": "execute", "delivery": "queued"}]
                path = d.runtime_path(self.root, self.child.name)
                state = {"queued": True, "closed": False, "work": True, "consumed": False}
                calls = []

                def native(_record, operation, payload):
                    calls.append(operation)
                    if operation == "observe":
                        return {"agent": {"id": record["agent_id"], "status": "closed" if state["closed"] else "idle", "activeTurn": None}}
                    if operation == "queue":
                        return {"held": True, "items": [{"id": "queued"}] if state["queued"] else []}
                    if operation == "timeline":
                        return {"epoch": "epoch", "entries": [
                            {"kind": "user_message", "turn_id": "turn", "message_ids": ["queued"]}
                        ] if state["consumed"] else [], "reset": False, "stale_cursor": False,
                            "gap": False, "has_older": False, "has_newer": False}
                    if operation == "withdraw":
                        self.assertEqual(payload["client_message_id"], "queued")
                        state.update(queued=False, consumed=withdrawal == "already_dispatching")
                        return {"withdrawn": True} if withdrawal == "withdrawn" else {"withdrawn": False, "reason": withdrawal}
                    if operation == "background":
                        return {"items": [{"id": "writer", "can_stop": True, "stop_token": "exact"}] if state["work"] else []}
                    if operation == "stop-background":
                        raise AssertionError("the native inventory does not prove this item's input ownership")
                    raise AssertionError(operation)

                with self.assertRaisesRegex(TaskWorkflowError, "background input ownership is unverified"):
                    d.close_native(record, path, cancel=True, rpc=native)
                self.assertNotIn("native_closure", record)
                self.assertTrue(state["work"])
                # Independent native item handling, not delegation's Agent-wide stop.
                state["work"] = False
                with self.assertRaisesRegex(TaskWorkflowError, "confirm runtime closure in Paseo"):
                    d.close_native(record, path, cancel=True, rpc=native)
                state["closed"] = True
                if withdrawal == "not_found":
                    with self.assertRaisesRegex(TaskWorkflowError, "unknown input delivery"):
                        d.close_native(record, path, cancel=False, retain=True, rpc=native)
                    self.assertNotIn("native_closure", record)
                else:
                    evidence = d.close_native(record, path, cancel=False, retain=True, rpc=native)
                    self.assertTrue(evidence["inputs_resolved"])
                    self.assertEqual(evidence["queue"]["items"], [])
                    self.assertEqual(evidence["background"]["items"], [])
                    retained = d.close_native(record, path, cancel=False, retain=True, rpc=native)
                    self.assertTrue(retained["inputs_resolved"])
                    self.assertNotIn("close-agent", calls)
                self.assertTrue(record["quarantined"])
                self.assertEqual(calls.count("withdraw"), 1)
                self.assertEqual(calls.count("stop-background"), 0)

    def test_stop_request_disables_dispatch_before_failed_native_observation(self):
        record = self.modern_record()
        record["inputs"] = [{"id": "queued", "stage": "execute", "delivery": "unknown"}]
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(messages, "adapter", side_effect=TaskWorkflowError("unknown", "offline")), \
                self.assertRaisesRegex(TaskWorkflowError, "offline"):
            d.close_native(record, path, cancel=True)
        saved = d.read(path)
        self.assertTrue(saved["cancel_requested"])
        self.assertTrue(saved["quarantined"])
        self.assertEqual(saved["execution_permission"], "none")
        self.assertNotIn("native_closure", saved)

    def test_unassigned_native_rejection_does_not_prevent_exact_owned_queue_withdrawal(self):
        record = self.modern_record()
        record["inputs"] = [{"id": "rejected", "stage": "execute", "delivery": "unknown"}]
        path = d.runtime_path(self.root, self.child.name)
        state = {"queued": True}
        calls = []

        def native(current, operation, payload):
            calls.append(operation)
            if operation == "observe":
                return {"agent": {"id": record["agent_id"], "status": "closed", "activeTurn": None}}
            if operation == "timeline":
                return {"epoch": "epoch", "entries": [
                    {"kind": "user_message", "message_ids": ["rejected"], "turn_id": None}],
                    "reset": False, "stale_cursor": False, "gap": False, "has_older": False, "has_newer": False}
            if operation == "queue":
                return {"held": True, "items": [{"id": "rejected"}] if state["queued"] else []}
            if operation == "withdraw":
                self.assertEqual(payload["client_message_id"], "rejected")
                state["queued"] = False
                return {"withdrawn": True}
            if operation == "background":
                return {"items": []}
            raise AssertionError(operation)

        closure = d.close_native(record, path, cancel=True, rpc=native)
        self.assertTrue(closure["inputs_resolved"])
        self.assertEqual(record["inputs"][0]["delivery"], "withdrawn")
        self.assertEqual(calls.count("withdraw"), 1)
        self.assertFalse({"interrupt", "close-agent", "stop-background"}.intersection(calls))

    def test_phase_gate_rejects_idle_or_incomplete_new_closure_evidence(self):
        record = self.modern_record()
        record.update(status="retired", closure_evidence={"disposition": "retained"})
        for closure in (
            {},
            {"observation": {"agent": {"status": "idle"}}},
            {"observation": {"agent": {"status": "closed"}}, "queue": {"items": [{"id": "left"}]},
             "background": {"items": []}, "inputs_resolved": True},
        ):
            record["closure_evidence"]["native_closure"] = closure
            with self.subTest(closure=closure), self.assertRaisesRegex(TaskWorkflowError, "not confirmed closed"):
                _assert_delegated_record_closed("child", record)
        record["closure_evidence"]["native_closure"] = {
            "observation": {"agent": {"status": "closed", "activeTurn": None}},
            "queue": {"items": []}, "background": {"items": []}, "inputs_resolved": True}
        _assert_delegated_record_closed("child", record)
        record["safety_intent"] = {"operation": "archive-agent"}
        with self.assertRaisesRegex(TaskWorkflowError, "not confirmed closed"):
            _assert_delegated_record_closed("child", record)

    def test_business_input_rechecks_native_archive_policy_and_current_package_labels(self):
        record = self.modern_record()
        observed = self.native_inspection(record)
        native = lambda *_: observed
        d.native_lifecycle(record, rpc=native)
        observed["lifecycle"]["autoArchiveAfterMerge"] = True
        with self.assertRaisesRegex(TaskWorkflowError, "autoArchiveAfterMerge"):
            d.native_lifecycle(record, rpc=native)
        observed["lifecycle"]["autoArchiveAfterMerge"] = False
        observed["agents"][0]["workspaceId"] = "other-workspace"
        with self.assertRaisesRegex(TaskWorkflowError, "workspace/checkout does not match"):
            d.native_lifecycle(record, rpc=native)
        observed["agents"][0]["workspaceId"] = record["workspace_id"]
        observed["agents"][0]["labels"]["trellis.attempt"] = "another-package"
        with self.assertRaisesRegex(TaskWorkflowError, "labels changed"):
            d.native_lifecycle(record, rpc=native)

    def test_late_rpc_receipt_is_preserved_without_resurrecting_retired_permission(self):
        record = self.record()
        record["control_task_name"] = self.child.name
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)

        def native(*_):
            latest = d.read(path)
            latest.update(status="retired", execution_permission="none",
                          closure_evidence={"disposition": "retained"})
            d.save(path, latest)
            return {"agent": {"id": "agent", "status": "idle"}}

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter", side_effect=native):
            with d.controller_transaction(self.root) as rpc, self.assertRaisesRegex(TaskWorkflowError, "late receipt preserved"):
                rpc(record, "observe", d.agent_payload(record))
        latest = d.read(path)
        self.assertEqual(latest["status"], "retired")
        self.assertEqual(latest["execution_permission"], "none")
        self.assertEqual(latest["late_receipts"][0]["operation"], "observe")

    def test_slow_child_rpc_releases_layout_lock_for_another_childs_safety_operation(self):
        first = self.record()
        first["control_task_name"] = self.child.name
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, first)
        second_dir = self.child.with_name("11-09-other")
        second_dir.mkdir()
        second = copy.deepcopy(first)
        second.update(control_task_name=second_dir.name, attempt_id="b" * 32, agent_id="other-agent")
        second["binding"]["child_task_id"] = "other"
        second["binding"]["binding_revision"] = d.digest({
            key: value for key, value in second["binding"].items() if key != "binding_revision"})
        d.save(d.runtime_path(self.root, second_dir.name), second)
        probe = """
import argparse, contextlib, io, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,sys.argv[1])
from common import worktree_delegation as d
from common import worktree_delegation_contract as contract
from common import worktree_delegation_messages as messages
from common import worktree_delegation_transport as transport
root, child = Path(sys.argv[2]), Path(sys.argv[3])
with patch.object(d,'get_repo_root',return_value=root), \\
     patch('common.task_workflow.get_repo_root',return_value=root), \\
     patch('common.task_workflow._task_dir',return_value=child), \\
     patch.object(contract,'task_inputs',return_value=({'id':'other'},{'id':'parent'},{},child.parent)), \\
     patch.object(d,'adapter',return_value={'agent':{'id':'other-agent','status':'idle','activeTurn':None}}), \\
     contextlib.redirect_stdout(io.StringIO()):
    assert d.run(argparse.Namespace(command='delegate-observe',child_task=str(child))) == 0
print('second safety finished before first RPC returned')
"""

        def native(*_):
            result = subprocess.check_output([sys.executable, "-c", probe, str(Path(d.__file__).parents[1]),
                                              str(self.root), str(second_dir)], timeout=5, text=True)
            self.assertIn("second safety finished", result)
            return {"agent": {"id": "agent", "status": "idle"}}

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter", side_effect=native):
            with d.controller_transaction(self.root) as rpc:
                self.assertEqual(rpc(first, "observe", d.agent_payload(first))["agent"]["status"], "idle")

    def test_late_rpc_cannot_clear_a_new_send_or_reopen_withdrawn_inputs(self):
        original = self.record()
        original.update(control_task_name=self.child.name, intent="send_pending",
                        send_pending={"client_message_id": "first", "stage": "followup"},
                        inputs=[{"id": "first", "stage": "followup", "delivery": "unknown"}])
        path = d.runtime_path(self.root, self.child.name)
        for change in ("new-send", "withdrawn", "cancelled", "new-daemon"):
            record = copy.deepcopy(original)
            d.save(path, record)

            def native(*_):
                latest = d.read(path)
                if change == "new-send":
                    latest["send_pending"] = {"client_message_id": "second", "stage": "followup"}
                    latest["inputs"].append({"id": "second", "stage": "followup", "delivery": "unknown"})
                elif change == "withdrawn":
                    latest["inputs"][0]["delivery"] = "withdrawn"
                    latest["withdrawals"] = {"first": {"withdrawn": True}}
                elif change == "cancelled":
                    latest.update(cancel_requested=True, execution_permission="none")
                else:
                    latest["daemon_identity"] = {"pid": 2}
                d.save(path, latest)
                return {"receipt": {"messageId": "first"}}

            with self.subTest(change=change), patch.object(d, "get_repo_root", return_value=self.root), \
                    patch("common.task_workflow._task_dir", return_value=self.child), \
                    patch.object(d, "adapter", side_effect=native), \
                    d.controller_transaction(self.root) as rpc, \
                    self.assertRaisesRegex(TaskWorkflowError, "late receipt preserved"):
                rpc(record, "followup", {**d.agent_payload(record), "client_message_id": "first"})
            latest = d.read(path)
            self.assertEqual(latest["late_receipts"][0]["request"]["client_message_id"], "first")
            if change == "new-send":
                self.assertEqual(latest["send_pending"]["client_message_id"], "second")
            elif change == "withdrawn":
                self.assertEqual(latest["inputs"][0]["delivery"], "withdrawn")
            elif change == "cancelled":
                self.assertEqual(latest["execution_permission"], "none")
            else:
                self.assertEqual(latest["daemon_identity"], {"pid": 2})

    def test_rpc_commit_compares_native_controller_ownership_generation(self):
        record = self.record()
        record["control_task_name"] = self.child.name
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        owner = {"generation": 1}

        def native(*_):
            owner["generation"] = 2
            return {"agent": {"id": record["agent_id"], "status": "idle"}}

        with patch.object(d, "get_repo_root", return_value=self.root), \
                patch("common.task_workflow._task_dir", return_value=self.child), \
                patch("common.task_continuity._load_owner", side_effect=lambda _: dict(owner)), \
                patch.object(d, "adapter", side_effect=native), \
                d.controller_transaction(self.root) as rpc, \
                self.assertRaisesRegex(TaskWorkflowError, "late receipt preserved"):
            rpc(record, "observe", d.agent_payload(record))
        self.assertEqual(d.read(path)["late_receipts"][0]["operation"], "observe")
        self.assertNotIn("last_rpc_receipt", d.read(path))

    def test_native_agent_inputs_contaminate_batches_but_ordinary_tools_and_prior_reuse_history_do_not(self):
        for source in ("agent_message", "agent_notification", "change_request", "schedule"):
            for same_turn in (True, False):
                record = self.modern_record()
                item = {"id": "controlled", "stage": "execute", "delivery": "consumed", "turn_id": "turn"}
                record["inputs"] = [item]
                self.modern_report(record, item, "result")
                path = d.runtime_path(self.root, self.child.name)
                delivery = self.native_delivery(record)

                def native(current, operation, payload):
                    observed = delivery(current, operation, payload)
                    if operation == "timeline":
                        observed["entries"].append({
                            "kind": "native_message", "source_kind": source,
                            "message_ids": ["controlled"], "turn_id": "turn" if same_turn else "foreign-turn",
                            "seq_start": 100})
                    return observed

                with self.subTest(source=source, same_turn=same_turn):
                    d.refresh_delivery(record, path, rpc=native)
                    if same_turn:
                        self.assertTrue(record["inputs"][0]["foreign_input"])
                    else:
                        self.assertEqual(record["independent_foreign_turns"], ["foreign-turn"])
                    with self.assertRaises(TaskWorkflowError):
                        d.candidate(record, "result")
        record = self.modern_record()
        item = {"id": "current", "stage": "execute", "delivery": "consumed", "turn_id": "turn"}
        record.update(inputs=[item], reuse_timeline_boundary={"epoch": "epoch", "seq": 10})
        result = self.modern_report(record, item, "result")
        delivery = self.native_delivery(record)

        def clean(current, operation, payload):
            observed = delivery(current, operation, payload)
            if operation == "timeline":
                observed["entries"].extend([
                    {"kind": "tool_call", "message_ids": [], "turn_id": "turn"},
                    {"kind": "native_message", "source_kind": "agent_message", "message_ids": ["old"],
                     "turn_id": "old-turn", "seq_start": 5}])
            return observed

        d.refresh_delivery(record, d.runtime_path(self.root, self.child.name), rpc=clean)
        self.assertEqual(d.candidate(record, "result"), result)

    def test_binding_freezes_target_and_inputs_without_initializing_target(self):
        first = d.freeze(self.root, self.child, self.target, "node-branch", "main", "settings.json", "requirements.json")
        self.assertFalse((self.target / ".trellis").exists())
        (self.child / "prd.md").write_text("changed contract\n")
        second = d.freeze(self.root, self.child, self.target, "node-branch", "main", "settings.json", "requirements.json")
        self.assertNotEqual(first["binding"]["binding_revision"], second["binding"]["binding_revision"])
        self.assertEqual(first["binding"]["role_sha256"], second["binding"]["role_sha256"])

    def test_runtime_writer_never_replaces_readable_state_with_oversized_json(self):
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, {"preserved": True})
        with self.assertRaisesRegex(TaskWorkflowError, "previous state preserved"):
            d.save(path, {"large": "x" * d.MAX_BYTES})
        self.assertEqual(d.read(path), {"preserved": True})
        writers = self.child / "writers.md"
        writers.write_bytes(b"Reviewed writers stopped.\r\n")
        evidence = contract.writer_evidence(self.child, writers.name)
        self.assertEqual(evidence["writer_evidence"], "Reviewed writers stopped.\r\n")
        contract.verify_writer_evidence(self.child, evidence)
        writers.write_bytes(b"Reviewed writers stopped.\n")
        with self.assertRaisesRegex(TaskWorkflowError, "evidence changed"):
            contract.verify_writer_evidence(self.child, evidence)
        for raw in (b"", b" \r\n", b"\xff"):
            writers.write_bytes(raw)
            with self.subTest(raw=raw), self.assertRaises(TaskWorkflowError):
                contract.writer_evidence(self.child, writers.name)

    def test_followup_requires_preparation_and_rechecks_inflight_changes_before_allocating_input(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "running",
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": record["settings"]["effort"]}}
        inspection = {"agents": [agent]}
        with patch.object(messages, "package_admission"), \
             patch.object(messages, "native_lifecycle", return_value=inspection), \
             patch.object(messages, "adapter") as native:
            with self.assertRaisesRegex(TaskWorkflowError, "preparation candidate"):
                d.send_input(self.root, self.child, record, path, "followup")
            prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prep-turn"}
            record["inputs"] = [prep]
            self.modern_report(record, prep, "ready")
            with self.assertRaisesRegex(TaskWorkflowError, "cannot bypass"):
                d.send_input(self.root, self.child, record, path, "followup")
            record["inputs"].append({"id": "initial", "stage": "execute", "delivery": "queued"})

            def concurrent_input(*_, **__):
                record["intent"] = "send_pending"
                return inspection

            with patch.object(messages, "native_lifecycle", side_effect=concurrent_input):
                with self.assertRaisesRegex(TaskWorkflowError, "preflight became stale"):
                    d.send_input(self.root, self.child, record, path, "followup")
            self.assertEqual([item["id"] for item in record["inputs"]], ["prep", "initial"])
            native.assert_not_called()

    def test_preparation_blocked_is_visible_without_becoming_a_business_result(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prepare-turn"}
        record["inputs"] = [prep]
        blocked = self.modern_report(record, prep, "blocked")
        self.assertEqual(d.candidate(record, "blocked"), blocked)
        self.assertIsNone(d.candidate(record, "ready"))
        self.assertIsNone(d.candidate(record, "result"))
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)

        def native(current, operation, payload):
            if operation in {"queue", "timeline"}:
                return self.native_delivery(current, turn="prepare-turn")(current, operation, payload)
            self.assertIn(operation, {"wait", "observe"})
            return {"agent": {"id": record["agent_id"], "status": "idle"}}

        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch("common.task_workflow._load", return_value=({"status": "in_progress"}, {})), \
             patch.object(d, "adapter", side_effect=native):
            for operation in ("wait", "inspect"):
                output = io.StringIO()
                args = argparse.Namespace(command="delegate-inspect", child_task=str(self.child), timeout_ms=1000)
                with contextlib.redirect_stdout(output):
                    result = d.wait_for_node(args) if operation == "wait" else d.run(args)
                self.assertEqual(result, 0)
                self.assertEqual(json.loads(output.getvalue())["candidates"]["blocked"], blocked)
        record["inputs"].append({"id": "execute", "stage": "execute", "delivery": "queued"})
        self.assertIsNone(d.candidate(record, "blocked"))
        self.assertEqual(d.candidate(record, "blocked", input_id="prep"), blocked)

    def test_public_followup_freezes_a_new_preparation_input_without_granting_writes(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prepare-turn"}
        record["inputs"] = [prep]
        blocked = self.modern_report(record, prep, "blocked")
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        (self.child / "clarification.md").write_text("Read the approved parent package through its read-only file reference.")
        sent = []

        def native(current, operation, payload):
            if operation in {"queue", "timeline"}:
                return self.native_delivery(current)(current, operation, payload)
            if operation == "inspect":
                return {**self.native_inspection(current), "agents": [{
                    **self.agent_binding(current), "provider": "codex", "status": "running",
                    "runtimeInfo": {"model": current["settings"]["model"], "modeId": "full-access",
                                    "thinkingOptionId": "high"}}]}
            self.assertEqual(operation, "execute")
            saved = d.read(path)
            item = saved["inputs"][-1]
            context = d.read(Path(item["context_ref"]))
            self.assertEqual(context["stage"], "prepare")
            self.assertEqual(context["execution_permission"], "preparation")
            self.assertEqual(item["stage"], "prepare")
            self.assertEqual(saved["intent"], "send_pending")
            self.assertIn("read-only file reference", payload["prompt"])
            sent.append(payload["client_message_id"])
            return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}

        args = argparse.Namespace(command="delegate-followup", child_task=str(self.child),
                                  instructions_ref="clarification.md")
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(messages, "package_admission"), patch.object(d, "adapter", side_effect=native), \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(d.run(args), 0)
        current = d.read(path)
        self.assertEqual(len(sent), 1)
        self.assertNotEqual(sent[0], prep["id"])
        self.assertEqual(current["execution_permission"], "preparation")
        self.assertEqual(len(current["inputs"]), 2)
        self.assertEqual(d.candidate(current, "blocked", input_id="prep"), blocked)
        self.assertIsNone(d.candidate(current, "ready"))

    def test_conflicting_reports_in_one_turn_cannot_be_hidden_by_a_later_batch(self):
        record = self.modern_record()
        for stage, kind in [("prepare", "ready"), ("execute", "result")]:
            with self.subTest(stage=stage):
                first, second, latest = [
                    {"id": stage + key, "stage": stage, "delivery": "consumed", "turn_id": turn}
                    for key, turn in [("1", "shared"), ("2", "shared"), ("3", "later")]]
                record["inputs"] = [first, second, latest]
                batch = [first["id"], second["id"]]
                self.modern_report(record, first, "blocked", batch=batch)
                self.modern_report(record, second, kind, batch=batch)
                self.modern_report(record, latest, kind)
                for name in (kind, "blocked"):
                    with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
                        d.candidate(record, name, current_head=False)
                with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
                    d._validated_input_candidates(record, d.runtime_path(self.root, self.child.name))
                with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
                    d.current_candidates(record)
                with self.assertRaisesRegex(TaskWorkflowError, "conflicting candidates"):
                    capsule._project(self.root, self.child, {}, record, "local")

    def test_same_binding_rework_appends_commits_and_identifies_rewritten_historical_input(self):
        record = self.modern_record()
        first = {"id": "first", "stage": "execute", "delivery": "consumed", "turn_id": "first-turn"}
        latest = {"id": "repair", "stage": "followup", "delivery": "consumed", "turn_id": "repair-turn"}
        record["inputs"] = [first, latest]

        def publish(item):
            report = self.modern_report(record, item, "result")
            report.update(changed_paths=["source.py"], source_commits=self.git(
                "rev-list", "--reverse", record["binding"]["base_commit"] + "..HEAD").splitlines())
            location = self.target / ".trellis-delegation" / record["attempt_id"] / item["id"] / "result.json"
            d.save(location, report)
            return location

        (self.target / "source.py").write_text("value = 2\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "first delivery")
        original = publish(first)
        original_bytes = original.read_bytes()
        (self.target / "source.py").write_text("value = 3\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "append repair")
        publish(latest)
        path = d.runtime_path(self.root, self.child.name)
        self.assertEqual(len(d._validated_input_candidates(record, path)), 2)
        old_head = self.git("rev-parse", "HEAD")
        rewritten = self.git("commit-tree", self.git("rev-parse", "HEAD^{tree}"),
                             "-p", record["binding"]["base_commit"], "-m", "rewritten fixture history")
        self.git("update-ref", "refs/heads/main", rewritten, old_head)
        publish(latest)
        with self.assertRaisesRegex(TaskWorkflowError, "historical input first HEAD.*append repair commits"):
            d._validated_input_candidates(record, path)
        self.assertEqual(original.read_bytes(), original_bytes)

    def test_preparation_continuation_keeps_latest_readiness_and_business_followup_separate(self):
        record = self.modern_record()
        first = {"id": "first", "stage": "prepare", "delivery": "consumed", "turn_id": "first-turn"}
        latest = {"id": "latest", "stage": "prepare", "delivery": "queued"}
        record["inputs"] = [first, latest]
        self.modern_report(record, first, "ready")
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "running",
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}
        sent = []

        def native(_record, _operation, payload):
            if _operation in {"timeline", "queue"}:
                queued = [item["id"] for item in _record["inputs"] if item["delivery"] != "consumed"]
                observation = self.native_delivery(_record, queued=queued)(_record, _operation, payload)
                for entry in observation.get("entries", []):
                    item = next(item for item in _record["inputs"] if item["id"] == entry["message_ids"][0])
                    entry["turn_id"] = item["turn_id"]
                    if item.get("foreign_input"):
                        entry["message_ids"].append("external")
                return observation
            sent.append(payload["client_message_id"])
            return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}

        with patch.object(messages, "package_admission"), \
             patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
            with self.assertRaisesRegex(TaskWorkflowError, "preparation candidate"):
                d.send_input(self.root, self.child, record, path, "execute", rpc=native)
            latest.update(delivery="consumed", turn_id="latest-turn")
            ready = self.modern_report(record, latest, "ready")
            ready["missing"] = ["approved reference"]
            latest_path = self.target / ".trellis-delegation" / record["attempt_id"] / latest["id"] / "ready.json"
            d.save(latest_path, ready)
            with self.assertRaisesRegex(TaskWorkflowError, "preparation candidate"):
                d.send_input(self.root, self.child, record, path, "execute", rpc=native)
            ready["missing"] = []
            d.save(latest_path, ready)
            first["foreign_input"] = True
            with self.assertRaisesRegex(TaskWorkflowError, "consumption evidence"):
                d.send_input(self.root, self.child, record, path, "execute", rpc=native)
            first["foreign_input"] = False
            self.assertEqual(sent, [])
            d.send_input(self.root, self.child, record, path, "execute", rpc=native)
            with self.assertRaisesRegex(TaskWorkflowError, "already allocated"):
                d.send_input(self.root, self.child, record, path, "execute", rpc=native)
            d.send_input(self.root, self.child, record, path, "followup", "Continue the approved implementation.", rpc=native)
        self.assertEqual(record["execution_permission"], "implementation")
        self.assertEqual([item["stage"] for item in record["inputs"]], ["prepare", "prepare", "execute", "followup"])
        self.assertEqual(len(sent), 2)

    def test_followup_refuses_unknown_held_or_foreign_input_but_keeps_clean_busy_queue(self):
        original = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prep"}
        original["inputs"] = [prep, {"id": "business", "stage": "execute", "delivery": "queued", "receipt": {}}]
        self.modern_report(original, prep, "ready")
        path = d.runtime_path(self.root, self.child.name)
        sent = []
        for case in ("unknown", "held", "held-item", "foreign-queue", "foreign-turn", "same-turn", "clean"):
            record = copy.deepcopy(original)
            agent = self.native_inspection(record)["agents"][0]
            agent["status"] = "running"

            def native(current, operation, payload):
                if operation == "followup":
                    sent.append(payload["client_message_id"])
                    return {"receipt": {"messageId": payload["client_message_id"]}}
                if operation == "queue":
                    items = [] if case == "unknown" else [{"id": "business", "held": case == "held-item"}]
                    if case == "foreign-queue":
                        items.append({"id": "foreign"})
                    return {"held": case == "held", "items": items}
                observed = self.native_delivery(record, turn=None, queued=["business"])(current, operation, payload)
                if case in {"foreign-turn", "same-turn"}:
                    observed["entries"].append({"kind": "native_message", "source_kind": "agent_message",
                        "message_ids": ["foreign"], "turn_id": "prep" if case == "same-turn" else "outside",
                        "seq_start": 50})
                return observed

            with self.subTest(case=case), patch.object(messages, "package_admission"), \
                    patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
                if case == "clean":
                    d.send_input(self.root, self.child, record, path, "followup", rpc=native)
                    self.assertIsNone(record["inputs"][-1]["predecessor"])
                else:
                    with self.assertRaisesRegex(TaskWorkflowError, "held|foreign|unresolved|contaminated"):
                        d.send_input(self.root, self.child, record, path, "followup", rpc=native)
                    self.assertEqual(len(record["inputs"]), 2)
                    if case == "unknown":
                        coverage = record["delivery_observation"]
                        self.assertEqual(coverage["unresolved_input_ids"], ["business"])
                        self.assertEqual(coverage["input_ids"], ["prep", "business"])
                        self.assertIs(coverage["atomic_snapshot"], False)
        self.assertEqual(len(sent), 1)

    def test_idle_followup_requires_clean_source_at_the_preceding_outcome_head(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prep"}
        business = {"id": "business", "stage": "execute", "delivery": "consumed", "turn_id": "business"}
        record["inputs"] = [prep, business]
        self.modern_report(record, prep, "ready")
        outcome = self.modern_report(record, business, "result")
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "idle", "activeTurn": None,
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}
        native = self.native_delivery(record, turn=None)
        with patch.object(messages, "package_admission"), \
                patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
            for name, content in (("source.py", "value = 2\n"), ("untracked.py", "new = 1\n")):
                file = self.target / name
                original = file.read_text() if file.exists() else None
                file.write_text(content)
                with self.subTest(name=name), self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
                    d.send_input(self.root, self.child, record, path, "followup", rpc=native)
                if original is None:
                    file.unlink()
                else:
                    file.write_text(original)
                self.assertEqual(len(record["inputs"]), 2)
            d.send_input(self.root, self.child, record, path, "followup", rpc=native)
        self.assertEqual(record["inputs"][-1]["predecessor"], {
            "input_ids": ["business"], "head_commit": outcome["head_commit"],
            "candidate_revision": d.digest(outcome)})
        self.assertEqual(record["inputs"][-1]["after_input_ids"], ["business"])

    def test_idle_followup_rejects_external_head_and_forbidden_history_even_after_revert(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prep"}
        business = {"id": "business", "stage": "execute", "delivery": "consumed", "turn_id": "business"}
        record["inputs"] = [prep, business]
        self.modern_report(record, prep, "ready")
        outcome = self.modern_report(record, business, "result")
        outcome_path = Path(contract.candidate_paths(record, "business")["result_path"])
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "idle", "activeTurn": None,
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}
        native = self.native_delivery(record, turn=None)
        (self.target / "source.py").write_text("external = 1\n")
        self.git("add", "source.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "external same-scope commit")
        with patch.object(messages, "package_admission"), \
                patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
            with self.assertRaisesRegex(TaskWorkflowError, "HEAD differs"):
                d.send_input(self.root, self.child, record, path, "followup", rpc=native)
            (self.target / "outside.py").write_text("forbidden = 1\n")
            self.git("add", "outside.py")
            self.git("-c", "commit.gpgsign=false", "commit", "-m", "outside scope")
            self.git("rm", "outside.py")
            self.git("-c", "commit.gpgsign=false", "commit", "-m", "revert outside scope")
            outcome["head_commit"] = self.git("rev-parse", "HEAD")
            d.save(outcome_path, outcome)
            with self.assertRaisesRegex(TaskWorkflowError, "commit history"):
                d.send_input(self.root, self.child, record, path, "followup", rpc=native)
        self.assertEqual(len(record["inputs"]), 2)

    def test_queued_preparation_clarification_uses_the_consumed_native_batch(self):
        record = self.modern_record()
        first = {"id": "first", "stage": "prepare", "delivery": "queued"}
        record["inputs"] = [first]
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "running",
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}

        def native(_record, _operation, payload):
            if _operation in {"timeline", "queue"}:
                return self.native_delivery(_record, queued=["first"])(_record, _operation, payload)
            return {"receipt": {"messageId": payload["client_message_id"], "activeTurnBehavior": "queue"}}

        with patch.object(messages, "package_admission"), \
             patch.object(messages, "native_lifecycle", return_value={"agents": [agent]}):
            d.send_input(self.root, self.child, record, path, "prepare", "Use the approved read-only reference.", rpc=native)
        self.assertEqual(record["execution_permission"], "preparation")
        self.assertEqual(record["inputs"][0], first)
        self.assertIsNone(d.candidate(record, "ready"))
        d.refresh_delivery(record, path, rpc=self.native_delivery(record, turn="shared-turn"))
        batch = [item["id"] for item in record["inputs"]]
        ready = self.modern_report(record, record["inputs"][-1], "ready", batch=batch)
        self.assertEqual(d.candidate(record, "ready"), ready)
        self.assertTrue(all(item["delivery"] == "consumed" for item in record["inputs"]))

    def test_preparation_continuation_rejects_unresolved_polluted_or_changed_inputs(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prepare-turn"}
        record["inputs"] = [prep]
        self.modern_report(record, prep, "blocked")
        path = d.runtime_path(self.root, self.child.name)
        agent = {"provider": "codex", "status": "running",
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}
        for changed in ("unknown", "foreign", "implementation", "dirty", "base", "model", "execute_race", "authority_race"):
            with self.subTest(changed=changed):
                current = copy.deepcopy(record)
                observed = copy.deepcopy(agent)
                if changed == "unknown":
                    current["inputs"][0]["delivery"] = "unknown"
                elif changed == "foreign":
                    current["inputs"][0]["foreign_input"] = True
                elif changed == "implementation":
                    current["execution_permission"] = "implementation"
                elif changed == "dirty":
                    (self.target / "source.py").write_text("unexpected = True\n")
                elif changed == "base":
                    current["binding"]["base_commit"] = "0" * 40
                elif changed == "model":
                    observed["runtimeInfo"]["model"] = "different-model"
                def inspection(*_, **__):
                    if changed == "execute_race":
                        current["inputs"].append({"id": "execute", "stage": "execute", "delivery": "queued"})
                        current["execution_permission"] = "implementation"
                    return {"agents": [observed]}
                try:
                    expected = {"unknown": "unresolved", "foreign": "contaminated",
                                "implementation": "permission", "dirty": "unpreserved",
                                "base": "merge-base", "model": "model", "execute_race": "business input",
                                "authority_race": "authorization revoked"}[changed]
                    admission = [None, TaskWorkflowError("TASK_PHASE_NOT_AUTHORIZED", "authorization revoked")] if changed == "authority_race" else None
                    with patch.object(messages, "package_admission", side_effect=admission), \
                         patch.object(messages, "native_lifecycle", side_effect=inspection), \
                         patch.object(messages, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, expected):
                        d.send_input(self.root, self.child, current, path, "prepare", "Clarify approved references.")
                    native.assert_not_called()
                    self.assertEqual(len(current["inputs"]), 2 if changed == "execute_race" else 1)
                finally:
                    (self.target / "source.py").write_text("value = 1\n")

    def test_normal_closure_does_not_implicitly_cancel_an_active_native_turn(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        calls = []

        def native(_record, operation, payload):
            calls.append(operation)
            return {"agent": {"id": record["agent_id"], "status": "running", "activeTurn": {"id": "active"}}}

        with self.assertRaisesRegex(TaskWorkflowError, "delegate-interrupt"):
            d.close_native(record, path, cancel=False, rpc=native)
        self.assertEqual(calls, ["observe"])
        self.assertNotIn("cancel_requested", record)

    def test_normal_closure_preserves_authority_when_preflight_is_blocked(self):
        for blocker in ("background", "late-turn"):
            with self.subTest(blocker=blocker):
                record = self.modern_record()
                record["execution_permission"] = "implementation"
                path = d.runtime_path(self.root, self.child.name)
                delivery = self.native_delivery(record)
                observations = 0

                def native(current, operation, payload):
                    nonlocal observations
                    if operation == "observe":
                        observations += 1
                        running = blocker == "late-turn" and observations > 1
                        return {"agent": {"id": current["agent_id"],
                                          "status": "running" if running else "closed",
                                          "activeTurn": {"id": "late"} if running else None}}
                    if operation == "background":
                        return {"items": [{"id": "background-writer"}] if blocker == "background" else []}
                    return delivery(current, operation, payload)

                match = "background writer remains" if blocker == "background" else "not confirmed closed"
                with self.assertRaisesRegex(TaskWorkflowError, match):
                    d.close_native(record, path, cancel=False, rpc=native)
                self.assertEqual(d.read(path)["execution_permission"], "implementation")
                self.assertNotIn("safety_intent", d.read(path))
                self.assertNotIn("cancel_requested", d.read(path))

    def test_first_execution_rechecks_clean_source_after_native_preflight(self):
        record = self.modern_record()
        prep = {"id": "prep", "stage": "prepare", "delivery": "consumed", "turn_id": "prepare-turn"}
        record["inputs"] = [prep]
        self.modern_report(record, prep, "ready")
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        agent = {"provider": "codex", "status": "idle",
                 "runtimeInfo": {"model": record["settings"]["model"], "modeId": "full-access",
                                 "thinkingOptionId": "high"}}

        def inspection(*_, **__):
            (self.target / "source.py").write_text("outside_change = True\n")
            return {"agents": [agent]}

        with patch.object(messages, "package_admission"), \
             patch.object(messages, "native_lifecycle", side_effect=inspection), \
             patch.object(messages, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
            d.send_input(self.root, self.child, record, path, "execute")
        native.assert_not_called()
        self.assertEqual(d.read(path)["inputs"], [prep])
        self.assertEqual(d.read(path)["execution_permission"], "preparation")

    def test_legacy_idle_retirement_cannot_satisfy_the_new_phase_closure_gate(self):
        record = self.record()
        record.update(status="retired", closure_evidence={"observation": {"agent": {"status": "idle"}}})
        with self.assertRaisesRegex(TaskWorkflowError, "closed natively"):
            _assert_delegated_record_closed("child", record)
        record["closure_evidence"]["observation"]["agent"]["status"] = "closed"
        _assert_delegated_record_closed("child", record)

    def test_directory_binding_uses_the_current_branch_and_exact_checkout(self):
        before = self.git("worktree", "list", "--porcelain")
        record = d.freeze(self.root, self.child, self.target, "main", "main",
                          "settings.json", "requirements.json", target_mode="directory")
        record["worktree_path"] = str(self.target)
        self.assertEqual(record["binding"]["format_version"], 3)
        self.assertEqual(record["binding"]["base_commit"], self.git("rev-parse", "HEAD"))
        self.assertEqual(record["binding"]["execution_ref"], "refs/heads/main")
        same = d.freeze(self.root, self.child, self.target, "refs/heads/main", "refs/heads/main",
                        "settings.json", "requirements.json", target_mode="directory")
        self.assertEqual(same["binding"], record["binding"])
        with self.assertRaisesRegex(TaskWorkflowError, "literal local branch"):
            d.freeze(self.root, self.child, self.target, "refs/tags/main", "main",
                     "settings.json", "requirements.json", target_mode="directory")
        self.assertEqual(d.assert_worktree(record), self.target)
        self.assertEqual(self.git("worktree", "list", "--porcelain"), before)
        self.assertFalse((self.target / ".trellis").exists())
        with self.assertRaisesRegex(TaskWorkflowError, "already be on"):
            d.freeze(self.root, self.child, self.target, "other", "main",
                     "settings.json", "requirements.json", target_mode="directory")

    @unittest.skipIf(os.name == "nt", "POSIX filename semantics")
    def test_git_paths_preserve_distinct_control_characters_and_outer_spaces(self):
        names = ["line\rfile.py", "line\nfile.py", "line\r\nfile.py", " leading.py", "trailing.py "]
        (self.child / "requirements.json").write_text(json.dumps({"version": 1, "allowed_paths": names}))
        record = self.record()
        tree = Path(record["worktree_path"])
        for name in names:
            (tree / name).write_text("value = 2\n")
        self.git("add", "--all", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "exact filenames", cwd=tree)
        paths = d.git_paths(tree, "diff", "--name-only", record["binding"]["base_commit"], "HEAD")
        self.assertEqual(set(paths), set(names))
        report = self.report(record)
        report.update(changed_paths=paths, source_commits=[report["head_commit"]])
        d.clean_result(record, report)

    def test_git_identity_preserves_checkout_path_whitespace(self):
        checkout = self.root / " trailing checkout "
        self.git("clone", str(self.target), str(checkout))
        self.assertEqual(contract.identity(checkout)["checkout"], str(checkout))

    @unittest.skipIf(os.name == "nt", "POSIX filename semantics")
    def test_carriage_return_cannot_masquerade_as_an_allowed_line_feed_path(self):
        (self.child / "requirements.json").write_text(json.dumps({
            "version": 1, "allowed_paths": ["line\nfile.py"], "forbidden_paths": ["line\rfile.py"]}))
        record = self.record()
        tree = Path(record["worktree_path"])
        (tree / "line\rfile.py").write_text("forbidden = 1\n")
        self.git("add", "--all", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "original carriage return", cwd=tree)
        report = self.report(record)
        report.update(changed_paths=["line\nfile.py"], source_commits=[report["head_commit"]])
        with self.assertRaisesRegex(TaskWorkflowError, "native Git"):
            d.clean_result(record, report)
        report["changed_paths"] = ["line\rfile.py"]
        with self.assertRaisesRegex(TaskWorkflowError, "authorized paths"):
            d.clean_result(record, report)

    def test_rename_scope_checks_both_original_and_destination_independently_of_git_config(self):
        (self.target / "outside.py").write_text("unchanged rename content\n")
        self.git("add", "outside.py")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "original outside file")
        (self.child / "requirements.json").write_text(json.dumps({
            "version": 1, "allowed_paths": ["allowed.py"]}))
        record = self.record()
        tree = Path(record["worktree_path"])
        self.git("config", "diff.renames", "true", cwd=tree)
        self.git("mv", "outside.py", "allowed.py", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "rename across write scope", cwd=tree)
        report = self.report(record)
        report.update(changed_paths=d.git_paths(tree, "diff", "--name-only",
                                               record["binding"]["base_commit"], report["head_commit"]),
                      source_commits=[report["head_commit"]])
        self.assertEqual(set(report["changed_paths"]), {"outside.py", "allowed.py"})
        with self.assertRaisesRegex(TaskWorkflowError, "authorized paths"):
            d.clean_result(record, report)

    def test_ignored_candidate_ancestor_is_rejected_before_agent_or_input_publication(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        outside = self.root / "outside-candidates"
        outside.mkdir()
        (outside / "preserved").write_text("original")
        (self.target / ".git/info/exclude").write_text(".trellis-delegation/\n")
        (self.target / ".trellis-delegation").symlink_to(outside, target_is_directory=True)
        with patch.object(d.shutil, "which", return_value=sys.executable), \
                patch.object(d, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, "candidate ancestor"):
            d.prepare_agent(self.root, self.child, record, path, rpc=native)
        native.assert_not_called()
        self.assertFalse(path.with_name("context.json").exists())
        with patch.object(messages, "package_admission"), \
                patch.object(messages, "native_lifecycle", return_value={"agents": [{}]}), \
                patch.object(d, "adapter") as native, self.assertRaisesRegex(TaskWorkflowError, "candidate ancestor"):
            d.send_input(self.root, self.child, record, path, "prepare", rpc=native)
        native.assert_not_called()
        self.assertEqual(record["inputs"], [])
        self.assertEqual(record["execution_permission"], "preparation")
        self.assertEqual(sorted(p.name for p in outside.iterdir()), ["preserved"])

    def test_submodule_source_clean_overrides_ignore_settings_and_preserves_disjoint_scope(self):
        seed = self.root / "module-source"
        self.git("clone", str(self.target), str(seed))
        self.git("-c", "protocol.file.allow=always", "submodule", "add", str(seed), "component")
        self.git("config", "-f", ".gitmodules", "submodule.component.ignore", "all")
        self.git("add", ".gitmodules", "component")
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "module fixture")
        self.git("config", "submodule.component.ignore", "all")
        self.git("config", "diff.ignoreSubmodules", "all")
        (self.child / "requirements.json").write_text(json.dumps({
            "version": 1, "allowed_paths": ["component/**"]}))
        record = self.modern_record()
        module = self.target / "component"
        baseline = self.git("rev-parse", "HEAD", cwd=module)
        contract.source_clean(record)
        for change in ("worktree", "index", "untracked", "head"):
            with self.subTest(change=change):
                if change == "untracked":
                    (module / "new.py").write_text("new = 1\n")
                else:
                    (module / "source.py").write_text("value = 2\n")
                    if change in {"index", "head"}:
                        self.git("add", "source.py", cwd=module)
                    if change == "head":
                        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                                 "-c", "commit.gpgsign=false", "commit", "-m", "module head", cwd=module)
                with self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
                    contract.source_clean(record)
                # A docs-only writer may coexist with this separate component writer.
                docs = copy.deepcopy(record)
                docs["requirements"]["allowed_paths"] = ["docs/**"]
                contract.source_clean(docs)
                if change == "untracked":
                    (module / "new.py").unlink()
                else:
                    self.git("restore", "--source", baseline, "--staged", "--worktree", "source.py", cwd=module)
                    if change == "head":
                        self.git("checkout", "--detach", baseline, cwd=module)
        contract.source_clean(record)
        (module / "source.py").write_text("value = 3\n")
        self.git("add", "source.py", cwd=module)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                 "-c", "commit.gpgsign=false", "commit", "-m", "staged parent gitlink", cwd=module)
        self.git("add", "component")
        with self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
            contract.source_clean(record)

    def test_nested_submodules_require_available_exact_clean_checkouts(self):
        seed = self.root / "nested-source"
        self.git("clone", str(self.target), str(seed))
        self.git("-c", "protocol.file.allow=always", "submodule", "add", str(seed), "component")
        module = self.target / "component"
        self.git("-c", "protocol.file.allow=always", "submodule", "add", str(seed), "nested", cwd=module)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                 "-c", "commit.gpgsign=false", "commit", "-am", "nested module", cwd=module)
        self.git("-c", "commit.gpgsign=false", "commit", "-am", "outer module")
        (self.child / "requirements.json").write_text(json.dumps({
            "version": 1, "allowed_paths": ["component/nested/**"]}))
        record = self.modern_record()
        contract.source_clean(record)
        nested = module / "nested"
        (nested / "new.py").write_text("unpreserved = 1\n")
        with self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
            contract.source_clean(record)
        (nested / "new.py").unlink()
        self.git("submodule", "deinit", "-f", "nested", cwd=module)
        with self.assertRaisesRegex(TaskWorkflowError, "exact checkout root"):
            contract.source_clean(record)

    def test_candidate_paths_are_per_input_and_reject_links_at_every_owned_level(self):
        record = self.modern_record()
        path = d.runtime_path(self.root, self.child.name)
        locator = d.projection(self.root, self.child, record, path)
        shared = d.read(Path(d.read(locator)["context_ref"]))
        self.assertNotIn("ready_path", shared)
        paths = contract.candidate_paths(record, "first")
        self.assertEqual(Path(paths["ready_path"]), self.target / ".trellis-delegation" / record["attempt_id"] / "first/ready.json")
        outside = self.root / "outside-path"
        outside.mkdir()
        (outside / "ready.json").write_text("preserved")
        for level in ("root", "attempt", "input", "file"):
            base = self.target / ".trellis-delegation"
            link = {"root": base, "attempt": base / record["attempt_id"],
                    "input": base / record["attempt_id"] / "first",
                    "file": base / record["attempt_id"] / "first/ready.json"}[level]
            link.parent.mkdir(parents=True, exist_ok=True)
            destination = outside / "ready.json" if level == "file" else outside
            link.symlink_to(destination, target_is_directory=level != "file")
            try:
                with self.subTest(level=level), self.assertRaisesRegex(TaskWorkflowError, "redirected"):
                    contract.candidate_paths(record, "first")
            finally:
                link.unlink()
        self.assertEqual((outside / "ready.json").read_text(), "preserved")

    @unittest.skipIf(os.name == "nt", "POSIX byte filenames")
    def test_unrepresentable_git_path_is_explicitly_withheld_without_replacement_decoding(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        file = os.open(os.fsencode(tree) + b"/invalid-\xff.py", os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(file)
        self.git("add", "--all", cwd=tree)
        with self.assertRaisesRegex(TaskWorkflowError, "not valid UTF-8"):
            d.git_paths(tree, "diff", "--name-only", "--cached")

    def test_initialized_submodules_use_separate_real_git_dirs_without_new_worktrees(self):
        superproject = self.root / "superproject"
        superproject.mkdir()
        self.git("init", "-b", "main", cwd=superproject)
        self.git("config", "user.name", "Fixture", cwd=superproject)
        self.git("config", "user.email", "fixture@example.com", cwd=superproject)
        records = []
        for index, name in enumerate(("component-a", "component-b")):
            self.git("-c", "protocol.file.allow=always", "submodule", "add", str(self.target), name,
                     cwd=superproject)
            target = superproject / name
            self.assertTrue((target / ".git").is_file())
            before = self.git("worktree", "list", "--porcelain", cwd=target)
            record = d.freeze(self.root, self.child, target, "main", "main",
                              "settings.json", "requirements.json", target_mode="directory")
            record.update(attempt_id=str(index) * 32, control_project_id=d.digest(str(self.root).encode()))
            d.checkout_claim(record, d.runtime_path(self.root, name))
            self.assertEqual(d.assert_worktree({**record, "worktree_path": str(target)}), target)
            self.assertEqual(self.git("worktree", "list", "--porcelain", cwd=target), before)
            records.append(record)
        self.assertNotEqual(records[0]["checkout_git_dir"], records[1]["checkout_git_dir"])
        self.git("add", ".gitmodules", "component-a", "component-b", cwd=superproject)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "two initialized submodules", cwd=superproject)
        entries = self.git("ls-files", "--stage", cwd=superproject).splitlines()
        self.assertEqual(sum(line.startswith("160000 ") for line in entries), 2)

    def test_writer_overlap_checks_nested_physical_scope_without_serializing_siblings(self):
        seed = self.root / "module-source"
        self.git("clone", str(self.target), str(seed))
        for name in ("component-a", "component-b"):
            self.git("-c", "protocol.file.allow=always", "submodule", "add", str(seed), name)
        self.git("-c", "commit.gpgsign=false", "commit", "-am", "two modules")
        record = self.modern_record()
        record["requirements"]["allowed_paths"] = ["component-a/**"]
        a, b = self.target / "component-a", self.target / "component-b"
        self.assertTrue(contract.writer_overlaps(record, a))
        self.assertFalse(contract.writer_overlaps(record, b))
        record["requirements"]["allowed_paths"] = ["docs/**"]
        self.assertFalse(contract.writer_overlaps(record, a))
        child = copy.deepcopy(record)
        child["binding"]["target_locator"] = str(a)
        child["target_identity"] = contract.identity(a)
        self.assertTrue(contract.writer_overlaps(child, self.target))
        self.assertFalse(contract.writer_overlaps(child, b))
        (a / "subdirectory").mkdir()
        self.assertTrue(contract.writer_overlaps(child, a / "subdirectory"))
        with self.assertRaisesRegex(TaskWorkflowError, "cannot verify"):
            contract.writer_overlaps(child, a / "missing")
        self.assertFalse(contract.writer_overlaps(child, self.root / "unrelated-missing"))
        alternate = self.root / "alternate"
        self.git("worktree", "add", "-b", "alternate", str(alternate), "HEAD")
        self.assertFalse(contract.writer_overlaps(record, alternate))
        self.assertFalse(contract.writer_overlaps(record, seed))

    def test_execution_git_dir_and_native_workspace_mapping_remain_frozen(self):
        legacy = self.record()
        legacy["checkout_git_dir"] = self.git("rev-parse", "--absolute-git-dir", cwd=legacy["worktree_path"])
        duplicate = self.root / "duplicate-checkout"
        self.git("worktree", "add", "--force", str(duplicate), "node-branch")
        with self.assertRaisesRegex(TaskWorkflowError, "git-dir identity changed"):
            d.assert_worktree({**legacy, "worktree_path": str(duplicate)})
        record = self.modern_record()
        observed = self.native_inspection(record)
        native = lambda *_: observed
        messages.native_lifecycle(record, rpc=native)
        for mapping in ([], [{"id": "other", "workspaceDirectory": str(self.target)}],
                        [{"id": "workspace", "workspaceDirectory": str(duplicate)}],
                        [{"id": "workspace", "workspaceDirectory": "."}]):
            with self.subTest(mapping=mapping), self.assertRaisesRegex(TaskWorkflowError, "workspace/checkout mapping"):
                observed["workspaces"] = mapping
                messages.native_lifecycle(record, rpc=native)

    def test_unknown_workspace_recovery_requires_original_creation_id_not_a_similar_neighbor(self):
        record = self.modern_record()
        record.update(intent="prepare-workspace", workspace_creation_id="selected-workspace", status="starting")
        for field in ("workspace_id", "worktree_path", "agent_id"):
            record.pop(field)
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        page = {"identity": {"pid": 1}, "agents": [],
                "workspaces": [{"id": "selected-workspace", "workspaceDirectory": str(self.target)}],
                "page_info": {"next_cursor": None, "complete": True}}
        args = argparse.Namespace(workspace_id="selected-workspace", agent_id=None, execute=False)
        with patch.object(d, "adapter", return_value=page):
            self.assertEqual(d.recover(self.root, self.child, record, path, args)["status"], "observed")
            page["workspaces"][0]["id"] = "neighbor-workspace"
            args.workspace_id = "neighbor-workspace"
            with self.assertRaisesRegex(TaskWorkflowError, "original creation identity"):
                d.recover(self.root, self.child, record, path, args)
            self.assertEqual(d.read(path), record)
            record.pop("workspace_creation_id")
            with self.assertRaisesRegex(TaskWorkflowError, "original creation identity"):
                d.recover(self.root, self.child, record, path, args)
        record["binding"]["target_mode"] = "worktree"
        with self.assertRaisesRegex(TaskWorkflowError, "independent of the bound source"):
            d.assert_worktree({**record, "worktree_path": str(self.target)})

    def test_workspace_alias_closes_only_against_proved_physical_or_frozen_missing_paths(self):
        record = self.modern_record()
        alias = self.root / "checkout-alias"
        alias.symlink_to(self.target, target_is_directory=True)
        observed = self.native_inspection(record)
        observed["agents"][0]["cwd"] = str(alias)
        observed["workspaces"][0]["workspaceDirectory"] = str(alias)
        messages.native_lifecycle(record, rpc=lambda *_: observed)
        self.assertEqual(record["native_agent_cwd"], str(alias))
        self.assertEqual(messages.agent_payload(record)["cwd"], str(self.target))
        self.assertEqual(messages.agent_payload(record)["native_cwd"], str(alias))
        record.pop("agent_id")
        record["daemon_identity"] = {"server_id": "fixture", "pid": 1}
        observed.update(identity=record["daemon_identity"], agents=[],
                        page_info={"complete": True, "next_cursor": None})
        self.assertTrue(messages.workspace_absence(record, rpc=lambda *_: observed)["complete"])
        self.target.rename(self.root / "preserved-source")
        self.assertTrue(messages.workspace_absence(record, rpc=lambda *_: observed)["complete"])
        observed["workspaces"][0]["workspaceDirectory"] = str(self.root / "unknown-missing")
        with self.assertRaisesRegex(TaskWorkflowError, "identity changed"):
            messages.workspace_absence(record, rpc=lambda *_: observed)
        observed["workspaces"][0]["workspaceDirectory"] = str(alias)
        alias.unlink()
        alias.symlink_to(self.root / "preserved-source", target_is_directory=True)
        with self.assertRaisesRegex(TaskWorkflowError, "identity changed"):
            messages.workspace_absence(record, rpc=lambda *_: observed)

    def test_refuses_unsafe_requirements_and_redirected_reports(self):
        (self.child / "requirements.json").write_text(json.dumps({"version": 1, "allowed_paths": [42]}))
        with self.assertRaises(TaskWorkflowError):
            self.record()
        (self.child / "requirements.json").write_text(json.dumps({"version": 1, "allowed_paths": ["source.py"]}))
        record = self.record()
        report = self.report(record)
        directory = Path(record["worktree_path"]) / ".trellis-delegation" / record["attempt_id"]
        (directory / "result.json").unlink()
        (self.root / "outside.json").write_text(json.dumps(report))
        (directory / "result.json").symlink_to(self.root / "outside.json")
        with self.assertRaises(TaskWorkflowError):
            d.candidate(record, "result")

    def test_freezes_setup_role_and_node_method_and_rejects_live_drift(self):
        setup = self.child / "setup.md"
        setup.write_bytes(b"approved preparation\r\n")
        requirements = json.loads((self.child / "requirements.json").read_text())
        requirements["setup_ref"] = setup.name
        (self.child / "requirements.json").write_text(json.dumps(requirements))
        record = self.record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        context = d.read(d.projection(self.root, self.child, record, path))
        self.assertEqual(Path(context["setup_ref"]).read_bytes(), setup.read_bytes())
        for name, source in [("setup", setup), ("role", self.root / ".trellis/agents/delegated-worktree-primary-agent.md"), ("node_method", self.root / ".trellis/agents/worktree-delegation-node.md")]:
            with self.subTest(input=name):
                original = source.read_bytes()
                self.assertEqual(Path(context[f"{name}_ref"]).read_bytes(), original)
                self.assertNotEqual(context[f"{name}_ref"], str(source))
                source.write_text("changed input\n")
                changed = d.freeze(self.root, self.child, self.target, "node-branch", "main", "settings.json", "requirements.json")
                self.assertNotEqual(changed["binding"]["binding_revision"], record["binding"]["binding_revision"])
                with self.assertRaises(TaskWorkflowError):
                    d.current(self.root, self.child)
                with patch.object(d, "adapter") as native, self.assertRaises(TaskWorkflowError):
                    d.prepare_agent(self.root, self.child, record, path)
                native.assert_not_called()
                self.assertEqual(Path(context[f"{name}_ref"]).read_bytes(), original)
                source.write_bytes(original)
        Path(context["node_method_ref"]).write_text("tampered snapshot")
        with self.assertRaises(TaskWorkflowError):
            d.projection(self.root, self.child, record, path)

    def test_rejects_missing_oversized_redirected_and_legacy_inputs(self):
        directory = self.child / "real"
        directory.mkdir()
        (directory / "setup.md").write_text("setup")
        (self.child / "alias").symlink_to(directory, target_is_directory=True)
        for ref in ["missing.md", "alias/setup.md", str(directory / "setup.md"), 42]:
            with self.subTest(ref=ref), self.assertRaises(TaskWorkflowError):
                d.file_ref(self.child, ref)
        (directory / "setup.md").write_bytes(b"x" * (d.MAX_BYTES + 1))
        with self.assertRaises(TaskWorkflowError):
            d.file_ref(self.child, "real/setup.md")
        record = self.record()
        record["binding"]["format_version"] = 1
        d.save(d.runtime_path(self.root, self.child.name), record)
        with self.assertRaises(TaskWorkflowError):
            d.current(self.root, self.child)

    def test_retired_execute_and_followup_never_reach_adapter(self):
        record = self.record()
        record["status"] = "retired"
        d.save(d.runtime_path(self.root, self.child.name), record)
        for operation in ["execute", "followup"]:
            args = argparse.Namespace(command=f"delegate-{operation}", child_task=str(self.child))
            with self.subTest(operation=operation), patch.object(d, "get_repo_root", return_value=self.root), patch("common.task_workflow.get_repo_root", return_value=self.root), patch("common.task_workflow._task_dir", return_value=self.child), patch.object(d, "adapter") as native, self.assertRaises(TaskWorkflowError):
                d.run(args)
            native.assert_not_called()

    def test_node_rechecks_live_inputs_and_frozen_snapshot_before_work(self):
        record = self.record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        context_path = d.projection(self.root, self.child, record, path)
        parent = self.root / ".trellis/tasks/in_progress/11-09-parent"
        parent.mkdir(parents=True)
        state = {**self.auth, "current_phase_id": "task_implementation"}
        d.save(parent / "task.json", {"id": "parent", "status": "in_progress", "meta": {"task_workflow": state}})
        d.save(self.child / "task.json", {"id": "child", "parent": str(parent), "status": "planning", "meta": {}})
        authority = ({"id": "child"}, {"id": "parent", "status": "in_progress"}, state, parent)
        with patch.dict(os.environ, {"TRELLIS_DELEGATION_CONTEXT": str(context_path), "PASEO_AGENT_ID": "agent"}), patch.object(Path, "cwd", return_value=Path(record["worktree_path"])), patch.object(contract, "task_authority", return_value=authority):
            self.assertEqual(d.node_context()["attempt_id"], record["attempt_id"])
            for directory, task_id in ((parent, "parent"), (self.child, "child")):
                relative = directory.relative_to(self.root).as_posix()
                owner = {"schema_version": 1, "task_id": task_id, "task_path": relative,
                    "package_id": "handoff", "package_digest": "b" * 64, "generation": 6,
                    "source_session_id": "source", "target_session_id": "target",
                    "continuity_digest": "c" * 64, "route": {}}
                owner_path = continuity._ownership_path(self.root, relative)
                owner_path.parent.mkdir(parents=True, exist_ok=True)
                for status in ("recovery_required", "claimed", "quiescing"):
                    owner["status"] = status
                    self.assertTrue(continuity._write_owner(owner_path, owner))
                    with self.subTest(task_id=task_id, status=status), self.assertRaisesRegex(
                            TaskWorkflowError, "stop delegated business tools"):
                        d.node_context()
                owner["status"] = "consumed"
                self.assertTrue(continuity._write_owner(owner_path, owner))
                self.assertEqual(d.node_context()["attempt_id"], record["attempt_id"])
            for name in ["role", "node_method"]:
                source = self.root / ".trellis/agents" / ("delegated-worktree-primary-agent.md" if name == "role" else "worktree-delegation-node.md")
                original = source.read_text()
                source.write_text("updated project assets")
                with self.subTest(input=name), self.assertRaises(TaskWorkflowError):
                    d.node_context()
                source.write_text(original)
            context = d.read(context_path)
            Path(context["node_method_ref"]).write_text("modified snapshot")
            with self.assertRaises(TaskWorkflowError):
                d.node_context()

    def test_node_uses_the_active_consumed_batch_not_the_latest_queued_input(self):
        record = self.modern_record()
        record["execution_permission"] = "implementation"
        record["inputs"] = [{"id": key, "stage": stage, "delivery": "unknown"}
                            for key, stage in (("preparation", "prepare"), ("business", "execute"))]
        for item in record["inputs"]:
            self.modern_report(record, item, "ready" if item["stage"] == "prepare" else "result")
            context_file = Path(item["context_ref"])
            frozen = d.read(context_file)
            frozen.update(d.contract.candidate_paths(record, item["id"]))
            d.save(context_file, frozen)
            item["context_sha256"] = d.digest(context_file.read_bytes())
        record["inputs"].append({"id": "queued", "stage": "followup", "delivery": "queued"})
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        original = path.read_bytes()
        turn = {"value": "prepare-turn"}
        def native(_record, operation, _payload):
            agent = {**self.agent_binding(record), "activeTurn": {"id": turn["value"]}, "status": "running"}
            if operation == "inspect":
                return {**self.native_inspection(record), "agents": [agent]}
            if operation == "observe":
                return {"agent": agent}
            if operation == "queue":
                return {"held": False, "items": [{"id": "queued"}]}
            if operation == "timeline":
                return {"epoch": "epoch", "reset": False, "gap": False, "stale_cursor": False,
                        "has_older": False, "has_newer": False, "end_cursor": {"epoch": "epoch", "seq": 2},
                        "entries": [{"kind": "user_message", "message_ids": [key], "turn_id": native_turn,
                                     "seq_start": seq} for key, native_turn, seq in
                                    (("preparation", "prepare-turn", 1), ("business", "business-turn", 2))]}
            raise AssertionError(operation)
        prepared = messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
        self.assertEqual(prepared["input_ids"], ["preparation"])
        self.assertEqual(prepared["execution_permission"], "preparation")
        self.assertEqual(prepared["input_id"], "preparation")
        turn["value"] = "business-turn"
        dirty = self.target / "source.py"
        dirty.write_text("legitimate current turn writes\n")
        current = messages.node_input(copy.deepcopy(record), path, input_boundary=False, rpc=native)
        self.assertEqual(current["input_ids"], ["business"])
        self.assertEqual(current["execution_permission"], "implementation")
        with self.assertRaisesRegex(TaskWorkflowError, "unpreserved"):
            messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
        record["execution_permission"] = "none"
        with self.assertRaisesRegex(TaskWorkflowError, "no business permission"):
            messages.node_input(copy.deepcopy(record), path, input_boundary=False, rpc=native)
        turn["value"] = None
        idle = messages.node_input(copy.deepcopy(record), path, input_boundary=False, rpc=native)
        self.assertEqual(idle["execution_permission"], "none")
        self.assertEqual(idle["input_ids"], [])
        with self.assertRaisesRegex(TaskWorkflowError, "no active native turn"):
            messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
        self.assertEqual(path.read_bytes(), original)

    def test_consumed_busy_followup_rechecks_the_preceding_head_and_clean_boundary(self):
        record = self.modern_record()
        record["execution_permission"] = "implementation"
        record["inputs"] = [{"id": "business", "stage": "execute", "delivery": "unknown"},
                            {"id": "next", "stage": "followup", "delivery": "unknown",
                             "after_input_ids": ["business"], "predecessor": None},
                            {"id": "merged", "stage": "followup", "delivery": "unknown",
                             "after_input_ids": ["business", "next"], "predecessor": None}]
        for item in record["inputs"]:
            self.modern_report(record, item, "result")
            context_file = Path(item["context_ref"])
            frozen = d.read(context_file)
            frozen.update(d.contract.candidate_paths(record, item["id"]))
            d.save(context_file, frozen)
            item["context_sha256"] = d.digest(context_file.read_bytes())
        for key in ("next", "merged"):
            Path(d.contract.candidate_paths(record, key)["result_path"]).unlink()
        path = d.runtime_path(self.root, self.child.name)
        state = {"foreign": False, "replacement": False}
        def native(_record, operation, _payload):
            agent = {**self.agent_binding(record), "status": "running", "activeTurn": {"id": "next-turn"}}
            if operation == "inspect":
                return {**self.native_inspection(record), "agents": [agent]}
            if operation == "observe":
                return {"agent": {**agent, **({"activeTurn": {"id": "replacement"}} if state["replacement"] else {})}}
            if operation == "queue":
                return {"held": False, "items": []}
            if operation == "timeline":
                return {"epoch": "epoch", "reset": False, "gap": False, "stale_cursor": False,
                        "has_older": False, "has_newer": False, "end_cursor": {"epoch": "epoch", "seq": 2},
                        "entries": [{"kind": "user_message", "message_ids": ["business"],
                                     "turn_id": "prior-turn", "seq_start": 1},
                                    {"kind": "user_message", "message_ids": ["next", "merged"] +
                                     (["foreign"] if state["foreign"] else []), "turn_id": "next-turn", "seq_start": 2}]}
            raise AssertionError(operation)
        current = messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
        self.assertEqual(current["input_ids"], ["next", "merged"])
        self.assertEqual(current["input_id"], "merged")
        for field in ("foreign", "replacement"):
            state[field] = True
            with self.subTest(field=field), self.assertRaises(TaskWorkflowError):
                messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
            state[field] = False
        self.git("commit", "--allow-empty", "-m", "unapproved boundary")
        with self.assertRaisesRegex(TaskWorkflowError, "preceding consumed business outcome"):
            messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)
        Path(d.contract.candidate_paths(record, "business")["result_path"]).unlink()
        with self.assertRaisesRegex(TaskWorkflowError, "preceding consumed business outcome"):
            messages.node_input(copy.deepcopy(record), path, input_boundary=True, rpc=native)

    def test_revoked_authorization_allows_only_bound_safety_controls(self):
        record = self.record()
        record["execution_permission"] = "implementation"
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        # Drift must block new work without preventing cancellation/preservation.
        (self.child / "prd.md").write_text("revised contract")
        (self.child / "writer.md").write_text("controller verified background writers stopped")
        child = {"id": "child", "parent": "parent", "status": "planning"}
        parent = {"id": "parent", "status": "in_progress", "children": [self.child.name]}
        state = {**self.auth, "implementation_authorization": None}
        d.save(self.child.parent / "parent/task.json", {**parent, "meta": {}})
        observation = {"agent": {"id": "agent", "activeTurn": None, "status": "closed"}}
        self.inputs.stop()
        try:
            with patch.object(d, "get_repo_root", return_value=self.root), patch.object(contract, "get_repo_root", return_value=self.root), patch("common.task_workflow.get_repo_root", return_value=self.root), patch("common.task_workflow._task_dir", side_effect=lambda p: self.child if str(p) in {str(self.child), self.child.name} else self.child.parent / "parent"), patch("common.task_workflow._load", side_effect=lambda p: (child, {}) if p == self.child else (parent, {})), patch("common.task_workflow._state", return_value=state), patch("common.task_workflow.implementation_start_ready", return_value=False), patch("common.task_continuity.assert_task_mutation_allowed"), contextlib.redirect_stdout(io.StringIO()):
                for operation in ["inspect", "interrupt", "reconcile"]:
                    args = argparse.Namespace(command=f"delegate-{operation}", child_task=str(self.child), recover=False, disposition="retained", execute=True, reason="preserve revoked work", approval_ref="existing approval", writer_evidence_ref="writer.md")
                    args.expected_agent = record["agent_id"]
                    args.expected_attempt = record["attempt_id"]
                    args.expected_binding = record["binding"]["binding_revision"]
                    with self.subTest(operation=operation), patch.object(d, "adapter", side_effect=self.closed_native(record, observation)) as native:
                        self.assertEqual(d.run(args), 0)
                        self.assertTrue(native.called)
                self.assertEqual(d.read(path)["status"], "retired")
                self.assertEqual(d.read(path)["execution_permission"], "none")
                for operation in ["start", "execute", "followup"]:
                    args = argparse.Namespace(command=f"delegate-{operation}", child_task=str(self.child))
                    with self.subTest(operation=operation), patch.object(d, "adapter") as native, self.assertRaises(TaskWorkflowError):
                        d.run(args)
                    native.assert_not_called()
                for recover, disposition in [(True, "retained"), (False, "integrated")]:
                    args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child), recover=recover, disposition=disposition)
                    with patch.object(d, "adapter") as native, self.assertRaises(TaskWorkflowError):
                        d.run(args)
                    native.assert_not_called()
        finally:
            self.inputs.start()

    def test_quiesced_resource_safety_is_limited_to_the_recorded_source_or_target(self):
        task_path = self.child.relative_to(self.root).as_posix()
        owner = {"schema_version": 1, "task_id": "child", "task_path": task_path,
                 "package_id": "handoff", "package_digest": "b" * 64, "generation": 1,
                 "status": "quiescing", "source_session_id": "source", "target_session_id": None,
                 "continuity_digest": "c" * 64, "route": {}}
        owner_path = continuity._ownership_path(self.root, task_path)
        d.save(owner_path, owner)
        active = SimpleNamespace(context_key="source", source_type="session", task_path=task_path)
        with patch.object(continuity, "resolve_active_task", return_value=active):
            continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
            with self.assertRaisesRegex(TaskWorkflowError, "fenced"):
                continuity.assert_task_mutation_allowed(self.root, self.child, {"id": "child"})
            active.context_key = "foreign"
            with self.assertRaisesRegex(TaskWorkflowError, "resource owner"):
                continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
            owner.update(status="claimed", target_session_id="target")
            d.save(owner_path, owner)
            active.context_key = "source"
            with self.assertRaisesRegex(TaskWorkflowError, "resource owner"):
                continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
            active.context_key = "target"
            continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
            owner.update(status="recovery_required", generation=2)
            for kind in ("consumed", "pending"):
                owner["recovery_history"] = [{"kind": kind, "generation": 1,
                    "requested_by": "target", "target_session_id": "previous"}]
                d.save(owner_path, owner)
                continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
                with self.assertRaisesRegex(TaskWorkflowError, "fenced"):
                    continuity.assert_task_mutation_allowed(self.root, self.child, {"id": "child"})
                active.context_key = "source"
                with self.assertRaisesRegex(TaskWorkflowError, "resource owner"):
                    continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
                active.context_key = "target"
            owner["recovery_history"][-1]["generation"] = 0
            d.save(owner_path, owner)
            with self.assertRaisesRegex(TaskWorkflowError, "resource owner"):
                continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})
            with patch.dict(os.environ, {"TRELLIS_DELEGATION_CONTEXT": "/untrusted"}), \
                 self.assertRaisesRegex(TaskWorkflowError, "delegated nodes"):
                continuity.assert_task_safety_allowed(self.root, self.child, {"id": "child"})

    def test_unstarted_binding_can_retire_without_creating_a_cancel_intent(self):
        record = d.freeze(self.root, self.child, self.target, "node-branch", "main", "settings.json", "requirements.json")
        record.update(status="bound", control_project_id=d.digest(str(self.root).encode()))
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(command="delegate-interrupt", child_task=str(self.child))
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter") as native, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(TaskWorkflowError, "no mapped agent"):
                d.run(args)
            self.assertNotIn("intent", d.read(path))
            args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
                recover=False, disposition="retained", execute=True, reason="withdraw unstarted",
                approval_ref="approved", writer_evidence_ref=None)
            self.assertEqual(d.run(args), 0)
            native.assert_not_called()
            self.assertTrue(d.read(path)["closure_evidence"]["resource_absent"])

    def test_retained_preserves_dirty_work_even_with_a_stale_result(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        stale = self.report(record)
        (tree / "source.py").write_text("new partial work\n")
        (self.child / "writer.md").write_text("Native background writers stopped; preserve partial source.")
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
            recover=False, disposition="retained", execute=True, reason="preserve partial work",
            approval_ref="approved", writer_evidence_ref="writer.md")
        observation = {"agent": {"id": "agent", "activeTurn": None, "status": "closed"}}
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter", side_effect=self.closed_native(record, observation)), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(d.run(args), 0)
        self.assertEqual((tree / "source.py").read_text(), "new partial work\n")
        self.assertEqual(json.loads((tree / ".trellis-delegation" / record["attempt_id"] / "result.json").read_text()), stale)
        self.assertIsNone(d.read(path)["result_evidence"])
        self.assertIn("source.py", d.read(path)["closure_evidence"]["git_status"])

    def test_unresolved_send_is_not_erased_by_retained_closeout(self):
        record = self.record()
        record["intent"] = "send_pending"
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(command="delegate-reconcile", child_task=str(self.child),
            recover=False, disposition="retained", execute=True)
        with patch.object(d, "get_repo_root", return_value=self.root), \
             patch("common.task_workflow.get_repo_root", return_value=self.root), \
             patch("common.task_workflow._task_dir", return_value=self.child), \
             patch.object(d, "adapter") as native:
            with self.assertRaisesRegex(TaskWorkflowError, "unresolved native intent"):
                d.run(args)
            native.assert_not_called()
        self.assertEqual(d.read(path)["intent"], "send_pending")

    def test_result_acceptance_preserves_exact_reports_from_a_retired_package(self):
        previous = self.modern_record()
        previous.update(status="retired", closure_evidence={"disposition": "integrated"})
        previous["inputs"] = [{"id": "previous", "stage": "execute", "delivery": "consumed"}]
        self.modern_report(previous, previous["inputs"][0], "result")
        d.save(d.runtime_path(self.root, self.child.name), previous)
        current = copy.deepcopy(previous)
        current.update(status="running", attempt_id="b" * 32,
                       inputs=[{"id": "current", "stage": "execute", "delivery": "consumed"}])
        path = d.runtime_path(self.root, "11-09-next")
        result = self.modern_report(current, current["inputs"][0], "result")
        d.save(path, current)
        with self.assertRaisesRegex(TaskWorkflowError, "unpreserved untracked"):
            d.clean_result(current, result)
        self.assertEqual(d.clean_result(current, result, path), [])
        historical = self.target / ".trellis-delegation" / previous["attempt_id"] / "previous/result.json"
        forged = json.loads(historical.read_text())
        forged["agent_id"] = "unmapped-agent"
        historical.write_text(json.dumps(forged))
        with self.assertRaisesRegex(TaskWorkflowError, "exactly mapped"):
            d.clean_result(current, result, path)

    def test_result_requires_real_commits_scope_and_clean_source(self):
        record = self.record()
        report = self.report(record)
        self.assertEqual(d.clean_result(record, report), [])
        tree = Path(record["worktree_path"])
        (tree / "source.py").write_text("value = 2\n")
        with self.assertRaises(TaskWorkflowError):
            d.clean_result(record, report)
        self.git("add", "source.py", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "source", cwd=tree)
        with self.assertRaises(TaskWorkflowError):
            d.candidate(record, "result")
        report = self.report(record)
        report.update(changed_paths=["source.py"], source_commits=[report["head_commit"]])
        self.assertEqual(d.clean_result(record, report), ["source.py"])
        self.assertNotEqual(self.git("rev-parse", "main"), report["head_commit"])

    def test_per_commit_scope_rejects_out_of_scope_changes_even_after_revert(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        (tree / "outside.txt").write_text("temporary out-of-scope change")
        self.git("add", "outside.txt", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "outside", cwd=tree)
        self.git("rm", "outside.txt", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "undo outside", cwd=tree)
        report = self.report(record)
        report["source_commits"] = self.git("rev-list", f"{record['binding']['base_commit']}..HEAD", cwd=tree).splitlines()
        self.assertEqual(report["changed_paths"], [])
        with self.assertRaisesRegex(TaskWorkflowError, "commit history"):
            d.clean_result(record, report)

    def test_required_checks_cannot_be_omitted_or_conflicting(self):
        record = {"requirements": {"checks": ["check scope", "check recovery"]}}
        result = {"checks": [{"command": "check scope", "status": "passed"}]}
        with self.assertRaisesRegex(TaskWorkflowError, "check recovery"):
            contract.require_package_checks(record, result)
        result["checks"].append({"name": "check recovery", "status": "passed"})
        contract.require_package_checks(record, result)
        result["checks"].append({"command": "check recovery", "status": "not_run"})
        with self.assertRaisesRegex(TaskWorkflowError, "check recovery"):
            contract.require_package_checks(record, result)

    def test_exact_approved_dependency_history_is_not_agent_scope(self):
        record = self.record()
        tree = Path(record["worktree_path"])
        (tree / "upstream.txt").write_text("approved upstream")
        self.git("add", "upstream.txt", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "upstream", cwd=tree)
        upstream = self.git("rev-parse", "HEAD", cwd=tree)
        (tree / "source.py").write_text("value = 2\n")
        self.git("add", "source.py", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "own scope", cwd=tree)
        report = self.report(record)
        report["changed_paths"] = ["source.py", "upstream.txt"]
        report["source_commits"] = self.git("rev-list", f"{record['binding']['base_commit']}..HEAD", cwd=tree).splitlines()
        with self.assertRaisesRegex(TaskWorkflowError, "authorized paths"):
            d.clean_result(record, report)
        record["dependency_commits"] = [upstream]
        record["dependency_heads"] = [upstream]
        self.assertEqual(d.clean_result(record, report), ["source.py", "upstream.txt"])
        (tree / "upstream.txt").write_text("agent changed an upstream file")
        self.git("add", "upstream.txt", cwd=tree)
        self.git("-c", "commit.gpgsign=false", "commit", "-m", "unauthorized change", cwd=tree)
        report = self.report(record)
        report["changed_paths"] = ["source.py", "upstream.txt"]
        report["source_commits"] = self.git("rev-list", f"{record['binding']['base_commit']}..HEAD", cwd=tree).splitlines()
        with self.assertRaisesRegex(TaskWorkflowError, "authorized paths"):
            d.clean_result(record, report)

    def test_recovery_maps_exact_resources_without_replaying_native_writes(self):
        record = self.record()
        record.update(intent="prepare-agent", status="workspace_created")
        record.pop("agent_id")
        observation = {"workspaces": [{"id": "workspace", "workspaceDirectory": record["worktree_path"]}], "agents": [{"id": "agent", "workspaceId": "workspace", "cwd": record["worktree_path"], "labels": {"trellis.attempt": record["attempt_id"], "trellis.control": record["control_project_id"]}}]}
        args = argparse.Namespace(workspace_id="workspace", agent_id="agent", delivery_evidence_ref=None, execute=True, reason="native exact mapping verified", approval_ref="existing approval")
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(d, "adapter", return_value=observation) as native:
            adopted = d.recover(self.root, self.child, record, path, args)
            self.assertEqual(adopted["agent_id"], "agent")
            self.assertIsNone(adopted["intent"])
            self.assertEqual(native.call_count, 1)
            self.assertEqual(native.call_args.args[1], "inspect")
        observation["agents"][0]["labels"]["trellis.control"] = "other"
        with patch.object(d, "adapter", return_value=observation), self.assertRaises(TaskWorkflowError):
            d.recover(self.root, self.child, record, path, args)

    def test_unknown_send_needs_controller_delivery_evidence(self):
        record = self.record()
        record["intent"] = "send_pending"
        observation = {"workspaces": [{"id": "workspace", "workspaceDirectory": record["worktree_path"]}], "agents": [{"id": "agent", "workspaceId": "workspace", "cwd": record["worktree_path"], "status": "idle", "labels": {"trellis.attempt": record["attempt_id"], "trellis.control": record["control_project_id"]}}]}
        args = argparse.Namespace(workspace_id=None, agent_id=None, delivery_evidence_ref=None, execute=True, reason="recovery", approval_ref="approved")
        with patch.object(d, "adapter", return_value=observation), self.assertRaisesRegex(TaskWorkflowError, "delivery/interrupt evidence"):
            d.recover(self.root, self.child, record, d.runtime_path(self.root, self.child.name), args)
        self.assertEqual(record["intent"], "send_pending")
        args.delivery_evidence_ref = "delivery.md"
        (self.child / args.delivery_evidence_ref).write_text("Controller inspected the exact native message and turn; no resend.")
        with patch.object(d, "adapter", return_value=observation) as native:
            adopted = d.recover(self.root, self.child, record, d.runtime_path(self.root, self.child.name), args)
            self.assertIsNone(adopted["intent"])
            self.assertEqual(native.call_count, 1)
            self.assertEqual(native.call_args.args[1], "inspect")

    def test_prepare_freezes_absolute_tool_entry_before_daemon_creation(self):
        record = self.record()
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(d.shutil, "which", return_value=None), patch.object(d, "adapter") as native:
            with self.assertRaises(TaskWorkflowError):
                d.prepare_agent(self.root, self.child, record, path)
            native.assert_not_called()
            self.assertNotIn("intent", record)
        with patch.object(d.shutil, "which", return_value=sys.executable), patch.object(d, "adapter", return_value={"agent": {"id": "agent", "workspaceId": "workspace"}}) as native:
            d.prepare_agent(self.root, self.child, record, path)
            payload = native.call_args.args[2]
            self.assertEqual(payload["codegraph_command"], str(Path(sys.executable).resolve()))
            self.assertTrue(payload["codegraph"])
            self.assertIsNone(record["intent"])

    def test_rejected_agent_creation_needs_explicit_absence_evidence(self):
        record = self.record()
        record.update(intent="prepare-agent", status="workspace_created")
        record.pop("agent_id")
        observation = {"workspaces": [{"id": "workspace", "workspaceDirectory": record["worktree_path"]}], "agents": [], "page_info": {"next_cursor": None, "complete": True}}
        args = argparse.Namespace(workspace_id=None, agent_id=None, delivery_evidence_ref=None, execute=True, reason="native rejected before creation", approval_ref="approved")
        path = d.runtime_path(self.root, self.child.name)
        with patch.object(d, "adapter", return_value=observation), self.assertRaises(TaskWorkflowError):
            d.recover(self.root, self.child, record, path, args)
        args.delivery_evidence_ref = "native-rejection.md"
        (self.child / args.delivery_evidence_ref).write_text("native existing-workspace visibility validation rejected before agent creation; full background/archived inspection found no attempt agent")
        with patch.object(d, "adapter", return_value=observation) as native:
            adopted = d.recover(self.root, self.child, record, path, args)
            self.assertEqual(adopted["status"], "workspace_created")
            self.assertIsNone(adopted["intent"])
            self.assertNotIn("agent_id", adopted)
            self.assertEqual(native.call_count, 1)
        observation["agents"] = [{"labels": {"trellis.attempt": record["attempt_id"]}}]
        with patch.object(d, "adapter", return_value=observation), self.assertRaises(TaskWorkflowError):
            d.recover(self.root, self.child, record, path, args)

    def test_modern_agent_creation_keeps_intent_until_the_exact_agent_is_observed(self):
        record = self.modern_record()
        record.update(intent="prepare-agent", status="workspace_created", daemon_identity={"server_id": "daemon"})
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        args = argparse.Namespace(workspace_id=None, agent_id=None, delivery_evidence_ref="rejection.md",
                                  execute=False, reason="recovery", approval_ref="approved")
        (self.child / args.delivery_evidence_ref).write_text("No Agent visible")
        observation = {"identity": record["daemon_identity"],
                       "workspaces": [{"id": "workspace", "workspaceDirectory": record["worktree_path"]}],
                       "agents": []}
        with patch.object(d, "adapter", return_value=observation), self.assertRaisesRegex(TaskWorkflowError, "does not prove rejection"):
            d.recover(self.root, self.child, record, path, args)
        self.assertEqual(d.read(path), record)
        expected = self.agent_binding(record)
        observation["agents"] = [{**expected, "labels": {**expected["labels"], "trellis.child": "different"}}]
        with patch.object(d, "adapter", return_value=observation), self.assertRaisesRegex(TaskWorkflowError, "labels/workspace/cwd"):
            d.recover(self.root, self.child, record, path, args)
        observation["agents"] = [expected]
        with patch.object(d, "adapter", return_value=observation):
            receipt = d.recover(self.root, self.child, record, path, args)
        self.assertEqual(receipt["adopted"]["agent_id"], record["agent_id"])

    def test_workspace_only_retention_does_not_release_an_unverified_worktree_setup(self):
        record = self.modern_record()
        record.pop("agent_id")
        record["daemon_identity"] = {"server_id": "daemon"}
        page = {"identity": record["daemon_identity"],
                "workspaces": [{"id": "workspace", "workspaceDirectory": record["worktree_path"]}],
                "agents": [], "page_info": {"next_cursor": None, "complete": True}}
        with patch.object(transport, "adapter", return_value=page) as native:
            self.assertTrue(d.workspace_absence(record)["complete"])
            self.assertNotIn("workspace_setup", native.call_args.args[2])
            record["binding"]["target_mode"] = "worktree"
            for status in (None, "running", "failed", "blocked"):
                page["workspace_setup"] = status
                with self.subTest(status=status), self.assertRaisesRegex(TaskWorkflowError, "setup is not confirmed"):
                    d.workspace_absence(record)
            page["workspace_setup"] = "completed"
            self.assertTrue(d.workspace_absence(record)["complete"])
            self.assertIs(native.call_args.args[2]["workspace_setup"], True)

    def test_closed_mapped_agent_does_not_release_a_running_workspace_setup(self):
        record = self.modern_record()
        record["binding"]["target_mode"] = "worktree"
        record["daemon_identity"] = {"server_id": "daemon"}
        path = d.runtime_path(self.root, self.child.name)
        agent = {**self.agent_binding(record), "status": "closed"}
        setup = "running"

        def native(current, operation, payload):
            if operation == "observe":
                return {"agent": agent}
            if operation == "background":
                return {"items": []}
            if operation == "inspect":
                self.assertTrue(payload["workspace_setup"])
                return {"identity": record["daemon_identity"], "agents": [agent],
                        "workspaces": [{"id": record["workspace_id"], "workspaceDirectory": record["worktree_path"]}],
                        "workspace_setup": setup}
            return self.native_delivery(record)(current, operation, payload)

        with self.assertRaisesRegex(TaskWorkflowError, "setup is not confirmed"):
            d.close_native(record, path, cancel=False, rpc=native)
        self.assertNotIn("native_closure", record)
        setup = "completed"
        closure = d.close_native(record, path, cancel=False, rpc=native)
        self.assertEqual(closure["workspace_setup"], {"workspace_id": record["workspace_id"], "status": "completed"})

    def test_one_runtime_resolver_preserves_legacy_and_blocks_active_closure(self):
        legacy = {"status": "retired"}
        self.assertEqual(d.resolve_record(self.root, self.child, {"meta": {"delegated_worktree_execution_record": legacy}}), legacy)
        record = self.record()
        path = d.runtime_path(self.root, self.child.name)
        d.save(path, record)
        self.assertEqual(d.resolve_record(self.root, self.child, {}), record)
        with self.assertRaises(TaskWorkflowError):
            _assert_delegated_record_closed("child", record)

    def test_long_wait_releases_controller_locks_and_rechecks_binding(self):
        record = self.record()
        args = argparse.Namespace(child_task=str(self.child), timeout_ms=3600000)
        probe = """
import sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
from common.task_move import layout_lock
from common.task_workflow import _task_lock
with patch('common.task_workflow.get_repo_root', return_value=Path(sys.argv[2])):
    with layout_lock(Path(sys.argv[2])), _task_lock(Path(sys.argv[3])):
        print('controller available')
"""
        def native(*_):
            result = subprocess.check_output([sys.executable, "-c", probe, str(Path(d.__file__).parents[1]), str(self.root), str(self.child)], timeout=3, text=True)
            self.assertEqual(result.strip(), "controller available")
            return {"agent": {"id": "agent", "status": "idle"}}
        with patch.object(d, "get_repo_root", return_value=self.root), patch("common.task_workflow.get_repo_root", return_value=self.root), patch("common.task_workflow._task_dir", return_value=self.child), patch.object(d, "adapter", side_effect=native), contextlib.redirect_stdout(io.StringIO()):
            with patch.object(d, "current", side_effect=[(copy.deepcopy(record), None), (copy.deepcopy(record), None)]):
                self.assertEqual(d.wait_for_node(args), 0)
            changed = copy.deepcopy(record)
            changed["attempt_id"] = "b" * 32
            with patch.object(d, "current", side_effect=[(copy.deepcopy(record), None), (changed, None)]), self.assertRaises(TaskWorkflowError):
                d.wait_for_node(args)


unittest.main()
