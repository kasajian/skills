# skills

This repository contains reusable "skills" that can be installed with the `skills` CLI.

Available skills

To install all skills at once:

```bash
npx skills add -g kasajian/skills
```

To update all installed skills globally:

```bash
npx skills update --global
```

Or install individual skills:

- w-agent-sessions
  - Description: Discover, list, search, digest, rename, and prefix-tag coding-agent sessions across Antigravity, Copilot CLI, Pi, and OpenCode.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-agent-sessions
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-agent-sessions --global
    ```

- w-persist
  - Description: Summarize the current session and persist technical/architectural reasoning to the project's documentation.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-persist
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-persist --global
    ```

- w-namesession
  - Description: Generate a concise session title (at most 10 words) summarizing the current session's accomplishments and rename the current session via w-agent-sessions.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-namesession
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-namesession --global
    ```

- w-locate-file
  - Description: Fast file/folder name search on Windows using Voidtools Everything (es.exe). Use this to quickly find files or folders by name.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-locate-file
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-locate-file --global
    ```

- w-gitcommit
  - Description: Draft a Gitmoji Conventional Commit message and execute git commit from staged changes, or from all non-secret working-tree changes when the index is empty.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-gitcommit
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-gitcommit --global
    ```

- w-gitdone
  - Description: Commit pending changes via w-gitcommit, pull upstream changes with AI conflict resolution, and push the current branch.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-gitdone
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-gitdone --global
    ```

- w-retro
  - Description: Run a folder-scoped interactive session retrospective with title prefix tracking and per-item commits (requires w-agent-sessions and w-gitcommit; optional w-gitdone for pushing).
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-retro
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-retro --global
    ```

- w-force-cot
  - Description: Enforce structured Chain-of-Thought reasoning and forensic scratchpad analysis before generating code or execution steps.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-force-cot
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-force-cot --global
    ```

- w-split-gitcommits
  - Description: Create purpose-based Git commits from uncommitted changes or regroup unpushed commits without editing working-tree files.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-split-gitcommits
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-split-gitcommits --global
    ```

Notes

- The install command above assumes the `skills` CLI is available via npx and that you want a global install.
- When a new skill is added to this repository, update this README.md with the skill name, a one-line description, and the install command shown above.
