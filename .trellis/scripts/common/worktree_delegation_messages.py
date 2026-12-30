"""Frozen message inputs, native consumption, candidates and resource closure."""
from __future__ import annotations

from pathlib import Path
import uuid

from .io import write_text_atomic
from . import worktree_delegation_contract as contract
from .worktree_delegation_contract import (
    MAX_BYTES, SAFE_ID, assert_worktree, clean_result, digest, fail, file_ref, git,
    package_admission, read, save,
)
from .worktree_delegation_transport import adapter, inspection_pages


def projection(root: Path, child_dir: Path, record: dict, path: Path):
    b = record["binding"]
    sources = {"role": file_ref(root, ".trellis/agents/delegated-worktree-primary-agent.md"), "node_method": file_ref(root, ".trellis/agents/worktree-delegation-node.md"), "contract": file_ref(child_dir, "prd.md")}
    if record["requirements"].get("setup_ref"):
        sources["setup"] = file_ref(child_dir, record["requirements"]["setup_ref"])
    if b.get("format_version") not in {2, 3} or not SAFE_ID.fullmatch(record["attempt_id"]):
        fail("complete frozen binding and safe attempt identity required")
    paths = contract.candidate_paths(record)
    snapshots = {}
    directory = path.parent / "inputs" / record["attempt_id"]
    if directory.resolve() != directory.absolute():
        fail("redirected frozen input directory")
    directory.mkdir(parents=True, exist_ok=True)
    for name, source in sources.items():
        content = source.read_bytes()
        if len(content) > MAX_BYTES or digest(content) != b[f"{name}_sha256"]:
            fail("approved source input changed before projection; preserve the attempt")
        snapshot = directory / f"{name}.md"
        if snapshot.exists() or snapshot.is_symlink():
            if snapshot.is_symlink() or not snapshot.is_file() or snapshot.stat().st_size > MAX_BYTES or digest(snapshot.read_bytes()) != b[f"{name}_sha256"]:
                fail("frozen input snapshot changed; preserve the attempt")
        elif not write_text_atomic(snapshot, content.decode("utf8"), newline=""):
            fail("could not save frozen input snapshot")
        snapshots[f"{name}_ref"] = str(snapshot)
    context = {"version": 1, "control_root": str(root), "control_task": str(child_dir), "record_ref": str(path), "attempt_id": record["attempt_id"], "binding_revision": b["binding_revision"], "binding": b, "workspace_id": record.get("workspace_id"), "agent_id": record.get("agent_id"), "target": record.get("worktree_path"), "execution_permission": record.get("execution_permission", "preparation"), **snapshots, "requirements": record["requirements"], "settings": record["settings"], **(paths if b["format_version"] == 2 else {})}
    if b.get("format_version") == 3 and record.get("agent_id"):
        context["version"] = 2
        context["inputs"] = record.get("inputs", [])
    save(path.with_name("context.json"), context)
    if b.get("format_version") == 3 and record.get("agent_id"):
        locator = root / ".trellis/.runtime/delegation-agents" / record["agent_id"] / "context.json"
        if locator.resolve() != locator.absolute():
            fail("redirected stable Agent locator")
        save(locator, {"version": 1, "kind": "delegation_agent_locator", "agent_id": record["agent_id"],
                       "context_ref": str(path.with_name("context.json"))})
        return locator
    return path.with_name("context.json")


def agent_payload(record: dict):
    return {"agent_id": record["agent_id"], "cwd": record["worktree_path"],
            **({"native_cwd": record["native_agent_cwd"]} if record.get("native_agent_cwd") else {})}


def business_target(record: dict) -> dict:
    return {"workspace_id": record["workspace_id"], "labels": {
        "trellis.attempt": record["attempt_id"], "trellis.control": record["control_project_id"],
        "trellis.child": record["binding"]["child_task_id"],
    }}


def reuse_timeline_boundary(record: dict, *, rpc):
    page = rpc(record, "timeline", {**agent_payload(record), "direction": "tail", "limit": 1})
    cursor = page.get("end_cursor")
    epoch = page.get("epoch")
    if (not isinstance(epoch, str) or not epoch or any(page.get(flag) is not False
            for flag in ("reset", "gap", "stale_cursor", "has_newer"))):
        fail("native reuse has no verified timeline boundary")
    if page.get("entries") == [] and page.get("has_older") is False and cursor is None:
        boundary = {"epoch": epoch, "seq": None}
    else:
        if not isinstance(cursor, dict) or cursor.get("epoch") != epoch or type(cursor.get("seq")) is not int:
            fail("native reuse has no verified timeline end cursor")
        boundary = {"epoch": epoch, "seq": cursor["seq"]}
    if boundary != record.get("owner_acceptance", {}).get("timeline_endpoint"):
        fail("native history changed after owner acceptance; do not widen the accepted reuse prefix")
    return boundary


def native_lifecycle(record: dict, *, require_setup: bool = False, rpc=None):
    rpc = rpc or adapter
    payload = {"target": record["binding"]["target_locator"],
               "workspace_id": record["workspace_id"], "agent_id": record["agent_id"]}
    if require_setup and record["binding"].get("target_mode") == "worktree":
        payload["workspace_setup"] = True
    observed = rpc(record, "inspect", payload)
    if observed.get("lifecycle", {}).get("autoArchiveAfterMerge") is not False:
        fail("native autoArchiveAfterMerge must remain explicitly disabled before business input or acceptance")
    spaces = observed.get("workspaces", [])
    if (len(spaces) != 1 or spaces[0].get("id") != record["workspace_id"]
            or not contract.checkout_path_matches(record, spaces[0].get("workspaceDirectory"), "native_workspace_directory")):
        fail("native workspace/checkout mapping changed; preserve the original binding")
    assert_worktree(record)
    agents = observed.get("agents", [])
    target = business_target(record)
    if (len(agents) != 1 or agents[0].get("id") != record["agent_id"]
            or agents[0].get("workspaceId") != target["workspace_id"]
            or (not isinstance(agents[0].get("cwd"), str)
                or Path(agents[0]["cwd"]).resolve() != Path(record["worktree_path"]).resolve())
            or any((agents[0].get("labels") or {}).get(key) != value for key, value in target["labels"].items())):
        fail("native agent labels changed or workspace/checkout does not match; do not send or accept against another package")
    if payload.get("workspace_setup") and observed.get("workspace_setup") != "completed":
        status = observed.get("workspace_setup") or "unknown"
        fail(f"native workspace setup is {status}; wait for confirmed successful setup before first implementation input")
    record.update(native_workspace_directory=spaces[0]["workspaceDirectory"], native_agent_cwd=agents[0]["cwd"])
    return observed


