---
name: w-retro
description: Run a folder-scoped interactive retrospective workflow across the current session or previous sessions with pluggable harness strategies, title prefix tracking, embedded retro rubric analysis, and per-item w-gitcommit creation. Use when the user invokes /w-retro or asks for a scoped session retrospective.
metadata:
  author: kk
---

# Retrospective Workflow (`w-retro`)

Orchestrate single-session or multi-session retrospectives. Load and use the `w-agent-sessions` skill for all session operations and read [retro/SKILL.md](retro/SKILL.md) for code and environment analysis.

## Prefix Convention

- `"(retro) "` -- A retrospective is in progress (proposal ready, waiting for decisions). Sessions with this prefix stay in scope until marked `"(done) "`.
- `"(done) "` -- The retrospective is complete (the user decided, including "do nothing", and all selected actions finished). Only `"(done) "` sessions are excluded from future discovery.
- **Standalone retro session rule:** When `currentHasWork = false` and `currentSession` exists whose title does not start with `"(done)"` (case-insensitive), include `currentSession.id` in `prefix --ids` so the standalone `/w-retro` session moves to `"(retro) "` in Step 6 and `"(done) "` in Step 7 (or directly to `"(done) "` on Step 3/4 direct `done` exits). When `currentHasWork = true` and the user did not select `(current)`, omit `currentSession.id` from `prefix`.

## Prefix Results

`prefix` prints `updatedCount`, `skippedCount`, `blockedCount`, `needsHarnessRenameCount`, and per-ID `results`. Report `updatedCount` to the user. A `prefix` call is complete only when every ID ends `updated` or `skipped`. Resolve `needs-harness-rename` and `blocked` results using `w-agent-sessions` Result Handling before moving on, and name any ID still not renamed in the final reply.

## Steps

### 1. Inspect Session Summary and Current Session State

Run one command from the active workspace directory (via `w-agent-sessions`):

```bash
node <w-agent-sessions-dir>/w-agent-sessions.ts summary --workspace "<cwd>" --exclude-prefix "(done)"
```

Inspect the JSON output internally:

- `strategy` (`"agy"`, `"copilot"`, `"pi"`, `"opencode"`, `"generic"`, or a future agent strategy)
- `capabilities`: `canListSessions`, `canFilterWorkspace`, `canRename`
- `currentWorkspace` (normalized without `file:///`, such as `C:/Users/alice/repo`)
- `currentSession` (if available)
- `counts` (`all`, `exact`, `subtree`, `none`)
- `subtreeAgeSpan` (`{ newest, oldest }` or `null`)
- `otherWorkspaces` (counts for folders outside the current folder subtree, including `(none)`)
- `defaultPreview` (up to 5 most recent sessions in the current folder subtree)

Determine `currentHasWork` from the conversation context at zero extra cost:

- Set `currentHasWork = false` when `/w-retro` is the first user message in this conversation (no prior user turns or task work exist).
- Set `currentHasWork = true` when prior user turns or task work exist before `/w-retro`.

Also check the prompt tool:

- `canMultiSelect` is `true` when the harness provides a multi-select checkbox prompt (agy `ask_question` with `is_multi_select: true`, OpenCode `question` with `multiple: true`) or a form prompt with a multi-select `array` field (Copilot CLI `ask_user`).
- `Write-in...` in the steps below means the prompt's free-text answer (agy `Write-in...` option; OpenCode automatic `Type your own answer` option; Copilot CLI `ask_user` freeform value).
- In a form prompt, set the `(Recommended)` option as the field `default`. In a checkbox prompt, put the `(Recommended)` option first. In an OpenCode `question` prompt, give every option a short `description`.
Do not print the detected strategy name, capability flags, environment variables, or detection reasons to the user.
If `strategy` is `"generic"`, check whether the active harness provides native session listing or renaming tools. If renaming is unavailable, tell the user once and skip rename steps.
When `capabilities.canRename` is `true`, confirm the harness rename tool exists per `w-agent-sessions` Prerequisites. If it is missing, tell the user once which setting enables it, and plan to ask for `/rename <title>` for the current session.

