"""Approved delegation packages, exact checkout ownership and Git acceptance."""
from __future__ import annotations

import hashlib
import fnmatch
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from typing import NoReturn

from .io import read_json_checked, write_json
from .paths import get_repo_root

MAX_BYTES = 256 * 1024
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def fail(message: str) -> NoReturn:
    from .task_workflow import TaskWorkflowError
    raise TaskWorkflowError("TASK_DELEGATE_WITHHELD", message)


def digest(value) -> str:
    data = value if isinstance(value, bytes) else json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return hashlib.sha256(data).hexdigest()


def read(path: Path) -> dict:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_BYTES:
        fail(f"invalid bounded regular JSON file: {path}")
    value, reason = read_json_checked(path)
    if value is None:
        fail(f"cannot read {path}: {reason}")
    return value


def check_json_size(path: Path, value: dict) -> None:
    rendered = json.dumps(value, indent=2, ensure_ascii=False)
    size = len(rendered.encode("utf8")) + (rendered.count("\n") if os.name == "nt" else 0)
    if size > MAX_BYTES:
        fail(f"bounded JSON output would exceed its readable limit: {path}; previous state preserved")


def save(path: Path, value: dict):
    check_json_size(path, value)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or not write_json(path, value):
        fail(f"could not atomically save {path}; preserve current state")


def runtime_path(root: Path, task_id: str) -> Path:
    # Task filenames and package/protocol IDs have different native contracts.
    if (not isinstance(task_id, str) or not task_id or task_id in {".", ".."}
            or any(char in task_id for char in ("/", "\\", "\0"))):
        fail("unsafe task identity")
    path = root / ".trellis/.runtime/delegation" / task_id / "record.json"
    if path.resolve() != path.absolute():
        fail("redirected delegation runtime")
    return path


def resolve_record(root: Path, task_dir: Path, data: dict):
    """One resolver for current runtime and historical task-meta consumers."""
    path = runtime_path(root, task_dir.name)
    return read(path) if path.exists() else data.get("meta", {}).get("delegated_worktree_execution_record")


def _git_bytes(root: Path, *args: str) -> bytes:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, timeout=30)
    if result.returncode:
        fail(f"Git identity/check failed: {args[0]}")
    return result.stdout


def git(root: Path, *args: str, raw: bool = False) -> str:
    try:
        output = _git_bytes(root, *args).decode("utf8")
    except UnicodeError:
        fail("Git output is not valid UTF-8; cannot validate exact paths")
    return output if raw else output.removesuffix("\n")


def git_paths(root: Path, command: str, *args: str) -> list[str]:
    if command in {"diff", "diff-tree"}:
        args = ("--no-renames", *args)
    return [name for name in git(root, command, "-z", *args, raw=True).split("\0") if name]


def integration_branch_ref(binding: dict) -> str:
    ref = binding.get("integration_ref") or binding["integration_branch"]
    return ref if ref.startswith("refs/heads/") else f"refs/heads/{ref}"


def integration_snapshot(record: dict, result: dict) -> dict:
    tree = Path(record["binding"]["target_locator"])
    tip = git(tree, "rev-parse", "--verify", f"{integration_branch_ref(record['binding'])}^{{commit}}")
    source = result["head_commit"]
    paths = git_paths(tree, "diff", "--name-only", record["binding"]["base_commit"], source)
    different = [name for name in paths if
                 git(tree, "--literal-pathspecs", "ls-tree", "-z", source, "--", name, raw=True)
                 != git(tree, "--literal-pathspecs", "ls-tree", "-z", tip, "--", name, raw=True)]
    return {"head_commit": tip, "tree": git(tree, "rev-parse", f"{tip}^{{tree}}"),
            "different_source_paths": different}


def integration_review_required(record: dict, result: dict, snapshot: dict) -> bool:
    return snapshot["tree"] != git(Path(record["binding"]["target_locator"]),
                                   "rev-parse", f"{result['head_commit']}^{{tree}}")


def require_integration_review(record: dict, result: dict, snapshot: dict, review: dict | None) -> None:
    if review is None and not integration_review_required(record, result, snapshot):
        return
    if not isinstance(review, dict):
        fail("integration tree differs from the tested source; exact path resolutions and passing integration checks required")
    resolutions, checks = review.get("resolutions"), review.get("checks")
    if (not isinstance(resolutions, dict) or set(resolutions) != set(snapshot["different_source_paths"])
            or any(not isinstance(reason, str) or not reason.strip() for reason in resolutions.values())
            or not isinstance(checks, list) or not checks
            or any(not isinstance(check, dict) or check.get("status") != "passed"
                   or not any(isinstance(check.get(key), str) and check[key].strip() for key in ("name", "command"))
                   for check in checks)):
        fail("integration review must resolve every differing source path and identify passing checks on this tree")
    require_package_checks(record, review)


def verify_integrated_delivery(record: dict, result: dict, *, consumer: dict | None = None) -> None:
    tree = Path(record["binding"]["target_locator"])
    accepted = record.get("owner_acceptance", {}).get("integration")
    if accepted is not None and (not isinstance(accepted, dict)
            or any(not isinstance(accepted.get(key), str)
                   or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", accepted[key])
                   for key in ("head_commit", "tree"))):
        fail("accepted integration identity is malformed")
    baseline = accepted["head_commit"] if isinstance(accepted, dict) else result["head_commit"]
    tip = git(tree, "rev-parse", "--verify", f"{integration_branch_ref(record['binding'])}^{{commit}}")
    git(tree, "merge-base", "--is-ancestor", result["head_commit"], baseline)
    git(tree, "merge-base", "--is-ancestor", baseline, tip)
    if accepted and git(tree, "rev-parse", f"{baseline}^{{tree}}") != accepted.get("tree"):
        fail("accepted integration tree identity changed")
    paths = git_paths(tree, "diff", "--name-only", record["binding"]["base_commit"], result["head_commit"])
    changed = [name for name in paths if
               git(tree, "--literal-pathspecs", "ls-tree", "-z", baseline, "--", name, raw=True)
               != git(tree, "--literal-pathspecs", "ls-tree", "-z", tip, "--", name, raw=True)]
    if not changed:
        return
    consumer_paths = set()
    delivery = {"package_id": record["binding"].get("package_id"), "attempt_id": record["attempt_id"],
                "binding_revision": record["binding"]["binding_revision"],
                "head_commit": result["head_commit"], "result_revision": digest(result)}
    frozen = consumer.get("dependency_deliveries", []) if consumer else []
    if consumer and any(all(item.get(key) == value for key, value in delivery.items()) for item in frozen):
        consumer_tree = assert_worktree(consumer)
        if identity(consumer_tree)["common_dir"] == identity(tree)["common_dir"]:
            base = consumer["binding"]["base_commit"]
            head = git(consumer_tree, "rev-parse", "HEAD")
            git(tree, "merge-base", "--is-ancestor", base, head)
            original_tree_preserved = all(
                git(tree, "--literal-pathspecs", "ls-tree", "-z", baseline, "--", name, raw=True)
                == git(tree, "--literal-pathspecs", "ls-tree", "-z", result["head_commit"], "--", name, raw=True)
                for name in paths)
            anchor = result["head_commit"] if original_tree_preserved else baseline
            git(tree, "merge-base", "--is-ancestor", anchor, head)
            consumer_paths = set(git_paths(consumer_tree, "diff", "--name-only", anchor, head))
            validate_source_scope(consumer, head, list(consumer_paths),
                                  git(consumer_tree, "rev-list", f"{base}..{head}").splitlines())
            consumer_paths = {name for name in consumer_paths if
                              git(tree, "--literal-pathspecs", "ls-tree", "-z", head, "--", name, raw=True)
                              == git(tree, "--literal-pathspecs", "ls-tree", "-z", tip, "--", name, raw=True)}
    if any(name not in consumer_paths for name in changed):
        fail("current integration tree no longer preserves the accepted source paths")