def refresh_delivery(record: dict, path: Path, *, rpc=None, persist: bool = True):
    """Public projected user messages associate our message IDs with native turns."""
    rpc = rpc or adapter
    inputs = {item["id"]: item for item in record.get("inputs", [])}
    seen, turns, foreign_turns = set(), {}, set()
    positions = {}
    foreign_positions = {}
    unassigned_foreign = []
    cursor, epoch, endpoint = None, None, None
    buffered = []
    while True:
        if not buffered:
            observed = rpc(record, "timeline", {**agent_payload(record), "direction": "before" if cursor else "tail",
                                                "limit": 100, **({"batch_before": True} if record.get("timeline_batch") else {}),
                                                **({"cursor": cursor} if cursor else {})})
            buffered = observed.get("pages", [observed])
            if not isinstance(buffered, list) or not 1 <= len(buffered) <= 8:
                fail("native timeline returned an invalid page batch; preserve pending inputs")
            buffered = buffered.copy()
        page = buffered.pop(0)
        if not isinstance(page, dict):
            fail("native timeline returned an invalid page; preserve pending inputs")
        if (not isinstance(page.get("entries"), list) or not isinstance(page.get("epoch"), str)
                or page.get("gap") is not False or page.get("stale_cursor") is not False
                or type(page.get("has_older")) is not bool or type(page.get("has_newer")) is not bool):
            fail("native timeline has a gap or unverified pagination; preserve pending inputs")
        if epoch is None and page["has_newer"]:
            fail("native timeline did not include its latest page; preserve pending inputs")
        if epoch is None:
            end = page.get("end_cursor")
            if (isinstance(end, dict) and end.get("epoch") == page["epoch"]
                    and type(end.get("seq")) is int):
                endpoint = {"epoch": page["epoch"], "seq": end["seq"]}
            elif page["entries"] == [] and page["has_older"] is False and end is None:
                endpoint = {"epoch": page["epoch"], "seq": None}
        if epoch is not None and (page["epoch"] != epoch or page.get("reset")):
            fail("native timeline epoch changed while reading; preserve pending inputs")
        epoch = page["epoch"]
        for entry in page["entries"]:
            user_message = entry.get("kind") == "user_message"
            native_message = entry.get("kind") == "native_message"
            if not user_message and not native_message:
                continue
            if native_message and entry.get("source_kind") not in {
                    "agent_message", "agent_notification", "change_request", "schedule"}:
                fail("native input provenance is unavailable; preserve pending inputs")
            ids, turn = entry.get("message_ids"), entry.get("turn_id")
            if (not isinstance(ids, list) or any(not isinstance(key, str) or not key for key in ids)
                    or turn is not None and not isinstance(turn, str)):
                fail("native user message/turn association is unavailable")
            controlled = [key for key in ids if key in inputs] if user_message else []
            if not turn:
                if not controlled or len(controlled) != len(ids):
                    unassigned_foreign.append({"message_ids": ids, "seq_start": entry.get("seq_start")})
                continue
            if not controlled or len(controlled) != len(ids):
                foreign_turns.add(turn)
                position = entry.get("seq_start")
                previous_position = foreign_positions.get(turn)
                foreign_positions[turn] = max(position, previous_position) if (
                    type(position) is int and type(previous_position) is int) else (
                    position if type(position) is int and turn not in foreign_positions else None)
            for index, key in enumerate(controlled):
                previous = turns.get(key)
                if previous and previous != turn:
                    fail("one input is associated with multiple native turns")
                turns[key] = turn
                position = entry.get("seq_start")
                if type(position) is int:
                    positions.setdefault(key, {"seq": position, "index": index})
        if not page["has_older"]:
            if buffered:
                fail("native timeline returned pages beyond its oldest page; preserve pending inputs")
            break
        following = page.get("start_cursor")
        if (not isinstance(following, dict) or following.get("epoch") != epoch
                or type(following.get("seq")) is not int):
            fail("native timeline continuation cursor is unavailable")
        marker = (epoch, following["seq"])
        if marker in seen or (cursor is not None and following["seq"] >= cursor["seq"]):
            fail("native timeline pagination does not move backwards")
        seen.add(marker)
        cursor = following
    queue = rpc(record, "queue", agent_payload(record))
    if not isinstance(queue.get("items"), list) or type(queue.get("held")) is not bool:
        fail("native queue inventory is incomplete")
    queued = {item["id"] for item in queue["items"]}
    prior_epoch = record.get("timeline_epoch")
    if set(inputs) != {item["id"] for item in record.get("inputs", [])}:
        fail("input inventory changed during observation; refresh without sending")
    for key, item in inputs.items():
        if not item.get("consumption") and prior_epoch is not None and item.get("turn_id"):
            item["consumption"] = {"turn_id": item["turn_id"], "first_epoch": prior_epoch}
        if key in turns:
            original = item.get("consumption")
            if (key in queued or item.get("delivery") == "withdrawn"
                    or original and original["turn_id"] != turns[key]):
                item.setdefault("delivery_conflict", {"original": original, "observed_turn": turns[key],
                                                     "observed_epoch": epoch, "queued": key in queued})
            if item.get("delivery_conflict"):
                item["delivery"] = "unknown"
                item.pop("turn_id", None)
                continue
            item.setdefault("consumption", {"turn_id": turns[key], "first_epoch": epoch})
            if key in positions:
                item["consumption"].setdefault("position", positions[key])
            item.update({"delivery": "consumed", "turn_id": turns[key],
                         "foreign_input": turns[key] in foreign_turns})
        else:
            item.pop("turn_id", None)
            item.pop("foreign_input", None)
            if key in queued:
                item["delivery"] = "queued"
            elif item.get("delivery") != "withdrawn":
                item["delivery"] = "unknown"
    record["timeline_epoch"] = epoch
    if endpoint is not None:
        record["timeline_endpoint"] = endpoint
    else:
        record.pop("timeline_endpoint", None)
    boundary = record.get("reuse_timeline_boundary") or {}
    prior_end = boundary.get("seq") if boundary.get("epoch") == epoch else None
    record["unresolved_foreign_inputs"] = [entry for entry in unassigned_foreign
        if type(prior_end) is not int or type(entry["seq_start"]) is not int or entry["seq_start"] > prior_end]
    controlled_turns = set(turns.values())
    record["independent_foreign_turns"] = sorted(turn for turn, position in foreign_positions.items()
        if turn not in controlled_turns and (position is None or type(prior_end) is not int or position > prior_end))
    record["timeline_pages"] = len(seen) + 1
    record["queue_evidence"] = queue
    record["delivery_observation"] = {
        "timeline_epoch": epoch, "timeline_endpoint": endpoint,
        "input_ids": list(inputs),
        "queue_coverage": "separate_complete_read", "atomic_snapshot": False,
        "unresolved_input_ids": [key for key, item in inputs.items()
                                 if item.get("delivery") not in {"queued", "consumed", "withdrawn"}],
    }
    if persist:
        save(path, record)
    return queue