### 2. Check for a Prior Retrospective in This Session

Check the current conversation for a prior `/w-retro` command, and check whether `currentSession.title` starts with `"(done)"` (case-insensitive) when `currentSession` is present.
If either condition is true, warn the user and ask if they want to continue before you proceed. (Do not treat a `"(retro)"` prefix alone as a completed retrospective.)

### 3. Show Scope Summary and Ask One Combined Scope Question

Always exclude sessions whose title starts with `"(done)"`, keep `"(retro)"` sessions in scope (in progress), and exclude child or workflow sub-sessions (`isChild = true`) unless the user asks to include them.
Always scope the current folder to `--workspace-mode subtree` (current folder and subfolders). Do not filter by days or other metrics; always show each session's relative age and date.

#### Path A: Harness with `canListSessions = true` (such as `agy`, `copilot`, or `opencode`)

1. Let `M = counts.subtree` (or `counts.all` when `capabilities.canFilterWorkspace` is `false`).
2. Print a compact scope header that links total sessions, other folders, and the current folder:
   - Headline: `Retrospective Scope: <currentWorkspace>` (append ` (+ subfolders)` only when `counts.subtree > counts.exact`).
   - Total line: `Total pending sessions (not marked "(done)") across all folders: <counts.all>`
   - Current folder line:
     - When `M > 1`: `- <currentWorkspace> (this folder): <M> sessions (newest: <subtreeAgeSpan.newest>, oldest: <subtreeAgeSpan.oldest>)`
     - When `M == 1`: `- <currentWorkspace> (this folder): 1 session` followed by the single entry from `defaultPreview`: `  1. <title> (<age>, <date>)` (append ` [active]` to `<title>` whenever a session has `isActive: true` in Step 3 or Step 4)
     - When `M == 0`: `- <currentWorkspace> (this folder): 0 sessions`
   - When `otherWorkspaces.length > 0`:
     Print `Other folders with pending sessions (start the harness in a folder to review it):` followed by up to the top 5 rows (`- <workspace>   <count> sessions`), plus `- + <R> more folders` if more than 5 folders exist.
   - Closing scope line:
     - When `M > 0`: `Because this session runs in <currentWorkspace>, the choices below cover only this folder.`
     - When `M == 0`: `Because this session runs in <currentWorkspace>, no previous sessions are in scope here.`

3. Ask **one** combined Question 1 (never show `All folders` as a normal choice, and omit presets larger than `M`). Every single-select prompt must contain at least 2 options; if only 1 option remains (for example `M == 1` with `canRename = false` and no other folders), append `Cancel`.
   - **When `currentHasWork = true`:**
     - Option 1: `(Recommended) Current session only`
     - When `M == 1`:
       - `Current + the 1 previous session in this folder`
     - When `M > 1`:
       - `Current + 5 most recent previous sessions (5 of M)` *(omit when `M <= 5`)*
       - `Current + 10 most recent previous sessions (10 of M)` *(omit when `M <= 10`)*
       - `Current + all M previous sessions in this folder`
     - When `otherWorkspaces.length > 0`:
       - `Override: pick another folder or (none)` *(always the last choice before UI `Write-in...`)*
   - **When `currentHasWork = false` (omit `Current session only`):**
     - When `M == 0`:
       - If `otherWorkspaces.length == 0`, stop cleanly after printing the scope header (no Question 1).
       - Otherwise: `(Recommended) Cancel (restart in another folder)` and `Override: pick another folder or (none)`.
     - When `M == 1`:
       - `(Recommended) Review the 1 previous session in this folder`
       - `Mark the 1 previous session "(done) " directly (skip retro)` *(only when `capabilities.canRename` is `true`)*
       - When `otherWorkspaces.length > 0`: `Override: pick another folder or (none)`
     - When `2 <= M <= 5` and `otherWorkspaces.length == 0`:
       - Skip Question 1 and go straight to Step 4 using `summary.defaultPreview` (use `Cancel` instead of `Go back (change folder or session count)` in Step 4).
     - When `M > 1` (otherwise):
       - `Most recent 5 previous sessions (5 of M)` *(Recommended when `M > 5`; omit when `M <= 5`)*
       - `Most recent 10 previous sessions (10 of M)` *(omit when `M <= 10`)*
       - `All M previous sessions in this folder` *(Recommended when `M <= 5`)*
       - When `otherWorkspaces.length > 0`: `Override: pick another folder or (none)`
   - **Write-in handling:** Accept a custom positive integer `N` to select the `N` most recent previous sessions in `<currentWorkspace>` (`--workspace-mode subtree --limit N`), including `(current)` in Step 4 when `currentHasWork = true`.

