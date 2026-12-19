#!/usr/bin/env python3
"""Report broken relative links in a Markdown tree.

Walks every .md file under the given roots (default: repository root and
docs/), extracts markdown link targets, and checks that relative targets
resolve on disk. External URLs, mail links, and pure anchors are skipped.

Usage:
    python check_md_links.py [root ...]

Exit code is 0 when every link resolves, 1 when anything is broken, so it can
gate a documentation change.
"""

from __future__ import annotations

import re
import sys
import urllib.parse
from pathlib import Path

LINK = re.compile(r"\]\(([^)]+)\)")

def markdown_files(roots: list[Path]) -> list[Path]:
    """Return every Markdown file under the given roots, de-duplicated.

    Each root may be a file or a directory; directories are searched
    recursively for *.md. Hidden directories such as .git are skipped so the
    check stays fast on large repositories.
    """
    found: dict[Path, None] = {}
    for root in roots:
        if root.is_file():
            found[root.resolve()] = None
            continue
        for path in root.rglob("*.md"):
            if any(part.startswith(".") for part in path.relative_to(root).parts):
                continue
            found[path.resolve()] = None
    return sorted(found)

def broken_links(files: list[Path], base: Path) -> list[tuple[str, str]]:
    """Return (source file, target) pairs whose relative target is missing.

    Targets are resolved against the linking file's own directory, matching
    how Markdown renderers treat relative links. Fragments are stripped before
    resolution because a valid #anchor still depends on a file that exists.
    """
    problems: list[tuple[str, str]] = []
    for path in files:
        for match in LINK.finditer(path.read_text(encoding="utf-8", errors="ignore")):
            target = match.group(1).split("#", 1)[0].strip()
            if not target or target.startswith(("http://", "https://", "mailto:")):
                continue
            # A markdown target is a URL path: GitHub and Obsidian write spaces as %20 and
            # colons as %3A, and a resolver that compares the encoded string against the
            # filesystem reports every such link as broken. Decode before checking.
            decoded = urllib.parse.unquote(target)
            if not (path.parent / decoded).resolve().exists():
                problems.append((str(path.relative_to(base)), target))
    return problems

def main(argv: list[str]) -> int:
    """Check the requested roots and print a pass/fail summary."""
    base = Path(argv[1]).resolve() if len(argv) > 1 else Path.cwd().resolve()
    roots = [Path(a).resolve() for a in argv[1:]] or [base, base / "docs"]
    files = markdown_files([r for r in roots if r.exists()])
    problems = broken_links(files, base)
    print(f"checked {len(files)} markdown files; broken links: {len(problems)}")
    for source, target in problems:
        print(f"  {source} -> {target}")
    return 1 if problems else 0

if __name__ == "__main__":
    sys.exit(main(sys.argv))