def node_input(record: dict, path: Path, *, input_boundary: bool, rpc=None) -> dict:
    """Observe the running batch without letting the node write controller state."""
    rpc = rpc or adapter
    observed = native_lifecycle(record, rpc=rpc)["agents"][0]
    turn = (observed.get("activeTurn") or {}).get("id")
    refresh_delivery(record, path, rpc=rpc, persist=False)
    current = rpc(record, "observe", agent_payload(record)).get("agent") or {}
    target = business_target(record)
    if (current.get("id") != record["agent_id"] or current.get("workspaceId") != target["workspace_id"]
            or any((current.get("labels") or {}).get(key) != value for key, value in target["labels"].items())
            or (current.get("activeTurn") or {}).get("id") != turn):
        fail("native turn or package changed during node observation")
    if not isinstance(turn, str) or not turn:
        if input_boundary:
            fail("new delegated input has no active native turn")
        return {"execution_permission": "none", "input_ids": [], "current_input_refs": []}
    batch = [item for item in record["inputs"] if item.get("turn_id") == turn
             and item.get("delivery") == "consumed"]
    queue = record["queue_evidence"]
    controlled = {item["id"] for item in record["inputs"]}
    if (not batch or record.get("independent_foreign_turns") or record.get("unresolved_foreign_inputs")
            or any(item.get("foreign_input") for item in batch)
            or queue["held"] or any(item.get("id") not in controlled or item.get("held") for item in queue["items"])):
        fail("current native batch is unknown, contaminated or held")
    positions = [(item.get("consumption") or {}).get("position") or {} for item in batch]
    if (any(type(position.get("seq")) is not int or type(position.get("index")) is not int for position in positions)
            or len({(position["seq"], position["index"]) for position in positions}) != len(batch)):
        fail("current native batch order is unverified")
    batch.sort(key=lambda item: (item["consumption"]["position"]["seq"], item["consumption"]["position"]["index"]))
    preparation = all(item["stage"] == "prepare" for item in batch)
    if not preparation and any(item["stage"] == "prepare" for item in batch):
        fail("native batch mixes preparation and implementation")
    if (record.get("execution_permission") not in {"preparation", "implementation"}
            or not preparation and record["execution_permission"] != "implementation"):
        fail("current consumed input has no business permission")
    assigned = []
    for item in batch:
        frozen = contract.frozen_input(record, path, item)
        if any(frozen.get(key) != value for key, value in contract.candidate_paths(record, item["id"]).items()):
            fail("assigned candidate paths differ from the actual native input")
        assigned.append(frozen)
    if input_boundary:
        tree = assert_worktree(record)
        head = git(tree, "rev-parse", "HEAD")
        if preparation or any(item["stage"] == "execute" for item in batch):
            if head != record["binding"]["base_commit"]:
                fail("first consumed business input requires the exact approved HEAD")
        else:
            ids = {item["id"] for item in batch}
            preceding = set(batch[0].get("after_input_ids", [])) - ids
            previous = [item for item in record["inputs"] if item["id"] in preceding]
            if (not previous or len(previous) != len(preceding)
                    or any(item.get("delivery") != "consumed" or item.get("foreign_input") for item in previous)):
                fail("queued followup has no resolved preceding business batch")
            previous_positions = [(item.get("consumption") or {}).get("position") or {} for item in previous]
            first_position = batch[0]["consumption"]["position"]
            if any(type(position.get("seq")) is not int or type(position.get("index")) is not int
                   or (position["seq"], position["index"]) >= (first_position["seq"], first_position["index"])
                   for position in previous_positions):
                fail("queued followup predecessor order is unverified")
            prior = max(previous, key=lambda item: (
                item["consumption"]["position"]["seq"], item["consumption"]["position"]["index"]))
            for item in previous:
                contract.frozen_input(record, path, item)
            outcome = input_candidates(record).get(prior["id"])
            if not outcome or outcome["kind"] not in {"result", "blocked"} or outcome.get("head_commit") != head:
                fail("queued followup HEAD differs from its preceding consumed business outcome")
            predecessor = batch[0].get("predecessor")
            if predecessor and predecessor != {"input_ids": outcome["input_ids"], "head_commit": head,
                                              "candidate_revision": digest(outcome)}:
                fail("queued followup predecessor changed after dispatch")
            base = record["binding"]["base_commit"]
            contract.validate_source_scope(record, head, contract.git_paths(tree, "diff", "--name-only", base, head),
                                           git(tree, "rev-list", f"{base}..{head}").splitlines())
        contract.source_clean(record, path)
    return {**{key: assigned[-1][key] for key in ("input_id", "stage", "ready_path", "result_path", "blocked_path")},
            "execution_permission": "preparation" if preparation else "implementation",
            "input_ids": [item["id"] for item in batch],
            "current_input_refs": [item["context_ref"] for item in batch]}