4. Handle the user's choice:
   - `Current session only` -> display the current session name and go directly to Step 5.
   - `Cancel` or `Cancel (restart in another folder)` -> stop cleanly.
   - `Review the 1 previous session in this folder` (shown only when `currentHasWork = false` and `M == 1`) -> the session title and age already appear in the header; use that session directly and go to Step 5 with no extra confirmation prompt.
   - `Mark the 1 previous session "(done) " directly (skip retro)` (shown only when `currentHasWork = false`, `M == 1`, and `capabilities.canRename` is `true`) -> run:

     ```bash
     node <w-agent-sessions-dir>/w-agent-sessions.ts prefix --set "(done)" --replace "(retro)" --skip-if "(done)" --ids <id>[,<currentSession.id>]
     ```

     Include `currentSession.id` per the standalone retro session rule, report the output per Prefix Results, and stop cleanly.
   - Any current-folder count choice (`5`, `10`, `all`, `1` when `currentHasWork = true`, or custom integer `N`):
     - When `N <= defaultPreview.length` (or `all` when `M <= defaultPreview.length`), reuse `summary.defaultPreview` (sliced to `N`) directly in Step 4 without calling `list`.
     - Otherwise, run:

       ```bash
       node <w-agent-sessions-dir>/w-agent-sessions.ts list --workspace "<currentWorkspace>" --workspace-mode subtree --exclude-prefix "(done)" --limit <n|all>
       ```

       and go to Step 4.
   - `Override: pick another folder or (none)` -> run the **Override sub-flow**:
     1. Ask the user to select a folder from `otherWorkspaces` (top entries, showing `<subtreeCount> sessions` when `subtreeCount > count`, and formatting `(none)` as `(none) - no workspace (<count> sessions)`), or enter a custom folder path in `Write-in...`.
     2. For a folder path, use `--workspace "<chosen>" --workspace-mode subtree`. For `(none)`, use `--workspace-mode none`.
     3. Let `N` be the matching session count for the selected target (`subtreeCount` from `otherWorkspaces`, `count` for `(none)`, or `counts.subtree` from `node <w-agent-sessions-dir>/w-agent-sessions.ts summary --workspace "<chosen>" --exclude-prefix "(done)"` when entered via `Write-in...`):
        - If `N == 0`: report `0 matching sessions` and let the user pick again or cancel.
        - If `N == 1`: fetch with `list --limit 1` and go to Step 4 so the user can choose `Run retro`, `Mark "(done) "`, or `Go back`.
        - If `2 <= N <= 5`: skip the count question, fetch with `list --limit all`, and go straight to Step 4.
        - If `N > 5`: ask one count question (`Most recent 5 (5 of N)` [Recommended], `Most recent 10 (10 of N)` [when `N > 10`], `All N matching`, plus `Write-in...`), fetch with `list`, and go to Step 4.

#### Path B: `generic` Strategy (`canListSessions = false`)