def branch_name(root: Path, value: str) -> str:
    name = value.removeprefix("refs/heads/")
    if name.startswith("refs/") or git(root, "check-ref-format", "--branch", name) != name:
        fail("branch must be a literal local branch name or refs/heads/ reference")
    return name



def identity(root: Path) -> dict:
    root = root.resolve(strict=True)
    if Path(git(root, "rev-parse", "--show-toplevel")).resolve() != root:
        fail("target must be the exact checkout root")
    return {"checkout": str(root), "common_dir": str(Path(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).resolve())}


def task_inputs(child_dir: Path, *, require_authorization: bool = True):
    from .task_continuity import assert_task_mutation_allowed, assert_task_safety_allowed
    root = get_repo_root()
    child, parent, state, parent_dir = task_authority(root, child_dir, require_authorization=require_authorization)
    guard = assert_task_mutation_allowed if require_authorization else assert_task_safety_allowed
    guard(root, parent_dir, parent)
    guard(root, child_dir, child)
    return child, parent, state, parent_dir


def task_authority(root: Path, child_dir: Path, *, require_authorization: bool = True):
    """Read authority from the explicit control project without claiming controller ownership."""
    from .task_workflow import _load, _state, implementation_start_ready, TaskWorkflowError
    from .task_utils import is_within_tasks_dir, resolve_task_dir
    if not is_within_tasks_dir(child_dir, root):
        fail("child task must belong to the original control project")
    child, _ = _load(child_dir)
    if not child.get("parent"):
        fail("child must be linked to an authorized controller task")
    parent_dir = resolve_task_dir(child["parent"], root)
    if parent_dir is None or not is_within_tasks_dir(parent_dir, root):
        fail("current parent task is missing from the control project")
    parent, meta = _load(parent_dir)
    if require_authorization and child.get("status") not in {"planning", "in_progress"}:
        raise TaskWorkflowError("TASK_DELEGATE_CHILD_TERMINAL", "child task is terminal")
    if child_dir.name not in parent.get("children", []):
        fail("child links or lifecycle are invalid")
    if require_authorization:
        child_id = child.get("id")
        if not isinstance(child_id, str) or approved_children(root, parent).get(child_id) != child_dir:
            fail("child task ID is ambiguous in this parent; explicitly resolve package ownership before binding")
        try:
            ready = parent.get("status") == "in_progress" and implementation_start_ready(parent, parent_dir)
        except TaskWorkflowError as error:
            if error.code == "TASK_PHASE_ADMISSION_REQUIRED":
                raise TaskWorkflowError("TASK_DELEGATE_ADMISSION_REQUIRED", str(error)) from error
            raise
        if not ready:
            raise TaskWorkflowError("TASK_DELEGATE_IMPLEMENTATION_NOT_AUTHORIZED", "current parent implementation authorization required")
    return child, parent, _state(meta), parent_dir


def approved_children(root: Path, parent: dict) -> dict[str, Path]:
    from .task_workflow import _load
    from .task_utils import resolve_task_dir
    children = {}
    for name in parent.get("children", []):
        child_dir = resolve_task_dir(name, root)
        if child_dir is None:
            fail("cannot establish exact child identity while a linked child is missing")
        child, _ = _load(child_dir)
        key = child.get("id")
        if not isinstance(key, str) or not key or key in children:
            fail("child task ID is ambiguous in this parent; explicitly resolve package ownership before binding")
        children[key] = child_dir
    return children


def require_controller_ownership(root: Path, child_dir: Path, authority) -> None:
    from .task_continuity import ContinuityError, _load_owner, _ownership_path
    child, parent, _, parent_dir = authority
    for directory, data in ((parent_dir, parent), (child_dir, child)):
        relative = directory.relative_to(root).as_posix()
        try:
            owner = _load_owner(_ownership_path(root, relative))
        except ContinuityError as error:
            fail(f"delegated controller ownership is unverified: {error.code}")
        if owner and (owner["task_id"] != (data.get("id") or data.get("name")) or owner["task_path"] != relative
                      or owner["status"] != "consumed"):
            fail("controller ownership is pending or in safety recovery; stop delegated business tools")


def file_ref(task_dir: Path, ref: str | None) -> Path:
    if not isinstance(ref, str) or not ref or Path(ref).is_absolute():
        fail("metadata reference must be a nonempty relative path")
    path = task_dir / ref
    try:
        path.resolve(strict=True).relative_to(task_dir.resolve())
    except (ValueError, OSError):
        fail("metadata reference must stay in the child task")
    if path.resolve() != path.absolute() or not path.is_file() or path.stat().st_size > MAX_BYTES:
        fail("metadata reference must be a bounded regular file")
    return path


def writer_evidence(directory: Path, ref: str) -> dict:
    raw = file_ref(directory, ref).read_bytes()
    try:
        text = raw.decode("utf8")
    except UnicodeError:
        fail("external-writer evidence must be valid UTF-8")
    if not text.strip():
        fail("external-writer evidence must be nonempty; absence of text does not prove stopped writers")
    return {"writer_evidence": text, "writer_evidence_ref": ref, "writer_evidence_revision": digest(raw)}


def verify_writer_evidence(directory: Path, evidence: dict) -> None:
    current = writer_evidence(directory, evidence["writer_evidence_ref"])
    if any(current[key] != evidence[key] for key in current):
        fail("external-writer evidence changed after review; preserve the checkout claim")


def authorization_revision(state: dict) -> str:
    phases = ("goal_exploration_and_requirements", "decision_space_construction_and_merging",
              "solution_design_and_convergence")
    return digest({
        "authorization": state["implementation_authorization"],
        "accepted": {name: state.get("phases", {})[name] for name in phases
                     if state.get("phases", {}).get(name, {}).get("status") == "accepted"},
        "omissions": {name: state.get("skip_records", {})[name] for name in phases
                      if name in state.get("skip_records", {})},
        "complexity_reduction": state.get("complexity_reduction"),
    })