def send_input(root: Path, child_dir: Path, record: dict, path: Path, stage: str, instructions: str = "", *, rpc=None):
    rpc = rpc or adapter
    package_admission(root, child_dir, record, path)
    if record.get("intent") or record.get("cancel_requested") or record.get("quarantined") or record.get("pending_retirement"):
        fail("pending operation or quarantine prevents new input")
    if record["binding"].get("format_version") == 3 and record.get("timeline_input_sources") is not True:
        fail("source-aware adapter admission is missing; preserve this attempt before a new binding")
    contract.candidate_paths(record)
    if stage == "prepare" and record.get("inputs") and not instructions.strip():
        fail("preparation input already exists; use an explicit authorized clarification")
    tree = assert_worktree(record)
    observed = native_lifecycle(record, require_setup=stage == "execute", rpc=rpc)["agents"][0]
    runtime = observed.get("runtimeInfo") or {}
    model = runtime.get("model") or observed.get("model")
    mode = runtime.get("modeId") or observed.get("currentModeId")
    effort = runtime.get("thinkingOptionId") or observed.get("effectiveThinkingOptionId") or observed.get("thinkingOptionId")
    if (observed.get("provider") != "codex" or observed.get("status") not in {"idle", "running", "error"}
            or observed.get("archivedAt")
            or model != record["settings"]["model"] or mode != "full-access"
            or effort != record["settings"]["effort"]):
        fail("native provider/model/mode/effort is unavailable or drifted before business input")
    if stage == "prepare" and not record.get("inputs") and (
            observed.get("status") != "idle" or observed.get("activeTurn")):
        fail("initial preparation requires completed native creation and an idle Agent without a turn")
    if record.get("intent") or record.get("cancel_requested") or record.get("quarantined") or record.get("pending_retirement"):
        fail("input preflight became stale; preserve the pending operation without sending")
    package_admission(root, child_dir, record, path)
    tree = assert_worktree(record)
    if record["binding"].get("format_version") == 3 and record.get("checkout_git_dir"):
        contract.checkout_claim(record, path, check=True)
    if stage == "prepare" and record.get("inputs"):
        if (not instructions.strip() or record.get("execution_permission") != "preparation"
                or any(item["stage"] != "prepare" for item in record["inputs"])):
            fail("preparation clarification cannot replace an existing business input or permission")
        if any(item.get("delivery") not in {"queued", "consumed"} or item.get("foreign_input")
               for item in record["inputs"]):
            fail("preparation delivery is unresolved or contaminated; reconcile before clarifying")
        if git(tree, "rev-parse", "HEAD") != record["binding"]["base_commit"]:
            fail("preparation clarification requires the exact approved HEAD")
        contract.source_clean(record, path)
    if stage == "execute":
        if any(item["stage"] != "prepare" for item in record.get("inputs", [])):
            fail("initial business input was already allocated during preflight")
        if git(tree, "rev-parse", "HEAD") != record["binding"]["base_commit"]:
            fail("first business write requires the exact approved HEAD")
        contract.source_clean(record, path)
    if stage != "prepare":
        ready = candidate(record, "ready", current_head=stage == "execute")
        if not ready or ready.get("missing") != []:
            fail("current consumed preparation candidate with no missing requirements required")
        contract.require_preparation(record, ready)
        if stage == "followup" and not any(item["stage"] == "execute" for item in record.get("inputs", [])):
            fail("followup cannot bypass the first prepared execution input")
    queue = refresh_delivery(record, path, rpc=rpc)
    if record.get("intent") or record.get("cancel_requested") or record.get("quarantined") or record.get("pending_retirement"):
        fail("input preflight became stale; preserve the pending operation without sending")
    package_admission(root, child_dir, record, path)
    controlled = {item["id"] for item in record.get("inputs", [])}
    if (queue["held"] or any(item.get("held") is True or item.get("id") not in controlled
                            for item in queue["items"])):
        fail("native queue is held or contains foreign input; preserve it without sending")
    if record.get("independent_foreign_turns") or record.get("unresolved_foreign_inputs") or any(
            item.get("delivery") not in {"queued", "consumed"} or item.get("foreign_input")
            for item in record.get("inputs", [])):
        fail("input delivery is unresolved or contaminated; reconcile before sending")
    if stage == "execute":
        contract.source_clean(record, path)
        if git(tree, "rev-parse", "HEAD") != record["binding"]["base_commit"]:
            fail("first business write requires the exact approved HEAD")
    if stage != "prepare":
        ready = candidate(record, "ready", current_head=stage == "execute")
        if not ready or ready.get("missing") != []:
            fail("current consumed preparation candidate with no missing requirements required")
        contract.require_preparation(record, ready)
        if stage == "execute" and (record.get("independent_foreign_turns") or any(
                item.get("delivery") != "consumed" or item.get("foreign_input") or not item.get("turn_id")
                for item in record.get("inputs", []))):
            fail("execution requires uncontaminated native consumption evidence for every preparation input")
        record["ready_evidence"] = ready
    predecessor = None
    if stage == "followup":
        observed = native_lifecycle(record, rpc=rpc)["agents"][0]
        if record.get("intent") or record.get("cancel_requested") or record.get("quarantined") or record.get("pending_retirement"):
            fail("input preflight became stale; preserve the pending operation without sending")
        package_admission(root, child_dir, record, path)
        tree = assert_worktree(record)
        if (observed.get("status") != "running" and not observed.get("activeTurn")
                and not record.get("queue_evidence", {}).get("items")):
            previous = next(item for item in reversed(record["inputs"]) if item["stage"] != "prepare")
            outcome = input_candidates(record).get(previous["id"])
            if not outcome or outcome["kind"] not in {"result", "blocked"}:
                fail("idle followup requires the preceding consumed business outcome")
            head = git(tree, "rev-parse", "HEAD")
            if outcome.get("head_commit") != head:
                fail("idle followup HEAD differs from the preceding business outcome")
            base = record["binding"]["base_commit"]
            changed = contract.git_paths(tree, "diff", "--name-only", base, head)
            commits = git(tree, "rev-list", f"{base}..{head}").splitlines()
            contract.validate_source_scope(record, head, changed, commits)
            contract.source_clean(record, path)
            predecessor = {"input_ids": outcome["input_ids"], "head_commit": head,
                           "candidate_revision": digest(outcome)}
    key = str(uuid.uuid4())
    paths = contract.candidate_paths(record, key)
    if stage != "prepare":
        record["execution_permission"] = "implementation"
    item = {"id": key, "stage": stage, "delivery": "unknown", "turn_id": None, "candidate_policy": "batch_last"}
    if stage == "followup":
        item.update(after_input_ids=[old["id"] for old in record["inputs"] if old["stage"] != "prepare"],
                    predecessor=predecessor)
    record.setdefault("inputs", []).append(item)
    projection(root, child_dir, record, path)
    context_path = path.parent / "inputs" / record["attempt_id"] / key / "context.json"
    context = read(path.with_name("context.json"))
    context.update({"input_id": key, "stage": stage, "candidate_policy": item["candidate_policy"], **paths})
    save(context_path, context)
    prompt = f"{stage}: read the frozen input context at {context_path}. Write only the assigned candidate; do not ask the user.\n{instructions}"
    prompt_path = context_path.with_name("prompt.txt")
    if not write_text_atomic(prompt_path, prompt, newline=""):
        fail("could not persist the exact input")
    item.update({"context_ref": str(context_path), "prompt_ref": str(prompt_path),
                 "context_sha256": digest(context_path.read_bytes()),
                 "prompt_sha256": digest(prompt_path.read_bytes())})
    record.update({"intent": "send_pending", "send_pending": {"client_message_id": key, "stage": stage}})
    save(path, record)
    receipt = rpc(record, "followup" if stage == "followup" else "execute",
                  {**agent_payload(record), **business_target(record), "prompt": prompt, "client_message_id": key})
    native = receipt.get("receipt", {})
    if not isinstance(native, dict) or (native.get("messageId") not in {None, key}
                                       or native.get("activeTurnBehavior") not in {None, "queue"}):
        fail("native send receipt cannot identify this input; preserve intent")
    item = next(item for item in record["inputs"] if item["id"] == key)
    item["receipt"] = native
    record.update({"intent": None})
    record.pop("send_pending", None)
    save(path, record)
    projection(root, child_dir, record, path)


