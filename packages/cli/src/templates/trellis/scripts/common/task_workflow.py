"""Trellis task phase state, stored in task.json.meta.task_workflow."""

from __future__ import annotations

import argparse
import contextlib
import copy
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path, PureWindowsPath

from .config import markdown_format_gate_enabled
from .git import run_git
from .io import read_json_checked, write_json
from .markdown_format import inspect_markdown, mask_fenced_blocks
from .paths import FILE_TASK_JSON, get_repo_root
from .task_utils import is_within_tasks_dir, resolve_task_dir, run_task_hooks


PHASE_IDS = (
    "goal_exploration_and_requirements",
    "decision_space_construction_and_merging",
    "solution_design_and_convergence",
    "task_implementation",
    "delivery_review_and_closeout",
)
PHASE_ID_SET = set(PHASE_IDS)
ROUTE_REVISION = re.compile(r"^[1-9][0-9]*$")
EMPTY_ARTIFACT_REVISION = hashlib.sha256(b"[]").hexdigest()


class TaskWorkflowError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _required_text(value: str | None, field: str) -> str:
    if not value or not value.strip() or "\0" in value:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", f"{field} is required")
    return value.strip()


def _refs(values: list[str] | None, field: str, required: bool = False) -> list[str]:
    result = [_required_text(value, field) for value in values or []]
    if required and not result:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", f"at least one {field} is required")
    if len(set(result)) != len(result):
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", f"{field} contains duplicates")
    return result


def _task_dir(value: str) -> Path:
    repo_root = get_repo_root()
    task_dir = resolve_task_dir(value, repo_root)
    if task_dir is None or not is_within_tasks_dir(task_dir, repo_root):
        raise TaskWorkflowError("TASK_PHASE_TASK_NOT_FOUND", f"active task directory not found: {value}")
    return task_dir


def _load(task_dir: Path, *, initialize_meta: bool = False) -> tuple[dict, dict]:
    task_file = task_dir / FILE_TASK_JSON
    data, reason = read_json_checked(task_file)
    if data is None:
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"cannot read {task_file}: {reason}")
    # Explicit initialization may adopt legacy records; malformed metadata still fails.
    if initialize_meta and "meta" not in data:
        data["meta"] = {}
    meta = data.get("meta")
    if not isinstance(meta, dict):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task.meta must be an object")
    return data, meta


def _state(meta: dict) -> dict:
    state = meta.get("task_workflow")
    if not isinstance(state, dict) or type(state.get("schema_version")) is not int or state["schema_version"] != 1:
        raise TaskWorkflowError("TASK_PHASE_NOT_INITIALIZED", "task phase workflow is not initialized")
    if "coverage_contract_version" in state and (
        type(state["coverage_contract_version"]) is not int or state["coverage_contract_version"] != 1
    ):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "unsupported coverage contract version")
    if "complexity_reduction" in state and not _evidence_binding_shape(state["complexity_reduction"]):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "invalid complexity reduction evidence")
    if not isinstance(state.get("phases"), dict) or not isinstance(state.get("phase_ids"), list):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task phase workflow has an invalid shape")
    try:
        _validate_route(",".join(state["phase_ids"]))
        _validate_classification(
            state.get("task_kind"),
            state.get("complexity"),
            state.get("project_context"),
            state["phase_ids"],
        )
    except (TypeError, TaskWorkflowError) as error:
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task phase classification or route is invalid") from error
    if any(not isinstance(state.get(key), str) or not ROUTE_REVISION.fullmatch(state[key])
           for key in ("task_route_revision", "input_revision")):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task phase revision is invalid")
    declared = state.get("route_dependencies")
    if "route_dependencies" in state and (
        not isinstance(declared, list)
        or any(not isinstance(value, str) or not value.strip() for value in declared)
        or len(set(declared)) != len(declared)
    ):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "route dependency declaration has an invalid shape")
    admission = state.get("route_dependency_admission")
    if admission is not None and (
        not isinstance(admission, dict)
        or not isinstance(admission.get("task_route_revision"), str)
        or not ROUTE_REVISION.fullmatch(admission["task_route_revision"])
        or not isinstance(admission.get("admission_state"), str)
        or admission.get("admission_state") not in {"ready", "missing", "stale", "incompatible", "blocked"}
        or not isinstance(admission.get("dependencies"), list)
        or not admission["dependencies"]
        or any(not isinstance(value, str) or not value.strip() for value in admission["dependencies"])
        or len(set(admission["dependencies"])) != len(admission["dependencies"])
        or declared is not None and set(declared) != set(admission["dependencies"])
        or not isinstance(admission.get("evidence_refs"), list)
        or any(not isinstance(value, str) or not value.strip() for value in admission["evidence_refs"])
        or len(set(admission["evidence_refs"])) != len(admission["evidence_refs"])
        or ("artifact_refs" in admission or "artifact_revision" in admission) and (
            not isinstance(admission.get("artifact_refs"), list)
            or not admission["artifact_refs"]
            or any(not isinstance(value, str) or value not in admission["evidence_refs"] for value in admission["artifact_refs"])
            or len(set(admission["artifact_refs"])) != len(admission["artifact_refs"])
            or not isinstance(admission.get("artifact_revision"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", admission["artifact_revision"])
        )
    ):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "route dependency admission has an invalid shape")
    if state.get("current_phase_id") is not None and state["current_phase_id"] not in state["phase_ids"]:
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "current phase is not in the task route")
    skip_records = state.get("skip_records")
    if not isinstance(skip_records, dict):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task phase skip records have an invalid shape")
    for phase_id, skip in skip_records.items():
        if (
            phase_id not in PHASE_ID_SET
            or not isinstance(skip, dict)
            or not isinstance(skip.get("reason"), str)
            or not skip["reason"].strip()
            or not isinstance(skip.get("evidence_refs"), list)
            or not skip["evidence_refs"]
            or any(not isinstance(value, str) or not value.strip() for value in skip["evidence_refs"])
            or skip.get("task_route_revision") != state["task_route_revision"]
            or not isinstance(skip.get("input_revision"), str)
            or not ROUTE_REVISION.fullmatch(skip["input_revision"])
            or not isinstance(skip.get("artifact_revision"), str)
            or not re.fullmatch(r"[a-f0-9]{64}", skip["artifact_revision"])
            or ("basis" in skip and not _evidence_binding_shape(skip["basis"]))
            or ("bound_evidence" in skip and (
                phase_id != PHASE_IDS[2] or not _evidence_binding_shape(skip["bound_evidence"])
                or not set(skip["bound_evidence"]["refs"]).issubset(skip["evidence_refs"])
            ))
            or (("contract_ref" in skip or "contract_revision" in skip) and (
                phase_id != PHASE_IDS[2] or skip.get("contract_ref") not in skip["evidence_refs"]
                or not isinstance(skip.get("contract_revision"), str)
                or not re.fullmatch(r"[a-f0-9]{64}", skip["contract_revision"])
            ))
            or (
                phase_id in state["phases"]
                and skip["artifact_revision"] != state["phases"][phase_id].get("artifact_revision")
            )
        ):
            raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"task phase skip record is invalid: {phase_id}")
    for phase_id in state["phase_ids"]:
        record = state["phases"].get(phase_id)
        if (not isinstance(record, dict) or not isinstance(record.get("status"), str)
                or record["status"] not in {"not_started", "active", "waiting_user", "blocked", "accepted", "skipped"}):
            raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"task phase record is invalid: {phase_id}")
        if (not isinstance(record.get("input_revision"), str)
                or not ROUTE_REVISION.fullmatch(record["input_revision"])
                or not isinstance(record.get("result_revision"), str)
                or not re.fullmatch(r"0|[1-9][0-9]*", record["result_revision"])
                or not isinstance(record.get("artifact_revision"), str)
                or not re.fullmatch(r"[a-fA-F0-9]{64}", record["artifact_revision"])
                or any(not isinstance(record.get(key), list) or
                       any(not isinstance(ref, str) for ref in record[key])
                       for key in ("artifact_refs", "evidence_refs"))
                or any(key not in record or (record[key] is not None and not isinstance(record[key], str))
                       for key in ("result_ref", "outcome_kind", "reason"))):
            raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"invalid task phase fields: {phase_id}")
        acceptance = record.get("acceptance")
        if acceptance is not None or record["status"] == "accepted":
            if (
                not isinstance(acceptance, dict)
                or acceptance.get("artifact_revision") != record.get("artifact_revision")
                or any(not isinstance(acceptance.get(key), str) or not ROUTE_REVISION.fullmatch(acceptance[key])
                       for key in ("input_revision", "result_revision", "task_route_revision"))
                or acceptance["result_revision"] != record["result_revision"]
                or not isinstance(acceptance.get("evidence_refs"), list)
                or not acceptance["evidence_refs"]
                or any(not isinstance(ref, str) or not ref.strip() for ref in acceptance["evidence_refs"])
            ):
                raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"accepted {phase_id} must retain confirmation for its current artifact revision")
    return state


def _declared_dependencies(state: dict) -> list[str]:
    if "route_dependencies" in state:
        return state["route_dependencies"]
    return (state.get("route_dependency_admission") or {}).get("dependencies", [])


def _reset_route_admission(state: dict) -> None:
    state["route_dependencies"] = list(_declared_dependencies(state))
    state["route_dependency_admission"] = None


def require_current_route_admission(task_dir: Path, state: dict) -> None:
    admission = state.get("route_dependency_admission")
    declared = _declared_dependencies(state)
    if not declared and admission is None:
        return
    if (admission is None or admission["admission_state"] != "ready"
            or admission["task_route_revision"] != state["task_route_revision"]
            or set(admission["dependencies"]) != set(declared) or not admission["evidence_refs"]):
        raise TaskWorkflowError("TASK_PHASE_ADMISSION_REQUIRED", "current ready dependency admission is required")
    try:
        refs = _local_admission_refs(admission["evidence_refs"])
        if set(refs) != set(admission.get("artifact_refs", [])):
            raise TaskWorkflowError("TASK_PHASE_ARTIFACT_INVALID", "local dependency evidence has no matching binding")
        if refs and _artifact_digest(task_dir, refs) != admission.get("artifact_revision"):
            raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "local dependency evidence changed")
    except TaskWorkflowError as error:
        raise TaskWorkflowError("TASK_PHASE_ADMISSION_REQUIRED", f"dependency evidence changed; rerun the affected native checks and record admission again: {error}") from error


def implementation_start_ready(data: dict, task_dir: Path) -> bool:
    meta = data.get("meta")
    if not isinstance(meta, dict):
        return False
    state = meta.get("task_workflow")
    if not isinstance(state, dict) or state.get("current_phase_id") != PHASE_IDS[3]:
        return False
    state = _state(meta)
    phase_ids = state.get("phase_ids")
    if not isinstance(phase_ids, list) or PHASE_IDS[3] not in phase_ids:
        return False
    phases = state.get("phases")
    implementation = phases.get(PHASE_IDS[3]) if isinstance(phases, dict) else None
    if not isinstance(implementation, dict) or implementation.get("status") != "active":
        return False
    if state.get("task_kind") not in {"implementation", "combined"}:
        return False
    if not _has_current_implementation_authorization(task_dir, state):
        return False
    require_current_route_admission(task_dir, state)
    return True


