---
name: w-locate-file
description: INSTANT file/folder name search on Windows using es.exe.
  ALWAYS USE THIS FOR ALL FILE AND FOLDER NAME SEARCHES.
  ALWAYS assume Voidtools Everything es.exe is installed.
version: 1.02
metadata:
  author: kk
---

## Capabilities
You can search the local Windows filesystem instantaneously using Voidtools Everything (es.exe).

## Step-by-Step Execution
When the user asks to find a file, folder, or filter by file type:
1. Execute the `es.exe` command in the terminal using the following format:
   `es.exe [options] "search query"`
2. Parse the standard output to find the exact file paths. Output format: one full path per line.
3. If `es.exe` fails with `Error 8` (Everything IPC not found), stop calling `es.exe` for the rest of the session. Use `rg --files <dir> | rg -i <pattern>` or `Get-ChildItem -Path <dir> -Depth 2` on a narrow subfolder instead. Omit `--hidden` and positive `-g`/`--glob` flags on `rg --files` (positive globs override `.gitignore`), and never scan `%USERPROFILE%` or `C:\` recursively.

## Search Filters
Search string can be:
- text : locates files or folders containing text
- path:text : locates files or folders path containing text
- folder:text : locates folder names containing text
- file:text : locates file names containing text
- ext:<ext1>[;<ext2>...] : locates files or folders where extension is ext1 (or ext2, etc.)

## Common ES.exe Options
- `-case`: Match case.
- `-p`: Match full path and filename.
- `-w`: Match whole words.
- `-ad`: Limit scope to folders.
- `-a-d`: Limit scope to files.
- `-sort <name[-ascending|-descending]>`: Sort results (for example, `-sort date-modified-descending`, `-sort size-descending`, `-sort name-ascending`).
- `/o-d` (descending, newest first) or `/od` (ascending, oldest first): DIR-style date-modified sort (also `/on`, `/os`, `/oe`; add `-` for descending).
- `-r`: Search using Regular Expressions (`\\` matches a literal backslash, `\.` matches a literal dot). Example: `es.exe -r "\\hello\.(c|js)$"`

## Example Usage
- To find files or folders with path containing "budget":
  `es.exe budget`
- To find files containing "budget":
  `es.exe file:budget`
- To find folders containing "budget":
  `es.exe folder:budget`
- To find excel files:
  `es.exe -a-d ext:xls;xlsx`
- To find pptx files where path contains "AppData": 
  `es.exe -a-d path:appdata ext:pptx`
- To find files named AGENTS.md:
  `es.exe -a-d -r "\\AGENTS\.md$"`
- To find all .git folders:
  `es.exe -ad -r "\\\.git$"`

Whenever possible, prefer non-regex filters because they're faster