def candidate_input(record: dict, name: str):
    if name == "blocked":
        return next(reversed(record.get("inputs", [])), None)
    stage = "prepare" if name == "ready" else None
    return next((item for item in reversed(record.get("inputs", []))
                 if (item["stage"] == stage if stage else item["stage"] != "prepare")), None)


def input_candidates(record: dict) -> dict[str, dict]:
    """Validate each native turn once, including earlier turns and all its candidate directories."""
    tree = assert_worktree(record)
    groups: dict[tuple, list[dict]] = {}
    for item in record.get("inputs", []):
        turn = item.get("turn_id") if item.get("delivery") == "consumed" else None
        groups.setdefault(("turn", turn) if turn else ("input", item["id"]), []).append(item)
    reports = {}
    for items in groups.values():
        batch = [item["id"] for item in items]
        value = _batch_candidate(record, tree, [
            Path(contract.candidate_paths(record, key)["ready_path"]).parent for key in batch], items)
        if value is not None:
            reports.update(dict.fromkeys(batch, value))
    return reports


def candidate(record: dict, name: str, *, current_head=True, input_id: str | None = None,
              reports: dict[str, dict] | None = None):
    if record["binding"].get("format_version") == 3:
        selected = candidate_input(record, name) if input_id is None else None
        key = input_id or (selected["id"] if selected else None)
        value = (reports if reports is not None else input_candidates(record)).get(key) if key else None
    else:
        tree = assert_worktree(record)
        directory = Path(contract.candidate_paths(record)["ready_path"]).parent
        value = _batch_candidate(record, tree, [directory], [], legacy_kind=name)
    if value is None or value["kind"] != name:
        return None
    if current_head and value.get("head_commit") != git(Path(record["worktree_path"]), "rev-parse", "HEAD"):
        fail("candidate identity/head/authority does not match the current attempt")
    return value