def _has_current_implementation_authorization(task_dir: Path, state: dict) -> bool:
    authorization = state.get("implementation_authorization")
    contract_ref = authorization.get("contract_ref") if isinstance(authorization, dict) else None
    approval_ref = authorization.get("approval_ref") if isinstance(authorization, dict) else None
    if (
        not isinstance(authorization, dict)
        or authorization.get("task_route_revision") != state.get("task_route_revision")
        or not isinstance(contract_ref, str)
        or not contract_ref.strip()
        or not isinstance(approval_ref, str)
        or not approval_ref.strip()
    ):
        return False
    _require_current_requirements_confirmation(task_dir, state)
    _require_current_accepted_artifacts(task_dir, state)
    _require_current_omissions(task_dir, state)
    return _matches_contract(state, contract_ref)


def _matches_contract(state: dict, contract_ref: str) -> bool:
    design = state["phases"].get(PHASE_IDS[2])
    if isinstance(design, dict) and design["status"] == "accepted":
        return design.get("outcome_kind") == "implementation_contract" and design.get("result_ref") == contract_ref
    if design is None or design.get("status") == "skipped":
        record = state["skip_records"].get(PHASE_IDS[2], {})
        return record.get("contract_ref", contract_ref) == contract_ref and contract_ref in record.get("evidence_refs", [])
    return False


def _save(task_file: Path, data: dict) -> None:
    from .task_continuity import assert_task_mutation_allowed

    assert_task_mutation_allowed(get_repo_root(), task_file.parent, data)
    if not write_json(task_file, data):
        raise TaskWorkflowError("TASK_PHASE_WRITE_FAILED", f"could not update {task_file}")


@contextlib.contextmanager
def _task_lock(task_dir: Path):
    from .task_move import layout_lock

    with layout_lock(get_repo_root()):
        yield


def _expected_route(state: dict, value: str | None) -> None:
    expected = _required_text(value, "--expected-route-revision")
    if expected != state.get("task_route_revision"):
        raise TaskWorkflowError(
            "TASK_PHASE_STALE_ROUTE",
            f"expected route revision {expected}, current revision is {state.get('task_route_revision')}",
        )


def _phase(state: dict, phase_id: str | None = None) -> tuple[str, dict]:
    current = phase_id or state.get("current_phase_id")
    if current not in PHASE_ID_SET or current not in state["phase_ids"]:
        raise TaskWorkflowError("TASK_PHASE_INVALID_PHASE", f"phase is not in the current route: {current}")
    record = state["phases"].get(current)
    if not isinstance(record, dict):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"missing state for phase {current}")
    if phase_id is not None and current != state.get("current_phase_id"):
        raise TaskWorkflowError("TASK_PHASE_NOT_CURRENT", f"current phase is {state.get('current_phase_id')}")
    return current, record


def _is_withdrawal_route(state: dict) -> bool:
    requirements = state["phases"].get(PHASE_IDS[0], {})
    withdrawal = state.get("return_record")
    skip_records = state.get("skip_records")
    skipped_requirements = skip_records.get(PHASE_IDS[0]) if isinstance(skip_records, dict) else None
    return (
        state["phase_ids"] == [PHASE_IDS[0], PHASE_IDS[4]]
        and state.get("current_phase_id") in {PHASE_IDS[4], None}
        and isinstance(requirements, dict)
        and (
            requirements.get("status") == "accepted"
            or (
                requirements.get("status") == "skipped"
                and isinstance(skipped_requirements, dict)
                and skipped_requirements.get("task_route_revision") == state.get("task_route_revision")
            )
        )
        and isinstance(withdrawal, dict)
        and isinstance(withdrawal.get("from"), str)
        and withdrawal["from"] in PHASE_ID_SET
        and withdrawal.get("to") == PHASE_IDS[4]
        and withdrawal.get("return_kind") == "withdrawal"
        and withdrawal.get("task_route_revision") == state.get("task_route_revision")
        and isinstance(withdrawal.get("evidence_refs"), list)
        and bool(withdrawal["evidence_refs"])
    )


def _require_current_requirements_confirmation(task_dir: Path, state: dict) -> None:
    if PHASE_IDS[0] not in state["phase_ids"] or _is_withdrawal_route(state):
        return
    requirements = state["phases"].get(PHASE_IDS[0], {})
    acceptance = requirements.get("acceptance") if isinstance(requirements, dict) else None
    if (
        not isinstance(acceptance, dict)
        or requirements.get("status") != "accepted"
        or acceptance.get("artifact_revision") != requirements.get("artifact_revision")
        or not isinstance(acceptance.get("evidence_refs"), list)
        or not acceptance["evidence_refs"]
    ):
        raise TaskWorkflowError("TASK_PHASE_USER_CONFIRMATION_REQUIRED", "Goal Exploration and Requirements Confirmation Phase must be accepted with explicit user confirmation before continuing")
    current_revision = _artifact_digest(task_dir, requirements.get("artifact_refs", []))
    if current_revision != requirements["artifact_revision"]:
        raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "Goal Exploration and Requirements Confirmation Phase artifacts changed after user confirmation; return to Goal Exploration and Requirements Confirmation Phase and obtain confirmation for the current revision")


def _next_phase(state: dict, phase_id: str) -> str | None:
    index = state["phase_ids"].index(phase_id)
    return state["phase_ids"][index + 1] if index + 1 < len(state["phase_ids"]) else None


def _advance(state: dict, phase_id: str) -> None:
    following = _next_phase(state, phase_id)
    state["current_phase_id"] = following
    if following is not None:
        state["phases"][following]["status"] = "active"
        state["phases"][following]["input_revision"] = state["input_revision"]


def _invalidate_from(state: dict, first_phase: str, keep_first: bool = False) -> None:
    _reset_route_admission(state)
    first_index = PHASE_IDS.index(first_phase)
    for phase_id in state["phase_ids"]:
        if PHASE_IDS.index(phase_id) < first_index:
            continue
        state["skip_records"].pop(phase_id, None)
        record = state["phases"][phase_id]
        if keep_first and phase_id == first_phase:
            record["status"] = "active"
            record.update({
                "result_ref": None,
                "outcome_kind": None,
                "evidence_refs": [],
                "acceptance": None,
            })
        else:
            record.update({
                "status": "not_started",
                "result_ref": None,
                "outcome_kind": None,
                "reason": None,
                "evidence_refs": [],
                "acceptance": None,
            })
    state["current_phase_id"] = first_phase
    state["implementation_authorization"] = None
    state["closeout_disposition"] = None


def _artifact_bytes(task_dir: Path, ref: str) -> bytes:
    candidate = Path(ref)
    if candidate.is_absolute() or ".." in candidate.parts:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", f"artifact path must stay inside the task: {ref}")
    full_path = task_dir / candidate
    try:
        resolved = full_path.resolve(strict=True)
        resolved.relative_to(task_dir.resolve())
        if full_path.is_symlink() or not resolved.is_file():
            raise OSError("not a regular file")
        return resolved.read_bytes()
    except (OSError, ValueError) as error:
        raise TaskWorkflowError("TASK_PHASE_ARTIFACT_INVALID", f"cannot read task artifact {ref}: {error}") from error


def _artifact_digest(task_dir: Path, refs: list[str], *, format_errors: list[str] | None = None) -> str:
    if not refs:
        return EMPTY_ARTIFACT_REVISION
    digest = hashlib.sha256()
    for value in sorted(refs):
        content = _artifact_bytes(task_dir, value)
        if format_errors is not None and Path(value).suffix.lower() in {".md", ".markdown"}:
            try:
                text = content.decode("utf-8")
            except UnicodeError as error:
                format_errors.append(f"{value}: cannot decode Markdown as UTF-8: {error}")
            else:
                format_errors.extend(issue.diagnostic(value, text) for issue in inspect_markdown(text))
        digest.update(value.encode("utf-8"))
        digest.update(b"\0")
        digest.update(content)
        digest.update(b"\0")
    return digest.hexdigest()


def _local_admission_refs(refs: list[str]) -> list[str]:
    local: list[str] = []
    for ref in refs:
        if Path(ref).is_absolute() or PureWindowsPath(ref).drive or ref.lower().startswith("file:"):
            raise TaskWorkflowError("TASK_PHASE_ARTIFACT_INVALID", f"use a task-relative local dependency file: {ref}")
        if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", ref):
            continue
        local.append(ref)
    return local


def _check_candidate(task_dir: Path, refs: list[str], *expected_revisions: str | None) -> str:
    try:
        enabled = markdown_format_gate_enabled(get_repo_root(task_dir))
    except (OSError, ValueError) as error:
        raise TaskWorkflowError("TASK_PHASE_MARKDOWN_CONFIG", str(error)) from error
    errors: list[str] = []
    revision = _artifact_digest(task_dir, refs, format_errors=errors if enabled else None)
    if any(expected is not None and expected != revision for expected in expected_revisions):
        raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "artifact revision changed; rebind the current phase candidate with phase artifact")
    if errors:
        raise TaskWorkflowError("TASK_PHASE_MARKDOWN_FORMAT", "\n".join(errors))
    return revision


def _require_current_accepted_artifacts(task_dir: Path, state: dict) -> None:
    for phase_id in state["phase_ids"]:
        if phase_id == PHASE_IDS[0] and _is_withdrawal_route(state):
            continue
        record = state["phases"][phase_id]
        if record.get("status") != "accepted":
            continue
        refs = record.get("artifact_refs")
        if not isinstance(refs, list) or any(not isinstance(ref, str) for ref in refs):
            raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"accepted artifact references are invalid: {phase_id}")
        if _artifact_digest(task_dir, refs) != record.get("artifact_revision"):
            raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", f"accepted artifacts changed for {phase_id}; return to the affected phase and review the current candidate again")
    authorization = state.get("implementation_authorization")
    if authorization is not None:
        if not isinstance(authorization, dict) or not isinstance(authorization.get("contract_ref"), str):
            raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "implementation authorization has no contract reference")
        if _artifact_digest(task_dir, [authorization["contract_ref"]]) != authorization.get("contract_revision"):
            raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "implementation contract changed after authorization; review and authorize its current content before continuing")


def _validate_route(value: str | None) -> list[str]:
    raw = _required_text(value, "--phase-ids")
    phases = raw.split(",")
    if not phases or any(phase not in PHASE_ID_SET for phase in phases):
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "--phase-ids must contain declared phase identifiers")
    if len(set(phases)) != len(phases) or phases != [phase for phase in PHASE_IDS if phase in phases]:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "--phase-ids must be unique and follow the defined phase order")
    if phases[0] != PHASE_IDS[0]:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "Goal Exploration and Requirements Confirmation Phase must remain first")
    if phases[-1] != PHASE_IDS[-1]:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "--phase-ids must include Delivery Review and On-Site Closeout Phase")
    return phases


