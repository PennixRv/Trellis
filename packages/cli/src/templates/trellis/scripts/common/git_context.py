#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Git and Session Context utilities.

Entry shim — delegates to session_context and packages_context.

Provides:
    output_json - Output context in JSON format
    output_text - Output context in text format
"""

from __future__ import annotations

import json

from .git import run_git
from .session_context import (
    get_context_json,
    get_context_text,
    get_context_record_json,
    get_context_text_record,
    output_json,
    output_text,
)
from .packages_context import (
    get_context_packages_text,
    get_context_packages_json,
)
from .paths import get_current_task, get_repo_root
from .spec_match import match_specs_for_file
from .workflow_phase import (
    filter_platform,
    get_phase_index,
    get_step,
    resolve_platform_label,
)

# Backward-compatible alias — external modules import this name
_run_git_command = run_git


# =============================================================================
# Main Entry
# =============================================================================

def main() -> None:
    """CLI entry point."""
    import argparse

    from .worktree_delegation import node_context
    from .task_workflow import TaskWorkflowError
    try:
        delegated = node_context()
    except (ValueError, OSError, KeyError, TaskWorkflowError) as error:
        raise SystemExit(f"Delegated node blocked: {error}") from error
    if delegated is not None:
        print(json.dumps({"delegated_node": delegated, "instruction": "Read node_method_ref and current contract. Do not enter controller phases, task intake, or nested implementation delegation."}, ensure_ascii=False))
        return

    parser = argparse.ArgumentParser(description="Get Session Context for AI Agent")
    parser.add_argument(
        "--json",
        "-j",
        action="store_true",
        help="Output in JSON format (works with any --mode)",
    )
    parser.add_argument(
        "--mode",
        "-m",
        choices=["default", "record", "packages", "phase", "spec"],
        default="default",
        help="Output mode: default (full context), record (for record-session), packages (package info only), phase (workflow step extraction), spec (specs governing a file)",
    )
    parser.add_argument(
        "--step",
        help="Legacy workflow step id. Omit to get the Phase Index and load the active phase Skill.",
    )
    parser.add_argument(
        "--platform",
        help="Platform name for --mode phase, e.g. cursor, claude-code. Filters platform-tagged blocks.",
    )
    parser.add_argument(
        "--file",
        help="File path (absolute or repo-relative) for --mode spec. Lists spec files whose frontmatter paths match it.",
    )

    args = parser.parse_args()

    try:
        if args.mode != "spec":
            get_current_task(get_repo_root())
    except ValueError as error:
        parser.exit(1, f"{error}\n")

    if args.mode == "record":
        if args.json:
            print(json.dumps(get_context_record_json(), indent=2, ensure_ascii=False))
        else:
            print(get_context_text_record())
    elif args.mode == "packages":
        if args.json:
            print(json.dumps(get_context_packages_json(), indent=2, ensure_ascii=False))
        else:
            print(get_context_packages_text())
    elif args.mode == "phase":
        try:
            content = get_step(args.step) if args.step else get_phase_index()
        except (OSError, ValueError) as error:
            parser.exit(1, f"Workflow source unavailable: {error}\nInspect task.py phase show <task>; do not replace accepted task contracts with fallback guidance.\n")
        if not content.strip():
            if args.step:
                parser.exit(2, f"Step not found: {args.step}\n")
            else:
                parser.exit(2, "Phase Index section not found in workflow.md\n")
        if args.platform:
            effective = resolve_platform_label(
                args.platform
            )
            content = filter_platform(content, effective)
        print(content, end="")
    elif args.mode == "spec":
        if not args.file:
            parser.error("--file is required with --mode spec")
        matches = match_specs_for_file(get_repo_root(), args.file)
        if args.json:
            print(
                json.dumps(
                    {
                        "file": args.file,
                        "matches": [
                            {
                                "path": match.rel_path,
                                "description": match.description,
                            }
                            for match in matches
                        ],
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
        elif matches:
            for match in matches:
                print(f"{match.rel_path} — {match.description or '(no description)'}")
        else:
            print(f"No spec files declare paths matching {args.file}.")
    else:
        if args.json:
            output_json()
        else:
            output_text()


if __name__ == "__main__":
    main()