def current_candidates(record: dict) -> dict:
    reports = input_candidates(record) if record["binding"].get("format_version") == 3 else None
    return {kind: candidate(record, kind, current_head=False, reports=reports)
            for kind in ("ready", "result", "blocked")}


def _batch_candidate(record: dict, tree: Path, directories: list[Path], items: list[dict], *, legacy_kind=None):
    value = None
    name = None
    found_paths = []
    for candidate_dir in directories:
        if candidate_dir.resolve() != candidate_dir or (tree / ".trellis-delegation").is_symlink():
            fail("redirected candidate directory")
        if candidate_dir.exists() and any(p.name not in {"ready.json", "result.json", "blocked.json"} or p.is_symlink() or not p.is_file() or p.stat().st_size > MAX_BYTES for p in candidate_dir.iterdir()):
            fail("candidate directory contains unexpected data; preserve it")
        for path in candidate_dir.glob("*.json"):
            if legacy_kind and path.stem != legacy_kind:
                continue
            found = read(path)
            found_paths.append(path)
            if value is not None and (path.stem != name or found != value):
                fail("conflicting candidates for one consumed native input batch")
            value, name = found, path.stem
    if value is None:
        return None
    if any(item.get("candidate_policy") == "batch_last" for item in items):
        directory = directories[0]
        if len(items) > 1:
            ordered = []
            for item, directory in zip(items, directories):
                position = (item.get("consumption") or {}).get("position") or {}
                if type(position.get("seq")) is not int or type(position.get("index")) is not int:
                    fail("candidate batch has no verified native input order")
                ordered.append(((position["seq"], position["index"]), directory))
            if len({entry[0] for entry in ordered}) != len(ordered):
                fail("candidate batch native input order is ambiguous")
            _, directory = max(ordered, key=lambda entry: entry[0])
        if len(found_paths) != 1 or found_paths[0].parent != directory:
            fail("new candidate batch must have one report at its native last input")
    if items and name == "result" and (record.get("independent_foreign_turns") or record.get("unresolved_foreign_inputs")):
        fail("a separate foreign turn occurred during this binding; retain for owner review instead of accepting the candidate")
    b = record["binding"]
    expected = {"version": 1, "kind": name, "attempt_id": record["attempt_id"], "binding_revision": b["binding_revision"], "base_commit": b["base_commit"], "workspace_id": record["workspace_id"], "agent_id": record["agent_id"]}
    if items:
        expected["version"] = 2
        if any(item.get("delivery") != "consumed" or item.get("foreign_input") or not item.get("turn_id")
               for item in items):
            fail("candidate input has no uncontaminated native consumption evidence")
        if name != "blocked" and any((item["stage"] == "prepare") != (name == "ready") for item in items):
            fail("candidate kind does not match the consumed input stage")
        batch = [item["id"] for item in items]
        if (not isinstance(value.get("input_ids"), list)
                or any(not isinstance(key, str) for key in value["input_ids"])
                or set(value["input_ids"]) != set(batch)
                or len(value["input_ids"]) != len(batch)):
            fail("candidate must identify exactly the consumed controlled input batch")
    if any(value.get(k) != v for k, v in expected.items()) or "acceptance" in value:
        fail("candidate identity/head/authority does not match the current attempt")
    if not isinstance(value.get("observations"), dict) or not isinstance(value.get("limitations"), list):
        fail("candidate observations/limitations are malformed")
    if name == "ready" and not isinstance(value.get("missing"), list):
        fail("ready candidate must contain a missing-requirements list")
    if name == "result":
        for key in ("changed_paths", "source_commits", "checks", "remaining"):
            if not isinstance(value.get(key), list):
                fail(f"result candidate requires a {key} list")
        for key in ("changed_paths", "source_commits"):
            if (any(not isinstance(item, str) or not item for item in value[key])
                    or len(value[key]) != len(set(value[key]))):
                fail(f"result {key} must contain unique nonempty strings")
    return value


