---
name: w-split-gitcommits
description: 'Create purpose-based Git commits from existing changes, or regroup a range of unpushed commits by purpose. Use when explicitly asked for /w-split-gitcommits, split commits, multiple commits, or commits grouped by purpose. Unlike w-gitcommit, which creates a single commit, this skill executes separate commits without editing working-tree files.'
argument-hint: "[base-ref-to-regroup]"
metadata:
  author: kk
---

# Split Commits

When invoked, immediately display the following introductory overview to the user before proceeding:

* **Automated purpose-based commit organizer:** Automatically partitions uncommitted working-tree changes (or regroupable unpushed commit ranges) into cohesive, single-purpose commits.
* **Non-destructive index-only manipulator:** Uses Git plumbing (`git apply --cached`, `git hash-object`, temporary indexes) to group and commit partial hunks without touching, stashing, or mutating files in the working tree.
* **Strict scope isolation:** Respects staged vs. unstaged boundaries (if anything is staged, it touches *only* staged diffs; if nothing is staged, it processes working-tree modifications and untracked files).
* **Conventional Commit generator:** Drafts standardized commit messages (`type(scope): summary`) derived solely from each commit's staged diff.
* **PR dependency & stacking analyzer:** Automatically analyzes prerequisite relationships among proposed commits, identifies which can ship as standalone PRs, and outputs the topological order for PR stacking.

Invocation authorizes local commits, not a push. Never push commits to remote unless the user explicitly asks to push. If asked only for a plan or messages, do not commit. Do not execute this workflow merely because another task might benefit from multiple commits.

## Interactive Wizard Workflow

Before making commits, conduct an interactive intake interview to clarify user intent. Ask the questions that can be answered upfront one at a time (or as a concise structured interview) with recommended options:

1. **Target Mode / Execution Preference:**
   - **(a) Commit on Current Branch:** Execute the split commits directly on the current branch.
   - **(b) Create Proposed Branch `<current-branch>_PROPOSED`:** Create and switch to `<current-branch>_PROPOSED` (or create it from the current branch base) and make all commits there, keeping the original branch untouched.
   - **(c) Plan-Only / Preview:** Generate and display the proposed commit groupings, Conventional Commit messages, and dependency/stacking analysis without creating any commits or branches.

2. **Scope & Staging Confirmation:**
   - Check `git diff --cached --quiet` and `git status --porcelain`.
   - **When uncommitted changes exist:**
     - If partial changes are staged and unstaged modifications exist, ask whether the user intends to commit *only* the currently staged changes (default per w-gitcommit rules) or include unstaged/untracked changes. If nothing is staged, confirm whether all untracked files should be considered or if any are scratch files to exclude.
   - **When working tree is clean (no staged, unstaged, or untracked changes):**
     - Do not abort immediately. Inform the user that the working tree is clean.
     - Guess the base commit using `git merge-base HEAD @{u}` (fallback to `git merge-base HEAD origin/main` or `origin/master`).
     - If unpushed commits exist: display the candidate commits and propose the base in plain language:
       - Clearly identify the base as the "untouched parent commit" (the commit immediately before the changes to regroup, which will stay unchanged).
       - List the commits that will actually be regrouped (from oldest to HEAD).
       - Ask the user to confirm:
         1. (Recommended) Regroup all detected commits on top of `<base-hash>`.
         2. Specify a different starting commit (the commit right before their first change).
         3. Cancel.
     - If no unpushed commits exist (all commits are already pushed): report "Working tree is clean and no unpushed commits found to regroup" and stop.

### Hardcoded Grouping & Ordering Rules (Do Not Ask)
- **Bundled Tests & Docs:** Always bundle implementing code with its directly associated tests and documentation in the same commit. Do not prompt the user about this.
- **Drive-by Cleanups & Refactors:** Always separate out minor drive-by cleanups, refactors, lint fixes, or formatting adjustments into distinct commits. Do not prompt the user about this.
- **Commit Ordering:** Always order commits rationally:
  1. Independent preparatory work first (incidental, lower-value refactor/cleanup/setup commits that serve as prep for future work).
  2. Independent feature/fix commits next.
  3. Dependent feature/fix commits ordered topologically after their required prerequisites.

