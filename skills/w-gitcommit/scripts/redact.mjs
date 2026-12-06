#!/usr/bin/env node
// Fail-closed mechanical secret redactor for w-gitcommit (mirrors gitdone/src/render/redact.ts).

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CORE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:[^@\s/]+@[^\s]+/gi,
  /\b((?:api[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd|pwd|secret|connection[_-]?string)\s*[:=]\s*)([^\s,;'"`]{4,})/gi
];

function applyPattern(input, pattern) {
  let count = 0;
  const clone = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  const text = input.replace(clone, (...args) => {
    count += 1;
    if (args.length >= 5 && typeof args[1] === "string" && typeof args[2] === "string") {
      return `${args[1]}[REDACTED]`;
    }
    return "[REDACTED]";
  });
  return { text, redactedCount: count };
}

export function redactCommitText(raw, extraPatterns = []) {
  let current = raw;
  let total = 0;

  for (const pattern of CORE_SECRET_PATTERNS) {
    const res = applyPattern(current, pattern);
    current = res.text;
    total += res.redactedCount;
  }

  for (const extra of extraPatterns) {
    const res = applyPattern(current, new RegExp(extra, "g"));
    current = res.text;
    total += res.redactedCount;
  }

  return { text: current, redactedCount: total };
}

export function findRepoRoot(startDir) {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(startDir);
    current = parent;
  }
}

export function loadExtraRedactPatterns(repoRoot) {
  const configPath = join(repoRoot, "gitdone.config.json");
  if (!existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.extraRedactPatterns)) return [];
  return raw.extraRedactPatterns.filter((item) => typeof item === "string" && item.length > 0);
}

function parseRepoArg(argv) {
  const idx = argv.indexOf("--repo");
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return process.cwd();
}

function isDirectExecution() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(invoked)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const repoRoot = findRepoRoot(parseRepoArg(process.argv.slice(2)));
  const extraPatterns = loadExtraRedactPatterns(repoRoot);
  const input = readFileSync(0, "utf8");
  const result = redactCommitText(input, extraPatterns);
  process.stdout.write(result.text);
}
