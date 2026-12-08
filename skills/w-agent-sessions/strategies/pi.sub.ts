/**
 * Purpose: Pi coding agent session strategy that reads JSONL session files from ~/.pi/agent/sessions/,
 *   organized by workspace directory. Renames sessions by writing a title marker to the session file.
 * Exports: PiStrategyDeps, decodeWorkspaceDir, getPiSessionsDir, parseSessionFile, createPiStrategy, piStrategy.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkspaceCanonicalizer,
  type SessionRecord,
  type SessionStrategy,
  type StrategyCapabilities
} from './types.sub.ts';

export interface PiStrategyDeps {
  resolveRealPath?: (pathValue: string) => string;
}

/** Decodes a Pi workspace directory name back to a filesystem path. */
export function decodeWorkspaceDir(dirName: string): string | null {
  if (!dirName.startsWith('--') || !dirName.endsWith('--')) {
    return null;
  }
  const inner = dirName.slice(2, -2);
  if (!inner) return null;

  let path = inner.replace(/--/g, '\\');
  if (/^[A-Za-z]$/.test(path[0]) && path[1] !== ':') {
    path = path[0] + ':' + path.slice(1);
  }
  return path;
}

/** Resolves the Pi sessions directory from PI_MANAGED_INSTALL_ROOT or ~/.pi/agent. */
export function getPiSessionsDir(env: Record<string, string | undefined>): string {
  const managedRoot = env.PI_MANAGED_INSTALL_ROOT?.trim();
  if (managedRoot) {
    return join(managedRoot, '..', 'sessions');
  }
  return join(homedir(), '.pi', 'agent', 'sessions');
}

/** Parses a Pi session JSONL file and extracts the session metadata. */
export function parseSessionFile(
  filePath: string,
  workspaceDir: string,
  canonicalize: (raw: string) => string,
  currentSessionId: string | undefined
): SessionRecord | null {
  if (!existsSync(filePath)) return null;

  let sessionId = '';
  let title = '';
  let timestamp = '';
  let cwd = '';

  const lines = readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'session' && event.id) {
        sessionId = event.id;
        timestamp = event.timestamp || '';
        cwd = event.cwd || '';
      } else if (event.type === 'message' && event.message?.role === 'user') {
        if (!title && event.message.content) {
          const content = extractTextFromContent(event.message.content);
          const firstLine = content.split('\n')[0].trim();
          title = firstLine.slice(0, 60) || 'User message';
        }
      }
    } catch {
      // Skip malformed lines
    }
  }

  if (!sessionId) return null;

  if (!title) {
    title = timestamp ? new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ') : sessionId;
  }

  const workspace = cwd ? canonicalize(cwd) : canonicalize(workspaceDir);
  const workspaces = workspace ? [workspace] : [];

  return {
    id: sessionId,
    title,
    updatedAt: timestamp,
    workspace: workspaces[0] ?? null,
    workspaces,
    isCurrent: Boolean(currentSessionId && sessionId === currentSessionId),
    isChild: false
  };
}

