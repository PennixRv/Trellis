"""Recoverable task relocation shared by lifecycle commands and explicit migration."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import sys
from pathlib import Path

from .io import read_json_checked, write_json, write_text_atomic
from .paths import get_repo_root, get_tasks_dir
from .task_layout import MONTH_RE, iter_task_dirs, task_location, task_status_dir

_LOCK_DEPTH = 0
_APPLYING = False


def journal_path(root: Path) -> Path:
    return root / ".trellis/.runtime/task-layout-transaction.json"


def require_settled_layout(root: Path) -> None:
    if not _APPLYING and journal_path(root).exists():
        raise ValueError("Task relocation requires recovery: run task.py migrate-layout --recover")


@contextlib.contextmanager
def layout_lock(root: Path, *, inherited_fd: int | None = None):
    # Reentrant within one process; all task/pointer writers take this before record locks.
    global _LOCK_DEPTH
    from .task_continuity import _record_lock

    if _LOCK_DEPTH:
        _LOCK_DEPTH += 1
        try:
            yield
        finally:
            _LOCK_DEPTH -= 1
        return
    with _record_lock(root / ".trellis/.runtime/task-layout.json", inherited_fd=inherited_fd):
        _LOCK_DEPTH = 1
        try:
            yield
        finally:
            _LOCK_DEPTH = 0


def _read(path: Path) -> dict:
    data, reason = read_json_checked(path)
    if data is None:
        raise ValueError(f"Cannot read {path}: {reason}")
    return data


def _json(data: object) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _rewrite(value: str, mapping: dict[str, str]) -> str:
    for old, new in mapping.items():
        if value == old or value.startswith(old + "/"):
            return new + value[len(old):]
    return value


def rewrite_context_file(path: Path, mapping: dict[str, str]) -> tuple[str, list[int]]:
    """Only the declared context row's file field is a mutable reference."""
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Invalid task context file: {path}")
    lines = path.read_bytes().decode("utf-8").splitlines(keepends=True)
    changed: list[int] = []
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        record = json.loads(line)
        if not isinstance(record, dict) or not isinstance(record.get("file"), str):
            continue
        replacement = _rewrite(record["file"], mapping)
        if replacement != record["file"]:
            ending = "\r\n" if line.endswith("\r\n") else "\n" if line.endswith("\n") else ""
            lines[index] = json.dumps({**record, "file": replacement}, ensure_ascii=False) + ending
            changed.append(index + 1)
    return "".join(lines), changed


def _assert_write_admission(root: Path, plan: dict) -> None:
    from .task_continuity import task_mutation_allowed

    directories = {_safe_path(root, relative) for relative in plan["moves"]}
    directories.update(
        _safe_path(root, relative).parent for relative in plan["before"]
        if Path(relative).parts[:2] == (".trellis", "tasks")
    )
    for directory in sorted(directories):
        data = _read(directory / "task.json")
        relative = directory.relative_to(root).as_posix()
        updated = json.loads(plan["after"].get(f"{relative}/task.json") or "null")
        # Native terminal reopen retires old runtime authority, never adopts it.
        reopening = (
            not os.environ.get("TRELLIS_DELEGATION_CONTEXT")
            and data.get("status") in ("completed", "cancelled")
            and isinstance(updated, dict) and updated.get("status") == "planning"
            and plan["moves"].get(relative) == task_location(get_tasks_dir(root), directory.name, "planning").relative_to(root).as_posix()
        )
        if not reopening and not task_mutation_allowed(root, directory, data):
            raise ValueError(f"Task ownership prevents transaction writes: {directory}")


def _safe_path(root: Path, relative: str) -> Path:
    path = root / relative
    if not relative or Path(relative).is_absolute() or ".." in Path(relative).parts:
        raise ValueError(f"Unsafe relocation path: {relative}")
    # The tasks root may itself be shared; descendants must never be symlinks.
    allowed = get_tasks_dir(root) if Path(relative).parts[:2] == (".trellis", "tasks") else root / ".trellis"
    path.resolve().relative_to(allowed.resolve())
    current = root / ".trellis"
    for part in Path(relative).parts[1:]:
        current /= part
        if current != get_tasks_dir(root) and current.is_symlink():
            raise ValueError(f"Symlink in relocation input: {current}")
    return path


