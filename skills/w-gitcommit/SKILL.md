---
name: w-gitcommit
description: 'Draft a Gitmoji Conventional Commit message and execute git commit. Uses exclusively staged changes when present, or stages and commits all working-tree changes when the index is empty. Use for /w-gitcommit or automated single-commit workflows.'
metadata:
  author: kk
---

# Skill: w-gitcommit

## Purpose
Enforces context isolation when drafting and executing a Git commit. If staged changes exist, this skill drafts a message from `git diff --cached` and commits only the staged index. If the staging area is empty, this skill inspects all unstaged and untracked files, stages them, and commits them.

## When to Use
- When the user runs `/w-gitcommit`, asks to draft and run a commit, or requests an automated single commit.
- When you must keep unstaged working-tree changes out of a staged-only commit.

## Inputs
- **Git Context**: Diffs and status output from the active Git repository.

## Instructions
Run these steps in sequence when this skill is invoked:

1. **Verify Git Repository and Load Optional Config**: Confirm that the active directory is an initialized Git repository (`git rev-parse --show-toplevel`). If not, exit with an error. If `gitdone.config.json` exists at the repository root, read these 4 optional keys:
   - `budgets.style`: `gitmoji` (default), `conventional` (`<type>[optional scope]: <summary>` without gitmoji), or `plain` (`<Summary>` without type or gitmoji).
   - `budgets.maxHeadlineChars`: max headline length (default `255`).
   - `extraSecretPathGlobs`: extra globs appended to the built-in secret-path exclusions below.
   - `extraRedactPatterns`: loaded automatically by `scripts/redact.mjs`.
2. **Scan Staging Area**: Run `git diff --cached --quiet` to check if any changes are staged.
3. **Route Context Logic**:
   - **Secret-bearing and AI-ignore paths**: Always exclude `env.txt`, `env.*.txt`, `.env`, `.env.*` (except `*.example`/`*.sample`/`*.template`), `secrets/**`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `*.secret`, `extraSecretPathGlobs`, and any matching rule from these 13 root AI ignore files (when present at repo root, skipping `#` comments and blank lines, honoring `!` negation, and keeping `.env.example`/`.sample`/`.template` exempt unless explicitly matched): `.aiignore`, `.aiexclude`, `.aiderignore`, `.claudeignore`, `.clineignore`, `.codeiumignore`, `.cursorignore`, `.cursorindexingignore`, `.geminiignore`, `.llmignore`, `.repomixignore`, `.rooignore`, `.zedignore`.
   - **Scenario A (Staged Changes Exist)**:
     - First check staged non-deleted paths (`git diff --cached --name-only --diff-filter=ACMR -z`) against the secret-bearing and AI-ignore paths above. If any match is staged, fail fast, list the staged secret paths, tell the user to unstage them, and stop without committing.
     - Check whether the staged index consists only of renames/moves (for example, from `git mv`) while non-secret unstaged edits or untracked files exist in the working tree. If so, automatically fall back to the full non-secret working tree instead of committing a broken half-state. Otherwise, read context exclusively from `git diff --cached` and do **NOT** scan, stage, or include unstaged files or untracked files.
   - **Scenario B (Staging Area is Empty)**: If `git diff --cached --quiet` returns exit code `0`, check `git status --porcelain`. If the working tree is clean, report that there are no changes to commit and stop. Otherwise, identify any secret-bearing or AI-ignored paths from `git status --porcelain -z -uall` and exclude them from inspection and staging. If only secret-bearing or AI-ignored files are dirty, leave them unstaged and stop without committing. Otherwise, check `git rev-parse --verify HEAD`: if `HEAD` exists, read tracked diffs with `git diff HEAD -- . ':(exclude,literal)<path>'` (or `git diff HEAD` when none are excluded); if `HEAD` does not exist (unborn repo), read staged and untracked non-secret files directly without running `git diff HEAD`.