1. Discover previous sessions not marked `"(done)"` using the active harness's session tools or local logs, keeping workspace scope if the harness exposes it.
2. Apply the same `currentHasWork` rule (omit `Current session only` when `currentHasWork = false`), report the matching count `M`, ask how many most recent sessions to include (default: **5**, newest first), compute each session's relative age (`<1h ago`, `3d ago`, `6mo ago`) and date (`YYYY-MM-DD`), and proceed to Step 4.

### 4. Review and Confirm In-Scope Sessions and Action Before Starting Analysis

Do not run retrospective analysis or mark sessions `"(done) "` until the user confirms both the sessions and an explicit action, with at least 1 session selected.

1. Build the candidate list of `K` sessions from Step 3:
   - When `currentHasWork = true`, `currentSession.title` does not start with `"(done)"` (case-insensitive), and the user selected a previous-session option in the current folder, place the current session first tagged `(current)` so the user can toggle any item on or off (including `(current)`).
   - When `currentHasWork = false`, do not include the current session.
   - When two sessions share the same title and date, append `[HH:MM UTC]` (or short ID) so every checkbox label is unique.

2. Let the user check sessions and pick one explicit action:
   - **When `canMultiSelect` is `true` with a form prompt (Copilot CLI `ask_user`) and `K <= 15`:**
     - Print `Found <K> session(s) in <scope>.` and show one form with two fields:
       - `sessions`: multi-select `array` with one item per session label (`<Session Name> (<age>, <YYYY-MM-DD>, <workspace>)`, omitting `<workspace>` when unknown or identical to `<currentWorkspace>`), with every item in `default`.
       - `action`: single-select `string` with no `default`: `Run retro on checked sessions`, `Mark checked sessions "(done) " directly (skip retro)` *(only when `capabilities.canRename` is `true`)*, `Go back (change folder or session count)` *(or `Cancel` when Step 3 was skipped with no other folders)*, and `Stop` *(only when redisplaying remaining sessions after a direct `"(done) "` mark)*.
     - Handle the answer with the checkbox rules below: an empty `sessions` field -> ask once to select at least 1 session; an empty `action` field -> ask once which action to run (do not guess).
   - **When `canMultiSelect` is `true` with a checkbox prompt (agy `ask_question`, OpenCode `question`) and `K <= 15`:**
     - **Do not** print a separate numbered `1..K` list above the checkbox prompt.
     - Compute the exact item ranges for the header and question text:
       - When `K > 1`: `sessionsEnd = K + 1`, `actionsStart = K + 2`, `actionsEnd = actionsStart + (actionCount - 1)`.
       - When `K == 1`: omit `[Sessions] All 1 sessions below`, so `sessionsEnd = 1`, `actionsStart = 2`, `actionsEnd = 2 + (actionCount - 1)`.
     - Print this short 2-line header:

       ```text
       Found <K> session(s) in <scope>.
       Check sessions (1-<sessionsEnd>) AND check ONE [Action] (<actionsStart>-<actionsEnd>).
       ```

     - Show a multi-select checkbox prompt (agy `is_multi_select: true`; OpenCode `multiple: true`) with question `Select sessions (1-<sessionsEnd>) and ONE action (<actionsStart>-<actionsEnd>).` and these options:
       - `(Recommended) [Sessions] All <K> sessions below` *(only when `K > 1`)*
       - One checkbox per session: `  - <Session Name> (<age>, <YYYY-MM-DD>, <workspace>)` (omit `<workspace>` when unknown or when identical to `<currentWorkspace>`)
       - `[Action] Run retro on checked sessions`
       - `[Action] Mark checked sessions "(done) " directly (skip retro)` *(only when `capabilities.canRename` is `true`)*
       - `[Action] Go back (change folder or session count)` *(or `[Action] Cancel` when Step 3 was skipped with no other folders)*
       - `[Action] Stop` *(only when redisplaying remaining sessions after a direct `"(done) "` mark)*
     - Handle selections strictly with no default action:
       - `[Action] Go back (change folder or session count)` -> return to Step 3 immediately.
       - `[Action] Cancel` -> stop cleanly.
       - `[Action] Stop` -> when `currentHasWork = false` and you marked sessions `"(done) "` in this run, mark `currentSession.id` `"(done) "` per the standalone retro session rule; then stop cleanly.
       - Both `Run retro` and `Mark "(done) "` checked -> ask once to clarify.
       - Neither `Run retro` nor `Mark "(done) "` checked -> ask once which action (`Run retro` or `Mark "(done) "`) to run on the checked sessions (do not guess).
       - An action checked with zero sessions checked -> ask once to select at least 1 session.
       - Both `[Sessions] All K sessions below` and individual `  - ` sessions checked -> ask once to clarify.
       - Valid sessions + `[Action] Run retro on checked sessions` -> proceed to Step 5.
       - Valid sessions + `[Action] Mark checked sessions "(done) " directly (skip retro)` -> run:

         ```bash
         node <w-agent-sessions-dir>/w-agent-sessions.ts prefix --set "(done)" --replace "(retro)" --skip-if "(done)" --ids <id1,id2,...>
         ```

         report the output per Prefix Results, remove the marked sessions from the candidate list, and if `>= 1` sessions remain, repeat Step 4 with `[Action] Stop` included; otherwise mark `currentSession.id` `"(done) "` when `currentHasWork = false` (per the standalone retro session rule) and stop cleanly.
   - **Fallback (when `canMultiSelect` is `false` or `K > 15`):**
     - Print the numbered `1..K` list (`<Session Name> (<age>, <YYYY-MM-DD>, <workspace>)`, omitting `<workspace>` when unknown or identical to `<currentWorkspace>`).
     - Ask the user to reply with an explicit action and session numbers (for example: `retro all`, `retro 1, 3, 5`, `retro exclude 2, 4`, `done 2, 4` when `capabilities.canRename` is `true`, or `back`).

