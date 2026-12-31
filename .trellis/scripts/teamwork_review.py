"""Publish a prepared Teamwork review under the native Task phase/owner lock."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import stat
import sys

from common.paths import get_repo_root
from common.task_continuity import transfer_task_ownership
from common.task_move import layout_lock, require_settled_layout
from common.task_workflow import TaskWorkflowError, _load, _state, _task_dir, _update


def publish(task_path: str, task_id: str, generation: int, staged: Path, target: Path) -> None:
    root = get_repo_root()
    with layout_lock(root):
        require_settled_layout(root)
        task = _task_dir(task_path)
        parent = target.parent.resolve(strict=True)
        relative = parent.relative_to(task.resolve(strict=True))
        if (not relative.parts or relative.parts[0] != "teammates"
                or target.name != "disposition.json"
                or staged.parent != target.parent
                or not staged.name.startswith(".disposition.json.")
                or parent != target.parent):
            raise ValueError("Review publication must use its original task-local prepared file")
        observed = staged.lstat()
        if not stat.S_ISREG(observed.st_mode) or observed.st_nlink != 1 or observed.st_size > 2 * 1024 * 1024:
            raise ValueError("Invalid prepared review file")
        with staged.open("rb") as stream:
            opened = os.fstat(stream.fileno())
            if (opened.st_dev, opened.st_ino) != (observed.st_dev, observed.st_ino):
                raise ValueError("Prepared review changed before reading")
            value = json.loads(stream.read().decode("utf-8"))
        data, meta = _load(task)
        state = _state(meta)
        if not isinstance(value, dict):
            raise ValueError("Prepared review must be an object")
        review = value.get("review")
        decision = value.get("status")
        phase_id = state["current_phase_id"]
        phase = state["phases"].get(phase_id, {})
        if (data.get("id") != task_id or value.get("task_id") != task_id
                or data.get("status") in {"completed", "cancelled"}
                or decision not in {"accepted", "final_failed"}
                or not isinstance(review, dict)):
            raise ValueError("Review does not match its task or disposition")
        if decision == "accepted" and (review.get("phase_id") != phase_id
                or review.get("task_route_revision") != state["task_route_revision"]
                or review.get("input_revision") != phase.get("input_revision")
                or phase.get("status") != "active"):
            raise ValueError("Review does not match the current active task phase and revisions")
        with contextlib.redirect_stdout(io.StringIO()) as output:
            status = transfer_task_ownership(argparse.Namespace(
                transfer_action="status", task_path=task_path, task_id=task_id,
                package_id=None, package_digest=None,
                require_current_owner=True, include_current=False,
            ))
        if status != 0 or json.loads(output.getvalue()).get("generation") != generation:
            raise ValueError("Review belongs to another native task owner generation")
        if decision == "accepted" and (any(item.get("status") == "accepted" and item.get("artifact_refs")
                for item in state["phases"].values())
                or state.get("implementation_authorization") is not None
                or state.get("skip_records")):
            with contextlib.redirect_stdout(io.StringIO()):
                _update(argparse.Namespace(phase_action="verify"), task, data, state)
        current = staged.lstat()
        if (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
                observed.st_dev, observed.st_ino, observed.st_size, observed.st_mtime_ns, observed.st_ctime_ns):
            raise ValueError("Prepared review changed before publication")
        os.link(staged, target)


if __name__ == "__main__":
    try:
        task_path, task_id, generation, staged, target = sys.argv[1:]
        publish(task_path, task_id, int(generation), Path(staged), Path(target))
    except (OSError, ValueError, TaskWorkflowError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