def _assert_teamwork_relocation_clear(root: Path, sources) -> None:
    if not sources:
        return
    folders = {str((root / old).resolve()) for old in sources}
    holds = _safe_path(root, ".trellis/.runtime/teamwork-task-holds")
    for path in holds.glob("*/*.json"):
        try:
            _safe_path(root, path.relative_to(root).as_posix())
            if not path.is_file() or path.stat().st_size > 4096:
                raise ValueError("Invalid Teamwork task hold")
            hold = _read(path)
        except FileNotFoundError:
            # The settlement writer may remove a hold during the scan.
            continue
        except ValueError:
            if not path.exists() and not path.is_symlink():
                continue
            raise
        if (hold.get("schemaVersion") != 1 or not isinstance(hold.get("taskRoot"), str)
                or not Path(hold["taskRoot"]).is_absolute()
                or not re.fullmatch(r"[0-9a-f]{64}", str(hold.get("planHash")))):
            raise ValueError(f"Invalid Teamwork task hold: {path}")
        if hold["taskRoot"] in folders:
            raise ValueError(f"Teamwork batch {path.stem} prevents task relocation; settle or reconcile that batch first")
    # Older interactive batches may have only their foreground locator.
    waits = _safe_path(root, ".trellis/.runtime/teamwork-waits")
    for path in waits.glob("*/*.json"):
        if not re.fullmatch(r"[0-9a-f]{64}", path.parent.name) or not re.fullmatch(r"[0-9a-f]{64}", path.stem):
            continue
        _safe_path(root, path.relative_to(root).as_posix())
        wait, _ = read_json_checked(path)
        if wait and wait.get("state") == "waiting" and isinstance(wait.get("taskRoot"), str):
            if str(Path(wait["taskRoot"]).resolve()) in folders:
                raise ValueError("An existing Teamwork foreground wait prevents task relocation; reconcile that batch first")


