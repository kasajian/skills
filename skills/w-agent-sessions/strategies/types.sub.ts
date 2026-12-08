/**
 * Purpose: shared strategy contract and pure session-filtering helpers for w-agent-sessions.
 * Exports: WorkspaceMode, PrefixOptions, SessionRecord, StrategyCapabilities, SessionStrategy,
 *   isWindowsDrivePath, normalizeWorkspacePath, canonicalizeWorkspacePath, createWorkspaceCanonicalizer,
 *   parseWorkspaceUrisJson, matchesWorkspace, normalizeSessionTitle, hasTitlePrefix,
 *   computePrefixedTitle, formatRelativeAge.
 */

import { realpathSync } from 'node:fs';

export type WorkspaceMode = 'exact' | 'subtree' | 'none' | 'all';

export interface PrefixOptions {
  set: string;
  replace?: readonly string[];
  skipIf?: readonly string[];
}

export interface SessionRecord {
  id: string;
  title: string;
  updatedAt: string;
  workspace: string | null;
  workspaces: string[];
  isCurrent: boolean;
  isChild: boolean;
  isActive?: boolean;
}

export interface StrategyCapabilities {
  canListSessions: boolean;
  canFilterWorkspace: boolean;
  canRename: boolean;
}

export interface SessionStrategy {
  readonly name: string;
  detect(env: Record<string, string | undefined>): boolean;
  getCapabilities(env: Record<string, string | undefined>): StrategyCapabilities;
  getCurrentSession(env: Record<string, string | undefined>): Promise<SessionRecord | null>;
  getSession(env: Record<string, string | undefined>, id: string): Promise<SessionRecord | null>;
  listSessions(env: Record<string, string | undefined>): Promise<SessionRecord[]>;
  /** Returns why the script cannot safely rename this session (for example, open in a running harness), or null. */
  getRenameBlocker(env: Record<string, string | undefined>, session: SessionRecord): string | null;
  renameSession(env: Record<string, string | undefined>, id: string, newTitle: string): Promise<void>;
  /** Optional: unlocks the open current session so the harness rename tool can overwrite its name; returns the exact next action for the agent. */
  prepareHarnessRename?(env: Record<string, string | undefined>, id: string, title: string): Promise<string>;
}

/** Checks whether a normalized path uses a Windows drive letter prefix such as C:/... */
export function isWindowsDrivePath(pathValue: string): boolean {
  return /^[A-Za-z]:(\/|$)/.test(pathValue);
}

/** Strips file:// protocol prefixes, decodes URI escapes, and normalizes slashes and Windows drive letters. */
export function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let cleaned = trimmed;
  if (cleaned.startsWith('file:///')) {
    cleaned = cleaned.slice('file:///'.length);
    if (!/^[A-Za-z](?::|%3A)/i.test(cleaned)) {
      cleaned = '/' + cleaned;
    }
  } else if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice('file://'.length);
  }

  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw string when malformed percent-encoding appears.
  }

  cleaned = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/');

  if (/^\/[A-Za-z]:(\/|$)/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }

  if (/^[a-z]:(\/|$)/.test(cleaned)) {
    cleaned = cleaned[0].toUpperCase() + cleaned.slice(1);
  }

  if (/^[A-Za-z]:$/.test(cleaned)) {
    return `${cleaned}/`;
  }

  if (cleaned.length > 1 && !/^[A-Za-z]:\/$/.test(cleaned)) {
    cleaned = cleaned.replace(/\/+$/, '');
  }

  return cleaned;
}

/** Resolves junctions and symlinks (walking up to an existing ancestor on ENOENT) and normalizes the path. */
export function canonicalizeWorkspacePath(
  raw: string,
  resolveRealPath: (pathValue: string) => string = realpathSync
): string {
  const normalized = normalizeWorkspacePath(raw);
  if (!normalized) return '';

  const missing: string[] = [];
  let current = normalized;
  while (true) {
    try {
      const resolved = normalizeWorkspacePath(resolveRealPath(current));
      if (!resolved) break;
      if (missing.length === 0) return resolved;
      const suffix = missing.reverse().join('/');
      const combined = resolved.endsWith('/') ? `${resolved}${suffix}` : `${resolved}/${suffix}`;
      return normalizeWorkspacePath(combined);
    } catch {
      if (current === '/' || /^[A-Za-z]:\/?$/.test(current)) break;
      const lastSlash = current.lastIndexOf('/');
      if (lastSlash < 0) break;
      if (lastSlash === 0) {
        missing.push(current.slice(1));
        current = '/';
        continue;
      }
      missing.push(current.slice(lastSlash + 1));
      current = lastSlash === 2 && /^[A-Za-z]:\//.test(current) ? current.slice(0, 3) : current.slice(0, lastSlash);
    }
  }
  return normalized;
}