def _validate_classification(task_kind: str | None, complexity: str | None, project_context: str | None, phases: list[str]) -> None:
    if task_kind not in {"analysis", "implementation", "combined"}:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--task-kind must be analysis, implementation, or combined")
    if complexity not in {"simple", "standard", "complex"}:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--complexity must be simple, standard, or complex")
    if project_context not in {"new", "existing"}:
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--project-context must be new or existing")
    if task_kind == "analysis" and PHASE_IDS[3] in phases:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "analysis tasks cannot include the Task Implementation and Test Verification Phase")
    if task_kind in {"implementation", "combined"} and PHASE_IDS[3] not in phases:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "implementation and combined tasks must include the Task Implementation and Test Verification Phase")


def _increment(value: str, allow_zero: bool = False) -> str:
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)" if allow_zero else ROUTE_REVISION.pattern, value):
        raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", f"invalid revision value: {value}")
    return str(int(value) + 1)


def _phase_record(input_revision: str, status: str = "not_started") -> dict:
    return {
        "status": status,
        "input_revision": input_revision,
        "artifact_revision": EMPTY_ARTIFACT_REVISION,
        "artifact_refs": [],
        "result_revision": "0",
        "result_ref": None,
        "outcome_kind": None,
        "reason": None,
        "evidence_refs": [],
        "acceptance": None,
    }


def _init(args: argparse.Namespace, task_dir: Path, data: dict, meta: dict) -> int:
    if data.get("status") in {"completed", "cancelled"}:
        raise TaskWorkflowError("TASK_PHASE_TASK_TERMINAL", f"task is already {data['status']}")
    if "task_workflow" in meta:
        raise TaskWorkflowError("TASK_PHASE_ALREADY_INITIALIZED", "task phase workflow already exists")
    phases = _validate_route(args.phase_ids)
    omitted = [phase for phase in PHASE_IDS if phase not in phases]
    route_reason = args.route_reason
    route_evidence = _refs(args.route_evidence_ref, "--route-evidence-ref")
    if omitted:
        route_reason = _required_text(route_reason, "--route-reason")
        if not route_evidence:
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "an abbreviated route needs at least one --route-evidence-ref")
    elif route_reason or route_evidence:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "route rationale is only used when a phase is omitted")
    _validate_classification(args.task_kind, args.complexity, args.project_context, phases)
    if args.require_design_review and (args.complexity != "complex" or PHASE_IDS[2] not in phases):
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "a detached design review requires a complex route with a design phase")
    input_revision = "1"
    meta["task_workflow"] = {
        "schema_version": 1,
        "coverage_contract_version": 1,
        "task_route_revision": "1",
        "task_kind": args.task_kind,
        "complexity": args.complexity,
        "project_context": args.project_context,
        "phase_ids": phases,
        "current_phase_id": phases[0],
        "input_revision": input_revision,
        "phases": {phase: _phase_record(input_revision, "active" if phase == phases[0] else "not_started") for phase in phases},
        "route_dependencies": [],
        "route_dependency_admission": None,
        "implementation_authorization": None,
        "closeout_disposition": None,
        "skip_records": {
            phase: {
                "reason": route_reason,
                "evidence_refs": route_evidence,
                "task_route_revision": "1",
                "input_revision": input_revision,
                "artifact_revision": _phase_record(input_revision)["artifact_revision"],
            }
            for phase in omitted
        },
        "return_record": None,
        **({"require_design_review": True} if args.require_design_review else {}),
    }
    _save(task_dir / FILE_TASK_JSON, data)
    print(json.dumps(meta["task_workflow"], ensure_ascii=False))
    return 0


def _show(state: dict) -> int:
    print(json.dumps(state, ensure_ascii=False))
    return 0


def _read_phase_text(task_dir: Path, ref: str) -> str:
    try:
        return _artifact_bytes(task_dir, ref).decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    except UnicodeError as error:
        raise TaskWorkflowError("TASK_PHASE_ARTIFACT_INVALID", f"cannot read {ref}: {error}") from error


def _table(text: str, heading: str, headers: list[str]) -> list[list[str]]:
    text = mask_fenced_blocks(text)
    headings = re.split(r"(?m)^#{1,2}[ \t]+", text)
    sections = [section.splitlines()[1:] for section in headings[1:] if section.splitlines()[0].strip() == heading]
    rows = [[cell.strip() for cell in line.strip()[1:-1].split("|")]
            for section in sections for line in section if line.strip().startswith("|") and line.strip().endswith("|")]
    if (len(sections) == 1 and len(rows) >= 3 and rows[0] == headers
            and len(rows[1]) == len(headers)
            and all(re.fullmatch(r":?-{3,}:?", cell) for cell in rows[1])
            and all(len(row) == len(headers) and all(row) for row in rows[2:])):
        return rows[2:]
    raise TaskWorkflowError("TASK_PHASE_COVERAGE_REQUIRED", f"## {heading} requires nonempty rows: " + " | ".join(headers))


_PROGRESSION_HEADING = "推进边界"
_STEP_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def _progression_steps(task_dir: Path, contract_ref: str) -> dict[str, dict]:
    text = mask_fenced_blocks(_read_phase_text(task_dir, contract_ref))
    if not re.search(r"(?m)^##[ \t]+推进边界[ \t]*$", text):
        return {}
    steps = {}
    for step, status, target, proof in _table(
        text, _PROGRESSION_HEADING, ["步骤", "业务边界", "目标与原生前提", "终点证据"]
    ):
        path = Path(proof)
        if (not _STEP_ID.fullmatch(step) or step in steps or status not in {"范围内", "保留"}
                or proof != "-" and (path.is_absolute() or path.as_posix() != proof
                                      or proof == "." or ".." in path.parts or "\\" in proof or "\0" in proof)):
            raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", f"invalid progression step or proof path: {step}")
        steps[step] = {"reserved": status == "保留", "target": target, "proof_ref": None if proof == "-" else proof}
    if not any(step["proof_ref"] for step in steps.values()):
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "the progression boundary requires a final proof reference")
    return steps


def _implementation_contract_ref(state: dict) -> str | None:
    design = state["phases"].get(PHASE_IDS[2], {})
    ref = (design.get("result_ref") if design.get("status") == "accepted"
           else state["skip_records"].get(PHASE_IDS[2], {}).get("contract_ref"))
    if isinstance(ref, str) and _matches_contract(state, ref):
        return ref
    return None


def assess_step(root: Path, task_dir: Path, data: dict, state: dict, step: str | None) -> dict:
    if not isinstance(step, str) or not _STEP_ID.fullmatch(step):
        raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--step requires a valid progression step ID")
    ref = _implementation_contract_ref(state)
    authorization = state.get("implementation_authorization")
    result = {"task": task_dir.relative_to(root).as_posix(), "step": step,
              "route_revision": state["task_route_revision"], "contract_ref": ref,
              "contract_revision": None, "status": "not_authorized"}
    if data.get("status") not in {"planning", "in_progress"}:
        return result
    try:
        _require_current_accepted_artifacts(task_dir, state)
        _require_current_omissions(task_dir, state)
    except TaskWorkflowError as error:
        result.update(status="stale", reason=error.code)
        return result
    if not ref:
        if authorization:
            result.update(status="stale", reason="TASK_PHASE_CONTRACT_NOT_ACCEPTED")
        return result
    result["contract_revision"] = _artifact_digest(task_dir, [ref])
    boundary = _progression_steps(task_dir, ref).get(step)
    if boundary is None:
        result["status"] = "unlisted"
    else:
        result.update(target=boundary["target"], proof_ref=boundary["proof_ref"])
        if boundary["reserved"]:
            result["status"] = "reserved"
        elif authorization:
            result["status"] = "covered" if _has_current_implementation_authorization(task_dir, state) else "stale"
    return result


def _require_progression_proof(task_dir: Path, state: dict) -> None:
    ref = _implementation_contract_ref(state)
    if ref is None:
        return
    bound = set(state["phases"][PHASE_IDS[4]]["artifact_refs"])
    for step, boundary in _progression_steps(task_dir, ref).items():
        proof = boundary["proof_ref"]
        if proof is None:
            continue
        if boundary["reserved"]:
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"final step remains reserved: {step}")
        if proof not in bound or not _artifact_bytes(task_dir, proof).strip():
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"bind a nonempty final proof for {step}: {proof}")


def _require_acceptance_coverage(task_dir: Path, contract_ref: str) -> list[list[str]]:
    return _table(_read_phase_text(task_dir, contract_ref), "验收覆盖",
                  ["接受条件", "工作包", "Owner", "验证入口", "交付证据", "停止条件"])


_ACCEPTANCE_ID = re.compile(r"^\**([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*[0-9])(?:\**(?=[：:\s]|$)|(?=[：:]))")
_CHECKLIST_ITEM = re.compile(r"^\s*[-*+]\s+\[[ xX]\]\s+(.+)$")
_OPTIONAL_PHASES = PHASE_IDS[1:3]