def _plan(root: Path, moves: list[tuple[Path, Path]], updates: dict[Path, dict], *,
          reopen: tuple[Path, Path] | None = None) -> dict:
    from .active_task import is_empty_session_projection, resolve_active_task, resolve_context_key, _read_session_context
    from .paths import normalize_task_ref
    from .task_continuity import _load_owner, _ownership_path
    from .task_turn import TurnError, _turn

    mapping = {old.relative_to(root).as_posix(): new.relative_to(root).as_posix() for old, new in moves if old != new}
    rewrites = {**mapping, **{str(root / old): str(root / new) for old, new in mapping.items()}}
    destinations = list(mapping.values())
    if len(set(destinations)) != len(destinations):
        raise ValueError("Two tasks have the same destination; nothing moved")
    _assert_teamwork_relocation_clear(root, mapping)
    for old, new in mapping.items():
        source, target = _safe_path(root, old), _safe_path(root, new)
        if not source.is_dir() or target.exists():
            raise ValueError(f"Missing source or destination conflict: {old} -> {new}")
        for path in source.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Symlink in task content: {path}")
            if path.is_file():
                path.read_bytes()
            elif not path.is_dir():
                raise ValueError(f"Unsupported task content: {path}")
        data = _read(source / "task.json")
        from .worktree_delegation import resolve_record
        delegated = resolve_record(root, source, data)
        if delegated is not None:
            from .task_workflow import _assert_delegated_record_closed
            _assert_delegated_record_closed(source.name, delegated)
        # Reopening retires old runtime authority rather than transferring it.
        owner = None if reopen is not None and source == reopen[0] else _load_owner(_ownership_path(root, old))
        if owner:
            active = resolve_active_task(root)
            if owner["task_id"] != (data.get("id") or data.get("name")) or owner["task_path"] != old or owner["status"] != "consumed" or active.context_key != owner["target_session_id"] or active.task_path != old:
                raise ValueError(f"Task ownership prevents relocation: {old}")

    before: dict[str, str | None] = {}
    after: dict[str, str | None] = {}
    terminal_moves = {
        directory
        for directory, data in updates.items()
        if data.get("status") in {"completed", "cancelled"}
        and task_status_dir(directory, get_tasks_dir(root))
        not in {"completed", "cancelled"}
    }

    def change(path: Path, text: str | None):
        relative = path.relative_to(root).as_posix()
        _safe_path(root, relative)
        original = path.read_bytes().decode("utf-8") if path.exists() else None
        if original != text:
            before[relative], after[relative] = original, text

    directories = iter_task_dirs(get_tasks_dir(root), legacy=True) if mapping else iter(updates)
    for directory in directories:
        record_path = directory / "task.json"
        if directory not in updates and not record_path.exists() and not record_path.is_symlink():
            print(f"Warning: skipping incomplete task shell with missing task.json: {directory}; retained for inspection.", file=sys.stderr)
            continue
        data = updates[directory] if directory in updates else _read(record_path)
        if directory not in updates and data.get("status") in {"completed", "cancelled"}:
            continue
        preserve_history = directory in terminal_moves
        replacement = dict(data)
        if not preserve_history and isinstance(data.get("relatedFiles"), list):
            replacement["relatedFiles"] = [
                _rewrite(ref, rewrites) if isinstance(ref, str) else ref for ref in data["relatedFiles"]
            ]
        if directory in updates or replacement != data:
            change(directory / "task.json", _json(replacement))
        if preserve_history:
            continue
        for name in ("implement.jsonl", "check.jsonl"):
            path = directory / name
            if not path.exists() and not path.is_symlink():
                continue
            _safe_path(root, path.relative_to(root).as_posix())
            text, changed = rewrite_context_file(path, rewrites)
            if changed:
                change(path, text)

    runtime = root / ".trellis/.runtime"
    terminal = {directory.relative_to(root).as_posix() for directory, data in updates.items()
                if data.get("status") in {"completed", "cancelled"}}
    finishing = {directory.relative_to(root).as_posix() for directory in terminal_moves}
    finishing_refs = finishing | {str(root / ref) for ref in finishing}
    finishing_session = resolve_context_key(repo_root=root) if finishing else None
    if reopen is not None:
        terminal.update(directory.relative_to(root).as_posix() for directory in reopen)
    terminal_hashes = {hashlib.sha256(ref.encode()).hexdigest() for ref in terminal}
    terminal_refs = terminal | {str(root / ref) for ref in terminal}
    for folder in ("sessions", "continuity", "task-ownership", "task-ownership-fences"):
        for path in sorted((runtime / folder).glob("*.json")):
            record = _read(path)
            if folder == "sessions":
                _, error = _read_session_context(path)
                if error:
                    raise ValueError(error["message"])
                if isinstance(record.get("current_task"), str):
                    record["current_task"] = normalize_task_ref(record["current_task"])
                if isinstance(record.get("turn"), dict) and isinstance(record["turn"].get("observed_task"), str):
                    record["turn"]["observed_task"] = normalize_task_ref(record["turn"]["observed_task"])
            if folder == "sessions" and record.get("current_task") in terminal_refs:
                updated = {key: value for key, value in record.items() if key != "current_task"}
                binding = record["current_task"]
                if isinstance(updated.get("turn"), dict) and updated["turn"].get("observed_task") in terminal_refs:
                    updated["turn"] = {**updated["turn"], "observed_task": _rewrite(binding, rewrites)}
                if path.stem == finishing_session and binding in finishing_refs:
                    try:
                        turn = _turn(record)
                    except TurnError:
                        pass  # An unsupported turn does not prevent task archival.
                    else:
                        if not turn["interrupted"] and resolve_context_key(
                            {"session_id": turn["session_id"]}, platform="codex", allow_environment_context=False,
                            repo_root=root,
                        ) == finishing_session:
                            # Retain the terminal target for the completing session's current turn.
                            updated["turn"] = {**turn, "observed_task": _rewrite(binding, rewrites)}
                change(path, None if is_empty_session_projection(path, updated) else _json(updated))
                continue
            if folder != "sessions" and path.stem in terminal_hashes:
                change(path, None)
                continue
            updated = dict(record)
            field = "current_task" if folder == "sessions" else "task_path"
            if isinstance(record.get(field), str):
                updated[field] = _rewrite(record[field], rewrites)
            if folder == "sessions" and isinstance(record.get("turn"), dict):
                turn = record["turn"]
                if isinstance(turn.get("observed_task"), str):
                    updated["turn"] = {**turn, "observed_task": _rewrite(turn["observed_task"], rewrites)}
            target = path
            if folder != "sessions":
                for old, new in mapping.items():
                    if path.stem == hashlib.sha256(old.encode()).hexdigest():
                        target = path.with_name(hashlib.sha256(new.encode()).hexdigest() + ".json")
                        if target.exists():
                            raise ValueError(f"Runtime destination conflict: {target}")
                        break
            if target != path:
                change(path, None)
                change(target, _json(updated))
            elif updated != record:
                change(path, _json(updated))
    plan = {"schema_version": 1, "state": "pending", "moves": mapping, "before": before, "after": after}
    _assert_write_admission(root, plan)
    return plan