## Scope selection: the w-gitcommit rules

1. Verify the current directory is an initialized Git repository. Otherwise stop.
2. Run `git diff --cached --quiet`. Exit 0 means no staged changes, exit 1 means
   staged changes exist; any other exit is an error, not evidence of changes.
3. Select scope **once**, before the first commit:
   - **Staged changes exist:** use exclusively `git diff --cached`. Do not scan,
     categorize, stage, commit, or summarize unstaged changes or untracked files.
     Capture the initial staged blobs and diff before rearranging the index.
     Never substitute a working-tree file for its staged version.
   - **Staging area is empty:** use `git diff HEAD` for tracked modifications
     and `git status --porcelain` for untracked/new files. For an unborn branch,
     use the empty tree instead of HEAD. Read only permitted, in-scope content.
4. If the selected scope is empty, do not stop immediately if unpushed commits exist.
   Check for unpushed commits to regroup (see "Regrouping existing commits" below).
   If there are neither uncommitted changes nor unpushed commits, report that and stop.
   Do not broaden scope after consuming the initially staged changes.

## Grouping and effort budget

Group by clear purpose; by default spend **at most one minute resolving any
ambiguous grouping, then make your best judgment**. This limit is per ambiguity,
not a reason to skip safety checks. The user may set a different budget for the
invocation; use theirs.

- Aim for roughly 70% subjective confidence that a group belongs together.
  This is a tolerance for reasonable judgment calls, not a calibrated probability.
  Do not invent numerical scores or investigate until nearly certain.
- Prefer one sentence that explains every change in a group. Keep implementing
  code, directly associated tests, and documentation together.
- Use shared behavior, dependency relationships, and whether a revert would undo
  one purpose as evidence. File location alone is not enough.
- Separate unrelated purposes, even within one file, when index-only staging is
  straightforward. Do not split intertwined hunks into broken intermediate code.
  If a finer split needs reconstruction or extended archaeology, keep the
  coupled changes together and explain that choice briefly.
- One coherent purpose warrants one commit; do not manufacture extra commits.
  Independent notes or housekeeping can have their own small commit.
- Do not repeatedly ask for grouping approval. If judgment remains genuinely
  unsafe, leave that part uncommitted and identify it rather than guessing about
  secrets, authorization, excluded content, or somebody else's concurrent edits.

## Preserve files; change only staging and commit history

1. Observe applicable exclusions and repository instructions before reading
   content. Never commit secrets, even when they are already staged.
2. Record the initial HEAD and index state. Record opaque byte fingerprints,
   existence/deletion state, and symlink targets for the permitted in-scope
   working-tree paths. Fingerprinting is preservation verification, not permission
   to inspect out-of-scope diffs. Store disposable artifacts outside the worktree.
3. Group whole files first. For a mixed file, use Git's index without rewriting
   the working copy:
   - Stage a selected patch with `git apply --cached`.
   - For an intermediate blob, use `git hash-object -w --stdin` and
     `git update-index --cacheinfo` with the original file mode.
   - In staged-only mode, derive every group from the captured initial staged
     blobs. Temporarily remove other groups from the index only, preserving
     their contents in the snapshot; otherwise `git commit` would include them
     too. After each commit, restore the uncommitted staged remainder against
     the new HEAD, including partial staging, additions, deletions, renames,
     modes, and symlinks. Use an alternate index if that is simpler.
   - In working-tree mode, `git add -- <explicit paths>` is appropriate for
     complete files. Do not use blanket staging that could capture new changes.
4. Do not edit, format, refactor, normalize line endings, stash, checkout, or
   restore working-tree files. Do not run automatic fixes or self-modifying
   commands. Do not discard unrelated staging. Do not amend or rewrite existing
   commits unless the user asks to regroup them (see below); never rewrite
   commits that are already pushed or shared.
5. Before each commit, inspect `git diff --cached` and ensure it contains exactly
   the intended group. Draft the message from **that staged diff alone**.
   Order dependent groups so prerequisites precede their consumers.
6. Run `git commit` with the message below. Stop on failure; do not bypass hooks
   or signing requirements. If a hook may rewrite files, resolve that constraint
   before running it. On failure, retain successful commits, restore only
   recoverable staging changes owned by this invocation, and report what remains.
