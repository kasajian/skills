/**
 * Purpose: OpenCode session strategy that lists and renames sessions through the OpenCode HTTP API
 *   (`opencode api`), so both session stores stay consistent and open sessions stay safe.
 * Exports: OpencodeApiResult, OpencodeApiCaller, OpencodeSessionInfo, OpencodeStrategyDeps,
 *   toOpencodeSessionRecord, createOpencodeStrategy, opencodeStrategy.
 */

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  createWorkspaceCanonicalizer,
  type SessionRecord,
  type SessionStrategy,
  type StrategyCapabilities
} from './types.sub.ts';

export interface OpencodeApiResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type OpencodeApiCaller = (args: readonly string[]) => OpencodeApiResult;

export interface OpencodeStrategyDeps {
  callApi?: OpencodeApiCaller;
  resolveRealPath?: (pathValue: string) => string;
}

/** Session payload fields that w-agent-sessions reads from the OpenCode session API. */
export interface OpencodeSessionInfo {
  id: string;
  parentID?: string;
  title?: string;
  time: { created: number; updated: number; archived?: number };
  location?: { directory?: string };
}

interface OpencodeSessionPage {
  data?: OpencodeSessionInfo[];
  cursor?: { next?: string | null } | null;
}

// OpenCode session IDs are `ses_` plus alphanumerics; reject anything else so --ids cannot alter the API path.
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
const SESSION_PAGE_LIMIT = 200;
const MAX_SESSION_PAGES = 100;
const API_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const API_TIMEOUT_MS = 30_000;

/** Runs one `opencode api` request and captures its exit code and output streams. */
function callOpencodeApi(args: readonly string[]): OpencodeApiResult {
  const result = spawnSync('opencode', [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: API_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: API_MAX_BUFFER_BYTES
  });

  if (result.error) {
    throw new Error(
      `Cannot run the OpenCode CLI. Check that 'opencode' is on PATH: ${result.error.message}`
    );
  }

  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
}

/** Formats a failed API result as one readable line. */
function describeApiFailure(action: string, result: OpencodeApiResult): string {
  const detail = result.stderr.trim() || result.stdout.trim() || 'no output';
  return `${action} failed (exit ${result.exitCode}): ${detail.replace(/\s+/g, ' ')}`;
}

/** Returns true when an API failure means the session does not exist. */
function isMissingSessionFailure(result: OpencodeApiResult): boolean {
  return /SessionNotFoundError|HTTP 404/.test(`${result.stdout}\n${result.stderr}`);
}

/** Parses a JSON API response, or throws the API failure. */
function readApiJson<T>(action: string, result: OpencodeApiResult): T {
  if (result.exitCode !== 0) throw new Error(describeApiFailure(action, result));

  try {
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as T;
  } catch {
    throw new Error(`${action} returned invalid JSON.`);
  }
}

/** Converts epoch milliseconds into an ISO timestamp, or an empty string when the value is absent. */
function toIsoTimestamp(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** Converts an API session payload into the shared session record. */
export function toOpencodeSessionRecord(
  session: OpencodeSessionInfo,
  currentSessionId: string | undefined,
  canonicalize: (raw: string) => string
): SessionRecord | null {
  if (!SESSION_ID_PATTERN.test(session.id)) return null;

  const title =
    (session.title ?? '').trim() ||
    `New session - ${toIsoTimestamp(session.time.created) || 'unknown'}`;
  const directory = session.location?.directory ?? '';
  const workspace = directory ? canonicalize(directory) : '';
  const workspaces = workspace ? [workspace] : [];

  return {
    id: session.id,
    title,
    updatedAt: toIsoTimestamp(session.time.updated),
    workspace: workspaces[0] ?? null,
    workspaces,
    isCurrent: Boolean(currentSessionId && session.id === currentSessionId),
    isChild: Boolean(session.parentID)
  };
}

/** Creates an OpenCode SessionStrategy with optional injected dependencies for unit testing. */
export function createOpencodeStrategy(deps: OpencodeStrategyDeps = {}): SessionStrategy {
  const callApi = deps.callApi ?? callOpencodeApi;
  const resolveRealPath = deps.resolveRealPath ?? realpathSync;

  function readSession(
    env: Record<string, string | undefined>,
    id: string,
    canonicalize: (raw: string) => string
  ): SessionRecord | null {
    if (!SESSION_ID_PATTERN.test(id)) return null;

    const result = callApi(['api', 'get', `/api/session/${id}`]);
    if (result.exitCode !== 0 && isMissingSessionFailure(result)) return null;

    const body = readApiJson<{ data?: OpencodeSessionInfo }>(`Reading OpenCode session ${id}`, result);
    if (!body.data) return null;
    return toOpencodeSessionRecord(body.data, env.OPENCODE_SESSION_ID, canonicalize);
  }

  return {
    name: 'opencode',

    detect(env: Record<string, string | undefined>): boolean {
      return env.AI_AGENT === 'opencode' || env.OPENCODE === '1' || Boolean(env.OPENCODE_SESSION_ID);
    },

    getCapabilities(): StrategyCapabilities {
      return {
        canListSessions: true,
        canFilterWorkspace: true,
        canRename: true
      };
    },

    async getCurrentSession(env: Record<string, string | undefined>): Promise<SessionRecord | null> {
      const currentId = env.OPENCODE_SESSION_ID;
      if (!currentId) return null;
      return readSession(env, currentId, createWorkspaceCanonicalizer(resolveRealPath));
    },

    async getSession(env: Record<string, string | undefined>, id: string): Promise<SessionRecord | null> {
      return readSession(env, id, createWorkspaceCanonicalizer(resolveRealPath));
    },

    async listSessions(env: Record<string, string | undefined>): Promise<SessionRecord[]> {
      const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
      const records: SessionRecord[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;

      for (let page = 0; page < MAX_SESSION_PAGES; page++) {
        const query = [`limit=${SESSION_PAGE_LIMIT}`, 'archived=false'];
        if (cursor) query.push(`cursor=${encodeURIComponent(cursor)}`);

        const result = callApi(['api', 'get', `/api/session?${query.join('&')}`]);
        const body = readApiJson<OpencodeSessionPage>('Listing OpenCode sessions', result);
        const items = body.data ?? [];

        for (const item of items) {
          const record = toOpencodeSessionRecord(item, env.OPENCODE_SESSION_ID, canonicalize);
          if (record) records.push(record);
        }

        const next = body.cursor?.next ?? null;
        if (!next || items.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }

      return records;
    },

    getRenameBlocker(): string | null {
      // The OpenCode service owns the session title, so it updates the title even while a session runs.
      return null;
    },

    async renameSession(
      _env: Record<string, string | undefined>,
      id: string,
      newTitle: string
    ): Promise<void> {
      if (!SESSION_ID_PATTERN.test(id)) {
        throw new Error(`Invalid OpenCode session ID: ${id}`);
      }

      const result = callApi([
        'api',
        'patch',
        `/api/session/${id}`,
        '-d',
        JSON.stringify({ title: newTitle })
      ]);
      if (result.exitCode !== 0) {
        throw new Error(describeApiFailure(`Renaming OpenCode session ${id}`, result));
      }
    }
  };
}

export const opencodeStrategy: SessionStrategy = createOpencodeStrategy();