def _write(path: Path, text: str | None) -> None:
    if text is None:
        path.unlink(missing_ok=True)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        if not write_text_atomic(path, text, newline=""):
            raise OSError(f"Cannot write {path}")


def recover_layout(root: Path) -> None:
    path = _safe_path(root, journal_path(root).relative_to(root).as_posix())
    if not path.exists():
        return
    journal = _read(path)
    if journal.get("schema_version") != 1 or journal.get("state") not in {"pending", "committed"}:
        raise ValueError("Invalid task relocation recovery record")
    if not all(isinstance(journal.get(key), dict) for key in ("moves", "before", "after")) or set(journal["before"]) != set(journal["after"]):
        raise ValueError("Invalid task relocation recovery inputs")
    def task_path(relative):
        if not isinstance(relative, str):
            raise ValueError("Invalid recovery task path")
        candidate = _safe_path(root, relative)
        parts = candidate.relative_to(get_tasks_dir(root)).parts
        if not (len(parts) == 1 or task_status_dir(candidate, get_tasks_dir(root)) or (
            len(parts) == 3 and parts[0] == "archive" and MONTH_RE.fullmatch(parts[1])
        )):
            raise ValueError(f"Invalid recovery task directory: {relative}")
        task_location(get_tasks_dir(root), candidate.name, "planning")
        return candidate

    if not all(isinstance(old, str) and isinstance(new, str) for old, new in journal["moves"].items()):
        raise ValueError("Invalid recovery moves")
    sources, targets = set(journal["moves"]), set(journal["moves"].values())
    if len(targets) != len(journal["moves"]) or sources & targets:
        raise ValueError("Conflicting recovery moves")
    for old, new in journal["moves"].items():
        task_path(old)
        if not task_status_dir(task_path(new), get_tasks_dir(root)):
            raise ValueError(f"Invalid recovery destination: {new}")
    for relative, original in journal["before"].items():
        if not isinstance(relative, str) or any(value is not None and not isinstance(value, str)
                for value in (original, journal["after"][relative])):
            raise ValueError("Invalid recovery file input")
        candidate = _safe_path(root, relative)
        parts = Path(relative).parts
        if parts[:2] == (".trellis", "tasks"):
            task_path(candidate.parent.relative_to(root).as_posix())
            if candidate.name != "task.json" and candidate.suffix != ".jsonl":
                raise ValueError(f"Invalid recovery task file: {relative}")
        elif not (len(parts) == 4 and parts[:2] == (".trellis", ".runtime")
                  and parts[2] in {"sessions", "continuity", "task-ownership", "task-ownership-fences"} and candidate.suffix == ".json"):
            raise ValueError(f"Recovery file is outside the task transaction: {relative}")
    if journal["state"] == "pending":
        moved = {}
        for old, new in journal["moves"].items():
            source, target = root / old, root / new
            if source.is_dir() == target.is_dir():
                raise ValueError(f"Recovery conflict: {old} / {new}; preserve both for inspection")
            if target.exists():
                moved[old] = new
        for relative, original in journal["before"].items():
            current_relative = _rewrite(relative, moved)
            if not isinstance(current_relative, str):
                raise ValueError("Invalid recovery file path")
            current_path = root / current_relative
            current = current_path.read_bytes().decode("utf-8") if current_path.exists() else None
            if current not in (original, journal["after"][relative]):
                raise ValueError(f"Recovery input changed: {relative}; no overwrite")
        for old, new in reversed(list(moved.items())):
            source = root / old
            source.parent.mkdir(parents=True, exist_ok=True)
            (root / new).rename(source)
        for relative, original in journal["before"].items():
            target = root / relative
            current = target.read_bytes().decode("utf-8") if target.exists() else None
            if current != original:
                _write(target, original)
    path.unlink()


