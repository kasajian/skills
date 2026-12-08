---
name: w-gitdone
description: 'Git commit-and-push workflow that commits uncommitted changes via w-gitcommit, pulls upstream changes with AI conflict resolution, and pushes the current branch. Load only when the user clearly wants to push to a remote (for example, "commit and push", "git sync", "sync repo", "pull and push", "fetch pull push", or /w-gitdone). Do not load for local-only commits (use w-gitcommit).'
argument-hint: "[--dry-run] [--no-push] [--abort-on-conflict]"
metadata:
  author: kk
---

# w-gitdone

Commit pending changes via `w-gitcommit`, fetch upstream refs, pull incoming commits safely, and push local commits.

## Modes

Inspect the user's arguments before running any Git write command:

- **Default mode**: Commit via `w-gitcommit`, fetch, pull (auto-resolve conflicts with AI), and push. Never force-push.
- **`--dry-run`**: Run read-only checks and `git fetch --prune <remote>`, draft a commit message without staging or committing, print the planned action (`noop`, `commit`, `pull`, `sync`, `commit-and-pull`, or `commit-and-sync`) and drafted message, then stop with zero local writes.
- **`--no-push`**: Run commit and pull steps, then skip Step 4 push.
- **`--abort-on-conflict`** (or `abort-on-conflict`, `manual`): When `git pull` hits conflicts, abort the merge or rebase, restore the clean pre-pull state (and stash if stashed), list conflicting files, and stop.

## Step 1 - Verify Repository, Commit Uncommitted Changes, and Check Upstream

Run these checks in order and stop immediately if any check fails:

1. **Confirm Git worktree**: Run `git rev-parse --is-inside-work-tree`. If this command fails, report that the directory is not a Git worktree and stop.
2. **Reject active Git operations and detached `HEAD`**: Check `git rev-parse -q --verify MERGE_HEAD`, `git rev-parse -q --verify CHERRY_PICK_HEAD`, and `git rev-parse -q --verify REVERT_HEAD`. Also check whether the paths from `git rev-parse --git-path rebase-merge` or `git rev-parse --git-path rebase-apply` exist on disk. If any active operation exists, report it and stop. Run `git symbolic-ref --short -q HEAD` to read `<branch>`; if `HEAD` is detached, report it and stop.
3. **Commit uncommitted changes via `w-gitcommit`**: Run `git status --porcelain`.
   - If stdout is not empty and `--dry-run` is NOT set, run the `w-gitcommit` skill first.
   - If `w-gitcommit` stops on a Git error or a staged secret-bearing file, stop immediately.
   - Do **not** stop if unstaged or untracked files remain after a staged-only commit or after `w-gitcommit` skipped secret-bearing files; Step 3 handles remaining dirty files safely.
   - If `--dry-run` is set and dirty non-secret changes exist, draft the message that `w-gitcommit` would create without staging or committing.
4. **Confirm upstream remote**:
   - Run `git rev-parse --abbrev-ref --symbolic-full-name "@{u}"` to read `<upstream>`, and run `git config "branch.<branch>.remote"` to read `<remote>`. If `branch.<branch>.remote` is unset, use the segment of `<upstream>` before `/`, or `origin`.
   - If the branch has no upstream tracking ref:
     - In `--dry-run` mode, report planned action (`commit` if pending non-secret changes exist, otherwise `noop`) and drafted message (if any), then stop.
     - Otherwise, report that local changes (if any) were committed and no upstream tracking ref is configured, then stop cleanly.

## Step 2 - Fetch and Compare History

1. Fetch the tracked remote:
   ```bash
   git fetch --prune <remote>
   ```
2. Count commits ahead and behind between `HEAD` and `@{u}`:
   ```bash
   git rev-list --left-right --count "HEAD...@{u}"
   ```
   This command outputs `<ahead> <behind>`.
3. If `--dry-run` is set:
   - Determine planned action from pending non-secret changes, `<ahead>`, `<behind>`, and `--no-push`:
     - No pending changes, `<behind> == 0`, and (`--no-push` or `<ahead> == 0`) -> `noop`.
     - Pending changes -> `commit-and-pull` (`--no-push`) or `commit-and-sync`.
     - No pending changes -> `pull` (`--no-push`) or `sync`.
   - Print the planned action and drafted commit message (if any), then stop.
4. If `<ahead> == 0` and `<behind> == 0` (or `--no-push` and `<behind> == 0`), report that `<branch>` matches `<upstream>` (or has no commits to pull) and stop.
5. If `<behind> == 0` and `<ahead> > 0`, skip Step 3 and go directly to Step 4 (leave any remaining unstaged or untracked files untouched).

## Step 3 - Pull Incoming Changes (`<behind> > 0`) with Dirty-Tree Safety