def close_native(record: dict, path: Path, *, cancel: bool, retain: bool = False,
                 verify_only: bool = False, rpc=None):
    rpc = rpc or adapter
    if cancel:
        record.update({"cancel_requested": True, "execution_permission": "none"})
        if any(item.get("delivery") != "consumed" for item in record.get("inputs", [])):
            record["quarantined"] = True
        save(path, record)
    observed = rpc(record, "observe", agent_payload(record)).get("agent") or {}
    pending = record.get("safety_intent", {})
    if observed.get("id") != record["agent_id"]:
        fail("native writer identity is unknown")
    already_closed = observed.get("status") == "closed" and not observed.get("activeTurn")
    if not cancel and not already_closed:
        fail("reconciliation cannot stop a native writer; confirm closure or explicitly approve delegate-interrupt")
    if cancel and pending and not already_closed:
        fail("previous stop outcome remains unknown; observe native closure without replaying it")
    refresh_delivery(record, path, rpc=rpc)
    if record.get("safety_intent") and not already_closed:
        fail("previous stop outcome remains unknown; observe native closure without replaying it")
    queue = record["queue_evidence"]
    controlled = {item["id"]: item for item in record.get("inputs", [])}
    if any(item["id"] not in controlled for item in queue["items"]):
        fail("foreign queued input remains; preserve the quarantined agent and checkout claim")
    boundary = {"turn_id": (observed.get("activeTurn") or {}).get("id"),
                "queue_ids": [item["id"] for item in queue["items"]]}
    if cancel and not pending:
        record["interrupt_boundary"] = boundary
        save(path, record)
    for item in queue["items"]:
        if not cancel or record.get("safety_intent"):
            fail("normal closure requires all queued inputs to finish")
        intent = {**boundary, "operation": "withdraw", "input_id": item["id"]}
        record["safety_intent"] = intent
        save(path, record)
        result = rpc(record, "withdraw", {**agent_payload(record), "client_message_id": item["id"]})
        if record.get("safety_intent") != intent:
            fail("withdrawal intent changed; preserve the current stop record")
        record.setdefault("withdrawals", {})[item["id"]] = result
        if result.get("withdrawn") is True:
            controlled[item["id"]]["delivery"] = "withdrawn"
        elif result.get("reason") not in {"already_dispatching", "not_found"}:
            fail("withdrawal result is unknown; preserve the safety intent")
        record.pop("safety_intent")
        save(path, record)
    if cancel and queue["items"]:
        refresh_delivery(record, path, rpc=rpc)
        if record["queue_evidence"]["items"]:
            fail("queued inputs remain after withdrawal; preserve the checkout claim")
    work = rpc(record, "background", agent_payload(record))
    if not isinstance(work.get("items"), list):
        fail("background work inventory is unavailable")
    if cancel and not already_closed:
        current = rpc(record, "observe", agent_payload(record)).get("agent") or {}
        turn = (current.get("activeTurn") or {}).get("id")
        if current.get("id") != record["agent_id"] or (turn and turn != boundary["turn_id"]):
            fail("native turn changed during interruption; preserve the checkout claim")
    if work["items"]:
        if cancel:
            fail("background input ownership is unverified; stop exact items through native Paseo before closure; checkout claim retained")
        fail("background writer remains; preserve the checkout claim")
    if cancel:
        refresh_delivery(record, path, rpc=rpc)
        work = rpc(record, "background", agent_payload(record))
    observation = rpc(record, "observe", agent_payload(record))
    agent = observation.get("agent") or {}
    if cancel and (agent.get("status") != "closed" or agent.get("activeTurn")):
        fail("dispatch stopped; wait for the current turn and confirm runtime closure in Paseo before reconciliation; checkout claim retained")
    if (agent.get("id") != record["agent_id"] or agent.get("status") != "closed" or agent.get("activeTurn")
            or record["queue_evidence"]["items"] or work.get("items") != []):
        fail("native runtime, queue or background writers are not confirmed closed")
    if not closure_inputs_resolved(record, allow_retained=cancel or retain):
        fail("unknown input delivery remains; empty queue is not withdrawal evidence")
    evidence = {"observation": observation, "queue": record["queue_evidence"],
                "background": work, "inputs_resolved": True,
                "timeline_endpoint": record.get("timeline_endpoint")}
    if record["binding"].get("target_mode") == "worktree":
        evidence["workspace_setup"] = prove_workspace_setup_closed(record, rpc=rpc)
    final_queue = rpc(record, "queue", agent_payload(record))
    final = rpc(record, "observe", agent_payload(record))
    current = final.get("agent") or {}
    if (type(final_queue.get("held")) is not bool or final_queue.get("items") != []
            or current.get("id") != record["agent_id"] or current.get("status") != "closed"
            or current.get("activeTurn")):
        fail("native runtime, queue or background writers are not confirmed closed")
    evidence.update(observation=final, queue=final_queue)
    if verify_only:
        return evidence
    if record.get("safety_intent", {}) != pending:
        fail("stop intent changed during closure; preserve the current stop record")
    record.update(execution_permission="none", native_closure=evidence)
    record.pop("safety_intent", None)
    if record.get("intent") in {"interrupt_pending", "send_pending"}:
        record["intent"] = None
        record.pop("send_pending", None)
    save(path, record)
    return evidence


def closure_inputs_resolved(record: dict, *, allow_retained: bool) -> bool:
    return all(
        (item.get("delivery") == "consumed" and (allow_retained or not item.get("foreign_input")))
        or (allow_retained and item.get("delivery") == "withdrawn"
            and record.get("withdrawals", {}).get(item["id"], {}).get("withdrawn") is True)
        for item in record.get("inputs", [])
    )


def prove_workspace_setup_closed(record: dict, *, rpc=None) -> dict:
    rpc = rpc or adapter
    observed = rpc(record, "inspect", {
        "target": record["binding"]["target_locator"], "workspace_id": record["workspace_id"],
        "agent_id": record["agent_id"], "workspace_setup": True,
    })
    identity = record.get("daemon_identity")
    spaces = observed.get("workspaces", [])
    agents = observed.get("agents", [])
    labels = business_target(record)["labels"]
    if (not identity or observed.get("identity") != identity
            or len(spaces) != 1 or spaces[0].get("id") != record["workspace_id"]
            or not contract.checkout_path_matches(record, spaces[0].get("workspaceDirectory"), "native_workspace_directory")
            or len(agents) != 1 or agents[0].get("id") != record["agent_id"]
            or agents[0].get("workspaceId") != record["workspace_id"]
            or agents[0].get("status") != "closed" or agents[0].get("activeTurn")
            or any((agents[0].get("labels") or {}).get(key) != value for key, value in labels.items())):
        fail("native workspace or closed Agent identity changed; preserve the checkout claim")
    if observed.get("workspace_setup") != "completed":
        fail("native worktree setup is not confirmed complete; preserve the checkout claim")
    return {"workspace_id": record["workspace_id"], "status": "completed"}


def workspace_absence(record: dict, *, rpc=None) -> dict:
    if not record.get("workspace_id") or record.get("agent_id"):
        fail("workspace-only reconciliation requires an exact workspace and no mapped Agent")
    observed_identity, pages = None, 0
    payload = {"target": record["binding"]["target_locator"], "workspace_id": record["workspace_id"]}
    if record["binding"].get("target_mode") == "worktree":
        payload["workspace_setup"] = True
    for page in inspection_pages(record, payload, rpc=rpc):
        observed_identity = page.get("identity")
        spaces = page.get("workspaces", [])
        if (not isinstance(observed_identity, dict) or observed_identity != record.get("daemon_identity")
                or len(spaces) != 1 or not isinstance(spaces[0], dict)
                or spaces[0].get("id") != record["workspace_id"]
                or not contract.checkout_path_matches(record, spaces[0].get("workspaceDirectory"), "native_workspace_directory")):
            fail("native workspace identity changed or is unverified")
        if page["agents"] or not any(observed_identity.get(key) for key in ("server_id", "pid")):
            fail("workspace still contains an Agent; preserve the checkout claim")
        if payload.get("workspace_setup") and page.get("workspace_setup") != "completed":
            fail("native worktree setup is not confirmed complete; preserve the checkout claim")
        pages += 1
    return {"complete": True, "pages": pages, "identity": observed_identity}


