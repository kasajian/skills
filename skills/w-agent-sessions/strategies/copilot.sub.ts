/**
 * Purpose: GitHub Copilot CLI session strategy that reads session-state/<id>/workspace.yaml and events.jsonl,
 *   and renames closed sessions by rewriting workspace.yaml (`name` + `user_named: true`, as `/rename` does).
 * Exports: CopilotStrategyDeps, getCopilotSessionStateDir, parseWorkspaceYaml, setWorkspaceYamlName,
 *   clearWorkspaceYamlUserNamed, parseUserMessageLine, createCopilotStrategy, copilotStrategy.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import {
  createWorkspaceCanonicalizer,
  type SessionRecord,
  type SessionStrategy,
  type StrategyCapabilities
} from './types.sub.ts';

export interface CopilotStrategyDeps {
  isProcessAlive?: (pid: number) => boolean;
  resolveRealPath?: (pathValue: string) => string;
}

// Copilot CLI session folders are UUIDs; reject anything else so --ids cannot escape session-state/.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const TITLE_FROM_MESSAGE_MAX_CHARS = 60;
const EVENTS_READ_CHUNK_BYTES = 64 * 1024;

/** Resolves the Copilot CLI session-state directory from COPILOT_HOME or ~/.copilot. */
export function getCopilotSessionStateDir(env: Record<string, string | undefined>): string {
  const copilotHome = env.COPILOT_HOME?.trim();
  return join(copilotHome || join(homedir(), '.copilot'), 'session-state');
}

/** Decodes one YAML scalar (plain, single-quoted, double-quoted, or block) with its indented continuation lines. */
function parseYamlScalar(head: string, continuation: readonly string[]): string {
  const trimmedHead = head.trim();
  const lines = continuation.map((line: string) => line.trim());

  if (/^[|>][+-]?$/.test(trimmedHead)) {
    return lines.join(trimmedHead.startsWith('|') ? '\n' : ' ');
  }

  const joined = [trimmedHead, ...lines].filter(Boolean).join(' ');
  if (joined.length >= 2 && joined.startsWith('"') && joined.endsWith('"')) {
    try {
      return String(JSON.parse(joined));
    } catch {
      return joined.slice(1, -1);
    }
  }
  if (joined.length >= 2 && joined.startsWith("'") && joined.endsWith("'")) {
    return joined.slice(1, -1).replace(/''/g, "'");
  }
  return joined;
}

/** Parses the flat top-level `key: value` map that Copilot CLI writes to workspace.yaml. */
export function parseWorkspaceYaml(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):(?:\s(.*))?$/.exec(lines[index]);
    index++;
    if (!match) continue;

    const continuation: string[] = [];
    while (index < lines.length && /^\s+\S/.test(lines[index])) {
      continuation.push(lines[index]);
      index++;
    }
    fields.set(match[1], parseYamlScalar(match[2] ?? '', continuation));
  }

  return fields;
}

/** Returns workspace.yaml text with `name` set (double-quoted) and `user_named: true`, keeping all other lines. */
export function setWorkspaceYamlName(text: string, name: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const nameLine = `name: ${JSON.stringify(name)}`;
  const kept: string[] = [];
  let replacingValue = false;
  let wroteName = false;
  let wroteUserNamed = false;

  for (const line of lines) {
    if (replacingValue && (line === '' || /^\s/.test(line))) continue;
    replacingValue = false;

    if (/^name:/.test(line)) {
      kept.push(nameLine);
      wroteName = true;
      replacingValue = true;
      continue;
    }
    if (/^user_named:/.test(line)) {
      kept.push('user_named: true');
      wroteUserNamed = true;
      replacingValue = true;
      continue;
    }
    kept.push(line);
  }

  if (!wroteName) kept.push(nameLine);
  if (!wroteUserNamed) kept.push('user_named: true');
  return `${kept.join(eol)}${eol}`;
}

