#!/usr/bin/env python3
"""Observe CLI-owned foreground batches without blocking unrelated tools."""
from __future__ import annotations

import hashlib
import itertools
import json
import os
import shlex
import stat
import sys
from pathlib import Path

MAX_FOREGROUND_WAIT_BYTES = 65_536


def safe_path(value: str, root: Path) -> Path:
    candidate = Path(os.path.abspath(root / value))
    parts = candidate.relative_to(root).parts
    current = root
    for part in parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("symlink in recovery path")
    return candidate


def read_record(file: Path, limit: int) -> dict:
    info = file.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        raise ValueError("invalid recovery file")
    value = json.loads(file.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("invalid recovery object")
    return value


def decision(payload: dict) -> dict | None:
    if not isinstance(payload, dict):
        return None
    if os.environ.get("TRELLIS_HOOKS") == "0":
        return None
    session = payload.get("session_id") or os.environ.get("CODEX_THREAD_ID")
    if not isinstance(session, str) or not session:
        return None
    root = Path(payload.get("cwd") or os.getcwd()).resolve()
    while not (root / ".trellis").is_dir() and root != root.parent:
        root = root.parent
    directory = root / ".trellis/.runtime/teamwork-waits" / hashlib.sha256(session.encode()).hexdigest()
    unsafe_directory = False
    records: list[Path] = []
    try:
        safe_path(str(directory), root)
        if directory.exists():
            records = list(itertools.islice(directory.glob("*.json"), 65))
            if len(records) > 64:
                unsafe_directory = True
                records = []
    except (OSError, ValueError):
        unsafe_directory = True
    if not records and not unsafe_directory:
        return None
    hints: list[str] = []
    for record in records:
        state: dict = {}
        try:
            safe_path(str(record), root)
            state = read_record(record, MAX_FOREGROUND_WAIT_BYTES)
            if state.get("schemaVersion") != 1 or state.get("state") != "waiting":
                raise ValueError("unsupported foreground projection")
            session_id, batch_id, plan_hash = (state.get(key) for key in ("sessionId", "batchId", "planHash"))
            if not all(isinstance(value, str) and value for value in (session_id, batch_id, plan_hash)):
                raise ValueError("missing frozen identity")
            if not isinstance(plan_hash, str) or len(plan_hash) != 64 or any(character not in "0123456789abcdef" for character in plan_hash):
                raise ValueError("invalid frozen hash")
            if type(state.get("ownerPid")) is not int or state["ownerPid"] <= 0:
                raise ValueError("invalid owner pid")
            if record.name != hashlib.sha256(f"{session_id}:{batch_id}".encode()).hexdigest() + ".json":
                raise ValueError("projection filename identity mismatch")
            if isinstance(state.get("planPath"), str) and isinstance(state.get("taskRoot"), str):
                plan_path = safe_path(state["planPath"], root)
                task_path = safe_path(state["taskRoot"], root)
                hints.append(f"trellis teamwork reconcile {shlex.quote(str(plan_path))} --task {shlex.quote(str(task_path))} --wait 30")
        except (OSError, ValueError, TypeError):
            continue
    tool = str(payload.get("tool_name", "")).rsplit(".", 1)[-1]
    if tool in {"write_stdin", "wait", "request_user_input"}:
        return None
    hint = " Recovery: " + " | ".join(hints) if hints else " Recovery locator missing or invalid; supply the original frozen plan and task to native reconcile."
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": "Trellis owns an outstanding foreground batch. Continue or interrupt its original host wait handle; user takeover or stop input takes precedence. Unrelated tools and native help remain available. The native CLI checks redispatch, FIFO ownership and unverified exits; this observation grants no new execution permission." + hint}}


if __name__ == "__main__":
    result = decision(json.load(sys.stdin))
    if result:
        print(json.dumps(result))