def frozen_input(record: dict, record_path: Path, item: dict) -> dict:
    if any(not isinstance(value, str) or not SAFE_ID.fullmatch(value)
           for value in (record.get("attempt_id"), item.get("id"))) or item.get("stage") not in {"prepare", "execute", "followup"}:
        fail("invalid frozen delegated input identity")
    directory = record_path.parent / "inputs" / record["attempt_id"] / item["id"]
    for field, filename in (("context", "context.json"), ("prompt", "prompt.txt")):
        source = file_ref(directory, filename)
        if item.get(f"{field}_ref") != str(source) or digest(source.read_bytes()) != item.get(f"{field}_sha256"):
            fail("delegated assigned input bytes changed; wait for controller revalidation")
    assigned = read(directory / "context.json")
    if item.get("candidate_policy") and assigned.get("candidate_policy") != item["candidate_policy"]:
        fail("delegated candidate policy differs from the frozen assigned input")
    if (assigned.get("input_id") != item["id"] or assigned.get("stage") != item["stage"]
            or assigned.get("binding") != record["binding"]
            or assigned.get("attempt_id") != record["attempt_id"]
            or assigned.get("agent_id") != record["agent_id"]
            or assigned.get("workspace_id") != record["workspace_id"]
            or assigned.get("target") != record["worktree_path"]
            or assigned.get("execution_permission") != ("preparation" if item["stage"] == "prepare" else "implementation")):
        fail("delegated assigned input identity or permission is stale")
    return assigned


def candidate_paths(record: dict, input_id: str | None = None) -> dict[str, str]:
    attempt = record.get("attempt_id")
    if (not isinstance(attempt, str) or not SAFE_ID.fullmatch(attempt)
            or input_id is not None and (not isinstance(input_id, str) or not SAFE_ID.fullmatch(input_id))):
        fail("invalid candidate attempt or input identity")
    tree = Path(record["worktree_path"]).resolve(strict=True)
    directory = tree
    for name in (".trellis-delegation", attempt, *((input_id,) if input_id is not None else ())):
        directory /= name
        try:
            info = directory.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            fail("redirected or non-directory candidate ancestor")
    paths = {f"{kind}_path": str(directory / f"{kind}.json") for kind in ("ready", "result", "blocked")}
    for file in paths.values():
        target = Path(file)
        try:
            info = target.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            fail("redirected or invalid bounded candidate report")
    return paths


def freeze(root: Path, child_dir: Path, target: Path, branch: str | None, integration: str, settings_ref: str, requirements_ref: str, base_commit: str | None = None, *, target_mode: str | None = None) -> dict:
    child, parent, state, parent_dir = task_inputs(child_dir)
    target_identity = identity(target)
    settings_path, requirements_path = file_ref(child_dir, settings_ref), file_ref(child_dir, requirements_ref)
    settings, requirements = read(settings_path), read(requirements_path)
    if settings.get("version") != 1 or settings.get("provider") != "codex" or settings.get("mode") != "full-access" or not settings.get("model") or not settings.get("effort"):
        fail("settings v1 require explicit codex/model/effort/full-access; resolve defaults through capability first")
    if set(settings) - {"version", "provider", "model", "effort", "mode", "daemon_home", "sandbox", "approval", "reviewer", "context"}:
        fail("unknown settings field")
    if any(settings.get(k, "native_default") != "native_default" for k in ["sandbox", "approval", "reviewer", "context"]):
        fail("bottom-level permissions and context must retain native defaults")
    fields = {"version", "required_rules", "required_skills", "required_tools", "checks", "resources", "allowed_paths", "forbidden_paths", "setup_ref", "teamwork_permission", "reuse_history_visibility"}
    if requirements.get("version") != 1 or set(requirements) - fields or not isinstance(requirements.get("allowed_paths"), list) or not requirements["allowed_paths"]:
        fail("requirements v1 and nonempty allowed_paths required")
    for key in fields - {"version", "setup_ref", "teamwork_permission", "reuse_history_visibility"}:
        if key in requirements and (not isinstance(requirements[key], list) or any(not isinstance(item, str) or not item or "\0" in item for item in requirements[key])):
            fail(f"requirements {key} must contain nonempty strings")
    if requirements.get("teamwork_permission", "none") not in {"none", "read_only"}:
        fail("Teamwork may only be absent or read_only")
    if requirements.get("reuse_history_visibility") not in {None, "accepted_chain"}:
        fail("reuse history visibility must explicitly permit the entire accepted chain")
    if "setup_ref" in requirements:
        file_ref(child_dir, requirements["setup_ref"])
    if not isinstance(branch, str) or not branch:
        fail("child execution branch must be set through the native task interface")
    for ref in [settings_ref, requirements_ref, "prd.md"]:
        file_ref(child_dir, ref)
    clean_branch = branch_name(target, branch) if target_mode else branch
    clean_integration = branch_name(target, integration)
    if not target_mode:
        git(target, "check-ref-format", "--branch", branch)
    if target_mode:
        branch, integration = clean_branch, clean_integration
    if target_mode not in {None, "worktree", "directory"}:
        fail("target mode must be worktree or directory")
    if branch == integration and target_mode != "directory":
        fail("execution branch must differ from integration branch")
    integration_ref = integration if integration.startswith("refs/heads/") else f"refs/heads/{integration}"
    execution_ref = branch if branch.startswith("refs/heads/") else f"refs/heads/{branch}"
    base = base_commit or git(target, "rev-parse", "--verify", "--end-of-options",
                             "HEAD^{commit}" if target_mode == "directory" else f"{integration_ref}^{{commit}}")
    git(target, "rev-parse", "--verify", "--end-of-options", f"{integration_ref}^{{commit}}")
    if target_mode == "directory":
        if git(target, "symbolic-ref", "HEAD") != execution_ref:
            fail("directory target must already be on the approved execution branch; never switch it")
    else:
        git(target, "merge-base", "--is-ancestor", base, integration_ref)
    role = file_ref(root, ".trellis/agents/delegated-worktree-primary-agent.md")
    node_method = file_ref(root, ".trellis/agents/worktree-delegation-node.md")
    authorization = state["implementation_authorization"]
    binding = {"format_version": 2, "parent_task_id": parent["id"], "child_task_id": child["id"], "parent_route_revision": state["task_route_revision"], "parent_contract_revision": authorization["contract_revision"], "approval_ref": authorization["approval_ref"], "target_locator": str(target), "integration_branch": integration, "execution_branch": branch, "base_commit": base, "contract_sha256": digest(file_ref(child_dir, "prd.md").read_bytes()), "role_sha256": digest(role.read_bytes()), "node_method_sha256": digest(node_method.read_bytes()), "setup_sha256": digest(file_ref(child_dir, requirements["setup_ref"]).read_bytes()) if requirements.get("setup_ref") else None, "settings_sha256": digest(settings_path.read_bytes()), "requirements_sha256": digest(requirements_path.read_bytes()), "settings_ref": settings_ref, "requirements_ref": requirements_ref}
    if target_mode:
        binding.update({"format_version": 3, "target_mode": target_mode,
                        "execution_ref": execution_ref, "integration_ref": integration_ref,
                        "parent_task_name": parent_dir.name, "child_task_name": child_dir.name,
                        "parent_authorization_revision": authorization_revision(state)})
        target_identity["git_dir"] = git(target, "rev-parse", "--absolute-git-dir")
    binding["binding_revision"] = digest(binding)
    return {"binding": binding, "target_identity": target_identity, "settings": settings, "requirements": requirements}