7. Verify each commit's actual contents. Before staging another group, detect
   unexpected HEAD, index, or relevant file changes and stop if somebody else's
   work has intervened.
8. At completion, verify the original file fingerprints and deletion states are
   unchanged, every selected change is committed or explicitly reported as
   remaining, and out-of-scope staging is preserved. Do not claim the entire
   worktree is clean without checking; staged-only scope may leave other work.

This is a history-organization task, not a code-change task. Do not run broad
tests solely to categorize unchanged content. Honor mandatory repository checks;
use targeted checks for a questionable intermediate split. Do not install tools
or dependencies merely for this task.

## Regrouping existing commits

When the user asks to regroup a range of existing commits, the scope is the net
diff of that range instead of the index or working tree.

1. Confirm that no commit in the range has been pushed or shared, for example
   with `git branch -r --contains <oldest>`. If any has, stop and ask.
2. Choose how to apply the result based on the situation, and tell the user
   which one you chose and why. Ask if it is unclear:
   - **Proposal branch** (preferred default): build the new commits on a new
     branch, such as `<branch>_PROPOSED`, from the range's base, using a temporary
     `GIT_INDEX_FILE`, `git commit-tree`, and `git branch`. The original branch,
     HEAD, and working tree stay untouched. The user reviews it, then adopts or
     deletes it.
   - **In-place rewrite**: only with explicit consent. Record the original tip
     so it can be restored.
3. Take intermediate file versions from the original commits or build them as
   blobs. Never write working-tree files.
4. Verify that the new tip's tree equals the original tip's tree. Check each
   intermediate commit for obviously broken states, such as invalid syntax.
5. Report anything in the commit contents that references old commit hashes,
   because those hashes will not exist in the new history.

## Commit messages

- Follow Conventional Commits: `<type>[optional scope]: <short description>` in imperative mood, <=72 chars.
- Derive scope from the primary domain, module, or component (e.g. `auth`, `api`, `cli`, `config`). Omit scope for broad changes; do not use generic scopes like `code` or `files`.
- Keep body/footers concise and only when complexity warrants. Append `!` for breaking changes.
- Never commit credentials, tokens, private keys, or raw secrets. Do not add unsolicited attribution trailers.

## Output Format & Coaching

Omit introductory chatter. When complete, use this structure:

1. **Summary:**
   `<branch> now points at <N> new split commits on top of <base-hash> (replacing original <M> commits). Working tree clean; nothing pushed.`

2. **Commit List:**
   `<short-hash> <conventional-commit-subject> [(optional note: split from X / folded Y)]`

3. **Rollback info:**
   `Original tip: <hash> (<backup-branch-or-ref>). To restore: git reset --hard <backup-branch>`

4. **Dependency & PR Stacking:**
   - **Can be pushed independently:** `<hash> (<subject>)`, ... (or `None`)
   - **Dependent stack (<topic/area>):** `<prerequisite-hash>` -> `<next-hash>` -> `<leaf-hash>`

5. **Coaching & Next Steps:**
   - Act as a coach: recommend the user inspect the new commits first (e.g. `git log -p -<N>` or `git log --stat <base-hash>..HEAD`) to verify that the split boundaries match their intent.
   - Offer: once they are satisfied with the split, offer to help create separate branches for independent or stacked PRs (proposing branch names before creating them).

For message-only or plan-only requests, print the proposed Conventional Commit messages, the Dependency & PR Stacking Analysis, and no operational commentary.

## Acceptance scenarios

- Staged feature plus an unstaged fix: commit only staged feature groups; never
  absorb the fix when the staged scope becomes empty.
- Partially staged file: commit captured staged content, leaving unstaged bytes
  untouched and uncommitted.
- Empty index with unrelated changes: create purpose-based commits, including
  permitted new files; split mixed files through the index, not disk edits.
- Shared implementation, tests, and docs: keep one purpose together, with
  dependency-safe commit ordering.
- Ambiguous grouping: stop investigating after one minute and use a defensible
  grouping, not a spurious precise confidence score.
- Failed commit or concurrent changes: stop safely, retain completed commits,
  and report remaining work without silently overwriting anything.
