"""Approved delegation packages, exact checkout ownership and Git acceptance."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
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


def save(path: Path, value: dict):
    rendered = json.dumps(value, indent=2, ensure_ascii=False)
    size = len(rendered.encode("utf8")) + (rendered.count("\n") if os.name == "nt" else 0)
    if size > MAX_BYTES:
        fail(f"bounded JSON output would exceed its readable limit: {path}; previous state preserved")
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


def git(root: Path, *args: str, raw: bool = False) -> str:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, encoding="utf8", timeout=30)
    if result.returncode:
        fail(f"Git identity/check failed: {args[0]}")
    return result.stdout if raw else result.stdout.strip()


def git_paths(root: Path, command: str, *args: str) -> list[str]:
    return [name for name in git(root, command, "-z", *args, raw=True).split("\0") if name]


def integration_branch_ref(binding: dict) -> str:
    ref = binding.get("integration_ref") or binding["integration_branch"]
    return ref if ref.startswith("refs/heads/") else f"refs/heads/{ref}"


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
    from .task_workflow import _load, _task_dir, _state, implementation_start_ready, TaskWorkflowError
    from .task_continuity import assert_task_mutation_allowed, assert_task_safety_allowed
    child, _ = _load(child_dir)
    if not child.get("parent"):
        fail("child must be linked to an authorized controller task")
    parent_dir = _task_dir(child["parent"])
    parent, meta = _load(parent_dir)
    if require_authorization and child.get("status") not in {"planning", "in_progress"}:
        raise TaskWorkflowError("TASK_DELEGATE_CHILD_TERMINAL", "child task is terminal")
    if child_dir.name not in parent.get("children", []):
        fail("child links or lifecycle are invalid")
    guard = assert_task_mutation_allowed if require_authorization else assert_task_safety_allowed
    guard(get_repo_root(), parent_dir, parent)
    guard(get_repo_root(), child_dir, child)
    if require_authorization:
        try:
            ready = parent.get("status") == "in_progress" and implementation_start_ready(parent, parent_dir)
        except TaskWorkflowError as error:
            if error.code == "TASK_PHASE_ADMISSION_REQUIRED":
                raise TaskWorkflowError("TASK_DELEGATE_ADMISSION_REQUIRED", str(error)) from error
            raise
        if not ready:
            raise TaskWorkflowError("TASK_DELEGATE_IMPLEMENTATION_NOT_AUTHORIZED", "current parent implementation authorization required")
    return child, parent, _state(meta), parent_dir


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


def freeze(root: Path, child_dir: Path, target: Path, branch: str | None, integration: str, settings_ref: str, requirements_ref: str, base_commit: str | None = None, *, target_mode: str | None = None) -> dict:
    child, parent, state, _ = task_inputs(child_dir)
    target_identity = identity(target)
    settings_path, requirements_path = file_ref(child_dir, settings_ref), file_ref(child_dir, requirements_ref)
    settings, requirements = read(settings_path), read(requirements_path)
    if settings.get("version") != 1 or settings.get("provider") != "codex" or settings.get("mode") != "full-access" or not settings.get("model") or not settings.get("effort"):
        fail("settings v1 require explicit codex/model/effort/full-access; resolve defaults through capability first")
    if set(settings) - {"version", "provider", "model", "effort", "mode", "daemon_home", "sandbox", "approval", "reviewer", "context"}:
        fail("unknown settings field")
    if any(settings.get(k, "native_default") != "native_default" for k in ["sandbox", "approval", "reviewer", "context"]):
        fail("bottom-level permissions and context must retain native defaults")
    fields = {"version", "required_rules", "required_skills", "required_tools", "checks", "resources", "allowed_paths", "forbidden_paths", "setup_ref", "teamwork_permission"}
    if requirements.get("version") != 1 or set(requirements) - fields or not isinstance(requirements.get("allowed_paths"), list) or not requirements["allowed_paths"]:
        fail("requirements v1 and nonempty allowed_paths required")
    for key in fields - {"version", "setup_ref", "teamwork_permission"}:
        if key in requirements and (not isinstance(requirements[key], list) or any(not isinstance(item, str) or not item or "\0" in item for item in requirements[key])):
            fail(f"requirements {key} must contain nonempty strings")
    if requirements.get("teamwork_permission", "none") not in {"none", "read_only"}:
        fail("Teamwork may only be absent or read_only")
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
                        "execution_ref": execution_ref, "integration_ref": integration_ref})
        target_identity["git_dir"] = git(target, "rev-parse", "--absolute-git-dir")
    binding["binding_revision"] = digest(binding)
    return {"binding": binding, "target_identity": target_identity, "settings": settings, "requirements": requirements}


def attach_package(child_dir: Path, frozen: dict, package_ref: str, package_id: str | None = None) -> dict:
    """The package file is part of the parent's accepted artifact, not new authority."""
    _, _, state, parent_dir = task_inputs(child_dir)
    accepted = state["phases"].get("solution_design_and_convergence", {})
    refs = accepted.get("artifact_refs", [])
    # An omitted design can bind its package attachment in the accepted requirements.
    if not refs:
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