1. Check remaining dirty paths via `git status --porcelain -z -uall`.
2. If dirty paths exist:
   - Compare remaining dirty paths against incoming paths from `git diff --name-only -z "HEAD..@{u}"`.
   - If any dirty path overlaps an incoming path, list the overlapping paths and **stop immediately** without stashing or pulling.
   - If zero paths overlap:
     - Record `origHead` with `git rev-parse HEAD`.
     - Stash remaining dirty files: `git stash push -u -m "w-gitdone-autostash"`.
     - Record `stashSha` with `git rev-parse stash@{0}`.
3. Run `git pull` with the repository's configured pull strategy (merge or rebase):
   ```bash
   git pull
   ```
   If `git pull` exits `0`, continue to Step 3.4.

   If `git pull` exits non-zero, check `git diff --name-only --diff-filter=U` for unmerged files:
   - **Non-conflict error** (network, auth, or hook failure):
     1. Abort any active merge or rebase (`git merge --abort` or `git rebase --abort`).
     2. If stashed in Step 3.2, restore the pre-pull state: run `git reset --hard <origHead>`, run `git stash apply <stashSha>`, and drop `<stashSha>` by matching hash in `git stash list --format="%H %gd"` only if `stash apply` exits `0`.
     3. Report the Git error output and stop.
   - **Conflicts in `--abort-on-conflict` mode** (or ambiguous business logic / sensitive data):
     1. Record the conflicting file paths from `git diff --name-only --diff-filter=U`.
     2. Abort the active merge or rebase (`git merge --abort` when `MERGE_HEAD` exists, or `git rebase --abort` when `rebase-merge` / `rebase-apply` exists).
     3. If stashed in Step 3.2, restore the pre-pull state: run `git reset --hard <origHead>`, run `git stash apply <stashSha>`, and drop `<stashSha>` by matching hash in `git stash list --format="%H %gd"` only if `stash apply` exits `0`.
     4. List the conflicting files and stop.
   - **Conflicts in default auto-resolve mode**:
     1. Read commit history (`git log --oneline --left-right HEAD...MERGE_HEAD` or `REBASE_HEAD`) and inspect every conflict hunk.
     2. Edit each hunk to keep compatible changes or choose the side matching commit intent. Never invent unrelated logic or stage secrets.
     3. If a conflict has ambiguous logic or touches sensitive data, follow the abort-and-restore steps above and ask the user how to proceed.
     4. Run fast syntax or type checks if the conflict touched source code.
     5. Stage resolved files (`git add -- <files>`). If rebasing, compare `git diff --cached` against `git log -1 --format=%B REBASE_HEAD` and update the commit message if upstream already absorbed part of the commit. Complete the pull (`git -c core.editor=true commit --no-edit` for merge, or `$env:GIT_EDITOR="true"; git -c core.editor=true rebase --continue` in PowerShell / `GIT_EDITOR=true git -c core.editor=true rebase --continue` in POSIX shells).
     6. Confirm `git status --porcelain` is empty before Step 3.4.
4. If stashed in Step 3.2 and `git pull` succeeded:
   - Run `git stash apply <stashSha>`. Never use `git stash pop`.
   - If apply exits `0`, find the ref matching `<stashSha>` in `git stash list --format="%H %gd"` and run `git stash drop <ref>`.
   - If apply fails, restore the pre-pull state (`git reset --hard <origHead>`, `git stash apply <stashSha>`, drop only if restore exits `0`), report the stash-apply conflict, and stop.

## Step 4 - Push and Divergence Gate

1. If `--no-push` is set, skip pushing, report the output summary, and stop.
2. Re-check `<ahead>` and `<behind>` with `git rev-list --left-right --count "HEAD...@{u}"`:
   - If `<ahead> == 0` and `<behind> == 0`, report the pulled commits and stop.
3. When `<ahead> > 0` and `<behind> == 0`, push normally:
   ```bash
   git push <remote> HEAD
   ```
   **Never pass `--force`, `-f`, or `--force-with-lease`.**
4. **Divergence gate** (when `<behind> > 0` remains after Step 3, or when `git push` fails with `non-fast-forward` or `[rejected]`):
   - Never run `--force`, `-f`, or `--force-with-lease`.
   - Show diverging commits with `git log --oneline --left-right "HEAD...@{u}"`.
   - Report that the branch diverged from upstream and must be resolved manually, then stop.

## Output Summary

Report a concise summary when finished:
- Branch and upstream (`<branch> <-> <upstream>`).
- Pulled commit count, any auto-resolved conflict files, and pushed commit count with final `HEAD` short SHA.
- Any skipped secret-bearing paths or remaining dirty working-tree files.