/** Returns workspace.yaml text with `user_named: false`, keeping all other lines; the `rename_session` tool refuses to overwrite a name while the flag is true. */
export function clearWorkspaceYamlUserNamed(text: string): string {
  if (/^user_named:/m.test(text)) {
    return text.replace(/^user_named:.*$/m, 'user_named: false');
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return `${text}${text.endsWith('\n') ? '' : eol}user_named: false${eol}`;
}

/** Returns the message content when an events.jsonl line is a `user.message` event, otherwise null. */
export function parseUserMessageLine(line: string): string | null {
  if (!line.includes('"user.message"')) return null;
  try {
    const event = JSON.parse(line) as { type?: string; data?: { content?: unknown } };
    if (event.type !== 'user.message') return null;
    return typeof event.data?.content === 'string' ? event.data.content : '';
  } catch {
    return null;
  }
}

/** Streams events.jsonl until the first `user.message`; returns null when the session holds no user message. */
function readFirstUserMessage(eventsPath: string): string | null {
  if (!existsSync(eventsPath)) return null;

  const fd = openSync(eventsPath, 'r');
  try {
    const chunk = new Uint8Array(EVENTS_READ_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let position = 0;

    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;

      const lines = (pending + decoder.write(chunk.subarray(0, bytesRead))).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const content = parseUserMessageLine(line);
        if (content !== null) return content;
      }
    }

    return parseUserMessageLine(pending + decoder.end());
  } finally {
    closeSync(fd);
  }
}