### 5. Run Embedded `retro` Rubric on Confirmed Sessions

1. If the user changed the selection in Step 4, display the final confirmed session names.
2. If any confirmed session has `isActive: true`, warn the user that it is still running and ask whether to pause or analyze the partial snapshot before reading transcripts.
3. For prior Antigravity sessions, read compact timelines first before inspecting raw transcripts:

   ```bash
   node <w-agent-sessions-dir>/w-agent-sessions.ts digest --format text --ids <id1,id2,...>
   ```

   Inspect raw transcript lines only for steps that need deeper evidence.
4. Read `<skill-dir>/retro/SKILL.md` directly and follow its retrospective analysis rubric on only the confirmed session(s). Do not invoke `retro` as an external skill or run it as a script. Validate every candidate issue against the current codebase and omit issues that are already fixed.
5. Present a single unified report in severity order, with numbered items (`#1`, `#2`, ...). Give each item a short title, category, severity, evidence (why it matters), and proposed change so the user can pick items easily.

### 6. Mark Proposals with `"(retro) "` and Ask for Decisions

When `capabilities.canRename` is `true` (or the active harness supports renaming):

1. Only after presenting the retrospective report, run (including `currentSession.id` when `currentHasWork = false` per the standalone retro session rule):

   ```bash
   node <w-agent-sessions-dir>/w-agent-sessions.ts prefix --set "(retro)" --skip-if "(retro),(done)" --ids <id1,id2,...>
   ```

   Handle the output per `w-agent-sessions` Result Handling: resolve every `needs-harness-rename` and `blocked` result before asking for decisions. (Or rename through the active harness tool if running under a `generic` fallback with native rename support.)