def attach_package(child_dir: Path, frozen: dict, package_ref: str, package_id: str | None = None) -> dict:
    """The package file is part of the parent's accepted artifact, not new authority."""
    _, _, state, parent_dir = task_inputs(child_dir)
    return accepted_package(parent_dir, state, frozen, package_ref, package_id)


def accepted_package(parent_dir: Path, state: dict, frozen: dict, package_ref: str, package_id: str | None = None) -> dict:
    accepted = state["phases"].get("solution_design_and_convergence", {})
    refs = accepted.get("artifact_refs", []) if accepted.get("status") == "accepted" else []
    # An omitted design can bind its package attachment in the accepted requirements.
    if not accepted or accepted.get("status") == "skipped":
        requirements_phase = state["phases"].get("goal_exploration_and_requirements", {})
        refs = requirements_phase.get("artifact_refs", []) if requirements_phase.get("status") == "accepted" else []
    if package_ref not in refs:
        fail("package attachment must be included in the accepted parent contract artifact")
    attachment = file_ref(parent_dir, package_ref)
    manifest = read(attachment)
    if (manifest.get("version") != 1 or set(manifest) - {"version", "packages", "max_active"}
            or not isinstance(manifest.get("packages"), list) or not manifest["packages"]):
        fail("approved package attachment v1 requires a nonempty packages list")
    maximum = manifest.get("max_active")
    if maximum is not None and (type(maximum) is not int or maximum < 1):
        fail("max_active must be a positive integer")
    packages = {}
    required = {"id", "child_task_id", "target_mode", "target_repo", "execution_branch",
                "integration_branch", "contract_sha256", "requirements_sha256", "dependencies"}
    for item in manifest["packages"]:
        if (not isinstance(item, dict) or not required.issubset(item)
                or set(item) - required - {"exclusive_resources"}
                or not isinstance(item["id"], str) or not SAFE_ID.fullmatch(item["id"])
                or item["id"] in packages):
            fail("package identity or fields are invalid/duplicated")
        for key in required - {"dependencies"}:
            if not isinstance(item[key], str) or not item[key]:
                fail("package fields must be nonempty strings")
        for key in ("dependencies", "exclusive_resources"):
            values = item.get(key, [])
            if (not isinstance(values, list) or any(not isinstance(value, str) or not value for value in values)
                    or len(values) != len(set(values))):
                fail(f"package {key} must contain unique nonempty strings")
        if item["target_mode"] not in {"worktree", "directory"} or not Path(item["target_repo"]).is_absolute():
            fail("package target mode/path is invalid")
        if any(not re.fullmatch(r"[0-9a-f]{64}", item[key]) for key in ("contract_sha256", "requirements_sha256")):
            fail("package revisions must identify exact approved bytes")
        packages[item["id"]] = item
    visited, visiting = set(), set()

    def visit(key):
        if key not in packages or key in visiting:
            fail("package dependencies contain an unknown identity or cycle")
        if key in visited:
            return
        visiting.add(key)
        for dependency in packages[key]["dependencies"]:
            if dependency != key and dependency in packages and packages[dependency]["child_task_id"] == packages[key]["child_task_id"]:
                fail("a package cannot depend on another package of the same child; use distinct approved child tasks")
            visit(dependency)
        visiting.remove(key)
        visited.add(key)

    for key in packages:
        visit(key)
    binding = frozen["binding"]
    matches = [item for item in packages.values()
               if item["child_task_id"] == binding["child_task_id"]
               and (package_id is None or item["id"] == package_id)]
    if len(matches) != 1:
        fail("approved child package must match exactly; select --package-id if ambiguous")
    item = matches[0]
    expected = {"target_repo": binding["target_locator"], **{key: binding[key] for key in (
        "target_mode", "execution_branch", "integration_branch", "contract_sha256", "requirements_sha256")}}
    if any((branch_name(Path(binding["target_locator"]), item[key]) if key in {"execution_branch", "integration_branch"}
            else item[key]) != value for key, value in expected.items()):
        fail("approved package target, branch or child revisions do not match")
    binding.update({"package_ref": package_ref, "package_id": item["id"],
                    "package_sha256": digest(attachment.read_bytes())})
    binding["binding_revision"] = digest({key: value for key, value in binding.items() if key != "binding_revision"})
    frozen["package"] = item
    frozen["package_manifest"] = manifest
    return frozen


