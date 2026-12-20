#!/usr/bin/env python3
"""Report merge-conflict markers left in tracked text files.

A conflict marker that reaches a commit does not break a build and no other
check reads prose, so a resolved-by-hand merge can ship a file that documents
two contradictory rules at once. That happened once here: a design document was
committed with `<<<<<<< HEAD` in it and every gate stayed green.

Scans the given roots (default: the repository root) for the seven-character
marker at the start of a line. Every text file under the roots is read, tracked
or not: an unfinished resolution is still worth stopping before it is staged.
Skips .git, node_modules and any directory named dist or coverage so the check
stays fast.

Usage:
    python check_conflict_markers.py [root ...]

Exit code is 0 when no marker is found, 1 when one is, so it can gate a commit.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Iterator

SKIP_DIRS = {".git", "node_modules", "dist", "coverage", ".wrangler", ".work"}
SUFFIXES = {
    ".md", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".json", ".jsonc", ".yml", ".yaml", ".toml",
    ".css", ".sh", ".html", ".txt", ".csv", ".svg", ".sql",
}
# Dotfiles carry no suffix, and one of them is worth scanning like any other.
NAMES = {".gitignore", ".gitattributes", ".dev.vars.example", ".editorconfig"}


def text_files(roots: list[Path]) -> Iterator[Path]:
    """Yield every tracked-looking text file under the roots.

    A root may be a file or a directory; directories are walked recursively,
    skipping SKIP_DIRS and anything that is not in SUFFIXES.
    """
    for root in roots:
        if root.is_file():
            yield root
            continue
        for path in sorted(root.rglob("*")):
            if not path.is_file() or (path.suffix not in SUFFIXES and path.name not in NAMES):
                continue
            if any(part in SKIP_DIRS for part in path.parts):
                continue
            yield path


def markers_in(path: Path) -> list[tuple[int, str]]:
    """Return `(line number, text)` for every conflict marker line in a file.

    A run of `=` is also how Markdown writes a setext heading underline, so the equals line is only reported in a file
    that already carries an opening or closing marker: that is the shape git leaves, and a lone `=======` is a heading.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except (UnicodeDecodeError, OSError):
        return []
    lines = text.splitlines()
    found: list[tuple[int, str]] = []
    for number, line in enumerate(lines, start=1):
        stripped = line.lstrip(" \\")
        if stripped.startswith(("<<<<<<<", ">>>>>>>")):
            found.append((number, line.strip()[:120]))
    if not found:
        return []
    for number, line in enumerate(lines, start=1):
        if line.lstrip(" \\").startswith("=======") and number not in {n for n, _ in found}:
            found.append((number, line.strip()[:120]))
    return sorted(found)


def main(argv: list[str]) -> int:
    """Check every root and report each marker; return 1 if any was found."""
    roots = [Path(argument) for argument in argv[1:]] or [Path(".")]
    problems = 0
    checked = 0
    for path in text_files(roots):
        checked += 1
        for number, line in markers_in(path):
            problems += 1
            print(f"{path}:{number}: conflict marker: {line}")
    if problems:
        print(f"{problems} conflict marker(s) in {checked} files; resolve them before committing.")
        return 1
    print(f"checked {checked} files; no conflict markers.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