def apply_plan(root: Path, plan: dict) -> None:
    global _APPLYING
    require_settled_layout(root)
    if not plan["moves"] and not plan["before"]:
        return
    _assert_write_admission(root, plan)
    for old, new in plan["moves"].items():
        source, target = _safe_path(root, old), _safe_path(root, new)
        if not source.is_dir() or target.exists():
            raise ValueError(f"Missing source or destination conflict after preview: {old} -> {new}")
    for relative, expected in plan["before"].items():
        target = _safe_path(root, relative)
        actual = target.read_bytes().decode("utf-8") if target.exists() else None
        if actual != expected:
            raise ValueError(f"Transaction input changed after preview: {relative}; nothing written")
    transaction = _safe_path(root, journal_path(root).relative_to(root).as_posix())
    transaction.parent.mkdir(parents=True, exist_ok=True)
    if not write_json(transaction, plan):
        raise OSError("Cannot save task relocation recovery record")
    try:
        _assert_teamwork_relocation_clear(root, plan["moves"])
    except (OSError, ValueError):
        transaction.unlink()
        raise
    _APPLYING = True
    try:
        for relative, text in plan["after"].items():
            _write(root / relative, text)
        for old, new in plan["moves"].items():
            target = root / new
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists() or target.is_symlink():
                raise ValueError(f"Task destination conflict before rename: {new}; preserved")
            (root / old).rename(target)
        plan["state"] = "committed"
        if not write_json(journal_path(root), plan):
            raise OSError("Cannot commit task relocation")
        journal_path(root).unlink()
    except BaseException:
        recover_layout(root)
        raise
    finally:
        _APPLYING = False
    archive = get_tasks_dir(root) / "archive"
    if archive.is_dir():
        for month in sorted(archive.iterdir()):
            if month.is_dir() and not any(month.iterdir()):
                month.rmdir()
        if not any(archive.iterdir()):
            archive.rmdir()


def relocate_task(root: Path, directory: Path, data: dict, *, reopening: bool = False) -> Path:
    """Change lifecycle status and location together; do not grant workflow authorization."""
    destination = task_location(get_tasks_dir(root), directory.name, data["status"])
    if data["status"] == "completed" and task_status_dir(directory, get_tasks_dir(root)) == "completed":
        destination = directory
    with layout_lock(root):
        require_settled_layout(root)
        if reopening and (data["status"] != "planning" or _read(directory / "task.json").get("status") not in
                          {"completed", "cancelled"}):
            raise ValueError("Only a terminal task can be reopened as planning")
        plan = _plan(root, [(directory, destination)], {directory: data},
                     reopen=(directory, destination) if reopening else None)
        apply_plan(root, plan)
    return destination


def cmd_migrate_layout(args: argparse.Namespace) -> int:
    root = get_repo_root()
    try:
        with layout_lock(root):
            if args.recover:
                recover_layout(root)
                print(json.dumps({"status": "recovered"}))
                return 0
            require_settled_layout(root)
            tasks = get_tasks_dir(root)
            moves: list[tuple[Path, Path]] = []
            names: set[str] = set()
            for directory in iter_task_dirs(tasks, legacy=True):
                data = _read(directory / "task.json")
                if directory.name in names:
                    raise ValueError(f"Duplicate task directory name: {directory.name}")
                names.add(directory.name)
                status = data.get("status")
                if not isinstance(status, str):
                    raise ValueError(f"Task status is missing: {directory}")
                month = None
                if status == "completed":
                    relative = directory.relative_to(tasks).parts
                    if len(relative) == 3 and relative[0] in {"archive", "completed"} and MONTH_RE.fullmatch(relative[1]):
                        month = relative[1]
                    elif isinstance(data.get("completedAt"), str) and MONTH_RE.fullmatch(data["completedAt"][:7]):
                        month = data["completedAt"][:7]
                    else:
                        raise ValueError(f"Completion month is missing: {directory}")
                target = task_location(tasks, directory.name, status, month)
                if directory != target:
                    moves.append((directory, target))
            plan = _plan(root, moves, {})
            result = {"status": "applied" if args.apply else "preview", "moves": plan["moves"], "changed_files": sorted(plan["before"])}
            if args.apply:
                apply_plan(root, plan)
            print(json.dumps(result, ensure_ascii=False))
            return 0
    except (ValueError, OSError, RuntimeError) as error:
        print(f"TASK_LAYOUT_WITHHELD: {error}", file=sys.stderr)
        return 1