def dependency_delivery(root: Path, producer: dict, child_dir: Path, *, consumer: dict | None = None) -> dict:
    from .task_workflow import _assert_delegated_record_closed
    from .worktree_delegation_messages import candidate, input_candidates
    _assert_delegated_record_closed(child_dir.name, producer)
    binding = producer["binding"]
    acceptance = producer.get("owner_acceptance")
    closure = producer["closure_evidence"]
    if not isinstance(acceptance, dict):
        fail("business dependency has no exact owner-accepted delivery")
    takeover = acceptance.get("origin") == "owner_takeover"
    source = closure.get("owner_result") if takeover else producer.get("result_evidence")
    if (not isinstance(source, dict) or source.get("remaining") != []
            or source.get("attempt_id") != producer["attempt_id"]
            or source.get("binding_revision") != binding["binding_revision"]
            or source.get("kind") != ("owner_result" if takeover else "result")
            or not isinstance(source.get("head_commit"), str)
            or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", source["head_commit"])):
        fail("business dependency has no complete accepted result")
    expected = {"version": 1, "attempt_id": producer["attempt_id"],
                "binding_revision": binding["binding_revision"],
                "head_commit": source.get("head_commit"), "result_revision": digest(source)}
    if (any(acceptance.get(key) != value for key, value in expected.items())
            or not isinstance(source.get("source_commits"), list)
            or acceptance.get("source_commits") != source["source_commits"]):
        fail("business dependency acceptance does not identify its original result")
    accepted = read(file_ref(child_dir, acceptance.get("acceptance_ref")))
    if takeover:
        if accepted != source:
            fail("business dependency owner result changed after acceptance")
    else:
        expected["input_candidates_revision"] = closure.get("input_candidates_revision")
        for key in ("integration", "integration_review"):
            if key in acceptance:
                expected[key] = acceptance[key]
        if acceptance.get("input_candidates_revision") != expected["input_candidates_revision"]:
            fail("business dependency acceptance does not bind its complete input candidates")
        for item in producer.get("inputs", []):
            frozen_input(producer, runtime_path(root, child_dir.name), item)
        reports = input_candidates(producer)
        ordered = [reports.get(item["id"]) for item in producer.get("inputs", [])]
        if (not ordered or any(item is None for item in ordered)
                or digest(ordered) != closure.get("input_candidates_revision")
                or candidate(producer, "result", current_head=False, reports=reports) != source
                or accepted != expected):
            fail("business dependency input or acceptance evidence changed")
    verify_integrated_delivery(producer, source, consumer=consumer)
    delivery = {"package_id": binding["package_id"], "child_task_name": child_dir.name,
                **{key: expected[key] for key in ("attempt_id", "binding_revision", "head_commit", "result_revision")}}
    if "integration" in acceptance:
        delivery["integration"] = acceptance["integration"]
    return delivery


def package_admission(root: Path, child_dir: Path, record: dict, path: Path, *, allocate=False, authority=None):
    _, parent, state, _ = authority if authority is not None else task_inputs(child_dir)
    admission = state.get("route_dependency_admission") or {}
    if (admission.get("admission_state") != "ready"
            or admission.get("task_route_revision") != state["task_route_revision"]
            or not admission.get("evidence_refs")
            or not {"pennix-lifecycle", "paseo", "git"}.issubset(admission.get("dependencies", []))):
        fail("current evidenced Lifecycle/Paseo/Git admission is required")
    if record["binding"].get("format_version") != 3:
        return
    siblings = [read(other) for other in path.parent.parent.glob("*/record.json") if other != path]
    children = approved_children(root, parent)
    binding = record["binding"]
    manifest = {item["id"]: item for item in record["package_manifest"]["packages"]}
    original = record.get("dependency_deliveries")
    if original is not None and (not isinstance(original, list) or any(not isinstance(item, dict) for item in original)):
        fail("frozen business dependency identities are malformed")
    if original is None and record["package"]["dependencies"] and any(
            item["stage"] != "prepare" for item in record.get("inputs", [])):
        fail("business dependency version was not frozen before execution; retain the original attempt")
    deliveries = []
    dependencies = []
    for package_id in record["package"]["dependencies"]:
        approved = manifest.get(package_id)
        producer_child = children.get(approved["child_task_id"]) if approved else None
        if approved is None or producer_child is None:
            fail("business dependency has no exact approved child task")
        expected = {key: binding.get(key) for key in (
            "parent_task_id", "parent_task_name", "parent_route_revision",
            "parent_contract_revision", "parent_authorization_revision", "approval_ref",
            "package_ref", "package_sha256")}
        expected.update(package_id=package_id, child_task_id=approved["child_task_id"],
                        child_task_name=producer_child.name, target_locator=approved["target_repo"],
                        **{key: approved[key] for key in (
                            "target_mode", "execution_branch", "integration_branch",
                            "contract_sha256", "requirements_sha256")})
        for key in ("execution_branch", "integration_branch"):
            expected[key] = branch_name(Path(approved["target_repo"]), approved[key])
        matches = [item for item in siblings
                   if all(item.get("binding", {}).get(key) == value for key, value in expected.items())
                   and item.get("package") == approved and item.get("status") == "retired"
                   and item.get("closure_evidence", {}).get("disposition") == "integrated"]
        prior = next((item for item in original or [] if item.get("package_id") == package_id), None)
        if not matches and prior is not None:
            attempt = prior.get("attempt_id")
            if not isinstance(attempt, str) or not SAFE_ID.fullmatch(attempt):
                fail("business dependency has an invalid frozen attempt identity")
            historical = runtime_path(root, producer_child.name).with_name(f"retired-{attempt}.json")
            if historical.exists():
                producer = read(historical)
                if (all(producer.get("binding", {}).get(key) == value for key, value in expected.items())
                        and producer.get("package") == approved and producer.get("status") == "retired"
                        and producer.get("closure_evidence", {}).get("disposition") == "integrated"):
                    matches.append(producer)
        if len(matches) != 1:
            fail("business dependency has no exact owner-accepted delivery")
        producer = matches[0]
        delivery = dependency_delivery(root, producer, producer_child, consumer=record)
        if prior is not None and prior != delivery:
            fail("business dependency delivery was replaced; do not silently consume another version")
        deliveries.append(delivery)
        producer_tree = Path(producer["binding"]["target_locator"])
        producer_identity = identity(producer_tree)
        if producer_identity["common_dir"] != producer.get("target_identity", {}).get("common_dir"):
            fail("business dependency Git identity changed after acceptance")
        commit = producer["owner_acceptance"]["head_commit"]
        git(producer_tree, "merge-base", "--is-ancestor", commit, integration_branch_ref(producer["binding"]))
        if producer_identity["common_dir"] == record["target_identity"]["common_dir"]:
            dependencies.append(matches[0]["owner_acceptance"])
    if original is not None and original != deliveries:
        fail("business dependency set changed after its original admission")
    record["dependency_deliveries"] = deliveries
    record["dependency_heads"] = [(item.get("integration") or {}).get("head_commit") or item["head_commit"]
                                  for item in dependencies]
    record["dependency_commits"] = sorted({commit for item in dependencies for commit in item["source_commits"]})
    if allocate:
        active = [item for item in siblings if item.get("status") not in {"bound", "retired"}]
        maximum = record["package_manifest"].get("max_active")
        if maximum and sum(item.get("binding", {}).get("parent_task_id") == record["binding"]["parent_task_id"]
                           for item in active) >= maximum:
            fail("approved package capacity is occupied")
        exclusive = set(record["package"].get("exclusive_resources", []))
        if any(exclusive.intersection(item.get("package", {}).get("exclusive_resources", [])) for item in active):
            fail("an explicitly exclusive resource is occupied")


def checkout_claim(record: dict, path: Path, *, release=False, check=False, retirement_pending=False):
    """The actual git-dir provides exclusion even between different controller roots."""
    tree = Path(record.get("worktree_path") or record["binding"]["target_locator"])
    directory = (Path(record["checkout_git_dir"]) if record.get("checkout_git_dir")
                 else Path(git(tree, "rev-parse", "--absolute-git-dir")))
    if (release or check) and not tree.exists() and record["binding"].get("target_mode") == "worktree":
        pointer = directory / "gitdir"
        if pointer.is_file():
            checkout = Path(pointer.read_text(encoding="utf8").strip())
            if checkout.is_absolute() and checkout.parent != tree and checkout.exists():
                fail("recorded checkout moved; verify its actual path and preserve the claim")
    if record.get("checkout_git_dir") and not release and not retirement_pending and tree.is_dir() \
            and git(tree, "rev-parse", "--absolute-git-dir") != str(directory):
        fail("active checkout git-dir differs from its recorded ownership claim")
    if directory.resolve() != directory:
        fail("checkout git-dir ownership path was redirected")
    if (release or check) and not directory.exists() and record.get("native_closure"):
        if retirement_pending and tree.exists():
            fail("checkout changed while retirement was pending; preserve the native mapping")
        record["claim_missing_after_native_closure"] = True
        record["checkout_claim_observation"] = {"state": "git_dir_missing", "release_proven": False}
        return False
    if retirement_pending and not directory.is_dir():
        fail("recorded checkout git-dir is unavailable; do not recreate it during retirement")
    if not (release or check) and not directory.is_dir():
        fail("recorded checkout git-dir is unavailable; do not recreate it for a claim")
    if not (release or check):
        record["checkout_git_dir"] = str(directory)
    claim = directory / "trellis-delegation-owner.json"
    from .task_continuity import _record_lock
    owner = {key: record[key] for key in ("control_project_id", "attempt_id")}
    owner.update({"record_ref": str(path), "binding_revision": record["binding"]["binding_revision"]})
    if (any(not isinstance(owner[key], str) or not SAFE_ID.fullmatch(owner[key])
            for key in ("control_project_id", "attempt_id")) or len(owner["control_project_id"]) > 64):
        fail("unsafe checkout release identity")
    released = directory / f"trellis-delegation-released-{owner['attempt_id']}-{owner['control_project_id']}.json"
    with _record_lock(claim):
        proven = released.exists() or released.is_symlink()
        if proven and read(released) != owner:
            fail("checkout release receipt belongs to a different binding; preserve it")
        if claim.exists() or claim.is_symlink():
            if read(claim) != owner:
                record["checkout_claim_observation"] = {"state": "foreign", "release_proven": proven}
                if retirement_pending:
                    return False
                fail("another controller owns this checkout; death/idle does not release ownership")
            record["checkout_claim_observation"] = {"state": "owned", "release_proven": False}
            if release:
                # Move the exact claim under the same lock so a crash cannot turn
                # a release into an indistinguishable manually missing claim.
                claim.replace(released)
                record["checkout_claim_observation"] = {"state": "released", "release_proven": True}
            return True
        elif release or check:
            record["checkout_claim_observation"] = {"state": "released" if proven else "missing",
                                                    "release_proven": proven}
            if not retirement_pending:
                fail("checkout ownership claim is missing; preserve resources")
            return False
        else:
            if proven:
                released.unlink()
            save(claim, owner)
            record["checkout_claim_observation"] = {"state": "owned", "release_proven": False}
            return True


def reuse_source(root: Path, task_ref: str, record: dict) -> tuple[dict, Path]:
    from .task_workflow import _task_dir, _assert_delegated_record_closed
    previous_dir = _task_dir(task_ref)
    previous_path = runtime_path(root, previous_dir.name)
    reference = record.get("reuse_source")
    if reference and reference["record_ref"] != str(previous_path):
        attempt_id = reference.get("attempt_id")
        if not isinstance(attempt_id, str) or not re.fullmatch(r"[0-9a-f]{32}", attempt_id):
            fail("reuse source attempt identity is invalid")
        previous_path = previous_path.with_name(f"retired-{attempt_id}.json")
        if reference["record_ref"] != str(previous_path):
            fail("reuse source must be the exact current or retired controller record")
    previous = _read_bound_record(root, previous_dir, previous_path)
    if reference and digest({key: value for key, value in previous.items() if key != "reused_by"}) != reference.get("source_revision"):
        fail("accepted reuse source changed after binding")
    _assert_delegated_record_closed(previous_dir.name, previous)
    binding = previous["binding"]
    if (binding.get("format_version") != 3 or previous.get("quarantined") or previous.get("reused_by")
            or previous.get("archive_receipt")
            or not previous.get("owner_acceptance")
            or previous["owner_acceptance"].get("origin") == "owner_takeover"
            or previous.get("independent_foreign_turns")
            or any(item.get("foreign_input") for item in previous.get("inputs", []))
            or any(item.get("delivery") != "consumed" for item in previous.get("inputs", []))
            or previous.get("settings") != record["settings"]
            or binding.get("role_sha256") != record["binding"]["role_sha256"]
            or binding.get("node_method_sha256") != record["binding"]["node_method_sha256"]
            or previous.get("worktree_path") != record["binding"]["target_locator"]
            or binding.get("execution_branch") != record["binding"]["execution_branch"]):
        fail("reuse requires a normally accepted, closed, same-checkout agent with identical runtime/role configuration")
    acceptance = previous["owner_acceptance"]
    if (record["requirements"].get("reuse_history_visibility") != "accepted_chain"
            or not acceptance.get("timeline_endpoint") or not acceptance.get("native_session_id")
            or not isinstance(previous.get("launch_tools"), dict)
            or not previous.get("checkout_git_dir")
            or binding.get("setup_sha256") != record["binding"].get("setup_sha256")
            or any(previous["requirements"].get(key, [] if key != "teamwork_permission" else "none")
                   != record["requirements"].get(key, [] if key != "teamwork_permission" else "none")
                   for key in ("required_tools", "allowed_paths", "forbidden_paths", "teamwork_permission"))):
        fail("reuse requires accepted history visibility, original session/endpoint and identical launch authority")
    assert_worktree(previous)
    locator = root / ".trellis/.runtime/delegation-agents" / previous["agent_id"] / "context.json"
    expected = {"version": 1, "kind": "delegation_agent_locator", "agent_id": previous["agent_id"],
                "context_ref": str(previous_path.with_name("context.json"))}
    if read(locator) != expected:
        fail("prior agent has no exact stable context locator; do not change its launch environment")
    return previous, previous_path


def _read_bound_record(root: Path, child_dir: Path, path: Path) -> dict:
    record = read(path)
    b = record["binding"]
    child, parent, _, _ = task_inputs(child_dir, require_authorization=False)
    if record.get("control_project_id") != digest(str(root).encode()) or b.get("parent_task_id") != parent["id"] or b.get("child_task_id") != child["id"] or b.get("binding_revision") != digest({k: v for k, v in b.items() if k != "binding_revision"}):
        fail("existing controller/target binding identity does not match; preserve resources")
    return record


def current(root: Path, child_dir: Path, *, require_authorization: bool = True) -> tuple[dict, Path]:
    path = runtime_path(root, child_dir.name)
    if not require_authorization:
        return _read_bound_record(root, child_dir, path), path
    record = read(path)
    b = record["binding"]
    if b.get("format_version") not in {2, 3}:
        fail("incomplete legacy binding; inspect/interrupt and retain the old attempt before rebinding")
    frozen = freeze(root, child_dir, Path(b["target_locator"]), b["execution_branch"], b["integration_branch"], b["settings_ref"], b["requirements_ref"], b["base_commit"], target_mode=b.get("target_mode"))
    if b.get("package_ref"):
        attach_package(child_dir, frozen, b["package_ref"], b["package_id"])
    if frozen != {k: record[k] for k in frozen}:
        fail("frozen input or target identity changed; preserve current attempt and rebind only after closure")
    return record, path


def assert_worktree(record: dict):
    tree = Path(record["worktree_path"])
    actual = identity(tree)
    binding = record["binding"]
    if actual["common_dir"] != record["target_identity"]["common_dir"] or git(tree, "symbolic-ref", "HEAD") != binding.get("execution_ref", f"refs/heads/{binding['execution_branch']}"):
        fail("native worktree identity does not match current binding")
    if binding.get("target_mode") == "directory" and str(tree.resolve()) != binding["target_locator"]:
        fail("directory workspace must reuse the exact bound checkout")
    if binding.get("target_mode") == "directory" and git(tree, "rev-parse", "--absolute-git-dir") != record["target_identity"]["git_dir"]:
        fail("directory git-dir identity changed")
    if record.get("checkout_git_dir") and git(tree, "rev-parse", "--absolute-git-dir") != record["checkout_git_dir"]:
        fail("execution checkout git-dir identity changed; preserve the original claim")
    if binding.get("target_mode") == "worktree" and (
            actual["checkout"] == binding["target_locator"]
            or git(tree, "rev-parse", "--absolute-git-dir") == record["target_identity"].get("git_dir")):
        fail("native worktree must be independent of the bound source checkout")
    git(tree, "merge-base", "--is-ancestor", record["binding"]["base_commit"], "HEAD")
    return tree


def workspace_checkout(record: dict, workspace: dict) -> Path:
    expected = record.get("workspace_id") or record.get("workspace_creation_id")
    if (not expected or workspace.get("id") != expected
            or not isinstance(workspace.get("workspaceDirectory"), str)
            or not Path(workspace["workspaceDirectory"]).is_absolute()):
        fail("native workspace has no matching original creation identity; preserve intent")
    tree = Path(workspace["workspaceDirectory"]).resolve(strict=True)
    assert_worktree({**record, "worktree_path": str(tree)})
    return tree


def creation_failure(record: dict, observed: dict, kind: str) -> dict | None:
    if "creation_failure" not in observed:
        return None
    key = record.get(f"{kind}_creation_key")
    expected = {"kind": kind, "idempotencyKey": key, "phase": "failed",
                "failedStage": kind, "outcomeUnknown": False,
                "agentId": record.get("agent_id") if kind == "agent" else None,
                "workspaceId": record.get("workspace_id") if kind == "agent" else record.get("workspace_creation_id")}
    proof = observed["creation_failure"]
    resource = expected["agentId"] if kind == "agent" else expected["workspaceId"]
    if (not isinstance(key, str) or not key or not isinstance(resource, str) or not resource or not isinstance(proof, dict)
            or any(proof.get(field) != value for field, value in expected.items())
            or proof.get("outcomeUnknown") is not False
            or type(proof.get("revision")) is not int or proof["revision"] < 0):
        fail("native creation terminal proof does not match the original request; preserve intent")
    return {**expected, "revision": proof["revision"]}


def checkout_path_matches(record: dict, value, native_key: str) -> bool:
    if not isinstance(value, str) or not Path(value).is_absolute():
        return False
    tree, reported = Path(record["worktree_path"]), Path(value)
    if tree.exists():
        try:
            return reported.resolve(strict=True) == tree.resolve(strict=True)
        except OSError:
            return False
    return value == record.get(native_key, record["worktree_path"]) and not reported.exists()


def scope_reaches(record: dict, relative: str) -> bool:
    """Prove disjoint literal prefixes; uncertain glob intersections remain occupied."""
    forbidden = record["requirements"].get("forbidden_paths", [])
    if any(pattern in {"*", "**"} for pattern in forbidden):
        return False
    excluded = any(fnmatch.fnmatchcase(relative, pattern) for pattern in forbidden)
    excluded_tree = any(pattern in {relative + "/*", relative + "/**"} or (
        pattern.endswith("/**") and not re.search(r"[*?\[]", pattern[:-3])
        and relative.startswith(pattern[:-3] + "/")) for pattern in forbidden)
    if excluded and excluded_tree:
        return False
    for pattern in record["requirements"]["allowed_paths"]:
        wildcard = re.search(r"[*?\[]", pattern)
        prefix = pattern[:wildcard.start()] if wildcard else pattern
        if relative.startswith(prefix) or prefix.startswith(relative + "/"):
            return True
    return False


def writer_overlaps(record: dict, checkout: Path) -> bool:
    target = Path(record["binding"]["target_locator"])
    directory = record["binding"].get("target_mode") == "directory"
    related = checkout == target or checkout in target.parents or target in checkout.parents
    if not checkout.is_dir():
        if related:
            fail("cannot verify a potential target writer checkout; preserve native resources")
        return False
    probe = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=checkout,
                           capture_output=True, timeout=30)
    if probe.returncode:
        if related or (checkout / ".git").exists():
            fail("cannot verify a potential target writer checkout; preserve native resources")
        return False
    try:
        other = Path(probe.stdout.decode("utf8").removesuffix("\n")).resolve()
    except UnicodeError:
        fail("writer checkout path is not representable")
    if (identity(other)["common_dir"] == record["target_identity"]["common_dir"]
            and git(other, "branch", "--show-current") == record["binding"]["execution_branch"]):
        return True
    if directory:
        if other == target or other in target.parents:
            return True
        if target in other.parents:
            return scope_reaches(record, other.relative_to(target).as_posix())
    return False