/** Extracts plain text from Pi message content (string or array of content blocks). */
function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) => (block && typeof block === 'object' && 'text' in block ? String((block as { text?: unknown }).text) : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/** Creates a Pi SessionStrategy with optional injected dependencies for unit testing. */
export function createPiStrategy(deps: PiStrategyDeps = {}): SessionStrategy {
  const resolveRealPath = deps.resolveRealPath ?? realpathSync;

  return {
    name: 'pi',

    detect(env: Record<string, string | undefined>): boolean {
      return Boolean(env.PI_CODING_AGENT === 'true' || env.AI_AGENT === 'pi');
    },

    getCapabilities(env: Record<string, string | undefined>): StrategyCapabilities {
      const sessionsDir = getPiSessionsDir(env);
      const hasSessionsDir = existsSync(sessionsDir);
      return {
        canListSessions: hasSessionsDir,
        canFilterWorkspace: hasSessionsDir,
        canRename: hasSessionsDir
      };
    },

    async getCurrentSession(env: Record<string, string | undefined>): Promise<SessionRecord | null> {
      const currentSessionId = env.PI_SESSION_ID;
      if (!currentSessionId) return null;

      const sessionsDir = getPiSessionsDir(env);
      if (!existsSync(sessionsDir)) return null;

      const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
      for (const workspaceDir of readdirSync(sessionsDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        if (!workspaceDir.isDirectory()) continue;
        const sessionDir = join(sessionsDir, workspaceDir.name);
        for (const entry of readdirSync(sessionDir) as string[]) {
          if (!entry.endsWith('.jsonl')) continue;
          if (entry.includes(currentSessionId)) {
            const filePath = join(sessionDir, entry);
            const record = parseSessionFile(filePath, workspaceDir.name, canonicalize, currentSessionId);
            if (record) return record;
          }
        }
      }
      return null;
    },

    async getSession(env: Record<string, string | undefined>, id: string): Promise<SessionRecord | null> {
      if (id.includes('/') || id.includes('\\') || id.includes('..')) {
        return null;
      }
      const sessionsDir = getPiSessionsDir(env);
      if (!existsSync(sessionsDir)) return null;

      const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
      for (const workspaceDir of readdirSync(sessionsDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        if (!workspaceDir.isDirectory()) continue;
        const sessionDir = join(sessionsDir, workspaceDir.name);
        for (const entry of readdirSync(sessionDir) as string[]) {
          if (!entry.endsWith('.jsonl')) continue;
          if (entry.includes(id)) {
            const filePath = join(sessionDir, entry);
            const record = parseSessionFile(filePath, workspaceDir.name, canonicalize, env.PI_SESSION_ID);
            if (record) return record;
          }
        }
      }
      return null;
    },

    async listSessions(env: Record<string, string | undefined>): Promise<SessionRecord[]> {
      const sessionsDir = getPiSessionsDir(env);
      if (!existsSync(sessionsDir)) return [];

      const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
      const records: SessionRecord[] = [];

      for (const workspaceDir of readdirSync(sessionsDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        if (!workspaceDir.isDirectory()) continue;
        const sessionDir = join(sessionsDir, workspaceDir.name);
        for (const entry of readdirSync(sessionDir) as string[]) {
          if (!entry.endsWith('.jsonl')) continue;
          const filePath = join(sessionDir, entry);
          const record = parseSessionFile(filePath, workspaceDir.name, canonicalize, env.PI_SESSION_ID);
          if (record) records.push(record);
        }
      }
      return records;
    },

    getRenameBlocker(): string | null {
      return null;
    },

    async renameSession(env: Record<string, string | undefined>, id: string, newTitle: string): Promise<void> {
      if (id.includes('/') || id.includes('\\') || id.includes('..')) {
        throw new Error(`Invalid Pi session ID: ${id}`);
      }
      const sessionsDir = getPiSessionsDir(env);
      if (!existsSync(sessionsDir)) {
        throw new Error('Pi sessions directory not found');
      }

      let found = false;
      for (const workspaceDir of readdirSync(sessionsDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        if (!workspaceDir.isDirectory()) continue;
        const sessionDir = join(sessionsDir, workspaceDir.name);
        for (const entry of readdirSync(sessionDir) as string[]) {
          if (!entry.endsWith('.jsonl')) continue;
          if (entry.includes(id)) {
            const filePath = join(sessionDir, entry);
            const content = readFileSync(filePath, 'utf8');
            const lines = content.split('\n');
            let updated = false;

            for (let i = 0; i < lines.length; i++) {
              if (!lines[i].trim()) continue;
              try {
                const event = JSON.parse(lines[i]);
                if (event.type === 'message' && event.message?.role === 'user') {
                  const systemNote = JSON.stringify({
                    type: 'message',
                    id: `title-${Date.now()}`,
                    parentId: event.parentId,
                    timestamp: new Date().toISOString(),
                    message: { role: 'system', content: `Session renamed: ${newTitle}` }
                  });
                  lines.splice(i, 0, systemNote);
                  updated = true;
                  break;
                }
              } catch {
                // Skip malformed lines
              }
            }

            if (!updated) {
              const systemNote = JSON.stringify({
                type: 'message',
                id: `title-${Date.now()}`,
                parentId: null,
                timestamp: new Date().toISOString(),
                message: { role: 'system', content: `Session renamed: ${newTitle}` }
              });
              lines.push(systemNote);
            }

            writeFileSync(filePath, lines.join('\n'), 'utf8');
            found = true;
            break;
          }
        }
        if (found) break;
      }

      if (!found) {
        throw new Error(`Session ID not found: ${id}`);
      }
    }
  };
}

export const piStrategy: SessionStrategy = createPiStrategy();
