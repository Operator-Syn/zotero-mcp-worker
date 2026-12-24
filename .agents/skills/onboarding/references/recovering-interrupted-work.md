# Recovering interrupted work

A session died mid-task, a delegated run was killed, or you opened this checkout and found it dirty. The question is what happened and what is safe to do next — not how to tidy up.

Everything below is read-only until the last section. Nothing here authorises a `reset`, a `clean`, a branch deletion or removing a worktree.

## Evidence, cheapest and least destructive first

| Step | Command                                                                                                                                              | What it tells you                                                                                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `git status --short --branch`                                                                                                                        | Branch, ahead/behind, and every dirty path. Staged (`A `, `M `) versus unstaged (` M`) is the difference between "someone was mid-commit" and "someone was mid-edit".                                             |
| 2    | `git log --oneline -10`                                                                                                                              | Whether the work landed. A commit already there means the run got further than the working tree suggests.                                                                                                         |
| 3    | `git rev-list --count origin/main..main`                                                                                                             | How much exists only in the primary checkout. Nothing is pushed from there by default; `main` is PR-only.                                                                                                         |
| 4    | `git diff --stat` and `git diff --cached --stat`                                                                                                     | Scope. Forty staged renames with no unstaged edits is a run that died during a move, not a half-written feature.                                                                                                  |
| 5    | `git worktree list`                                                                                                                                  | A delegated run may be isolated in `../zotero-mcp-worker.wt/<task>` on its own branch, with the primary tree untouched. Use `git -C <worktree> status --short --branch` and `git -C <worktree> log --oneline -5`. |
| 6    | `git ls-files --others --exclude-standard`                                                                                                           | Untracked work nobody committed. Absence from `git log` does not mean absence of work.                                                                                                                            |
| 7    | `python3 -I ~/.hermes/skills/autonomous-ai-agents/omp/scripts/state.py check --repo <primary> --task <task>`; read `<primary>/.work/<task>/STATE.md` | Whether the claims/worktrees are internally valid and who owns each path. A hand-written or missing claim fails this check.                                                                                       |
| 8    | `bun run check` (in the owning worktree, once ownership is clear)                                                                                    | Whether what is on disk is coherent. This needs the worktree's dependencies; installing them is a writing task, not evidence gathering.                                                                           |

Read them in that order and stop when the picture is consistent. Steps 5 and 7 are the two agents skip.

## The record that answers "whose work is this"

`.work/<task>/STATE.md` lives in the **primary** checkout and is gitignored, so a fresh clone has none — absent means "no local state here", not "no work happened". A `.work/` directory inside a linked worktree is invisible to `state.py` and is not a claim. When the file exists:

- **Claims** — a path/owner table. A dirty path claimed by a run you are not continuing belongs to someone else; do not touch it. Never claim another task's paths.
- **Worktrees** — every linked worktree named by path and branch with its owner, slice and allowed files. A worktree with no row, or a row for a worktree that no longer exists, is a claim defect to report rather than silently repair.
- **Task / Level / Plan** — the goal, why it is light or careful, and the intended change and rollback.
- **Slices** — one row per slice: goal, files it may touch, test command, dependency, run and status. A slice marked done whose diff/commit is missing means the commit never landed; a slice with no row means the work was never approved. There is no separate `slices/<id>.md` file.
- **Handoffs / Collisions** — cross-task paths or overlapping work. Follow a handoff before editing anything that appears in two tasks.
- **Versions / Gates / Behaviours / Rounds / Findings / Cost / Open** — the saved version reviewed, gate verdicts, commands actually run (with exit codes and failures), review rounds, finding decisions and remaining questions. Treat them as claims to recheck against the checkout, not as proof.
- The claim is created and updated by tool: `python3 -I ~/.hermes/skills/autonomous-ai-agents/omp/scripts/state.py init --repo <primary> --task <task>` creates `STATE.md`; fill only your own worktree row and Claims paths, delete other sessions' prefilled rows, then prove with `state.py check` on the same arguments. A hand-written file fails the gate.

## What a killed run leaves behind

- **Staged renames with no content change.** `git reset --hard` destroys them; `git reset` (mixed) keeps the files and un-stages the index. Prove ownership first.
- **A worktree on its own branch.** `git worktree remove` refuses a dirty worktree, which is the safety you want. Before removing one, `git log main..<branch> --oneline` and `git -C <worktree> status` — unmerged commits live there. A worktree belongs to its owner; do not remove another session's worktree or branch.
- **Ignored files that matter.** `.dev.vars`, `node_modules` and `.wrangler` do not appear in `git status`, so `git clean -fd` leaves them and `rm -rf` takes them. A copied `apps/mcp/.dev.vars` once vanished that way; it is recreated from `.dev.vars.example`, and the suite does not need it.
- **A dirty primary tree that was never supposed to be edited.** The primary checkout is the merge target; every writing session should own a worktree. If the primary is dirty, that is the finding: name the owner from `STATE.md` / worktree list, stop, reconstruct the intended files, and revert only what you can attribute. If another task owns the dirty path, do not commit it to clear the gate and do not revert it; report it.
- **A missing or hand-written claim.** Run `state.py check` before dispatching or editing. A claim file written by hand is not valid even when this checkout has no other dirty work — it makes every dispatch refuse on paths nobody explained.

## Reconstructing the task, not the tidiness

1. Name the task from the branch name, worktree path, `.work/` directory or issue/PR reference.
2. Locate its owning worktree (`git worktree list`) and read its `Slices`/`Plan`/`Behaviours`/`Rounds` and `Findings` in `STATE.md`; read the matching issue/PR and `git log --oneline <base>..<branch>`.
3. Diff only the files the slice allowed: `git -C <worktree> diff -- <paths>` (and `--cached` for staged). Anything outside that list is either the orchestrator's merge or somebody's unrelated work.
4. Check the evidence, not the status label: the named test command and its recorded exit code; if the evidence is missing, run the smallest relevant check in that worktree rather than guessing.
5. Decide what the next action is — finish, report a blocker, hand back, or only then revert — and say which evidence decided it.
6. Only then change anything, and only what you can attribute.

## Before you revert anything

Three questions, and a `no` to any of them means stop and report instead:

- Can you name who wrote every dirty path? (`STATE.md` Claims, the worktree owner, or `git log` for committed ones)
- Is the diff reproducible from the slice/plan commit message or a saved version, if it has to be redone?
- Does anything untracked or ignored depend on it — a copied secret file, a local database, a generated type file?

`git reset --hard` and `git clean -fd` are the two commands that turn a recoverable state into an unrecoverable one. Neither is ever the first move. Never run them in a worktree or branch you do not own.

## What this checkout looked like once

A run was dispatched into the primary checkout instead of its own worktree and had staged a workspace move when it was stopped. The recovery was: confirm no process was still writing, read `git status` to see forty staged renames with no content edits, establish that the orchestrator owned the last commit, then reverse only that state (and deliberately remove the ignored `apps/mcp/.dev.vars` copy that `git clean -fd` would have left), and relaunch in `../zotero-mcp-worker.wt/<id>` with the gate green before dispatch. The lesson is in the order: name the owner, check the ignored files, and only then reverse.