def _evidence_binding_shape(value: object) -> bool:
    return (isinstance(value, dict) and isinstance(value.get("refs"), list)
            and bool(value["refs"]) and all(isinstance(ref, str) and ref for ref in value["refs"])
            and all(isinstance(value.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", value[key])
                    for key in ("digest", "requirements")))


def _coverage_enabled(state: dict) -> bool:
    return state.get("coverage_contract_version") == 1 and state["complexity"] == "complex"


def _requirements_ids(task_dir: Path, ref: str) -> set[str]:
    text = mask_fenced_blocks(_read_phase_text(task_dir, ref))
    match = re.search(r"(?m)^##\s+(?:Acceptance Criteria|验收条件|验收标准)\s*$", text)
    lines = re.split(r"(?m)^##\s+", text[match.end():], maxsplit=1)[0].splitlines() if match else []
    items = [item[1] for ln in lines if (item := _CHECKLIST_ITEM.match(ln))]
    ids = [found[1] for item in items if (found := _ACCEPTANCE_ID.match(item))]
    if not ids or len(ids) != len(items) or len(set(ids)) != len(ids):
        raise TaskWorkflowError("TASK_PHASE_COVERAGE_IDS_REQUIRED", "number every acceptance criterion once (for example A1, A2) in the confirmed requirements")
    return set(ids)


def _check_coverage(task_dir: Path, state: dict, phase: str, outcome: str, ref: str) -> None:
    if phase == PHASE_IDS[2] and outcome == "implementation_contract":
        _progression_steps(task_dir, ref)
        rows = _require_acceptance_coverage(task_dir, ref)
    elif not _coverage_enabled(state):
        return
    elif phase == PHASE_IDS[1]:
        rows = _table(_read_phase_text(task_dir, ref), "决策覆盖", ["接受条件", "处置", "证据"])
    else:
        rows = _table(_read_phase_text(task_dir, ref), "验收覆盖", ["接受条件", "结论", "证据"])
    if not _coverage_enabled(state):
        return
    requirement_ref = _required_text(state["phases"][PHASE_IDS[0]].get("result_ref"), "accepted requirements result")
    expected = _requirements_ids(task_dir, requirement_ref)
    actual = [found[1] if (found := _ACCEPTANCE_ID.match(row[0])) else "" for row in rows]
    if len(actual) != len(set(actual)) or set(actual) != expected:
        raise TaskWorkflowError("TASK_PHASE_COVERAGE_MISMATCH", f"coverage IDs: missing {sorted(expected - set(actual))}; unknown {sorted(set(actual) - expected)}; IDs must be unique")
    if phase == PHASE_IDS[1] or outcome != "implementation_contract":
        refs = {row[2] for row in rows}
        _artifact_digest(task_dir, sorted(refs))
        bound = {value for key, record in state["phases"].items() if key == phase or record["status"] == "accepted"
                 for value in record["artifact_refs"]}
        if not refs <= bound:
            raise TaskWorkflowError("TASK_PHASE_COVERAGE_EVIDENCE_REQUIRED", f"bind coverage evidence with phase artifact first: {sorted(refs - bound)}")


def _needs_analysis_closeout_coverage(state: dict) -> bool:
    return (state["task_kind"] == "analysis" and not _is_withdrawal_route(state)
            and all(phase in state["skip_records"] for phase in _OPTIONAL_PHASES))


DESIGN_REVIEW_REF = "design-review.json"


def require_design_review(task_dir: Path, state: dict, candidate: dict) -> None:
    if not state.get("require_design_review"):
        return
    if any(DESIGN_REVIEW_REF in phase["artifact_refs"] for phase in state["phases"].values()):
        raise TaskWorkflowError("TASK_PHASE_DESIGN_REVIEW_REQUIRED", "design-review.json is detached; do not include it in phase artifact refs")
    path = task_dir / DESIGN_REVIEW_REF
    review, _ = read_json_checked(path) if not path.is_symlink() else (None, None)
    if (not isinstance(review, dict) or review.get("candidate") != candidate
            or not isinstance(review.get("blockers"), list) or review["blockers"]
            or not isinstance(review.get("finding"), str) or not review["finding"].strip()):
        raise TaskWorkflowError("TASK_PHASE_DESIGN_REVIEW_REQUIRED", "complete the detached review against the current preflight candidate before asking or accepting")


def _omission_basis(task_dir: Path, phase: str, refs: list[str], requirement: dict) -> dict:
    paths = [ref for ref in refs if Path(ref).suffix.lower() == ".md"]
    if not paths:
        raise TaskWorkflowError("TASK_PHASE_OMISSION_EVIDENCE_REQUIRED", f"{phase} needs task-local Markdown evidence")
    heading = "降级依据" if phase == "complexity_reduction" else "省略依据"
    headers = ["适用对象", "不再适用的理由" if phase == "complexity_reduction" else "省略理由", "依据", "重入条件"]
    supporting = set(paths)
    found = False
    for ref in paths:
        text = _read_phase_text(task_dir, ref)
        if not re.search(rf"(?m)^##[ \t]+{heading}[ \t]*$", text):
            continue
        for row in _table(text, heading, headers):
            if row[0] == phase:
                found = True
                supporting.add(row[2])
    if not found:
        raise TaskWorkflowError("TASK_PHASE_OMISSION_EVIDENCE_REQUIRED", f"## {heading} needs a row for {phase}")
    return {"refs": sorted(supporting), "digest": _artifact_digest(task_dir, sorted(supporting)),
            "requirements": requirement["artifact_revision"]}


def _check_requirements_candidate(task_dir: Path, state: dict, ref: str) -> None:
    if _coverage_enabled(state):
        _requirements_ids(task_dir, ref)
        _bind_omissions(task_dir, state)
    skipped = state["skip_records"].get(PHASE_IDS[2])
    if skipped and PHASE_IDS[3] in state["phase_ids"] and "bound_evidence" not in skipped:
        _bind_design_omission(task_dir, state, skipped)


def _bind_design_omission(task_dir: Path, state: dict, skipped: dict) -> None:
    refs = [ref for ref in skipped["evidence_refs"] if (task_dir / ref).is_file()]
    if refs:
        skipped["bound_evidence"] = {
            "refs": refs, "digest": _artifact_digest(task_dir, refs),
            "requirements": state["phases"][PHASE_IDS[0]]["artifact_revision"],
        }


def _bind_omissions(task_dir: Path, state: dict) -> None:
    if not _coverage_enabled(state):
        return
    requirement = state["phases"][PHASE_IDS[0]]
    for phase in _OPTIONAL_PHASES:
        skip = state["skip_records"].get(phase)
        if skip is not None and "basis" not in skip:
            skip["basis"] = _omission_basis(task_dir, phase, skip["evidence_refs"], requirement)


def _require_current_omissions(task_dir: Path, state: dict) -> None:
    # Withdrawal retires implementation authority; its safe closeout is not an implementation omission.
    if _is_withdrawal_route(state):
        return
    skipped = state.get("skip_records", {}).get(PHASE_IDS[2], {})
    if "contract_ref" in skipped and _artifact_digest(task_dir, [skipped["contract_ref"]]) != skipped.get("contract_revision"):
        raise TaskWorkflowError("TASK_PHASE_STALE_OMISSION", "the contract bound to design omission changed")
    bound = skipped.get("bound_evidence")
    requirement = state["phases"][PHASE_IDS[0]]
    if bound is not None and (_artifact_digest(task_dir, bound["refs"]) != bound["digest"]
                              or requirement["artifact_revision"] != bound["requirements"]):
        raise TaskWorkflowError("TASK_PHASE_STALE_OMISSION", "design omission evidence changed; rebind the omitted phase before continuing")
    if not _coverage_enabled(state) and state.get("complexity_reduction") is None:
        return
    current = state.get("current_phase_id")
    check = {}
    if _coverage_enabled(state):
        check.update({phase: state["skip_records"][phase].get("basis") for phase in _OPTIONAL_PHASES
                      if phase in state["skip_records"] and (current is None or PHASE_IDS.index(phase) <= PHASE_IDS.index(current))})
    if state.get("complexity_reduction") is not None:
        check["complexity reduction"] = state["complexity_reduction"]
    for phase, basis in check.items():
        if (not isinstance(basis, dict) or not _evidence_binding_shape(basis)
                or basis["requirements"] != requirement["artifact_revision"]
                or basis.get("digest") != _artifact_digest(task_dir, basis["refs"])):
            raise TaskWorkflowError("TASK_PHASE_STALE_OMISSION", f"review and rebind {phase} evidence via phase route before proceeding")


def _update(args: argparse.Namespace, task_dir: Path, data: dict, state: dict) -> int:
    action = args.phase_action
    child_dispositions: dict[str, str] = {}
    if action == "show":
        return _show(state)
    if action == "verify":
        _require_current_accepted_artifacts(task_dir, state)
        _require_current_omissions(task_dir, state)
        print(json.dumps({
            "status": "ready",
            "task_id": data.get("id"),
            "task_route_revision": state["task_route_revision"],
            "current_phase_id": state["current_phase_id"],
            "input_revision": state["input_revision"],
        }, ensure_ascii=False))
        return 0
    if action == "assess":
        print(json.dumps(assess_step(get_repo_root(task_dir), task_dir, data, state, args.step), ensure_ascii=False))
        return 0

    if data.get("status") in {"completed", "cancelled"}:
        raise TaskWorkflowError("TASK_PHASE_TASK_TERMINAL", f"task is already {data['status']}")

    if action == "preflight":
        return _preflight(args, task_dir, state)

    _expected_route(state, args.expected_route_revision)
    reviewed_delivery = (
        state.get("current_phase_id") is None
        and action in {"return", "route"}
        and state["phases"].get(PHASE_IDS[4], {}).get("status") == "accepted"
    )
    skipped_delivery = (
        state.get("current_phase_id") is None
        and action == "return" and args.target_phase == PHASE_IDS[4]
        and args.return_kind == "contract_change"
        and state["phases"][PHASE_IDS[4]]["status"] == "skipped"
        and state.get("closeout_disposition") is None
    )
    if reviewed_delivery or skipped_delivery:
        current, record = PHASE_IDS[4], state["phases"][PHASE_IDS[4]]
    else:
        current, record = _phase(state)
    accepted_design_return = action == "return" and current == PHASE_IDS[2] and record.get("status") == "accepted"
    returning_to_requirements = action == "return" and args.target_phase == PHASE_IDS[0]
    rerouting_to_requirements = action == "route" and args.target_phase == PHASE_IDS[0]
    updated_route = _validate_route(args.phase_ids) if action == "route" else []
    withdrawing = (updated_route == [PHASE_IDS[0], PHASE_IDS[4]]
                   and args.target_phase == PHASE_IDS[4] and args.return_kind == "withdrawal")
    if action == "route" and _is_withdrawal_route(state) and not withdrawing and not rerouting_to_requirements:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "withdrawal route permits only cancellation; return to requirements to reconsider")
    if current != PHASE_IDS[0] and not (returning_to_requirements or rerouting_to_requirements or withdrawing):
        _require_current_requirements_confirmation(task_dir, state)
    if action not in {"show", "resume", "route", "authorize", "admission"} and record.get("status") != "active" and not (reviewed_delivery or skipped_delivery or accepted_design_return):
        raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "only the active phase can be changed")

    if action == "artifact":
        refs = _refs(args.artifact_ref, "--artifact-ref")
        revision = _artifact_digest(task_dir, refs)
        if revision != record["artifact_revision"] or set(refs) != set(record["artifact_refs"]):
            record["artifact_revision"] = revision
            record["artifact_refs"] = refs
            state["input_revision"] = _increment(state["input_revision"])
            record["input_revision"] = state["input_revision"]
            record.update({"acceptance": None, "result_ref": None, "outcome_kind": None})
        _save(task_dir / FILE_TASK_JSON, data)
        print(json.dumps({"phase_id": current, "artifact_revision": revision, "input_revision": state["input_revision"]}))
        return 0

    if action in {"wait", "block"}:
        record["status"] = "waiting_user" if action == "wait" else "blocked"
        record["reason"] = _required_text(args.reason, "--reason")
        record["evidence_refs"] = _refs(args.evidence_ref, "--evidence-ref")
        record["outcome_kind"] = args.outcome_kind
        record["acceptance"] = None
    elif action == "admission":
        if args.admission_state is None:
            raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--admission-state is required for dependency admission")
        dependencies = _refs(args.dependency, "--dependency", required=True)
        # Delivery can refresh the existing gate without reopening an unchanged contract.
        refreshing = (current == PHASE_IDS[4] and record["status"] == "active"
                      and set(dependencies) == set(_declared_dependencies(state)))
        if current != PHASE_IDS[3] and not refreshing:
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION",
                                    "record dependency admission in implementation, or refresh the same dependencies in active delivery")
        refs = _refs(args.evidence_ref, "--evidence-ref", required=True)
        artifacts = _local_admission_refs(refs) if args.admission_state == "ready" else []
        state["route_dependencies"] = list(dependencies)
        state["route_dependency_admission"] = {
            "task_route_revision": state["task_route_revision"],
            "dependencies": dependencies,
            "admission_state": args.admission_state,
            "evidence_refs": refs,
            **({"artifact_refs": artifacts, "artifact_revision": _artifact_digest(task_dir, artifacts)} if artifacts else {}),
        }
    elif action == "resume":
        if record["status"] not in {"waiting_user", "blocked"}:
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "only a waiting or blocked phase can resume")
        record.update({"status": "active", "reason": None, "outcome_kind": None, "evidence_refs": [], "acceptance": None})
    elif action == "skip":
        reason = _required_text(args.reason, "--reason")
        evidence = _refs(args.evidence_ref, "--evidence-ref", required=True)
        if current not in PHASE_IDS[1:3]:
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", f"Required phase cannot be skipped: {current}")
        contract_fields = {}
        if current == PHASE_IDS[2] and PHASE_IDS[3] in state["phase_ids"]:
            contract_ref = _required_text(args.contract_ref, "--contract-ref")
            if contract_ref not in evidence:
                raise TaskWorkflowError("TASK_PHASE_CONTRACT_NOT_ACCEPTED", "include the implementation contract among the skip evidence")
            _check_coverage(task_dir, state, PHASE_IDS[2], "implementation_contract", contract_ref)
            contract_fields = {"contract_ref": contract_ref, "contract_revision": _artifact_digest(task_dir, [contract_ref])}
        record.update({"status": "skipped", "reason": reason, "evidence_refs": evidence})
        state["skip_records"][current] = {
            "reason": reason,
            "evidence_refs": evidence,
            "task_route_revision": state["task_route_revision"],
            "input_revision": state["input_revision"],
            "artifact_revision": record["artifact_revision"],
            **contract_fields,
        }
        _bind_omissions(task_dir, state)
        if contract_fields:
            _bind_design_omission(task_dir, state, state["skip_records"][current])
        _require_current_omissions(task_dir, state)
        _advance(state, current)
    elif action == "accept":
        _require_current_accepted_artifacts(task_dir, state)
        if current != PHASE_IDS[0]:
            _require_current_omissions(task_dir, state)
        guarded_design = current == PHASE_IDS[2] and state.get("require_design_review")
        atomic_approval = args.includes_implementation_approval and args.approval_ref is not None
        if args.includes_implementation_approval and (not guarded_design or args.outcome_kind != "implementation_contract"):
            raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "only a reviewed implementation contract can use combined acceptance and approval")
        if (args.expected_input_revision is not None or guarded_design) and args.expected_input_revision != state["input_revision"]:
            raise TaskWorkflowError("TASK_PHASE_STALE_INPUT", "use the input revision of the candidate actually presented for acceptance")
        artifact_revision = _required_text(args.artifact_revision, "--artifact-revision")
        _check_candidate(task_dir, record["artifact_refs"], record["artifact_revision"], artifact_revision)
        evidence = _refs(args.evidence_ref, "--evidence-ref", required=True)
        result_ref = _required_text(args.result_ref, "--result-ref")
        outcome = _required_text(args.outcome_kind, "--outcome-kind")
        if current == PHASE_IDS[0]:
            if outcome != "accepted":
                raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "Goal Exploration and Requirements Confirmation Phase can advance only with phase_result=accepted")
        if current == PHASE_IDS[2] and outcome not in {"implementation_contract", "analysis_conclusion", "no_go"}:
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "Solution Design and Convergence Phase must remain active for pending_user_decision or deferred; accept implementation_contract, analysis_conclusion, or no_go")
        if current == PHASE_IDS[2] and (outcome == "implementation_contract") != (PHASE_IDS[3] in state["phase_ids"]):
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "design result conflicts with the route; align the route before accepting")
        if result_ref not in record["artifact_refs"]:
            raise TaskWorkflowError("TASK_PHASE_RESULT_NOT_BOUND", "--result-ref must be included in the current phase artifact refs")
        if current == PHASE_IDS[0]:
            _check_requirements_candidate(task_dir, state, result_ref)
        elif current in _OPTIONAL_PHASES:
            _check_coverage(task_dir, state, current, outcome, result_ref)
            if guarded_design:
                from .task_turn import require_phase_answer

                candidate = design_preflight(task_dir, state, outcome, result_ref, artifact_revision)
                require_design_review(task_dir, state, candidate)
                require_phase_answer(get_repo_root(), task_dir, candidate, "accept", args.approval_text,
                                     text_only=args.includes_implementation_approval and not atomic_approval,
                                     require_combined=atomic_approval)
                if atomic_approval:
                    state["implementation_authorization"] = {
                        "contract_ref": result_ref,
                        "contract_revision": _artifact_digest(task_dir, [result_ref]),
                        "approval_ref": _required_text(args.approval_ref, "--approval-ref"),
                        "task_route_revision": state["task_route_revision"],
                    }
        if current == PHASE_IDS[3]:
            if not implementation_start_ready(data, task_dir):
                raise TaskWorkflowError("TASK_PHASE_IMPLEMENTATION_NOT_AUTHORIZED", "Task Implementation and Test Verification Phase requires a current implementation authorization")
            if data.get("status") != "in_progress":
                raise TaskWorkflowError("TASK_PHASE_IMPLEMENTATION_NOT_STARTED", "enter in_progress with task.py start before accepting implementation")
            _assert_delegated_resources_closed(task_dir, data)
        if current == PHASE_IDS[4]:
            _require_current_omissions(task_dir, state)
            readiness = _required_implementation_error(data, state)
            if readiness:
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", readiness)
            if args.closeout_disposition not in {"delivery_ready", "no_go", "cancelled"}:
                raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "Delivery Review and On-Site Closeout Phase requires --closeout-disposition delivery_ready, no_go, or cancelled")
            if outcome != args.closeout_disposition:
                raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "Delivery Review and On-Site Closeout Phase outcome must match --closeout-disposition")
            if _is_withdrawal_route(state) and args.closeout_disposition != "cancelled":
                raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "a withdrawal route permits only cancellation closeout")
            if args.closeout_disposition == "delivery_ready":
                require_current_route_admission(task_dir, state)
                _require_progression_proof(task_dir, state)
            if args.closeout_disposition == "cancelled":
                if not _is_withdrawal_route(state):
                    raise TaskWorkflowError("TASK_PHASE_USER_CONFIRMATION_REQUIRED", "cancellation closeout requires a user-confirmed route to Delivery Review and On-Site Closeout Phase")
            elif _needs_analysis_closeout_coverage(state):
                _check_coverage(task_dir, state, current, outcome, result_ref)
            child_dispositions = _validate_child_dispositions(
                task_dir, data, args.closeout_disposition, args.child_disposition
            )
            state["closeout_disposition"] = args.closeout_disposition
        record["result_revision"] = _increment(record["result_revision"], allow_zero=True)
        record.update({"status": "accepted", "result_ref": result_ref, "outcome_kind": outcome, "reason": None, "evidence_refs": evidence})
        record["acceptance"] = {
            "artifact_revision": artifact_revision,
            "result_revision": record["result_revision"],
            "input_revision": record["input_revision"],
            "task_route_revision": state["task_route_revision"],
            "evidence_refs": evidence,
            **({"combined_text_input_revision": state["input_revision"]} if args.includes_implementation_approval else {}),
            **({"child_dispositions": child_dispositions} if current == PHASE_IDS[4] and child_dispositions else {}),
        }
        state["input_revision"] = _increment(state["input_revision"])
        # The authorization is the explicit boundary into implementation.
        if atomic_approval or not (
            current == PHASE_IDS[2]
            and outcome == "implementation_contract"
            and PHASE_IDS[3] in state["phase_ids"]
        ):
            _advance(state, current)
    elif action == "return":
        target = _required_text(args.target_phase, "--target-phase")
        return_kind = args.return_kind
        execution_rework = return_kind == "execution_rework"
        if target not in state["phase_ids"] or (
            state["phase_ids"].index(target) >= state["phase_ids"].index(current)
            and not ((reviewed_delivery or skipped_delivery or accepted_design_return or execution_rework) and target == current)
        ):
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "return target must be an earlier phase in the current route")
        reason = _required_text(args.reason, "--reason")
        evidence = _refs(args.evidence_ref, "--evidence-ref", required=True)
        withdrawal_rework = target == current == PHASE_IDS[4] and _is_withdrawal_route(state)
        authorization = state.get("implementation_authorization")
        admission = state.get("route_dependency_admission")
        if execution_rework:
            if current not in PHASE_IDS[3:] or target not in PHASE_IDS[3:] or PHASE_IDS[3] not in state["phase_ids"]:
                raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "execution_rework is limited to implementation and delivery phases")
            candidate = copy.deepcopy(data)
            candidate_state = candidate["meta"]["task_workflow"]
            _invalidate_from(candidate_state, target, keep_first=True)
            candidate_state["implementation_authorization"] = authorization
            _require_current_accepted_artifacts(task_dir, candidate_state)
            candidate_state["current_phase_id"] = PHASE_IDS[3]
            candidate_state["phases"][PHASE_IDS[3]]["status"] = "active"
            if not _has_current_implementation_authorization(task_dir, candidate_state):
                raise TaskWorkflowError("TASK_PHASE_IMPLEMENTATION_NOT_AUTHORIZED", "execution_rework requires the unchanged authorized implementation contract")
        state["input_revision"] = _increment(state["input_revision"])
        _invalidate_from(state, target, keep_first=True)
        if execution_rework:
            state["implementation_authorization"] = authorization
            state["route_dependency_admission"] = admission
        state["phases"][target]["input_revision"] = state["input_revision"]
        if withdrawal_rework:
            state["phases"][target].update({"reason": reason, "evidence_refs": evidence})
        else:
            state["return_record"] = {"from": current, "to": target, "return_kind": return_kind, "authorization_retained": execution_rework, "reason": reason, "evidence_refs": evidence, "task_route_revision": state["task_route_revision"]}
    elif action == "route":
        phases = updated_route
        task_kind = args.task_kind if args.task_kind is not None else state["task_kind"]
        complexity = args.complexity if args.complexity is not None else state["complexity"]
        project_context = args.project_context if args.project_context is not None else state["project_context"]
        _validate_classification(task_kind, complexity, project_context, phases)
        reason = _required_text(args.reason, "--reason")
        target = _required_text(args.target_phase, "--target-phase")
        evidence = _refs(args.evidence_ref, "--evidence-ref", required=True)
        if target not in PHASE_ID_SET:
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "--target-phase must be a declared phase")
        old_ids = state["phase_ids"]
        old_skips = state["skip_records"]
        was_guarded = _coverage_enabled(state)
        if args.enable_coverage and target != PHASE_IDS[0]:
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "enabling coverage for an existing task requires returning to requirements")
        if args.enable_coverage:
            state["coverage_contract_version"] = 1
        changed = [phase for phase in PHASE_IDS if (phase in old_ids) != (phase in phases)]
        classification_changed = any(
            new != state[field]
            for field, new in (
                ("task_kind", task_kind),
                ("complexity", complexity),
                ("project_context", project_context),
            )
        )
        withdrawal_route = withdrawing
        if not changed and not classification_changed and target == current and not (reviewed_delivery or args.enable_coverage):
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "the updated route and target are unchanged")
        earliest_change = min((PHASE_IDS.index(phase) for phase in changed), default=PHASE_IDS.index(target))
        if (PHASE_IDS[3] in changed and PHASE_IDS[2] in phases
                and state["phases"].get(PHASE_IDS[2], {}).get("status") == "accepted"):
            earliest_change = min(earliest_change, 2)
        if PHASE_IDS.index(target) > earliest_change and not withdrawal_route:
            raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "--target-phase must cover the earliest affected route change")
        proposed = {**state, "complexity": complexity, "task_kind": task_kind, "project_context": project_context}
        if _coverage_enabled(proposed) and not was_guarded and not withdrawal_route:
            for phase_id in PHASE_IDS[:PHASE_IDS.index(target)]:
                prior = state["phases"].get(phase_id, {})
                try:
                    if phase_id in old_skips:
                        _omission_basis(task_dir, phase_id, old_skips[phase_id]["evidence_refs"], state["phases"][PHASE_IDS[0]])
                    elif prior.get("status") == "accepted":
                        if _artifact_digest(task_dir, prior["artifact_refs"]) != prior["artifact_revision"]:
                            raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "retained accepted artifacts changed")
                        ref = _required_text(prior.get("result_ref"), "retained phase result")
                        if phase_id == PHASE_IDS[0]:
                            _requirements_ids(task_dir, ref)
                        else:
                            _check_coverage(task_dir, proposed, phase_id, prior.get("outcome_kind"), ref)
                except TaskWorkflowError as error:
                    raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", f"complexity upgrade requires re-entry at {phase_id}: {error}") from error
        omitted = [phase for phase in PHASE_IDS if phase not in phases]
        old_phases = state["phases"]
        previous_current = state.get("current_phase_id")
        state["task_route_revision"] = _increment(state["task_route_revision"])
        state["input_revision"] = _increment(state["input_revision"])
        state["task_kind"] = task_kind
        state["complexity"] = complexity
        state["project_context"] = project_context
        state["phase_ids"] = phases
        state["phases"] = {phase: old_phases.get(phase, _phase_record(state["input_revision"])) for phase in phases}
        if not withdrawal_route and _coverage_enabled(state) and not was_guarded and target != PHASE_IDS[0]:
            _requirements_ids(task_dir, _required_text(old_phases[PHASE_IDS[0]].get("result_ref"), "accepted requirements result"))
        if withdrawal_route or _coverage_enabled(state):
            state.pop("complexity_reduction", None)
        elif was_guarded or state.get("complexity_reduction") is not None:
            state["complexity_reduction"] = _omission_basis(
                task_dir, "complexity_reduction", evidence, old_phases[PHASE_IDS[0]]
            )
        affected = [phase for phase in phases if PHASE_IDS.index(phase) >= PHASE_IDS.index(target)]
        for phase_id in affected:
            state["phases"][phase_id].update({
                "status": "not_started",
                "result_ref": None,
                "outcome_kind": None,
                "evidence_refs": [],
                "acceptance": None,
            })
        if (
            not withdrawal_route
            and previous_current in phases
            and PHASE_IDS.index(previous_current) < PHASE_IDS.index(target)
        ):
            state["current_phase_id"] = previous_current
        else:
            next_current = next((phase for phase in phases if PHASE_IDS.index(phase) >= PHASE_IDS.index(target)), None)
            state["current_phase_id"] = next_current
            if next_current is not None:
                state["phases"][next_current]["status"] = "active"
                state["phases"][next_current]["input_revision"] = state["input_revision"]
        for phase_id, phase_record in state["phases"].items():
            if phase_id not in old_phases:
                phase_record["input_revision"] = state["input_revision"]
        state["skip_records"] = {
            phase_id: {
                **skip,
                "task_route_revision": state["task_route_revision"],
                "input_revision": state["input_revision"],
                "artifact_revision": state["phases"][phase_id]["artifact_revision"],
            }
            for phase_id, skip in state["skip_records"].items()
            if phase_id in phases and state["phases"][phase_id].get("status") == "skipped"
        }
        for phase_id in omitted:
            phase_record = state["phases"].get(phase_id, old_phases.get(phase_id, _phase_record(state["input_revision"])))
            preserved = old_skips.get(phase_id) if PHASE_IDS.index(phase_id) < PHASE_IDS.index(target) else None
            state["skip_records"][phase_id] = {
                **(preserved or {"reason": reason, "evidence_refs": evidence}),
                "task_route_revision": state["task_route_revision"],
                "input_revision": state["input_revision"],
                "artifact_revision": phase_record["artifact_revision"],
            }
        if withdrawal_route and state["phases"][PHASE_IDS[0]].get("status") != "accepted":
            state["phases"][PHASE_IDS[0]].update({
                "status": "skipped",
                "result_ref": None,
                "outcome_kind": None,
                "reason": reason,
                "evidence_refs": evidence,
                "acceptance": None,
            })
            state["skip_records"][PHASE_IDS[0]] = {
                "reason": reason,
                "evidence_refs": evidence,
                "task_route_revision": state["task_route_revision"],
                "input_revision": state["input_revision"],
                "artifact_revision": state["phases"][PHASE_IDS[0]]["artifact_revision"],
            }
        state["implementation_authorization"] = None
        state["closeout_disposition"] = None
        _reset_route_admission(state)
        state["return_record"] = {
            "from": current,
            "to": target,
            **({"return_kind": "withdrawal"} if withdrawal_route else {}),
            "reason": reason,
            "evidence_refs": evidence,
            "task_route_revision": state["task_route_revision"],
        }
        if not withdrawal_route and state["phases"][PHASE_IDS[0]]["status"] == "accepted":
            _bind_omissions(task_dir, state)
            omitted_design = state["skip_records"].get(PHASE_IDS[2])
            if omitted_design and PHASE_IDS[3] in state["phase_ids"] and "bound_evidence" not in omitted_design:
                _bind_design_omission(task_dir, state, omitted_design)
            _require_current_omissions(task_dir, state)
    elif action == "authorize":
        if current not in {PHASE_IDS[2], PHASE_IDS[3]} or PHASE_IDS[3] not in state["phase_ids"]:
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "implementation authorization is recorded at the Task Implementation and Test Verification Phase entry")
        if current == PHASE_IDS[3] and record["status"] != "active":
            raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "resume the implementation phase before authorizing")
        if state.get("require_design_review") and state.get("implementation_authorization"):
            raise TaskWorkflowError("TASK_PHASE_APPROVAL_ANSWER_REQUIRED",
                                    "the current contract is already authorized; return for a changed contract")
        contract_ref = _required_text(args.contract_ref, "--contract-ref")
        approval_ref = _required_text(args.approval_ref, "--approval-ref")
        if not _matches_contract(state, contract_ref):
            raise TaskWorkflowError("TASK_PHASE_CONTRACT_NOT_ACCEPTED", "authorize the accepted implementation contract or the contract bound to design omission evidence")
        _require_current_accepted_artifacts(task_dir, state)
        _require_current_omissions(task_dir, state)
        _check_coverage(task_dir, state, PHASE_IDS[2], "implementation_contract", contract_ref)
        contract_revision = _artifact_digest(task_dir, [contract_ref])
        omitted_design = state["skip_records"].get(PHASE_IDS[2])
        if omitted_design is not None:
            omitted_design.update(contract_ref=contract_ref, contract_revision=contract_revision)
            if "bound_evidence" not in omitted_design:
                _bind_design_omission(task_dir, state, omitted_design)
        if args.artifact_revision is not None or state.get("require_design_review"):
            candidate = design_preflight(task_dir, state, "implementation_contract", contract_ref, None)
            if args.artifact_revision is not None and args.artifact_revision != candidate["artifact_revision"]:
                raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "authorization refers to a different candidate")
            if state.get("require_design_review"):
                from .task_turn import require_phase_answer

                if omitted_design is not None:
                    require_design_review(task_dir, state, candidate)
                design = state["phases"].get(PHASE_IDS[2], {})
                acceptance = design.get("acceptance") or {}
                combined = acceptance.get("combined_text_input_revision")
                accepted_input = acceptance.get("input_revision")
                accepted_candidate = ({**candidate, "input_revision": accepted_input}
                                      if current == PHASE_IDS[2] and accepted_input
                                      and _increment(accepted_input) == state["input_revision"] else None)
                if (current == PHASE_IDS[2] and combined and
                        _increment(combined) == state["input_revision"]):
                    try:
                        require_phase_answer(get_repo_root(), task_dir, {**candidate, "input_revision": combined},
                                             "accept", args.approval_text, text_only=True)
                    except TaskWorkflowError:
                        require_phase_answer(get_repo_root(), task_dir, candidate, "authorize", args.approval_text,
                                             accepted_candidate=accepted_candidate)
                else:
                    require_phase_answer(get_repo_root(), task_dir, candidate, "authorize", args.approval_text,
                                         accepted_candidate=accepted_candidate)
        state["implementation_authorization"] = {"contract_ref": contract_ref, "contract_revision": contract_revision, "approval_ref": approval_ref, "task_route_revision": state["task_route_revision"]}
        if current == PHASE_IDS[2]:
            _advance(state, current)
    else:
        raise TaskWorkflowError("TASK_PHASE_INVALID_ACTION", f"unknown phase action: {action}")

    _save(task_dir / FILE_TASK_JSON, data)
    print(json.dumps(state, ensure_ascii=False))
    return 0