/** Creates a memoized canonicalizer so repeated DB/CLI paths resolve each unique workspace once. */
export function createWorkspaceCanonicalizer(
  resolveRealPath: (pathValue: string) => string = realpathSync
): (raw: string) => string {
  const cache = new Map<string, string>();
  return (raw: string): string => {
    const key = normalizeWorkspacePath(raw);
    if (!key) return '';
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const canonical = canonicalizeWorkspacePath(key, resolveRealPath);
    cache.set(key, canonical);
    return canonical;
  };
}

/** Parses a JSON array string from workspace_uris into deduplicated normalized paths. */
export function parseWorkspaceUrisJson(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeWorkspacePath(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/** Matches a session's workspace paths against a target workspace under exact, subtree, none, or all mode. */
export function matchesWorkspace(
  workspaces: readonly string[],
  targetWorkspace: string,
  mode: WorkspaceMode
): boolean {
  if (mode === 'all') return true;
  if (mode === 'none') return workspaces.length === 0;

  const target = normalizeWorkspacePath(targetWorkspace);
  if (!target) return false;

  const targetIsWin = isWindowsDrivePath(target);
  const targetCmp = targetIsWin ? target.toLowerCase() : target;

  for (const candidateRaw of workspaces) {
    const candidate = normalizeWorkspacePath(candidateRaw);
    if (!candidate) continue;

    const caseInsensitive = targetIsWin || isWindowsDrivePath(candidate);
    const candCmp = caseInsensitive ? candidate.toLowerCase() : candidate;
    const refCmp = caseInsensitive ? target.toLowerCase() : targetCmp;

    if (mode === 'exact') {
      if (candCmp === refCmp) return true;
      continue;
    }

    const prefix = refCmp.endsWith('/') ? refCmp : `${refCmp}/`;
    if (candCmp === refCmp || candCmp.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

/** Collapses newlines and repeated whitespace into single spaces. */
export function normalizeSessionTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** Returns true when a trimmed title starts with the given prefix (case-insensitive). */
export function hasTitlePrefix(title: string, prefix: string): boolean {
  const trimmedTitle = title.trim().toLowerCase();
  const trimmedPrefix = prefix.trim().toLowerCase();
  if (!trimmedPrefix) return false;
  return trimmedTitle.startsWith(trimmedPrefix);
}

/** Computes an idempotent prefixed title, optionally skipping or replacing existing prefixes. */
export function computePrefixedTitle(
  currentTitle: string,
  options: PrefixOptions
): { title: string; changed: boolean } {
  const trimmed = currentTitle.trim();
  const targetPrefix = options.set.trim();
  if (!targetPrefix) {
    throw new Error('Target prefix must be non-empty.');
  }

  if (hasTitlePrefix(trimmed, targetPrefix)) {
    return { title: trimmed, changed: false };
  }

  if (options.skipIf?.some((prefix: string) => hasTitlePrefix(trimmed, prefix))) {
    return { title: trimmed, changed: false };
  }

  if (options.replace) {
    for (const rawOld of options.replace) {
      const oldPrefix = rawOld.trim();
      if (!oldPrefix || !hasTitlePrefix(trimmed, oldPrefix)) continue;
      const rest = trimmed.slice(oldPrefix.length).trimStart();
      return {
        title: rest ? `${targetPrefix} ${rest}` : targetPrefix,
        changed: true
      };
    }
  }

  return {
    title: trimmed ? `${targetPrefix} ${trimmed}` : targetPrefix,
    changed: true
  };
}

/** Formats an ISO timestamp into a compact relative age label and UTC YYYY-MM-DD date. */
export function formatRelativeAge(
  updatedAtIso: string,
  nowMs: number = Date.now()
): { age: string; date: string; ageDays: number } {
  const ts = Date.parse(updatedAtIso);
  if (Number.isNaN(ts)) {
    return { age: 'unknown', date: '', ageDays: -1 };
  }

  const date = new Date(ts).toISOString().slice(0, 10);
  const diffMs = Math.max(0, nowMs - ts);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);
  const ageDays = Number((diffMs / 86_400_000).toFixed(1));

  if (hours < 1) return { age: '<1h ago', date, ageDays };
  if (hours < 24) return { age: `${hours}h ago`, date, ageDays };
  if (days < 30) return { age: `${days}d ago`, date, ageDays };
  if (days < 365) return { age: `${Math.floor(days / 30)}mo ago`, date, ageDays };
  return { age: `${Math.floor(days / 365)}y ago`, date, ageDays };
}
