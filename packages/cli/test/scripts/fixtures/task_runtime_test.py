"""Runtime regressions through the real shipped helpers and filesystem."""

from __future__ import annotations

import json
import argparse
import contextlib
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[3] / "src/templates/trellis/scripts"
sys.path.insert(0, str(SCRIPTS))

from common import active_task, git, session_context, task_continuity, task_move, task_runtime, task_store, task_workflow, worktree_delegation
from common.task_move import layout_lock
from common.session_identity import native_session_identity, native_session_key


class TaskRuntimeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="trellis-task-runtime-")
        self.root = Path(self.temp.name)
        self.tasks = self.root / ".trellis/tasks"
        self.tasks.mkdir(parents=True)
        self.a = self.task("planning/01-a", "planning")
        self.b = self.task("planning/02-b", "planning")
        self.c = self.task("planning/03-c", "planning")

    def tearDown(self):
        self.temp.cleanup()

    def task(self, relative, status, **extra):
        directory = self.tasks / relative
        directory.mkdir(parents=True)
        data = {"id": directory.name, "name": directory.name, "title": directory.name,
                "status": status, "meta": {}, "assignee": "tester", **extra}
        (directory / "task.json").write_text(json.dumps(data), encoding="utf-8")
        return directory.relative_to(self.root).as_posix()

    def pointer(self, **extra):
        path = self.root / ".trellis/.runtime/sessions/test-session.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"current_task": self.a, "current_run": None, **extra}), encoding="utf-8")
        return path

    def test_empty_projection_exits_but_unknown_fields_and_runs_survive(self):
        path = self.pointer(platform="codex", last_seen_at="2026-11-12")
        self.assertTrue(active_task.clear_active_task_if_matches(self.root, "test-session", self.a))
        self.assertFalse(path.exists())
        path = self.pointer(recovery={"pending": True})
        self.assertTrue(active_task.clear_active_task_if_matches(self.root, "test-session", self.a))
        self.assertEqual(json.loads(path.read_text()), {"current_run": None, "recovery": {"pending": True}})
        path = self.pointer(current_run={"id": "live-run"})
        self.assertEqual(active_task.clear_task_from_sessions(self.a, self.root), 1)
        self.assertEqual(json.loads(path.read_text()), {"current_run": {"id": "live-run"}})
        for data in ({"current_task": False}, {"current_task": None, "platform": {"unrecognized": True}}):
            with self.subTest(data=data):
                self.assertTrue(active_task._write_json(path, data))
                self.assertEqual(json.loads(path.read_text()), data)

    def test_wrong_expected_pointer_and_failed_write_preserve_original(self):
        path = self.pointer(recovery="retain")
        original = path.read_bytes()
        self.assertFalse(active_task.compare_and_set_active_task(self.root, "test-session", self.b, self.c))
        with mock.patch("common.io.os.replace", side_effect=OSError("injected failure")):
            self.assertFalse(active_task.compare_and_set_active_task(self.root, "test-session", self.a, self.b))
        self.assertEqual(path.read_bytes(), original)

    def test_pointer_cas_rejects_invalid_records_without_replacing_them(self):
        path = self.pointer()
        for raw in (b"{}", b"{bad", b'{"current_task":false}', b'{"current_task":12}'):
            with self.subTest(raw=raw):
                path.write_bytes(raw)
                self.assertFalse(active_task.compare_and_set_active_task(self.root, "test-session", None, self.b))
                self.assertFalse(active_task.clear_active_task_if_matches(self.root, "test-session", self.a))
                self.assertEqual(path.read_bytes(), raw)

    def test_native_identity_is_metadata_only_for_a_verified_empty_projection(self):
        identity = native_session_identity("codex", "session", " 原始:会话 ")
        path = self.root / ".trellis/.runtime/sessions" / (native_session_key(identity) + ".json")
        path.parent.mkdir(parents=True, exist_ok=True)
        empty = {"native_identity": identity, "current_task": None, "current_run": None, "platform": "codex"}
        path.write_text(json.dumps(empty))
        self.assertTrue(active_task._write_json(path, empty))
        self.assertFalse(path.exists())
        for field in ("turn", "approval_wait", "pending"):
            data = {**empty, field: {"retain": True}}
            self.assertTrue(active_task._write_json(path, data))
            self.assertEqual(json.loads(path.read_text()), data)
            self.assertFalse(active_task.is_empty_session_projection(path, data))
        invalid = {**empty, "native_identity": {**identity, "value": "another"}}
        original = path.read_bytes()
        self.assertFalse(active_task._write_json(path, invalid))
        self.assertEqual(path.read_bytes(), original)
        self.assertFalse(active_task.is_empty_session_projection(path, invalid))
        path.write_text(json.dumps(empty))
        item = next(item for item in task_runtime.preview(self.root)["items"] if item["path"].endswith(path.name))
        self.assertTrue(item["eligible"])

    def test_failed_owner_write_leaves_a_durable_fence(self):
        owner = task_continuity._ownership_path(self.root, self.a)
        record = {"schema_version": 1, "task_id": "01-a", "task_path": self.a}
        write_json = task_continuity.write_json

        def fail_owner(path, data):
            return False if path == owner else write_json(path, data)

        with mock.patch.object(task_continuity, "write_json", side_effect=fail_owner):
            self.assertFalse(task_continuity._write_owner(owner, record))
        self.assertFalse(owner.exists())
        fence = task_continuity._ownership_fence_path(owner)
        self.assertEqual(json.loads(fence.read_text()), record)
        with self.assertRaisesRegex(task_continuity.ContinuityError, "ownership record is missing"):
            task_continuity._load_owner(owner)
        self.assertTrue(task_continuity.clear_task_runtime_records(self.root, self.a))
        self.assertFalse(fence.exists())

    def test_query_and_direct_helpers_reuse_one_fixed_anchor(self):
        self.pointer()
        with mock.patch.object(task_workflow, "get_repo_root", return_value=self.root):
            with layout_lock(self.root), task_workflow._task_lock(self.root / self.a):
                self.assertTrue(active_task.compare_and_set_active_task(self.root, "test-session", self.a, self.b))
        runtime = self.root / ".trellis/.runtime"
        self.assertEqual([p.relative_to(runtime).as_posix() for p in runtime.rglob("*.lock")], ["task-layout.lock"])
        anchor = runtime / "task-layout.lock"
        inode = anchor.stat().st_ino
        with layout_lock(self.root):
            pass
        self.assertEqual(anchor.stat().st_ino, inode)

    def test_two_processes_cannot_both_win_pointer_cas(self):
        self.pointer()
        gate = self.root / "gate"
        code = """
import json,sys,time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from common.active_task import compare_and_set_active_task
root=Path(sys.argv[2])
for _ in range(500):
    if (root/'gate').exists(): break
    time.sleep(0.01)
else: raise SystemExit('gate timeout')
print(json.dumps(compare_and_set_active_task(root,'test-session',sys.argv[3],sys.argv[4])))
"""
        children = [subprocess.Popen([sys.executable, "-c", code, str(SCRIPTS), str(self.root), self.a, target],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    for target in (self.b, self.c)]
        try:
            gate.write_text("go")
            results = [child.communicate(timeout=15) for child in children]
            self.assertEqual([child.returncode for child in children], [0, 0], results)
            self.assertEqual(sorted(json.loads(out) for out, _ in results), [False, True])
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                    child.communicate()

    def test_active_views_filter_terminals_without_losing_child_progress(self):
        done = self.task("completed/2026-11/04-done", "completed")
        self.task("cancelled/05-cancelled", "cancelled")
        a_path = self.root / self.a / "task.json"
        data = json.loads(a_path.read_text())
        data["children"] = [Path(done).name]
        a_path.write_text(json.dumps(data))
        with mock.patch.object(session_context, "get_developer", return_value="tester"):
            view = session_context.get_context_json(self.root)
            self.assertEqual({t["dir"] for t in view["tasks"]["active"]}, {"01-a", "02-b", "03-c"})
            text = session_context.get_context_text(self.root)
            active = text.split("## ACTIVE TASKS", 1)[1].split("## MY TASKS", 1)[0]
            self.assertNotIn("04-done", active)
            self.assertNotIn("05-cancelled", active)
            self.assertIn("1/1", active)

    def test_update_hint_is_bounded_and_detects_version_pair_changes(self):
        (self.root / ".trellis/.version").write_text("0.7.1")
        with mock.patch.object(session_context, "_resolve_available_update_version", return_value="0.7.2"):
            self.assertIsNotNone(session_context.get_update_hint(self.root, "one"))
            self.assertIsNone(session_context.get_update_hint(self.root, "two"))
        with mock.patch.object(session_context, "_resolve_available_update_version", return_value="0.7.3"):
            self.assertIsNotNone(session_context.get_update_hint(self.root, "three"))
        runtime = self.root / ".trellis/.runtime"
        self.assertEqual([p.name for p in runtime.glob("update-check*")], ["update-check.json"])

    def test_runtime_preview_is_bounded_owner_scoped_and_rechecks_confirmation(self):
        scripts = self.root / ".trellis/scripts"
        (scripts / "common").mkdir(parents=True)
        for name in ["task.py", "common/active_task.py", "common/task_workflow.py", "common/task_continuity.py", "common/session_identity.py"]:
            shutil.copyfile(SCRIPTS / name, scripts / name)
        runtime = self.root / ".trellis/.runtime"
        empty = self.pointer()
        empty.write_text(json.dumps({"current_run": None, "platform": "codex"}))
        bad = empty.with_name("bad.json")
        bad.write_text("{bad")
        unknown = empty.with_name("unknown.json")
        unknown.write_text(json.dumps({"recovery": "retain"}))
        marker = runtime / "update-check-codex_old.marker"
        marker.write_bytes(b"checked\n")
        fixed = runtime / "task-layout.lock"
        fixed.touch()
        legacy = runtime / "task-phase/01-01-a.lock"
        legacy.parent.mkdir()
        legacy.touch()
        evidence = runtime / "handoff-lifecycle/evidence.jsonl"
        evidence.parent.mkdir()
        evidence.write_text("durable")
        current = task_runtime.preview(self.root)
        anchor = next(i for i in current["items"] if i["path"].endswith("01-01-a.lock"))
        expected = [empty, marker] + ([legacy] if anchor["eligible"] else [])
        self.assertEqual({i["path"] for i in current["items"] if i["eligible"]},
                         {p.relative_to(self.root).as_posix() for p in expected})
        if not anchor["eligible"]:
            self.assertIn("descriptor", anchor["reason"])
        with legacy.open("rb"):
            held = task_runtime.preview(self.root)
        self.assertFalse(next(i for i in held["items"] if i["path"].endswith("01-01-a.lock"))["eligible"])
        marker.write_bytes(b"different")
        with mock.patch.object(task_runtime, "get_repo_root", return_value=self.root), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(task_runtime.cmd_runtime(argparse.Namespace(dir=None, confirm=current["digest"])), 1)
            self.assertTrue(empty.exists())
            fresh = task_runtime.preview(self.root)
            self.assertEqual(task_runtime.cmd_runtime(argparse.Namespace(dir=None, confirm=fresh["digest"])), 0)
        for kept in [fixed, marker, bad, unknown, evidence]:
            self.assertTrue(kept.exists(), kept)
        self.assertFalse(empty.exists())
        self.assertEqual(legacy.exists(), not anchor["eligible"])

    def test_runtime_cli_defaults_to_preview_and_requires_a_fresh_digest(self):
        marker = self.root / ".trellis/.runtime/update-check-codex_old.marker"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_bytes(b"checked\n")
        command = [sys.executable, str(SCRIPTS / "task.py"), "runtime"]
        result = subprocess.run(command, cwd=self.root, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        preview = json.loads(result.stdout)
        self.assertTrue(preview["dry_run"])
        self.assertTrue(marker.exists())
        marker.write_bytes(b"changed\n")
        stale = subprocess.run(command + ["--confirm", preview["digest"]], cwd=self.root, capture_output=True, text=True)
        self.assertEqual(stale.returncode, 1, stale.stderr)
        self.assertTrue(marker.exists())

    def test_runtime_retains_locks_in_families_without_a_historical_lock_writer(self):
        scripts = self.root / ".trellis/scripts"
        (scripts / "common").mkdir(parents=True)
        for name in ["task.py", "common/active_task.py", "common/task_workflow.py", "common/task_continuity.py"]:
            shutil.copyfile(SCRIPTS / name, scripts / name)
        unknown = self.root / ".trellis/.runtime/task-ownership-fences" / ("a" * 64 + ".lock")
        unknown.parent.mkdir(parents=True)
        unknown.touch()
        with mock.patch.object(task_runtime, "_open_anchors", return_value=(set(), None)):
            result = task_runtime.preview(self.root)
        item = next(item for item in result["items"] if item["path"] == unknown.relative_to(self.root).as_posix())
        self.assertFalse(item["eligible"])
        self.assertIn("historical", item["reason"])
        self.assertTrue(unknown.exists())

    def test_terminal_delegation_inspect_is_read_only_and_does_not_call_provider(self):
        path = self.root / self.a / "task.json"
        record = json.loads(path.read_text())
        record.update(status="completed", meta={"delegated_worktree_execution_record": {"status": "retired", "historical": "retain"}})
        path.write_text(json.dumps(record))
        original = path.read_bytes()
        with mock.patch.object(worktree_delegation, "get_repo_root", return_value=self.root), mock.patch.object(task_workflow, "get_repo_root", return_value=self.root), mock.patch.object(task_workflow, "_task_dir", return_value=path.parent), mock.patch.object(worktree_delegation, "adapter") as provider, contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(worktree_delegation.run(argparse.Namespace(command="delegate-inspect", child_task=str(path.parent))), 0)
            provider.assert_not_called()
        self.assertTrue(json.loads(output.getvalue())["historical"])
        self.assertEqual(path.read_bytes(), original)
        with mock.patch.object(worktree_delegation, "get_repo_root", return_value=self.root), self.assertRaises(task_workflow.TaskWorkflowError):
            worktree_delegation.task_inputs(path.parent)

    def test_link_second_write_failure_restores_both_original_files_and_crlf(self):
        parent = self.root / self.a / "task.json"
        child = self.root / self.b / "task.json"
        parent.write_bytes((json.dumps(json.loads(parent.read_text()), indent=2) + "\n").replace("\n", "\r\n").encode())
        before = {path: path.read_bytes() for path in (parent, child)}
        write = task_move.write_text_atomic
        failed = False

        def fail_once(path, text, **kwargs):
            nonlocal failed
            if path == child and not failed:
                failed = True
                return False
            return write(path, text, **kwargs)

        with mock.patch.object(task_store, "get_repo_root", return_value=self.root), \
                mock.patch.object(task_move, "write_text_atomic", side_effect=fail_once), \
                contextlib.redirect_stderr(io.StringIO()):
            result = task_store.cmd_add_subtask(argparse.Namespace(parent_dir=str(parent.parent), child_dir=str(child.parent)))
        self.assertEqual(result, 1)
        self.assertTrue(failed)
        self.assertEqual({path: path.read_bytes() for path in before}, before)
        self.assertFalse(task_move.journal_path(self.root).exists())

    def test_link_crash_reuses_native_layout_recovery_without_half_relationship(self):
        parent = self.root / self.a / "task.json"
        child = self.root / self.b / "task.json"
        parent.write_bytes((json.dumps(json.loads(parent.read_text()), indent=2) + "\n").replace("\n", "\r\n").encode())
        before = {path: path.read_bytes() for path in (parent, child)}
        code = """
import argparse,os,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from common import task_store,task_move
root,parent,child=map(Path,sys.argv[2:])
task_store.get_repo_root=lambda:root
write=task_move._write
def crash(path,text):
    if path==child: os._exit(91)
    return write(path,text)
task_move._write=crash
with task_move.layout_lock(root):
    raise SystemExit(task_store.cmd_add_subtask(argparse.Namespace(parent_dir=str(parent.parent),child_dir=str(child.parent))))
"""
        result = subprocess.run([sys.executable, "-c", code, str(SCRIPTS), str(self.root), str(parent), str(child)],
                                cwd=self.root, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 91, result.stderr)
        self.assertTrue(task_move.journal_path(self.root).is_file())
        command = [sys.executable, str(SCRIPTS / "task.py")]
        blocked = subprocess.run(command + ["add-subtask", str(parent.parent), str(child.parent)],
                                 cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(blocked.returncode, 0)
        recovered = subprocess.run(command + ["migrate-layout", "--recover"],
                                   cwd=self.root, capture_output=True, text=True)
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        self.assertEqual({path: path.read_bytes() for path in before}, before)
        self.assertFalse(task_move.journal_path(self.root).exists())

    def test_unlink_failure_restores_both_original_relationships(self):
        parent = self.root / self.a / "task.json"
        child = self.root / self.b / "task.json"
        for path, patch in ((parent, {"children": [child.parent.name]}),
                            (child, {"parent": parent.parent.name})):
            record = json.loads(path.read_text())
            record.update(patch)
            path.write_bytes((json.dumps(record, indent=2) + "\n").replace("\n", "\r\n").encode())
        before = {path: path.read_bytes() for path in (parent, child)}
        write = task_move.write_text_atomic
        failed = False

        def fail_once(path, text, **kwargs):
            nonlocal failed
            if path == child and not failed:
                failed = True
                return False
            return write(path, text, **kwargs)

        with mock.patch.object(task_store, "get_repo_root", return_value=self.root), \
                mock.patch.object(task_move, "write_text_atomic", side_effect=fail_once), \
                contextlib.redirect_stderr(io.StringIO()):
            result = task_store.cmd_remove_subtask(argparse.Namespace(parent_dir=str(parent.parent), child_dir=str(child.parent)))
        self.assertEqual(result, 1)
        self.assertTrue(failed)
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_failed_relationship_recovery_retains_the_native_journal_and_blocks_writers(self):
        parent = self.root / self.a / "task.json"
        child = self.root / self.b / "task.json"
        before = {path: path.read_bytes() for path in (parent, child)}
        write = task_move.write_text_atomic
        written = False

        def fail_after_first(path, text, **kwargs):
            nonlocal written
            if not written and path == parent:
                written = True
                return write(path, text, **kwargs)
            return False

        with mock.patch.object(task_store, "get_repo_root", return_value=self.root), \
                mock.patch.object(task_move, "write_text_atomic", side_effect=fail_after_first), \
                contextlib.redirect_stderr(io.StringIO()) as output:
            result = task_store.cmd_add_subtask(argparse.Namespace(parent_dir=str(parent.parent), child_dir=str(child.parent)))
        self.assertEqual(result, 1)
        self.assertIn("migrate-layout --recover", output.getvalue())
        self.assertTrue(task_move.journal_path(self.root).is_file())
        with self.assertRaisesRegex(ValueError, "requires recovery"):
            task_move.require_settled_layout(self.root)
        with task_move.layout_lock(self.root):
            task_move.recover_layout(self.root)
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_native_git_diagnostics_keep_machine_parsing_locale_and_the_existing_environment(self):
        result = subprocess.CompletedProcess([], 1, "", "ignored by fixture")
        with mock.patch.dict("os.environ", {"LC_ALL": "zh_CN.UTF-8", "TRELLIS_GIT_FIXTURE": "keep"}), \
                mock.patch.object(git.subprocess, "run", return_value=result) as run:
            self.assertEqual(git.run_git(["status"], cwd=self.root), (1, "", "ignored by fixture"))
        self.assertEqual(run.call_args.kwargs["env"]["LC_ALL"], "C")
        self.assertEqual(run.call_args.kwargs["env"]["TRELLIS_GIT_FIXTURE"], "keep")

    def test_create_parent_link_uses_the_same_recoverable_relationship_transaction(self):
        (self.root / ".trellis/.developer").write_text("name=tester\n")
        parent = self.root / self.a / "task.json"
        before = parent.read_bytes()
        write = task_move.write_text_atomic
        failed = False

        def fail_once(path, text, **kwargs):
            nonlocal failed
            if path.name == "task.json" and path.parent.name.endswith("-new-child") and not failed:
                failed = True
                return False
            return write(path, text, **kwargs)

        args = argparse.Namespace(title="New child", description="relationship fixture",
                                  slug="new-child", assignee="tester", package=None, workflow=None,
                                  meta=None, parent=str(parent.parent), force=False, priority="P2",
                                  base_branch="main", no_start=True)
        with mock.patch.object(task_store, "get_repo_root", return_value=self.root), \
                mock.patch.object(task_move, "write_text_atomic", side_effect=fail_once), \
                contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            result = task_store.cmd_create(args)
        self.assertEqual(result, 1)
        self.assertTrue(failed)
        self.assertEqual(parent.read_bytes(), before)
        children = list((self.tasks / "planning").glob("*-new-child"))
        self.assertEqual(len(children), 1)
        self.assertIsNone(json.loads((children[0] / "task.json").read_text())["parent"])
        self.assertTrue((children[0] / "prd.md").is_file())
        self.assertFalse(task_move.journal_path(self.root).exists())

    def test_native_created_unicode_space_and_long_task_names_can_be_renamed(self):
        (self.root / ".trellis/.developer").write_text("name=tester\n")
        command = [sys.executable, str(SCRIPTS / "task.py")]
        for index, slug in enumerate(("中文任务", "spaced task", "x" * 180)):
            with self.subTest(slug=slug):
                created = subprocess.run(command + ["create", slug, "--description", "name fixture",
                                                   "--slug", slug, "--no-start"],
                                         cwd=self.root, capture_output=True, text=True)
                self.assertEqual(created.returncode, 0, created.stderr)
                directory = self.root / created.stdout.strip()
                with mock.patch.object(worktree_delegation, "adapter") as provider:
                    self.assertIsNone(worktree_delegation.resolve_record(self.root, directory,
                                                                        json.loads((directory / "task.json").read_text())))
                    provider.assert_not_called()
                def run_ok(*args):
                    result = subprocess.run(command + list(args), cwd=self.root, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return result.stdout

                run_ok("phase", "init", str(directory), "--task-kind", "analysis", "--complexity", "simple",
                       "--project-context", "existing", "--phase-ids",
                       "goal_exploration_and_requirements,delivery_review_and_closeout",
                       "--route-reason", "bounded name fixture", "--route-evidence-ref", "prd.md")
                for outcome in ("accepted", "delivery_ready"):
                    artifact = json.loads(run_ok("phase", "artifact", str(directory),
                                                 "--expected-route-revision", "1", "--artifact-ref", "prd.md"))
                    extra = ["--closeout-disposition", "delivery_ready"] if outcome == "delivery_ready" else []
                    run_ok("phase", "accept", str(directory), "--expected-route-revision", "1",
                           "--artifact-revision", artifact["artifact_revision"], "--result-ref", "prd.md",
                           "--outcome-kind", outcome, "--evidence-ref", "prd.md", *extra)
                self.assertEqual(json.loads(run_ok("complete", str(directory)))["status"], "completed")
                completed = list((self.tasks / "completed").glob(f"*/{directory.name}"))
                self.assertEqual(len(completed), 1)
                run_ok("reopen", str(completed[0]), "--reason", "name fixture recovery", "--evidence-ref", "prd.md")
                self.assertTrue(directory.is_dir())
                renamed = subprocess.run(command + ["rename", str(directory), f"renamed-{index}"],
                                         cwd=self.root, capture_output=True, text=True)
                self.assertEqual(renamed.returncode, 0, renamed.stderr)
                self.assertFalse(directory.exists())

    def test_delegation_runtime_names_retain_literal_path_and_symlink_guards(self):
        for name in ("", ".", "..", "../outside", "/outside", "a/b", "a\\b", "a\0b"):
            with self.subTest(name=name), self.assertRaises(task_workflow.TaskWorkflowError):
                worktree_delegation.runtime_path(self.root, name)
        target = self.root / "redirected"
        target.mkdir()
        parent = self.root / ".trellis/.runtime/delegation"
        parent.mkdir(parents=True)
        (parent / "中文任务").symlink_to(target, target_is_directory=True)
        with self.assertRaisesRegex(task_workflow.TaskWorkflowError, "redirected"):
            worktree_delegation.runtime_path(self.root, "中文任务")


if __name__ == "__main__":
    unittest.main()