def cmd_phase(args: argparse.Namespace) -> int:
    try:
        task_dir = _task_dir(args.task_dir)
        with _task_lock(task_dir):
            data, meta = _load(task_dir, initialize_meta=args.phase_action == "init")
            if args.phase_action == "init":
                return _init(args, task_dir, data, meta)
            return _update(args, task_dir, data, _state(meta))
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1


def _preflight(args: argparse.Namespace, task_dir: Path, state: dict) -> int:
    if args.expected_route_revision is not None:
        _expected_route(state, args.expected_route_revision)
    print(json.dumps(phase_preflight(task_dir, state, args.outcome_kind,
                                      args.result_ref or args.contract_ref, args.artifact_revision), ensure_ascii=False))
    return 0


def phase_preflight(task_dir: Path, state: dict, outcome: str | None, ref: str | None, revision: str | None) -> dict:
    """Validate a candidate before asking; never accept or mutate phase state."""
    current = state.get("current_phase_id")
    if current == PHASE_IDS[2] or (current == PHASE_IDS[3] and
                                   (ref is None or _matches_contract(state, ref))):
        return design_preflight(task_dir, state, outcome, ref, revision)
    current, record = _phase(state)
    if current != PHASE_IDS[0]:
        _require_current_requirements_confirmation(task_dir, state)
        _require_current_accepted_artifacts(task_dir, state)
        _require_current_omissions(task_dir, state)
    outcome = outcome or "accepted"
    if current == PHASE_IDS[0] and outcome != "accepted":
        raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "requirements preflight requires phase_result=accepted")
    ref = _required_text(ref or record.get("result_ref"), "--result-ref")
    if ref not in record["artifact_refs"]:
        raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "bind the current phase candidate with phase artifact before preflight")
    candidate = _check_candidate(task_dir, record["artifact_refs"], record["artifact_revision"], revision)
    if current == PHASE_IDS[0]:
        _check_requirements_candidate(task_dir, copy.deepcopy(state), ref)
    elif current == PHASE_IDS[1] or (current == PHASE_IDS[4] and _needs_analysis_closeout_coverage(state)):
        _check_coverage(task_dir, state, current, outcome, ref)
    if current == PHASE_IDS[4] and outcome == "delivery_ready":
        _require_progression_proof(task_dir, state)
    return {
        "status": "ready", "task": task_dir.name, "phase_id": current,
        "route_revision": state["task_route_revision"], "input_revision": state["input_revision"],
        "outcome_kind": outcome, "result_ref": ref, "artifact_revision": candidate,
    }


