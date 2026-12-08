# Harness Strategies (`w-agent-sessions`)

`w-agent-sessions.ts` selects the first matching adapter from `STRATEGIES`, or uses `generic` as fallback:

- **`agy` (`strategies/agy.sub.ts`):** Matches when `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_CONVERSATION_ID` are set. Lists and renames sessions through `ConversationService`, skips non-current sessions without a `transcript.jsonl` log, and reads normalized workspace paths (`file:///` removed, such as `C:/Users/alice/repo`) from `conversation_summaries.db` in read-only mode.
- **`copilot` (`strategies/copilot.sub.ts`):** Matches when `COPILOT_AGENT_SESSION_ID` is set (GitHub Copilot CLI). Reads `session-state/<id>/workspace.yaml` under `$COPILOT_HOME` (default `~/.copilot`), uses `cwd` as the workspace, and skips sessions whose `events.jsonl` has no `user.message`. Renames a closed session by rewriting `name` and `user_named: true` in `workspace.yaml`, reports the current session as `needs-harness-rename` and other sessions with a live `inuse.<pid>.lock` as `blocked`. For the current session it also resets `user_named` to `false` (`prepareHarnessRename`) when `workspace.yaml` exists, because the `rename_session` tool (needs `sessionManagementTools.enabled`) returns `applied: false` while that flag is `true`, and returns the `nextAction` telling the agent to call `rename_session` with the title.
- **`pi` (`strategies/pi.sub.ts`):** Matches when `PI_CODING_AGENT=true` or `AI_AGENT=pi` is set (Pi coding agent). Reads JSONL session files from `~/.pi/agent/sessions/` grouped by workspace directory. Detects the current session through `PI_SESSION_ID`. Renames a session by appending a system message with the new title to the session JSONL file.
- **`opencode` (`strategies/opencode.sub.ts`):** Matches when `AI_AGENT=opencode`, `OPENCODE=1`, or `OPENCODE_SESSION_ID` is set. Lists and renames sessions through the OpenCode HTTP API (`opencode api`), so the server updates the stored session and any open session. Reads title, `parentID` (child sessions), last update time, and `location.directory`, and pages through `GET /api/session` until the cursor ends. Never reports `blocked`.
- **`generic` (`strategies/generic.sub.ts`):** Fallback for harnesses without a strategy.

## Add a New Strategy

To add a strategy for another coding agent (for example, `strategies/cursor.sub.ts`):

1. Implement `SessionStrategy` from `strategies/types.sub.ts` (`detect`, `getCapabilities`, `getCurrentSession`, `getSession`, `listSessions`, `getRenameBlocker`, `renameSession`).
2. Import the strategy in `w-agent-sessions.ts` and register it above `genericStrategy` in `STRATEGIES`.
3. Keep all code inside this skill directory. Reuse `normalizeWorkspacePath`, `matchesWorkspace`, `computePrefixedTitle`, and `formatRelativeAge` from `strategies/types.sub.ts`.