def _gitlinks(tree: Path) -> dict[str, str]:
    links = {}
    for entry in _git_bytes(tree, "ls-files", "--stage", "-z").split(b"\0"):
        header, _, name = entry.partition(b"\t")
        if not header.startswith(b"160000 "):
            continue
        fields = header.split()
        if len(fields) != 3 or fields[2] != b"0":
            fail("submodule index is unresolved; preserve the checkout")
        try:
            links[name.decode("utf8")] = fields[1].decode("ascii")
        except UnicodeError:
            fail("submodule identity is not representable; preserve the checkout")
    return links


def _clean_gitlinks(tree: Path, links: dict[str, str]) -> None:
    pending = [(tree / name, commit) for name, commit in links.items()]
    visited = set()
    while pending:
        module, expected = pending.pop()
        if module.is_symlink() or not module.is_dir():
            fail("submodule checkout is unavailable or redirected")
        actual = identity(module)
        git_dir = git(module, "rev-parse", "--absolute-git-dir")
        if git_dir in visited or actual["checkout"] != str(module.resolve()):
            fail("submodule checkout identity is repeated or ambiguous")
        visited.add(git_dir)
        if (git(module, "rev-parse", "HEAD") != expected
                or git(module, "status", "--porcelain", "-z", "--untracked-files=all",
                       "--ignore-submodules=none", raw=True)):
            fail("submodule has unpreserved source, index or HEAD changes")
        pending.extend((module / name, commit) for name, commit in _gitlinks(module).items())