2. Stop and ask the user for decisions. In Copilot CLI, text written before a tool call in the same turn can be hidden, so the `ask_user` form must be self-contained: put the full numbered report (`#<i>`, title, severity, one-line proposed change) in the form `message`, and make each option label describe its change (for example `#2: Move ripgrep flags to RIPGREP_CONFIG_PATH`):
   - When the report has `0` actionable items, ask whether to mark the sessions `"(done) "` with no code changes.
   - When the report has `N >= 1` items and `canMultiSelect` is `true`, ask with a multi-select prompt (`ask_question` / `question` checkbox or Copilot CLI `ask_user` form):
     - Note briefly that per-item commits via `w-gitcommit` run by default, while pushing commits runs only if checked.
     - Options: `All items (#1-#N)` *(only when `N > 1`)*, one checkbox per item (`#<i>: <short title and change>`), `None (mark "(done) " only)`, and -- when in a Git worktree -- `[Git] Push commits to remote after applying (the w-gitdone skill)` *(unchecked / `default: false`; never pre-checked)*.
   - Fallback (when `canMultiSelect` is `false`): ask the user which numbered items to apply (or `all` / `none`), noting that per-item commits stay local unless they include `push`.

### 7. Apply Decisions, Commit Per Item via `w-gitcommit`, and Mark Complete with `"(done) "`

Once the user responds with decisions (even if the decision is to do nothing):

1. **Sync before starting (only when pushing in a Git worktree):** Run the `w-gitdone` skill before applying changes only if the user opted into pushing (`[Git] Push ...` or `push`). When keeping commits local, skip pre-sync push and isolate each retrospective commit strictly to its own changed files or hunks. (Skip when the user chose `none` or the workspace is not a Git worktree.)
2. **Apply and commit each selected item separately via `w-gitcommit` (default):** (If the workspace is not a Git worktree, apply and verify the selected items in the working tree and skip Git steps.)
   - **Check Git state first:** Verify the workspace is a Git worktree and run `git status --porcelain`. If unrelated uncommitted changes already exist, warn the user and isolate each retrospective commit strictly to that item's own changed files or hunks (never absorb unrelated work).
   - **Order items rationally:**
     1. Independent items first (or preparatory items before dependent ones).
     2. Dependent items stacked topologically after their prerequisites.
     3. Never split intertwined edits into a broken intermediate state.
   - **Apply, verify, and commit one item at a time:**
     1. Implement the item together with its directly associated tests and docs.
     2. Run relevant verification checks for that item.
     3. Stage only the files or hunks belonging to that item (`git add -- <paths>`, or index-only `git apply --cached` when an edit shares a file with unrelated changes).
     4. Invoke `w-gitcommit` to commit the staged item. Include the full retrospective report context in the commit message body so a developer can open a PR directly from the commit for lead review:
        - Retrospective item number, title, category, and severity.
        - Why the change was made (observed session friction and evidence from the report).
        - What changed, verification performed, and any tradeoffs or follow-up notes for the lead.
   - **Print a Commit and PR Stacking Summary:**
     - List each commit: `<short-hash> <subject> (Retro #<n>)`.
     - **Can ship as standalone PRs:** `<short-hash> (<subject>)`, ... (or `None`).
     - **Dependent stack:** `<prereq-hash> -> <next-hash>` (when any items depend on earlier ones).
     - State whether the commits were pushed or kept local, and offer to help create separate branches for standalone or stacked PRs if desired.
   - **Sync after finishing (only if push was requested):** Run the `w-gitdone` skill only if the user opted into pushing (`[Git] Push ...` or `push`). Otherwise keep the commits local.
3. After all selected actions (and any commits) are complete and verified, when `capabilities.canRename` is `true` (including `currentSession.id` when `currentHasWork = false` per the standalone retro session rule):

   ```bash
   node <w-agent-sessions-dir>/w-agent-sessions.ts prefix --set "(done)" --replace "(retro)" --skip-if "(done)" --ids <id1,id2,...>
   ```

4. Report the output per Prefix Results, resolving every `needs-harness-rename` and `blocked` result first. The run is complete only when every ID passed to `prefix` ended `updated` or `skipped`; name any other ID in the final reply. Always tell the user if uncommitted work remains in the workspace (check `git status --porcelain` in affected Git repos).