4. **Draft the Commit Message**:
   - Follow `budgets.style` from `gitdone.config.json` (default: [Conventional Commits](https://conventionalcommits.org) prefixed with a leading Gitmoji: `<gitmoji> <type>[optional scope]: <short description>`, followed by a concise body and footer(s) when needed).
   - **Allowed Types & Gitmojis**:
     - `feat` -> `✨` (new feature)
     - `fix` -> `🐛` (bug fix; use `🔒` for security fixes)
     - `docs` -> `📝` (documentation; use `💡` for source comments only)
     - `style` -> `🎨` (formatting / code style without logic changes)
     - `refactor` -> `♻️` (code refactoring; use `🚚` for pure file moves/renames)
     - `perf` -> `⚡️` (performance improvement)
     - `test` -> `✅` (adding or updating tests)
     - `build` -> `📦` (build system or dependencies; use `➕` add, `➖` remove, `⬆️` upgrade, `⬇️` downgrade when uniform)
     - `ci` -> `👷` (CI/CD pipeline or workflow changes)
     - `chore` -> `🔧` (configuration or maintenance; use `🔥` when purely removing code or files)
     - `revert` -> `⏪` (reverting a previous commit)
   - **Scope Derivation**: Derive the scope from the primary domain, module, or component name (for example, `auth`, `api`, `cli`, `config`). Omit the scope when changes span multiple unrelated areas. Do not use file paths or generic terms (`code`, `files`).
   - **Breaking Changes**:
     - Use `💥` as the leading gitmoji and append `!` after the type or scope (for example, `💥 feat(auth)!: replace session tokens with jwt` or `💥 refactor!: overhaul config structure`).
     - Add a `BREAKING CHANGE: <explanation>` footer that states what broke and how to migrate.
   - **Secret Sanitization**: Never include credentials, tokens, private keys, or raw secrets from the diff in the commit message. Never stage or commit files that contain exposed secrets.
   - Write the summary line in the imperative mood, present tense, and at most `255` characters (or `budgets.maxHeadlineChars` if configured in `gitdone.config.json`).
5. **Execute the Commit**:
   - **Scenario A (Staged Changes Exist)**: Commit only the current index. Do not run `git add` or `git commit -a` unless falling back from a pure-rename index.
   - **Scenario B (Staging Area was Empty or Pure-Rename Fallback)**: Stage only non-secret working-tree changes with `git add -A -- . ':(exclude,literal)<path>'` (or `git add -A` when no secret-bearing paths are dirty), verify `git diff --cached --name-only --diff-filter=ACMR -z` excludes every secret-bearing path, and leave excluded files unstaged for human review before committing the staged index.
   - Pipe the drafted commit message through `scripts/redact.mjs` into `git commit -F -` (using `--repo <repoRoot>` if needed) so mechanical secret redaction runs before committing.
     On Windows PowerShell:
     ```powershell
     $OutputEncoding = [Text.UTF8Encoding]::new($false); @'
     <subject>

     <body>
     '@ | node "<skill-dir>/scripts/redact.mjs" | git commit -F -
     ```
     On POSIX shells:
     ```bash
     node "<skill-dir>/scripts/redact.mjs" <<'EOF' | git commit -F -
     <subject>

     <body>
     EOF
     ```
     Do not bypass Git hooks (`--no-verify`) and do not push to a remote unless the user asks.
   - Verify that `git commit` exited with code `0`. If the commit fails, report the Git error and stop.

## Output Format
- Print the final formatted commit message directly to standard output.
- **Strict Rule**: Do not wrap the message in chat preambles, introductory text (such as "Here is your message:"), or trailing operational chatter.
- **Chained Skills Exception**: When another skill runs immediately after `/w-gitcommit` in the same prompt, append only that follow-up skill's required summary after the commit message.

## Examples

### Example 1: Staged Context Only
**Input Situation**: `git status` shows `index.js` as staged and `styles.css` as unstaged.
**Action**: Reads the diff of `index.js` only, drafts the message below, and runs `git commit` without staging `styles.css`.
**Output**:
```text
✨ feat(auth): integrate jwt verification middleware into base router

- Add jsonwebtoken validation block to incoming request pipeline
- Secure downstream user endpoints from unauthenticated access
```

### Example 2: Empty Staging Area Fallback
**Input Situation**: `git status` shows an empty index, unstaged changes in `utils.js`, and an untracked file named `logger.js`.
**Action**: Reads the changes in `utils.js` and `logger.js`, drafts the message below, runs `git add -A`, and runs `git commit`.
**Output**:
```text
♻️ refactor(diagnostics): abstract log processing to separate utility file

- Move base console overrides out of primary core utils configuration
- Introduce logger.js template for structured runtime file streams
```
