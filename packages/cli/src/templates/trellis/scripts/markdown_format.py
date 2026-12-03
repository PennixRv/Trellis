#!/usr/bin/env python3
"""Check explicit UTF-8 Markdown files and optionally print a read-only fix diff."""

from __future__ import annotations

import argparse
from difflib import unified_diff
from pathlib import Path
import sys

from common.markdown_format import inspect_markdown, preview_corrections


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", action="store_true", help="show only deterministic fixes as a diff")
    parser.add_argument("files", nargs="+", type=Path)
    args = parser.parse_args()
    status = 0
    for path in args.files:
        try:
            text = path.read_bytes().decode("utf-8")
        except (OSError, UnicodeError) as error:
            print(f"{path}: cannot read Markdown: {error}", file=sys.stderr)
            status = 2
            continue
        issues = inspect_markdown(text)
        for issue in issues:
            print(issue.diagnostic(str(path), text), file=sys.stderr)
        if args.preview:
            fixed = preview_corrections(text, issues)
            for line in unified_diff(text.splitlines(), fixed.splitlines(), str(path), str(path) + " (preview)", lineterm=""):
                print(line)
        if issues:
            status = max(status, 1)
    return status


if __name__ == "__main__":
    sys.exit(main())