def package_admission(root: Path, child_dir: Path, record: dict, path: Path, *, allocate=False):
    _, _, state, _ = task_inputs(child_dir)
    admission = state.get("route_dependency_admission") or {}
    if (admission.get("admission_state") != "ready"
            or admission.get("task_route_revision") != state["task_route_revision"]
            or not admission.get("evidence_refs")
            or not {"pennix-lifecycle", "paseo", "git"}.issubset(admission.get("dependencies", []))):
        fail("current evidenced Lifecycle/Paseo/Git admission is required")
    if record["binding"].get("format_version") != 3:
        return
    siblings = [read(other) for other in path.parent.parent.glob("*/record.json") if other != path]
    dependencies = []
    for package_id in record["package"]["dependencies"]:
        matches = [item for item in siblings if item.get("binding", {}).get("parent_contract_revision")
                   == record["binding"]["parent_contract_revision"]
                   and item.get("binding", {}).get("parent_task_id") == record["binding"]["parent_task_id"]
                   and item.get("binding", {}).get("package_id") == package_id
                   and item.get("status") == "retired"
                   and item.get("closure_evidence", {}).get("disposition") == "integrated"
                   and item.get("owner_acceptance")]
        if len(matches) != 1:
            fail("business dependency has no exact owner-accepted delivery")
        producer = matches[0]
        producer_tree = Path(producer["binding"]["target_locator"])
        commit = producer["owner_acceptance"]["head_commit"]
        git(producer_tree, "merge-base", "--is-ancestor", commit, integration_branch_ref(producer["binding"]))
        if matches[0].get("target_identity", {}).get("common_dir") == record["target_identity"]["common_dir"]:
            dependencies.append(matches[0]["owner_acceptance"])
    record["dependency_heads"] = [item["head_commit"] for item in dependencies]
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
    with _record_lock(claim):
        if claim.exists():
            if read(claim) != owner:
                if retirement_pending:
                    return False
                fail("another controller owns this checkout; death/idle does not release ownership")
            if release:
                claim.unlink()
            return True
        elif release or check:
            if not retirement_pending:
                fail("checkout ownership claim is missing; preserve resources")
            return False
        else:
            save(claim, owner)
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
    git(tree, "merge-base", "--is-ancestor", record["binding"]["base_commit"], "HEAD")
    return tree


def source_clean(record: dict, path: Path | None = None):
    tree = Path(record.get("worktree_path") or record["binding"]["target_locator"])
    if git_paths(tree, "diff", "--name-only") or git_paths(tree, "diff", "--name-only", "--cached"):
        fail("source worktree has unpreserved changes")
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


def clean_result(record: dict, result: dict, path: Path | None = None):
    tree = assert_worktree(record)
    base, head = record["binding"]["base_commit"], result["head_commit"]
    changed = git_paths(tree, "diff", "--name-only", base, head)
    commits = git(tree, "rev-list", f"{base}..{head}").splitlines()
    if set(changed) != set(result.get("changed_paths", [])) or set(commits) != set(result.get("source_commits", [])):
        fail("result commits/paths do not match native Git")
    import fnmatch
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
        for identifier in (check.get("command"), check.get("name")):
            if isinstance(identifier, str) and identifier in required:
                by_command.setdefault(identifier, set()).add(str(check.get("status")))
    missing = [check for check in required if by_command.get(check) != {"passed"}]
    if missing:
        fail("explicit passing evidence is required for approved checks: " + ", ".join(missing))