def source_clean(record: dict, path: Path | None = None):
    tree = Path(record.get("worktree_path") or record["binding"]["target_locator"])
    links = _gitlinks(tree)
    selected = {name: commit for name, commit in links.items() if scope_reaches(record, name)}
    changed = git_paths(tree, "diff", "--name-only", "--ignore-submodules=none")
    if (git_paths(tree, "diff", "--name-only", "--cached", "--ignore-submodules=none")
            or any(name not in links or name in selected for name in changed)):
        fail("source worktree has unpreserved changes")
    _clean_gitlinks(tree, selected)
    known = [record]
    if path:
        for other in path.parent.parent.glob("*/*.json"):
            if other == path:
                continue
            historical = read(other)
            if (historical.get("status") == "retired"
                    and historical.get("worktree_path") == str(tree)
                    and historical.get("closure_evidence")):
                known.append(historical)
    validate_report_files(tree, known, git_paths(tree, "ls-files", "--others", "--exclude-standard"))


def validate_report_files(tree: Path, records: list[dict], names: list[str]) -> None:
    """Validate exact report mappings without asserting delivery or source acceptance."""
    reports = {}
    for owner in records:
        attempt = owner.get("attempt_id")
        if not attempt:
            continue
        inputs = owner.get("inputs", []) if owner["binding"].get("format_version") == 3 else [None]
        for item in inputs:
            directory = Path(".trellis-delegation") / attempt
            if item:
                directory /= item["id"]
            for kind in ("ready", "result", "blocked"):
                reports[(directory / f"{kind}.json").as_posix()] = (owner, item, kind)
    for name in names:
        if name not in reports:
            fail("source worktree has unpreserved untracked files")
        owner, item, kind = reports[name]
        report_path = tree / name
        if report_path.resolve() != report_path.absolute():
            fail("redirected candidate report")
        value = read(report_path)
        if (value.get("attempt_id") != owner["attempt_id"] or value.get("kind") != kind
                or value.get("binding_revision") != owner["binding"]["binding_revision"]
                or value.get("agent_id") != owner.get("agent_id")
                or value.get("workspace_id") != owner.get("workspace_id")
                or value.get("version") != (2 if item else 1)
                or (item and (not isinstance(value.get("input_ids"), list) or item["id"] not in value["input_ids"]))):
            fail("untracked report does not match an exactly mapped candidate")