def design_preflight(task_dir: Path, state: dict, outcome: str | None, ref: str | None, revision: str | None) -> dict:
    current = state.get("current_phase_id")
    if current not in {PHASE_IDS[2], PHASE_IDS[3]}:
        raise TaskWorkflowError("TASK_PHASE_INVALID_TRANSITION", "preflight requires design or the implementation entry after design omission")
    _require_current_requirements_confirmation(task_dir, state)
    _require_current_accepted_artifacts(task_dir, state)
    _require_current_omissions(task_dir, state)
    design = state["phases"].get(PHASE_IDS[2], {})
    outcome = outcome or design.get("outcome_kind") or "implementation_contract"
    if (outcome not in {"implementation_contract", "analysis_conclusion", "no_go"}
            or (outcome == "implementation_contract") != (PHASE_IDS[3] in state["phase_ids"])):
        raise TaskWorkflowError("TASK_PHASE_INVALID_ROUTE", "preflight result conflicts with the route")
    ref = _required_text(ref or design.get("result_ref"), "--result-ref or --contract-ref")
    if current == PHASE_IDS[2]:
        if ref not in design["artifact_refs"]:
            raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "bind the current design candidate with phase artifact before preflight")
        candidate = _check_candidate(task_dir, design["artifact_refs"], design["artifact_revision"], revision)
    else:
        if not _matches_contract(state, ref):
            raise TaskWorkflowError("TASK_PHASE_CONTRACT_NOT_ACCEPTED", "preflight requires the contract in the design omission record")
        if design.get("status") == "accepted":
            candidate = _artifact_digest(task_dir, [ref])
            if revision is not None and revision != candidate:
                raise TaskWorkflowError("TASK_PHASE_STALE_ARTIFACT", "candidate changed since review")
        else:
            candidate = _check_candidate(task_dir, [ref], revision)
    _check_coverage(task_dir, state, PHASE_IDS[2], outcome, ref)
    return {
        "status": "ready", "task": task_dir.name, "route_revision": state["task_route_revision"],
        "input_revision": state["input_revision"], "outcome_kind": outcome, "result_ref": ref,
        "artifact_revision": candidate, "requirements_revision": state["phases"][PHASE_IDS[0]]["artifact_revision"],
        "decision_revision": state["phases"].get(PHASE_IDS[1], {}).get("artifact_revision"),
        "omissions": {phase: skip.get("basis") for phase, skip in state["skip_records"].items() if phase in _OPTIONAL_PHASES},
        "complexity_reduction": state.get("complexity_reduction"),
    }


