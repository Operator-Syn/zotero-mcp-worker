# Recovering interrupted work

A session died mid-task, a delegated run was killed, or you opened this checkout and found it dirty. The question is what happened and what is safe to do next — not how to tidy up.

Everything below is read-only until the last section. Nothing here authorises a `reset`, a `clean` or a branch deletion.

## Evidence, cheapest and least destructive first

| Step | Command                                          | What it tells you                                                                                                                                                    |
| ---- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `git status --short --branch`                    | Branch, ahead/behind, and every dirty path. Staged (`A `, `M `) versus unstaged (` M`) is the difference between "someone was mid-commit" and "someone was mid-edit" |
| 2    | `git log --oneline -10`                          | Whether the work landed. A commit already there means the run got further than the working tree suggests                                                             |
| 3    | `git rev-list --count origin/main..main`         | How much exists only in this checkout. Nothing is pushed from here by default                                                                                        |
| 4    | `git diff --stat` and `git diff --cached --stat` | Scope. Forty staged renames with no unstaged edits is a run that died during a move, not a half-written feature                                                      |
| 5    | `git worktree list`                              | A delegated run may have been isolated in `../zotero-mcp-worker.wt/<id>` on its own branch, with the primary tree untouched                                          |
| 6    | `git ls-files --others --exclude-standard`       | Untracked work nobody committed. Absence from `git log` does not mean absence of work                                                                                |
| 7    | `.work/<task>/STATE.md`, then `slices/<id>.md`   | The task's Claims table names who owns each dirty path; the slice file is the implementer's own report                                                               |
| 8    | `bun run check`                                  | The only evidence of whether what is on disk is coherent                                                                                                             |

Read them in that order and stop when the picture is consistent. Steps 5 and 7 are the two agents skip.

## The two files that answer "whose work is this"

`.work/<task>/STATE.md` is gitignored, so a fresh clone has none — absent means "no local state here", not "no work happened". When it exists:

- **Claims** — a path/owner table. A dirty path claimed by a run you are not continuing belongs to someone else; do not touch it.
- **Slices** — the run's goal, allowed files and test command. A slice marked `done` whose diff is missing means the commit never landed; a slice with no row means the work was never approved.
- **Rounds and Findings** — what the reviewer said. The slice file holds the commands the implementer actually ran; treat it as a claim to check, not as proof.

Cross-task work is a `## Handoffs` row naming the other task's path. Follow it before editing anything that appears in two tasks.

## What a killed run leaves behind

- **Staged renames with no content change.** `git reset --hard` destroys them; `git reset` (mixed) keeps the files and un-stages the index. Prove ownership first.
- **A worktree on its own branch.** `git worktree remove` refuses a dirty worktree, which is the safety you want. Before removing one, `git log main..<branch> --oneline` — unmerged commits live there.
- **Ignored files that matter.** `.dev.vars`, `node_modules` and `.wrangler` do not appear in `git status`, so `git clean -fd` leaves them and `rm -rf` takes them. A copied `apps/mcp/.dev.vars` once vanished that way; it is recreated from `.dev.vars.example`, and the suite does not need it.
- **A dirty primary tree that was never supposed to be edited.** If a run was meant to be isolated and the primary checkout is dirty, that is the finding: stop, reconstruct the intended files from the slice, and revert only what you can attribute.

## Reconstructing the task, not the tidiness

1. Name the task from the branch name, the slice id, or the `.work/` directory.
2. Read its slice file for the goal and the test command, and its STATE row for the status.
3. Diff only the files the slice allowed: `git diff -- <paths>`. Anything outside that list is either the orchestrator's merge or somebody's unrelated work.
4. Decide what the next action is — finish, revert, or hand back — and say which evidence decided it.
5. Only then change anything, and only what you can attribute.

## Before you revert anything

Three questions, and a `no` to any of them means stop and report instead:

- Can you name who wrote every dirty path? (`STATE.md` Claims, or `git log` for committed ones)
- Is the diff reproducible from a slice file or a commit message, if it has to be redone?
- Does anything untracked or ignored depend on it — a copied secret file, a local database, a generated type file?

`git reset --hard` and `git clean -fd` are the two commands that turn a recoverable state into an unrecoverable one. Neither is ever the first move.

## What this checkout looked like once

A run was dispatched into the primary checkout instead of its own worktree and had staged a workspace move when it was stopped. The recovery was: confirm no process was still writing, read `git status` to see forty staged renames with no content edits, `git reset --hard` to the last commit the orchestrator owned, then `git clean -fd` — which missed the ignored `apps/mcp/.dev.vars` that had been copied in, so it was removed deliberately, and the run was relaunched in `../zotero-mcp-worker.wt/<id>` with the gate green before dispatch. The lesson is in the order: name the owner, check the ignored files, and only then reverse.
