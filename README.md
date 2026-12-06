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

- w-handover
  - Description: Write a handover document so a future session can pick up where this one left off.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-handover
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-handover --global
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

- w-setup
  - Description: Create a project workspace for organizing work across sessions.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-setup
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-setup --global
    ```

- w-namesession
  - Description: Generate a short title (<=10 words) summarizing the current session's accomplishments for use as a session name.
  - Install:

    ```bash
    npx skills add -g kasajian/skills w-namesession
    ```
  - Update (per-skill):

    ```bash
    npx skills update w-namesession --global
    ```

- locate-files
  - Description: Fast file/folder name search on Windows using Voidtools Everything (es.exe). Use this to quickly find files or folders by name.
  - Install:

    ```bash
    npx skills add -g kasajian/skills locate-files
    ```
  - Update (per-skill):

    ```bash
    npx skills update locate-files --global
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

Notes

- The install command above assumes the `skills` CLI is available via npx and that you want a global install.
- When a new skill is added to this repository, update this README.md with the skill name, a one-line description, and the install command shown above.