def _git_output(args: list[str], cwd: Path) -> str:
    code, output, error = run_git(args, cwd=cwd)
    if code != 0:
        raise TaskWorkflowError("TASK_DELEGATE_GIT_INVALID", error.strip() or "Git validation failed")
    return output.strip()


def _paseo_json(args: list[str], cwd: Path, code: str) -> dict | list:
    try:
        result = subprocess.run(
            ["paseo", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8"
        )
    except OSError as error:
        raise TaskWorkflowError(code, f"could not run Paseo: {error}") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise TaskWorkflowError(code, detail or f"Paseo exited with status {result.returncode}")
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise TaskWorkflowError(code, "Paseo did not return valid JSON") from error
    if not isinstance(value, (dict, list)):
        raise TaskWorkflowError(code, "Paseo returned an invalid response")
    return value


def _paseo_list(args: list[str], cwd: Path, code: str) -> list[dict]:
    value = _paseo_json(args, cwd, code)
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise TaskWorkflowError(code, "Paseo returned an invalid list response")
    return value


def cmd_cancel_task(args: argparse.Namespace) -> int:
    try:
        task_dir = _task_dir(args.task_dir)
        with _task_lock(task_dir):
            data, meta = _load(task_dir)
            if data.get("status") in {"completed", "cancelled"}:
                raise TaskWorkflowError("TASK_PHASE_TASK_TERMINAL", f"task is already {data['status']}")
            readiness_error = task_closeout_readiness(data, "cancelled")
            if readiness_error:
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", readiness_error)
            _require_current_accepted_artifacts(task_dir, _state(meta))
            _validate_child_dispositions(task_dir, data, "cancelled", None, from_acceptance=True)
            _assert_delegated_resources_closed(task_dir, data)
            meta["task_cancellation"] = {
                "reason": _required_text(args.reason, "--reason"),
                "evidence_refs": _refs(args.evidence_ref, "--evidence-ref", required=True),
            }
            data["status"] = "cancelled"
            data["completedAt"] = None
            from .task_move import relocate_task
            task_dir = relocate_task(get_repo_root(), task_dir, data)
            from .active_task import clear_task_from_sessions
            from .task_continuity import clear_task_runtime_records

            repo_root = get_repo_root()
            clear_task_from_sessions(str(task_dir), repo_root)
            records_cleared = clear_task_runtime_records(repo_root, task_dir.relative_to(repo_root).as_posix())
            print(json.dumps({"status": data["status"], "task_cancellation": meta["task_cancellation"], "runtime_records_cleared": records_cleared}, ensure_ascii=False))
            return 0
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1


def cmd_reopen_task(args: argparse.Namespace) -> int:
    try:
        task_dir = _task_dir(args.task_dir)
        with _task_lock(task_dir):
            data, meta = _load(task_dir)
            previous_status = data.get("status")
            if previous_status not in {"completed", "cancelled"}:
                raise TaskWorkflowError("TASK_PHASE_REOPEN_INVALID_STATUS", "only completed or cancelled tasks can be reopened")
            reason = _required_text(args.reason, "--reason")
            evidence = _refs(args.evidence_ref, "--evidence-ref", required=True)
            _assert_delegated_resources_closed(task_dir, data)
            recoveries = meta.setdefault("task_lifecycle_recoveries", [])
            if not isinstance(recoveries, list) or any(not isinstance(record, dict) for record in recoveries):
                raise TaskWorkflowError("TASK_PHASE_TASK_INVALID", "task lifecycle recovery history is malformed")
            recovery = {
                "from_status": previous_status,
                "to_status": "planning",
                "reason": reason,
                "evidence_refs": evidence,
                "reopened_at": datetime.now(timezone.utc).isoformat(),
                "terminal_completed_at": data.get("completedAt"),
                "terminal_cancellation": copy.deepcopy(meta.get("task_cancellation")),
            }
            state = meta.get("task_workflow")
            if state is not None:
                state = _state(meta)
                state["implementation_authorization"] = None
                _reset_route_admission(state)
                state["closeout_disposition"] = None
            recoveries.append(recovery)
            data["status"] = "planning"
            data["completedAt"] = None
            from .task_move import relocate_task
            task_dir = relocate_task(get_repo_root(), task_dir, data, reopening=True)
            print(json.dumps({"status": "planning", "task_lifecycle_recovery": recovery, "runtime_records_cleared": True}, ensure_ascii=False))
            return 0
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1


def _required_implementation_error(data: dict, state: dict) -> str | None:
    if PHASE_IDS[3] in state["phase_ids"]:
        implementation = state["phases"].get(PHASE_IDS[3])
        if not isinstance(implementation, dict) or implementation.get("status") != "accepted":
            return "the required implementation phase must be accepted before closeout"
        if data.get("status") not in {"in_progress", "completed"}:
            return "the required implementation phase did not enter in_progress"
    return None


def task_closeout_readiness(data: dict, disposition: str) -> str | None:
    if "meta" in data and not isinstance(data["meta"], dict):
        return "task metadata is malformed"
    meta = data.get("meta")
    if not isinstance(meta, dict) or "task_workflow" not in meta:
        return "task phase workflow is not initialized"
    state = meta["task_workflow"]
    if not isinstance(state, dict) or not isinstance(state.get("phase_ids"), list) or not isinstance(state.get("phases"), dict):
        return "task phase workflow data is malformed"
    if state.get("current_phase_id") is not None:
        return "the current task phase route is not complete"
    implementation_error = _required_implementation_error(data, state)
    if implementation_error:
        return implementation_error
    for phase_id in state["phase_ids"]:
        phase = state["phases"].get(phase_id)
        if not isinstance(phase, dict) or phase.get("status") not in {"accepted", "skipped"}:
            return f"task phase {phase_id} is not accepted or skipped"
    closeout = state["phases"].get(PHASE_IDS[4]) if PHASE_IDS[4] in state["phase_ids"] else None
    if not closeout or closeout.get("status") != "accepted":
        return "Delivery Review and On-Site Closeout Phase must be accepted before ending the task"
    if state.get("closeout_disposition") != disposition:
        return f"Delivery Review and On-Site Closeout Phase disposition is {state.get('closeout_disposition')}; expected {disposition}"
    if disposition == "cancelled":
        if not _is_withdrawal_route(state):
            return "cancellation requires a user-confirmed route to Delivery Review and On-Site Closeout Phase"
    return None


def _validate_child_dispositions(
    task_dir: Path,
    data: dict,
    disposition: str,
    requested: list[str] | None,
    *,
    from_acceptance: bool = False,
) -> dict[str, str]:
    children = data.get("children", [])
    if not isinstance(children, list) or any(not isinstance(child, str) or not child.strip() for child in children):
        raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", "linked child task list is malformed")
    state = data.get("meta", {}).get("task_workflow", {})
    closeout = state.get("phases", {}).get(PHASE_IDS[4], {})
    acceptance = closeout.get("acceptance") if isinstance(closeout, dict) else None
    if from_acceptance:
        choices = acceptance.get("child_dispositions") if isinstance(acceptance, dict) else None
        if children and not isinstance(choices, dict):
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", "closeout must record a disposition for every linked child task")
        choices = choices or {}
    else:
        choices = {}
        for item in requested or []:
            child_id, separator, choice = item.rpartition("=")
            choice = choice.strip()
            if not separator or not child_id or not choice or child_id in choices:
                raise TaskWorkflowError("TASK_PHASE_INVALID_INPUT", "--child-disposition must use unique <task-id>=<choice> values")
            choices[child_id] = choice
        if set(choices) != set(children):
            if children or choices:
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", "record exactly one disposition for every linked child task")
    allowed = {"integrated"} if disposition in {"delivery_ready", "no_go"} else {"continue", "independent", "cancelled"}
    if set(choices) != set(children) or any(choice not in allowed for choice in choices.values()):
        raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", "child task dispositions do not match the closeout outcome")
    for child_id, choice in choices.items():
        child_dir = _task_dir(child_id)
        child_data, _ = _load(child_dir)
        if child_data.get("parent") != task_dir.name:
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"child task link is inconsistent: {child_id}")
        if choice == "integrated" and child_data.get("status") != "completed":
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"child task is not completed and integrated: {child_id}")
        if choice == "integrated":
            from .worktree_delegation import resolve_record
            delegated = resolve_record(get_repo_root(), child_dir, child_data)
            if delegated and delegated.get("binding", {}).get("format_version") == 3 and (
                    delegated.get("status") != "retired"
                    or delegated.get("closure_evidence", {}).get("disposition") != "integrated"
                    or not delegated.get("owner_acceptance")):
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"child source is retained but not owner-accepted: {child_id}")
        if choice == "cancelled" and child_data.get("status") != "cancelled":
            raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", f"child task must be cancelled through its own flow: {child_id}")
    return choices


