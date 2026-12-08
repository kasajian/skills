---
name: w-agent-sessions
description: Discover, list, search, digest, rename, and prefix-tag coding-agent sessions across Antigravity, Copilot CLI, Pi, and OpenCode. Use when renaming the current or a past session, listing or searching recent sessions in a workspace, reading compact transcript digests, or when another skill delegates session operations.
metadata:
  author: kk
---

# Agent Sessions (`w-agent-sessions`)

Manage coding-agent sessions across supported harnesses using `w-agent-sessions.ts`. Read [STRATEGIES.md](STRATEGIES.md) only when adding or debugging a harness adapter.

## Prerequisites

- Copilot CLI provides `rename_session` only when `sessionManagementTools.enabled` is `true` in `~/.copilot/settings.json` (off by default).
- OpenCode uses `opencode api` on `PATH` or the `session.rename` tool.

## Commands

Run from the active workspace directory:

```bash
# Detect active harness strategy, capabilities, and current session
node <skill-dir>/w-agent-sessions.ts detect --workspace "<cwd>"

# Workspace counts and top 5 preview (optionally exclude prefixes like "(done)")
node <skill-dir>/w-agent-sessions.ts summary --workspace "<cwd>" [--exclude-prefix "(done)"]

# List matching sessions sorted newest first
node <skill-dir>/w-agent-sessions.ts list --workspace "<cwd>" --workspace-mode subtree --limit 5 [--include-current] [--exclude-prefix "(done)"] [--format text]

# Search session titles and user prompts
node <skill-dir>/w-agent-sessions.ts search --workspace "<cwd>" --query "<text>" [--exclude-prefix "(done)"]

# Build a compact bounded transcript timeline
node <skill-dir>/w-agent-sessions.ts digest --format text --ids <id1,id2,...>

# Rename the current session (or pass --id <id> for another session)
node <skill-dir>/w-agent-sessions.ts rename --title "<title>" [--id <id>] [--dry-run]

# Apply or replace a title prefix across session IDs
node <skill-dir>/w-agent-sessions.ts prefix --set "(retro)" [--replace "(retro)"] [--skip-if "(retro),(done)"] --ids <id1,id2,...> [--dry-run]
```

## Quiet Output Rule

Do not print the detected `strategy` name, capability flags, environment variables, or detection reasons to the user unless reporting a failure.

## Result Handling (`rename` and `prefix`)

`rename` outputs one result (`action` is `updated`, `skipped`, `would-update`, `needs-harness-rename`, `blocked`, or `unsupported`). `prefix` outputs `updatedCount`, `skippedCount`, `blockedCount`, `needsHarnessRenameCount`, and per-ID `results`.

A rename or prefix batch is complete only when every target ID ends `updated` or `skipped`. Handle each other action before finishing:

- **`needs-harness-rename`**: Run `nextAction` verbatim (call Copilot CLI `rename_session` or OpenCode `session.rename` with the result `title`). If the tool is unavailable or returns `applied: false`, treat the rename as failed: never report success, and ask the user to run `/rename <title>`. Call only the rename tool; never call `create_session`, `send_session_message`, or `close_session`.
- **`blocked`**: Show each title and `reason`, ask the user to close that session (or run `/rename <title>` inside it), and after confirmation rerun the command for those IDs.
- **`unsupported`** (or script failure): Check whether the active harness exposes a native session rename or listing tool and use it. If renaming is unavailable, tell the user once and provide `/rename <title>` when renaming.

After handling, name any ID that is still not renamed; never summarize a pending rename as done.