/** Builds a short title from the first non-empty line of a user message. */
function titleFromMessage(content: string): string {
  const firstLine = content.split(/\r?\n/).map((line: string) => line.trim()).find(Boolean) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ');
  if (collapsed.length <= TITLE_FROM_MESSAGE_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, TITLE_FROM_MESSAGE_MAX_CHARS - 1)}\u2026`;
}

/** Lists the PIDs recorded by `inuse.<pid>.lock` files in a session folder. */
function listLockPids(sessionDir: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync(sessionDir) as string[];
  } catch {
    return [];
  }

  const pids: number[] = [];
  for (const entry of entries) {
    const match = /^inuse\.(\d+)\.lock$/.exec(entry);
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

/** Checks process liveness with signal 0; EPERM means the process exists under another user. */
function isProcessAliveByPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

/** Replaces a file through a same-directory temp file so readers never see a partial write. */
function writeTextAtomic(filePath: string, text: string): void {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, text, { encoding: 'utf8' });
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/** Creates a Copilot CLI SessionStrategy with optional injected dependencies for unit testing. */
export function createCopilotStrategy(deps: CopilotStrategyDeps = {}): SessionStrategy {
  const isProcessAlive = deps.isProcessAlive ?? isProcessAliveByPid;
  const resolveRealPath = deps.resolveRealPath ?? realpathSync;

  function readSessionRecord(
    env: Record<string, string | undefined>,
    id: string,
    canonicalize: (raw: string) => string,
    requireUserMessage: boolean
  ): SessionRecord | null {
    if (!SESSION_ID_PATTERN.test(id)) return null;

    const sessionDir = join(getCopilotSessionStateDir(env), id);
    const yamlPath = join(sessionDir, 'workspace.yaml');
    if (!existsSync(yamlPath)) return null;

    const fields = parseWorkspaceYaml(readFileSync(yamlPath, 'utf8'));
    const storedTitle = (fields.get('name') || fields.get('summary') || '').trim();
    const needsMessage = requireUserMessage || !storedTitle;
    const firstMessage = needsMessage ? readFirstUserMessage(join(sessionDir, 'events.jsonl')) : null;
    if (requireUserMessage && firstMessage === null) return null;

    const title = storedTitle || (firstMessage ? titleFromMessage(firstMessage) : '') || id;
    const cwd = fields.get('cwd') ?? '';
    const workspace = cwd ? canonicalize(cwd) : '';
    const workspaces = workspace ? [workspace] : [];

    const isCurrent = id === env.COPILOT_AGENT_SESSION_ID;
    const isActive = !isCurrent && listLockPids(sessionDir).some((pid: number) => isProcessAlive(pid));

    return {
      id,
      title,
      updatedAt: fields.get('updated_at') || fields.get('created_at') || '',
      workspace: workspaces[0] ?? null,
      workspaces,
      isCurrent,
      isChild: false,
      ...(isActive ? { isActive: true } : {})
    };
  }

  return {
    name: 'copilot',

    detect(env: Record<string, string | undefined>): boolean {
      return Boolean(env.COPILOT_AGENT_SESSION_ID);
    },

    getCapabilities(env: Record<string, string | undefined>): StrategyCapabilities {
      const hasStateDir = existsSync(getCopilotSessionStateDir(env));
      return {
        canListSessions: hasStateDir,
        canFilterWorkspace: hasStateDir,
        canRename: hasStateDir
      };
    },

    async getCurrentSession(env: Record<string, string | undefined>): Promise<SessionRecord | null> {
      const currentId = env.COPILOT_AGENT_SESSION_ID;
      if (!currentId) return null;
      return readSessionRecord(env, currentId, createWorkspaceCanonicalizer(resolveRealPath), false);
    },

    async getSession(env: Record<string, string | undefined>, id: string): Promise<SessionRecord | null> {
      return readSessionRecord(env, id, createWorkspaceCanonicalizer(resolveRealPath), false);
    },

    async listSessions(env: Record<string, string | undefined>): Promise<SessionRecord[]> {
      const stateDir = getCopilotSessionStateDir(env);
      if (!existsSync(stateDir)) return [];

      const canonicalize = createWorkspaceCanonicalizer(resolveRealPath);
      const records: SessionRecord[] = [];
      for (const entry of readdirSync(stateDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        if (!entry.isDirectory()) continue;
        const record = readSessionRecord(env, entry.name, canonicalize, true);
        if (record) records.push(record);
      }
      return records;
    },

    getRenameBlocker(env: Record<string, string | undefined>, session: SessionRecord): string | null {
      if (session.isCurrent) {
        return 'Session is open in this Copilot CLI process.';
      }
      const sessionDir = join(getCopilotSessionStateDir(env), session.id);
      const livePid = listLockPids(sessionDir).find((pid: number) => isProcessAlive(pid));
      if (livePid !== undefined) {
        return `Session is open in a running Copilot CLI process (PID ${livePid}).`;
      }
      return null;
    },

    async renameSession(env: Record<string, string | undefined>, id: string, newTitle: string): Promise<void> {
      if (!SESSION_ID_PATTERN.test(id)) {
        throw new Error(`Invalid Copilot CLI session ID: ${id}`);
      }
      const yamlPath = join(getCopilotSessionStateDir(env), id, 'workspace.yaml');
      writeTextAtomic(yamlPath, setWorkspaceYamlName(readFileSync(yamlPath, 'utf8'), newTitle));
    },

    async prepareHarnessRename(env: Record<string, string | undefined>, id: string, title: string): Promise<string> {
      if (!SESSION_ID_PATTERN.test(id)) {
        throw new Error(`Invalid Copilot CLI session ID: ${id}`);
      }
      const yamlPath = join(getCopilotSessionStateDir(env), id, 'workspace.yaml');
      if (existsSync(yamlPath)) {
        writeTextAtomic(yamlPath, clearWorkspaceYamlUserNamed(readFileSync(yamlPath, 'utf8')));
        return `Call the rename_session tool with name ${JSON.stringify(title)} (user_named is now false).`;
      }
      return `Call the rename_session tool with name ${JSON.stringify(title)}.`;
    }
  };
}

export const copilotStrategy: SessionStrategy = createCopilotStrategy();
