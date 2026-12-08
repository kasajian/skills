---
name: w-namesession
description: Generate a concise session title (at most 10 words) summarizing the current session's accomplishments and rename the current session across supported coding harnesses. Use at the end of a session or when the user asks to name or rename the session, including via /name session.
argument-hint: none
metadata:
  author: kk
---

# w-namesession

Generate a concise session title from the conversation history and rename the current session. Focus on what was built, designed, or audited - not process.

## When to use

At the end of a session, or whenever the user asks to name or rename the session. Invoke via `/name session`.

## Steps

1. **Draft the title:** Review the **entire** conversation history from start to finish (do not rely on recency). Identify every module designed or implemented, file created, structural change, or cross-cutting task. Condense into a comma-separated list of key modules and tasks following the Title Rules below.
2. **Rename the current session:** Load and use the `w-agent-sessions` skill to run `rename --title "<title>"` on the current session and resolve its result (`updated`, `skipped`, `needs-harness-rename`, `blocked`, or `unsupported`).
3. **Report the outcome:**
   - When renamed: print the final title and confirm the current session was renamed.
   - When `unsupported` or automatic rename is unavailable: print the proposed title and tell the user automatic rename is unavailable (suggest `/rename <title>`).
   - Never report success if a rename tool failed or returned `applied: false`.

## Title Rules

1. Max ~10 words, fewer is better.
2. Abbreviate obvious terms (e.g., "ringbuf" for ring buffer, "checksum" for CRC32/SHA-1).
3. List the significant modules or tasks built. Omit minor documentation updates.
4. Do not say "and more" or "etc" - if it does not fit, drop the least significant item.
5. No full stops at the end.

## Examples

- `Arc: url,http,random,checksum,base64,path,ringbuf`
- `Arc: dir,sleep,mmap,temp,watch stubs`
- `Forge: meson.build, meson.options, all .c impls`
- `.h audit: metadata,agent blocks,xrefs`