def validate_source_scope(record: dict, head: str, changed: list[str], commits: list[str]) -> None:
    tree = Path(record["worktree_path"])
    req = record["requirements"]
    def allowed_path(name):
        return (not name.startswith((".trellis-delegation/", ".trellis/tasks/", ".trellis/.runtime/"))
                and any(fnmatch.fnmatchcase(name, pattern) for pattern in req["allowed_paths"])
                and not any(fnmatch.fnmatchcase(name, pattern) for pattern in req.get("forbidden_paths", [])))

    def inherited_path(name):
        current = git(tree, "--literal-pathspecs", "ls-tree", "-z", head, "--", name, raw=True)
        return any(current == git(tree, "--literal-pathspecs", "ls-tree", "-z", dependency, "--", name, raw=True)
                   for dependency in record.get("dependency_heads", []))

    if any(not allowed_path(name) and not inherited_path(name) for name in changed):
        fail("source changes exceed the authorized paths")
    dependencies = set(record.get("dependency_commits", []))
    for commit in commits:
        if commit in dependencies:
            continue
        parents = git(tree, "rev-list", "--parents", "-n", "1", commit).split()[1:]
        if len(parents) > 1:
            # Approved parent history is checked separately; combined diffs retain merge resolutions.
            paths = git_paths(tree, "diff-tree", "--cc", "--no-commit-id", "--name-only", "-r", commit)
        else:
            paths = git_paths(tree, "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", commit)
        if any(p.startswith((".trellis-delegation/", ".trellis/tasks/", ".trellis/.runtime/")) for p in paths):
            fail("source history modifies protected controller/runtime facts")
        if any(not allowed_path(name) for name in paths):
            fail("source commit history exceeds the authorized paths")


def clean_result(record: dict, result: dict, path: Path | None = None):
    tree = assert_worktree(record)
    base, head = record["binding"]["base_commit"], result["head_commit"]
    changed = git_paths(tree, "diff", "--name-only", base, head)
    commits = git(tree, "rev-list", f"{base}..{head}").splitlines()
    if set(changed) != set(result.get("changed_paths", [])) or set(commits) != set(result.get("source_commits", [])):
        fail("result commits/paths do not match native Git")
    validate_source_scope(record, head, changed, commits)
    source_clean(record, path)
    if not isinstance(result.get("checks"), list) or not isinstance(result.get("remaining"), list):
        fail("result checks/remaining required")
    return changed


def require_package_checks(record: dict, result: dict) -> None:
    required = record["requirements"].get("checks", [])
    if not required:
        return
    by_command = {}
    for check in result["checks"]:
        if not isinstance(check, dict):
            continue
        identifiers = {identifier for identifier in (check.get("command"), check.get("name"))
                       if isinstance(identifier, str) and identifier in required}
        if len(identifiers) > 1:
            fail("one check record cannot satisfy two distinct approved checks through aliases")
        for identifier in identifiers:
            by_command.setdefault(identifier, set()).add(str(check.get("status")))
    missing = [check for check in required if by_command.get(check) != {"passed"}]
    if missing:
        fail("explicit passing evidence is required for approved checks: " + ", ".join(missing))


def require_preparation(record: dict, ready: dict) -> None:
    observations = ready.get("observations")
    if not isinstance(observations, dict):
        fail("preparation requires actual rule, tool, Git and settings observations")
    tree = Path(record["worktree_path"]).resolve()
    if observations.get("git") != {"checkout": str(tree), "head_commit": record["binding"]["base_commit"]}:
        fail("preparation Git evidence must identify the exact approved checkout and HEAD")
    settings = {key: record["settings"][key] for key in ("provider", "model", "effort", "mode")}
    if observations.get("settings") != settings:
        fail("preparation settings evidence must identify the approved runtime selection")
    for requirement, group in (("required_rules", "rules"), ("required_skills", "skills"),
                               ("required_tools", "tools")):
        values = observations.get(group, {})
        if not isinstance(values, dict):
            fail(f"preparation {group} observations must identify each required item")
        for name in record["requirements"].get(requirement, []):
            proof = values.get(name)
            if (not isinstance(proof, dict) or proof.get("status") != "passed"
                    or any(not isinstance(proof.get(key), str) or not proof[key].strip()
                           for key in ("locator", "summary"))
                    or group == "tools" and (
                        proof.get("checkout") != str(tree)
                        or not isinstance(proof.get("probe"), str) or not proof["probe"].strip())):
                fail(f"preparation has no passing source/probe evidence for required {group}: {name}")
