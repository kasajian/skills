/**
 * Purpose: Antigravity (agy) session strategy using ConversationService HTTP API and read-only SQLite summary DB.
 * Exports: AgyStrategyDeps, getAgyAppDataDir, getAgyDbPath, getAgyTranscriptPath, readWorkspaceMap, createAgyStrategy, agyStrategy.
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createWorkspaceCanonicalizer,
  parseWorkspaceUrisJson,
  type SessionRecord,
  type SessionStrategy,
  type StrategyCapabilities
} from './types.sub.ts';

interface ApiConversation {
  id?: string;
  metadata?: {
    createTime?: string;
    rootConversationId?: string;
  };
  annotations?: {
    title?: string;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

interface ListConversationsResponse {
  conversations?: ApiConversation[];
  nextPageToken?: string;
}

interface DbSummaryRow {
  conversation_id: string;
  workspace_uris: string;
}

export interface AgyStrategyDeps {
  callService?: <T>(
    env: Record<string, string | undefined>,
    method: string,
    body: Record<string, unknown>
  ) => Promise<T>;
  readWorkspaces?: (dbPath: string) => Map<string, string[]>;
  fileExists?: (path: string) => boolean;
  resolveRealPath?: (path: string) => string;
}

/** Resolves the Antigravity app data directory from env or user home directory. */
export function getAgyAppDataDir(env: Record<string, string | undefined>): string {
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    return appDataDir;
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

/** Resolves the Antigravity conversation summary SQLite path from env or user home directory. */
export function getAgyDbPath(env: Record<string, string | undefined>): string {
  return join(getAgyAppDataDir(env), 'conversation_summaries.db');
}

/** Resolves the expected transcript.jsonl path for an Antigravity conversation ID. */
export function getAgyTranscriptPath(env: Record<string, string | undefined>, id: string): string {
  return join(getAgyAppDataDir(env), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}

/** Reads conversation_id -> canonicalized workspace list from Antigravity SQLite index in read-only mode. */
export function readWorkspaceMap(
  dbPath: string,
  resolveRealPath: (pathValue: string) => string = realpathSync
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!existsSync(dbPath)) {
    return map;
  }

  const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries')
      .all() as DbSummaryRow[];
    for (const row of rows) {
      if (!row.conversation_id) continue;
      const seen = new Set<string>();
      const uris: string[] = [];
      for (const rawUri of parseWorkspaceUrisJson(row.workspace_uris)) {
        const canonical = canonicalize(rawUri);
        if (!canonical || seen.has(canonical)) continue;
        seen.add(canonical);
        uris.push(canonical);
      }
      map.set(row.conversation_id, uris);
    }
  } finally {
    db.close();
  }

  return map;
}

/** Sends a JSON request to the local Antigravity ConversationService without exposing credentials in errors. */
async function callConversationService<T>(
  env: Record<string, string | undefined>,
  method: string,
  body: Record<string, unknown>
): Promise<T> {
  const addr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN.');
  }

  const url = `http://${addr}/product.v1.ConversationService/${method}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000)
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(`ConversationService.${method} failed (HTTP ${response.status}): ${rawText.slice(0, 200)}`);
  }

  return JSON.parse(rawText) as T;
}

const MAX_FALLBACK_TITLE_CHARS = 100;

/** Collapses newlines/whitespace and caps fallback summary titles to keep session labels single-line. */
function formatFallbackTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_FALLBACK_TITLE_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_FALLBACK_TITLE_CHARS - 1).trimEnd()}\u2026`;
}