def owner_takeover(root: Path, record: dict, path: Path, child_dir: Path, args, *, rpc=None):
    rpc = rpc or adapter
    contract.task_inputs(child_dir)
    if args.disposition != "integrated":
        fail("owner takeover must explicitly request integrated acceptance")
    from .task_workflow import _assert_delegated_record_closed
    _assert_delegated_record_closed(child_dir.name, record)
    source = read(file_ref(child_dir, args.owner_result_ref))
    expected = {"version": 1, "kind": "owner_result", "attempt_id": record["attempt_id"],
                "binding_revision": record["binding"]["binding_revision"], "base_commit": record["binding"]["base_commit"]}
    if any(source.get(key) != value for key, value in expected.items()) or source.get("remaining") != []:
        fail("owner result must identify the preserved binding and resolve its remaining work")
    closure = record["closure_evidence"]
    if closure.get("disposition") != "retained":
        if (record.get("owner_acceptance", {}).get("origin") == "owner_takeover"
                and closure.get("owner_result") == source and closure.get("reason") == args.reason
                and closure.get("approval_ref") == args.approval_ref
                and closure.get("writer_evidence_ref") in {None, args.writer_evidence_ref}
                and record["owner_acceptance"].get("acceptance_ref") == args.owner_result_ref):
            if closure.get("writer_evidence_revision"):
                contract.verify_writer_evidence(child_dir, closure)
            elif closure.get("writer_evidence") != file_ref(child_dir, args.writer_evidence_ref).read_text(encoding="utf8"):
                fail("historical owner writer evidence changed")
            return record
        fail("owner takeover is only for preserved source, not already accepted deliveries")
    writers = contract.writer_evidence(child_dir, args.writer_evidence_ref) if args.writer_evidence_ref else None
    native_closure = None
    if record.get("agent_id"):
        native_closure = close_native(record, path, cancel=False, retain=True, rpc=rpc, verify_only=True)
    elif closure.get("native_agent_absent") is True:
        if workspace_absence(record, rpc=rpc)["identity"] != closure["agent_scan"]["identity"]:
            fail("preserved workspace is no longer on the recorded daemon")
    else:
        fail("owner takeover requires either a closed Agent or verified workspace-only retention")
    contract.current(root, child_dir)
    package_admission(root, child_dir, record, path)
    if record.get("closure_evidence") != closure:
        fail("another controller changed the retained disposition; recheck before accepting")
    if read(file_ref(child_dir, args.owner_result_ref)) != source:
        fail("owner result changed during native observation")
    from .task_continuity import _record_lock
    claim = Path(git(Path(record["worktree_path"]), "rev-parse", "--absolute-git-dir")) / "trellis-delegation-owner.json"
    with _record_lock(claim):
        if claim.exists():
            fail("a new implementation owner holds the preserved checkout")
        if git(Path(record["worktree_path"]), "rev-parse", "HEAD") != source.get("head_commit"):
            fail("owner source result does not identify the current checkout HEAD")
        package_admission(root, child_dir, record, path)
        clean_result(record, source, path)
        contract.require_package_checks(record, source)
        binding = record["binding"]
        git(Path(binding["target_locator"]), "merge-base", "--is-ancestor",
            source["head_commit"], contract.integration_branch_ref(binding))
        integration = contract.integration_snapshot(record, source)
        review = source.get("integration_review")
        review_required = contract.integration_review_required(record, source, integration)
        if review is not None or args.execute:
            if review_required and source.get("integration") != integration:
                fail("owner integration review must identify the exact integration tip and tree")
            contract.require_integration_review(record, source, integration, review)
        if args.execute and (not args.reason or not args.approval_ref or not args.writer_evidence_ref):
            fail("owner takeover requires reason, approval and current external-writer evidence")
        if args.execute and writers is None:
            fail("owner takeover requires current external-writer evidence")
        if writers is not None:
            contract.verify_writer_evidence(child_dir, writers)
        if read(file_ref(child_dir, args.owner_result_ref)) != source:
            fail("owner result changed during acceptance")
        accepted = {**record, "retained_evidence": closure,
                    "owner_acceptance": {"version": 1, "origin": "owner_takeover", "head_commit": source["head_commit"],
                        "source_commits": source["source_commits"], "result_revision": digest(source),
                        "acceptance_ref": args.owner_result_ref, "integration": integration,
                        **({"integration_review": review} if review is not None else {}), **expected},
                    "closure_evidence": {**closure, "disposition": "integrated",
                        "owner_result": source, "reason": args.reason, "approval_ref": args.approval_ref,
                        "head_commit": source["head_commit"], "source_state": "present",
                        "git_status": git(Path(record["worktree_path"]), "status", "--porcelain", "--untracked-files=all"),
                        **(writers or {})}}
        if native_closure is not None:
            accepted["native_closure"] = native_closure
            accepted["closure_evidence"]["native_closure"] = native_closure
        contract.check_json_size(path, accepted)
        if not args.execute:
            return {"status": "review_required" if review_required and review is None else "ready",
                    "owner_result": source, "integration": integration}
        record.update(accepted)
        save(path, record)
    return record
