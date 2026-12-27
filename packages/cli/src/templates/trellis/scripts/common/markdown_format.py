"""Narrow Markdown checks for known rendering failures."""

from __future__ import annotations

from dataclasses import dataclass
import re
import unicodedata


_FENCE = re.compile(r"^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$")
_LITERAL = re.compile(
    r"<!--[\s\S]*?(?:-->|\Z)|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)"
    r'|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"'
)
_STRONG = re.compile(r"(?<!\*)\*\*(?!\*)[^\s*][^*\r\n]*?(?<!\*)\*\*(?!\*)")
_STRONG_PUNCTUATION = "：:；;，,。！？!?"
_WEB_REF = r"turn[0-9]+[a-z]+[0-9]+"
_WEB_MARKER = re.compile(rf"\uE200cite\uE202{_WEB_REF}(?:\uE202{_WEB_REF})*\uE201")


@dataclass(frozen=True)
class FormatIssue:
    offset: int
    length: int
    message: str
    replacement: str | None = None

    def diagnostic(self, path: str, text: str) -> str:
        line = text.count("\n", 0, self.offset) + 1
        column = self.offset - text.rfind("\n", 0, self.offset)
        return f"{path}:{line}:{column}: {self.message}"


def _escaped(text: str, offset: int) -> bool:
    start = offset
    while start and text[start - 1] == "\\":
        start -= 1
    return (offset - start) % 2 != 0


def _mask(text: str) -> str:
    return re.sub(r"[^\r\n]", " ", text)


def mask_fenced_blocks(text: str) -> str:
    output: list[str] = []
    fence = ""
    for line in text.splitlines(keepends=True):
        raw = line.rstrip("\r\n")
        match = _FENCE.match(raw)
        if fence:
            output.append(_mask(line))
            if match and raw.lstrip(" \t").startswith(fence) and not match[2].strip():
                fence = ""
        elif match and (match[1][0] == "~" or "`" not in match[2]):
            fence = match[1]
            output.append(_mask(line))
        else:
            output.append(line)
    return "".join(output)


def _prose(text: str) -> str:
    # Keep offsets stable, and do not pair inline delimiters across block boundaries.
    output: list[str] = []
    paragraph: list[str] = []

    def flush() -> None:
        if paragraph:
            body = "".join(paragraph)
            output.append(_LITERAL.sub(
                lambda match: match[0] if _escaped(body, match.start()) else _mask(match[0]),
                body,
            ))
            paragraph.clear()

    for line in mask_fenced_blocks(text).splitlines(keepends=True):
        raw = line.rstrip("\r\n")
        if not raw.strip() or raw.startswith(("    ", "\t")) or raw.lstrip().startswith(">"):
            flush()
            output.append(_mask(line))
        else:
            paragraph.append(line)
    flush()
    return "".join(output)


def inspect_markdown(text: str) -> list[FormatIssue]:
    prose = _prose(text)
    issues = []
    for match in _STRONG.finditer(prose):
        start, end = match.span()
        if (end == len(prose) or not prose[start + 2].isalnum()
                or prose[end - 3] not in _STRONG_PUNCTUATION):
            continue
        if (not unicodedata.name(prose[end], "").startswith("CJK UNIFIED IDEOGRAPH-")
                or _escaped(text, start) or _escaped(text, end - 2)
                or prose[start:end] != text[start:end]):
            continue
        tail = end - 3
        while unicodedata.category(prose[tail - 1]).startswith("P"):
            tail -= 1
        replacement = "**" + prose[tail:end - 2] if prose[tail - 1].isalnum() else None
        issues.append(FormatIssue(tail, end - tail, "move punctuation outside closing '**'", replacement))
    for match in _WEB_MARKER.finditer(prose):
        if not _escaped(text, match.start()):
            issues.append(FormatIssue(match.start(), len(match[0]), "unresolved web citation marker; supply a verified source link"))
    return sorted(issues, key=lambda issue: issue.offset)


def preview_corrections(text: str, issues: list[FormatIssue]) -> str:
    for issue in reversed(issues):
        if issue.replacement is not None:
            text = text[:issue.offset] + issue.replacement + text[issue.offset + issue.length:]
    return text