def cmd_delegate_reconcile(args: argparse.Namespace) -> int:
    try:
        root = get_repo_root().resolve()
        task_dir = _task_dir(args.child_task)
        data, meta = _load(task_dir)
        record = meta.get("delegated_worktree_execution_record")
        if not isinstance(record, dict):
            raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "no valid delegated execution mapping")
        if record.get("status") == "retired" and isinstance(record.get("closure_evidence"), dict):
            print(json.dumps(record, ensure_ascii=False))
            return 0
        label = record.get("label_task_id", task_dir.name)
        agents = _paseo_list(["agent", "ls", "--all", "--global", "--background", "--json", "--label", f"trellis.task_id={label}"], root, "TASK_DELEGATE_RECONCILIATION_REQUIRED")
        if any(agent.get("status") != "closed" for agent in agents):
            raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", "a delegated Paseo agent is still active or unknown")
        agent_id = record.get("agent_id")
        if agent_id and not any(agent.get("id") == agent_id for agent in agents):
            raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "recorded agent is not available; preserve its mapping until native closure evidence is available")
        worktree_path = record.get("worktree_path")
        workspace_id = record.get("workspace_id")
        workspaces = _paseo_list(["workspace", "ls", "--background", "--json"], root, "TASK_DELEGATE_RECONCILIATION_REQUIRED")
        workspace = next((row for row in workspaces if row.get("workspaceId") == workspace_id), None) if workspace_id else None
        if workspace and (not isinstance(worktree_path, str) or Path(workspace.get("cwd", "")).resolve() != Path(worktree_path).resolve()):
            raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "workspace mapping does not match")
        head = None
        if isinstance(worktree_path, str) and Path(worktree_path).is_dir():
            worktree = Path(worktree_path).resolve()
            common = Path(_git_output(["rev-parse", "--git-common-dir"], worktree))
            common = (common if common.is_absolute() else worktree / common).resolve()
            expected_common = Path(_git_output(["rev-parse", "--git-common-dir"], root))
            expected_common = (expected_common if expected_common.is_absolute() else root / expected_common).resolve()
            if common != expected_common or _git_output(["branch", "--show-current"], worktree) != record.get("branch"):
                raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "worktree does not belong to the recorded repository and branch")
            dirty = _git_output(["status", "--porcelain", "--untracked-files=all"], worktree)
            allowed = "?? " + record.get("result_path", "")
            if any(line != allowed for line in dirty.splitlines()):
                raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "worktree contains unintegrated changes; preserve and integrate them before retiring")
            head = _git_output(["rev-parse", "HEAD"], worktree)
            if run_git(["merge-base", "--is-ancestor", head, "HEAD"], cwd=root)[0] != 0:
                raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "worktree commits are not integrated into the coordinator checkout")
        elif workspace:
            raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "workspace still exists but its worktree cannot be inspected")
        elif not agent_id:
            branch = record.get("branch")
            if not isinstance(branch, str) or run_git(["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"], cwd=root)[0] != 1:
                raise TaskWorkflowError("TASK_DELEGATE_RECONCILIATION_REQUIRED", "incomplete mapping still has an unresolved branch")
        evidence = {"agent_ids": [agent.get("id") for agent in agents], "workspace_id": workspace_id, "head": head, "checked_at": datetime.now(timezone.utc).isoformat()}
        if not args.execute:
            print(json.dumps({"status": "ready", "evidence": evidence}, ensure_ascii=False))
            return 0
        reason = _required_text(args.reason, "--reason")
        approval_ref = _required_text(args.approval_ref, "--approval-ref")
        record.update({"status": "retired", "closure_evidence": {**evidence, "reason": reason, "approval_ref": approval_ref}})
        _save(task_dir / FILE_TASK_JSON, data)
        print(json.dumps(record, ensure_ascii=False))
        return 0
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1


def _assert_delegated_resources_closed(task_dir: Path, data: dict) -> None:
    children = data.get("children", [])
    if not isinstance(children, list):
        raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", "linked child task list is malformed")
    for child_dir in [task_dir, *(_task_dir(task_id) for task_id in children)]:
        child_data, _ = _load(child_dir)
        from .worktree_delegation import resolve_record
        _assert_delegated_record_closed(child_dir.name, resolve_record(get_repo_root(), child_dir, child_data))


def _assert_delegated_record_closed(task_id: str, record) -> None:
    if record is None:
        return
    if isinstance(record, dict) and record.get("status") == "retired" and isinstance(record.get("closure_evidence"), dict):
        if record.get("binding", {}).get("format_version") == 2 and record.get("agent_id") and (
                record["closure_evidence"].get("observation", {}).get("agent", {}).get("status") != "closed"):
            raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", f"legacy Agent for {task_id} must be closed natively, then refreshed with retained reconciliation")
        if record.get("binding", {}).get("format_version") == 3:
            evidence = record["closure_evidence"]
            closure = evidence.get("native_closure", {})
            absent = (evidence.get("native_agent_absent") is True and not record.get("agent_id")
                      and evidence.get("agent_scan", {}).get("complete") is True
                      and evidence.get("agent_scan", {}).get("pages", 0) > 0)
            if record.get("intent") or record.get("safety_intent") or record.get("closure_recheck_pending") or (
                    not evidence.get("resource_absent") and not absent and (
                        closure.get("observation", {}).get("agent", {}).get("status") != "closed"
                        or closure.get("observation", {}).get("agent", {}).get("activeTurn")
                        or closure.get("queue", {}).get("items") != []
                        or closure.get("background", {}).get("items") != []
                        or closure.get("inputs_resolved") is not True)):
                raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", f"delegated runtime/inputs for {task_id} are not confirmed closed")
        return
    if isinstance(record, dict) and "binding" in record:
        raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", f"protocol v1 delegation for {task_id} must be explicitly reconciled before closing or moving")
    agent_id = record.get("agent_id") if isinstance(record, dict) else None
    if not isinstance(agent_id, str) or not agent_id.strip():
        raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", f"delegated execution status is unknown for {task_id}; preserve the current state")
    agents = _paseo_list(
        ["agent", "ls", "--all", "--global", "--background", "--json", "--label", f"trellis.task_id={record.get('label_task_id', task_id)}"],
        get_repo_root(),
        "TASK_PHASE_RESOURCE_ACTIVE",
    )
    agent = next((item for item in agents if item.get("id") == agent_id), None)
    if agent is None or agent.get("status") != "closed":
        raise TaskWorkflowError("TASK_PHASE_RESOURCE_ACTIVE", f"delegated Paseo agent for {task_id} is not confirmed closed; preserve the current state")
    worktree_path = record.get("worktree_path")
    if isinstance(worktree_path, str) and Path(worktree_path).is_dir():
        if _git_output(["status", "--porcelain", "--untracked-files=all", "--", ".trellis/tasks", ".trellis/.runtime"], Path(worktree_path)):
            raise TaskWorkflowError("TASK_DELEGATE_TASK_FACTS_CHANGED", "delegated worktree changed protected task facts; preserve evidence and exclude those changes before integration")


def _retire_pennix_scratch(task_dir: Path, repo_root: Path) -> None:
    home = Path.home()
    launcher = home / ".local/bin/pennix"
    if not launcher.exists():
        return
    try:
        # Only the installed owner, never a project executable or an inherited PATH.
        release = launcher.resolve(strict=True)
        data = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share")
        if not data.is_absolute() or ".." in data.parts:
            raise RuntimeError("invalid Lifecycle XDG data directory")
        releases = data / "pennix-lifecycle/releases"
        if release.name != "pennix" or release.parent.parent != releases:
            raise RuntimeError("unrecognized Lifecycle installation")
        if tuple(int(part) for part in release.parent.name.split(".")) < (0, 3, 93):
            return
        result = subprocess.run(
            [str(release), "scratch", "trellis-complete", str(task_dir)],
            cwd=repo_root, text=True, capture_output=True, timeout=10, check=False,
        )
        if result.returncode:
            print(f"[WARN] Pennix scratch retained entries: {(result.stdout or result.stderr).strip()[:1600]}", file=sys.stderr)
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f"[WARN] Pennix scratch cleanup was not verified: {error}", file=sys.stderr)


def cmd_complete_task(args: argparse.Namespace) -> int:
    try:
        task_dir = _task_dir(args.task_dir)
        with _task_lock(task_dir):
            data, meta = _load(task_dir)
            if data.get("status") in {"completed", "cancelled"}:
                raise TaskWorkflowError("TASK_PHASE_TASK_TERMINAL", f"task is already {data['status']}")
            state = _state(meta)
            _require_current_requirements_confirmation(task_dir, state)
            disposition = state.get("closeout_disposition")
            if disposition not in {"delivery_ready", "no_go"}:
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", "Delivery Review and On-Site Closeout Phase must accept delivery_ready or no_go before complete")
            if disposition == "delivery_ready":
                require_current_route_admission(task_dir, state)
            _require_current_accepted_artifacts(task_dir, state)
            _require_current_omissions(task_dir, state)
            readiness_error = task_closeout_readiness(data, disposition)
            if readiness_error:
                raise TaskWorkflowError("TASK_PHASE_CLOSEOUT_REQUIRED", readiness_error)
            _validate_child_dispositions(task_dir, data, disposition, None, from_acceptance=True)
            _assert_delegated_resources_closed(task_dir, data)
            if disposition == "delivery_ready":
                _require_progression_proof(task_dir, state)
            implementation = state["phases"].get(PHASE_IDS[3])
            if isinstance(implementation, dict) and implementation.get("status") == "accepted" and data.get("status") != "in_progress":
                raise TaskWorkflowError("TASK_PHASE_IMPLEMENTATION_NOT_STARTED", "implementation tasks must enter in_progress before complete")
            data["status"] = "completed"
            data["completedAt"] = datetime.now().strftime("%Y-%m-%d")
            from .task_move import relocate_task
            task_dir = relocate_task(get_repo_root(), task_dir, data)
            from .active_task import clear_task_from_sessions
            from .task_continuity import clear_task_runtime_records

            repo_root = get_repo_root()
            clear_task_from_sessions(str(task_dir), repo_root)
            records_cleared = clear_task_runtime_records(repo_root, task_dir.relative_to(repo_root).as_posix())
            run_task_hooks("after_complete", task_dir / FILE_TASK_JSON, repo_root)
        if disposition == "delivery_ready" and records_cleared:
            _retire_pennix_scratch(task_dir, repo_root)
        print(json.dumps({"status": data["status"], "completedAt": data["completedAt"], "runtime_records_cleared": records_cleared}, ensure_ascii=False))
        return 0
    except TaskWorkflowError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1