function mapConversation(
  conv: ApiConversation,
  currentConversationId: string | undefined,
  workspaceMap: Map<string, string[]>
): SessionRecord | null {
  const id = conv.id;
  if (!id) return null;

  const explicitTitle = (conv.annotations?.title ?? '').trim();
  const title = explicitTitle || formatFallbackTitle(conv.state?.summary ?? '') || id;
  const updatedAt = conv.state?.updateTime || conv.metadata?.createTime || '';
  const workspaces = workspaceMap.get(id) ?? [];
  const rootId = conv.metadata?.rootConversationId || '';
  const isActive =
    conv.state?.runState === 'RUN_STATE_RUNNING' ||
    conv.state?.runState === 'RUN_STATE_CANCELLING';

  return {
    id,
    title,
    updatedAt,
    workspace: workspaces[0] ?? null,
    workspaces,
    isCurrent: Boolean(currentConversationId && id === currentConversationId),
    isChild: Boolean(rootId && rootId !== id),
    ...(isActive ? { isActive: true } : {})
  };
}

/** Creates an Antigravity SessionStrategy with optional injected dependencies for unit testing. */
export function createAgyStrategy(deps: AgyStrategyDeps = {}): SessionStrategy {
  const callService = deps.callService ?? callConversationService;
  const loadWorkspaces = deps.readWorkspaces ?? ((dbPath: string) => readWorkspaceMap(dbPath, deps.resolveRealPath));
  const checkExists = deps.fileExists ?? existsSync;

  return {
    name: 'agy',

    detect(env: Record<string, string | undefined>): boolean {
      return Boolean(
        env.ANTIGRAVITY_LS_ADDRESS &&
        env.ANTIGRAVITY_CSRF_TOKEN &&
        env.ANTIGRAVITY_CONVERSATION_ID
      );
    },

    getCapabilities(env: Record<string, string | undefined>): StrategyCapabilities {
      return {
        canListSessions: true,
        canFilterWorkspace: checkExists(getAgyDbPath(env)),
        canRename: true
      };
    },

    async getCurrentSession(env: Record<string, string | undefined>): Promise<SessionRecord | null> {
      const currentId = env.ANTIGRAVITY_CONVERSATION_ID;
      if (!currentId) return null;

      const conv = await callService<ApiConversation>(env, 'GetConversation', {
        conversationId: currentId
      });
      const workspaceMap = loadWorkspaces(getAgyDbPath(env));
      return mapConversation(conv, currentId, workspaceMap);
    },

    async getSession(
      env: Record<string, string | undefined>,
      id: string
    ): Promise<SessionRecord | null> {
      const conv = await callService<ApiConversation>(env, 'GetConversation', {
        conversationId: id
      });
      return mapConversation(conv, env.ANTIGRAVITY_CONVERSATION_ID, new Map<string, string[]>());
    },

    async listSessions(env: Record<string, string | undefined>): Promise<SessionRecord[]> {
      const workspaceMap = loadWorkspaces(getAgyDbPath(env));
      const all: ApiConversation[] = [];
      let pageToken = '';

      do {
        const payload: Record<string, unknown> = { pageSize: 100, includeArchived: false };
        if (pageToken) {
          payload.pageToken = pageToken;
        }
        const page = await callService<ListConversationsResponse>(env, 'ListConversations', payload);
        if (Array.isArray(page.conversations)) {
          all.push(...page.conversations);
        }
        pageToken = page.nextPageToken || '';
      } while (pageToken);

      const records: SessionRecord[] = [];
      for (const conv of all) {
        const mapped = mapConversation(conv, env.ANTIGRAVITY_CONVERSATION_ID, workspaceMap);
        if (!mapped) continue;
        if (!mapped.isCurrent && !checkExists(getAgyTranscriptPath(env, mapped.id))) {
          continue;
        }
        records.push(mapped);
      }
      return records;
    },

    getRenameBlocker(): string | null {
      return null;
    },

    async renameSession(
      env: Record<string, string | undefined>,
      id: string,
      newTitle: string
    ): Promise<void> {
      await callService<ApiConversation>(env, 'UpdateConversation', {
        conversationId: id,
        annotations: { title: newTitle }
      });
    }
  };
}

export const agyStrategy: SessionStrategy = createAgyStrategy();
