#!/usr/bin/env node
/**
 * Purpose: Discover, workspace-filter, age-format, digest, rename, and prefix-update coding-agent sessions across harness strategies.
 * Usage:   node w-agent-sessions.ts <detect | summary | list | search | digest | rename | prefix | test> [options]
 * Outputs: One JSON document on stdout (or compact text with --format text); human diagnostics on stderr.
 *          Exit codes: 0 success, 1 failure, 2 usage error.
 *
 *   node w-agent-sessions.ts detect --workspace "C:/Users/alice/repo"
 *   node w-agent-sessions.ts list --workspace-mode subtree --exclude-prefix "(done)" --limit 5
 *   node w-agent-sessions.ts digest --ids abc123 --max-chars 12000
 *   node w-agent-sessions.ts rename --title "Arc: url,http,checksum" --dry-run
 *   node w-agent-sessions.ts prefix --set "(retro)" --skip-if "(retro),(done)" --ids abc123
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { agyStrategy, createAgyStrategy, getAgyDbPath } from './strategies/agy.sub.ts';
import {
  copilotStrategy,
  createCopilotStrategy,
  parseWorkspaceYaml,
  setWorkspaceYamlName
} from './strategies/copilot.sub.ts';
import { piStrategy, createPiStrategy } from './strategies/pi.sub.ts';
import {
  opencodeStrategy,
  createOpencodeStrategy,
  type OpencodeApiResult,
  type OpencodeSessionInfo
} from './strategies/opencode.sub.ts';
import { genericStrategy } from './strategies/generic.sub.ts';
import {
  canonicalizeWorkspacePath,
  computePrefixedTitle,
  formatRelativeAge,
  hasTitlePrefix,
  matchesWorkspace,
  normalizeSessionTitle,
  normalizeWorkspacePath,
  parseWorkspaceUrisJson,
  type SessionRecord,
  type SessionStrategy,
  type WorkspaceMode
} from './strategies/types.sub.ts';

// ── 1. Runtime & Strategy Registry ────────────────────────────────────
const REQUIRED_NODE_MAJOR = 24;

// Register harness-specific strategies above genericStrategy; the first match wins.
export const STRATEGIES: readonly SessionStrategy[] = [
  agyStrategy,
  copilotStrategy,
  piStrategy,
  opencodeStrategy,
  genericStrategy
];

const ExitCode = {
  Success: 0,
  Failure: 1,
  UsageError: 2
} as const;

type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

const DEFAULT_SESSION_LIMIT = 5;
const DEFAULT_DIGEST_MAX_CHARS = 12_000;
const DEFAULT_DIGEST_BATCH_TOTAL_CHARS = 24_000;
const MIN_DIGEST_PER_SESSION_CHARS = 1_500;
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

type OutputFormat = 'json' | 'text';

export type SessionAction =
  | 'updated'
  | 'skipped'
  | 'would-update'
  | 'blocked'
  | 'needs-harness-rename'
  | 'unsupported';

interface FormattedSession {
  id: string;
  title: string;
  updatedAt: string;
  date: string;
  age: string;
  ageDays: number;
  workspace: string | null;
  workspaces: string[];
  isActive?: boolean;
  transcriptPath: string | null;
  transcriptBytes: number | null;
}

export interface DigestEvent {
  step: number;
  kind: 'user' | 'tools' | 'assistant' | 'error' | 'answer' | 'truncated';
  text: string;
}

export interface SessionDigest {
  id: string;
  title: string;
  updatedAt: string | null;
  transcriptPath: string;
  found: boolean;
  stats: {
    lines: number;
    userTurns: number;
    toolCalls: number;
    errorOutputs: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
  };
  omittedEvents: number;
  events: DigestEvent[];
}

export interface RenameResult {
  strategy: string;
  id: string | null;
  action: SessionAction;
  title: string;
  reason?: string;
  nextAction?: string;
}

interface ParsedCli {
  command: string;
  workspace: string;
  workspaceMode?: WorkspaceMode;
  limit: number | 'all';
  includeChildren: boolean;
  includeCurrent: boolean;
  excludePrefixes: string[];
  query: string;
  maxChars: number;
  maxCharsExplicit: boolean;
  format: OutputFormat;
  title: string;
  id?: string;
  setPrefix: string;
  replacePrefixes: string[];
  skipIfPrefixes: string[];
  ids: string[];
  dryRun: boolean;
}

const USAGE_TEXT = `Usage:
  node w-agent-sessions.ts <detect | summary | list | search | digest | rename | prefix | test> [options]
  node w-agent-sessions.ts -h | --help

Commands are lowercase and case-sensitive. Exit codes:
  0 Success
  1 Failure (uncaught error, runtime check, or unsupported operation)
  2 Usage error

Purpose:
  Detects the active coding-agent harness (Antigravity, Copilot CLI, Pi, OpenCode, or generic)
  and runs deterministic session discovery, workspace filtering, relative age calculation,
  transcript digesting, session renaming, and title prefix updates.

Commands:
  detect                 Report active harness strategy, capabilities, and current session.
  summary                Report counts of sessions across workspaces and top 5 preview.
  list                   List matching sessions sorted newest first.
  search                 Search session titles and user prompts in transcript.jsonl.
  digest                 Build a compact, bounded transcript timeline for target session IDs.
  rename                 Rename the current session (or target --id) to an exact title.
  prefix                 Add or replace a title prefix across target session IDs.
  test                   Run inlined self-tests (zero external dependencies).

Options:
  --workspace <path>       detect/summary/list/search: workspace root (default: current directory).
  --workspace-mode <m>     list/search: exact | subtree | none | all (default: subtree, or all if unsupported).
  --limit <n|all>          list/search: max sessions to return (default: 5).
  --include-children       summary/list/search: include child or workflow sub-sessions.
  --include-current        list: include the current session alongside previous sessions.
  --exclude-prefix <list>  summary/list/search: comma-separated title prefixes to exclude (e.g. "(done)").
  --query <text>           search: required case-insensitive substring to match.
  --format <json|text>     list/digest: output format (default: json).
  --max-chars <n>          digest: max character budget per session timeline
                           (default: 12000; auto-scales across multi-ID batches).
  --title <text>           rename: required target session title (whitespace collapsed).
  --id <id>                rename: optional target session ID (defaults to current session).
  --set <prefix>           prefix: required prefix to prepend or apply (e.g. "(retro)").
  --replace <list>         prefix: optional comma-separated prefixes to replace with --set.
  --skip-if <list>         prefix: optional comma-separated prefixes that skip modification.
  --ids <id1,id2,...>      digest/prefix: required comma-separated session IDs.
  --dry-run                rename/prefix: preview title updates without modifying sessions.
  -h, --help               Show this help screen and exit 0.

Examples:
  node w-agent-sessions.ts detect --workspace "C:/Users/alice/repo"
  node w-agent-sessions.ts summary --workspace "C:/Users/alice/repo" --exclude-prefix "(done)"
  node w-agent-sessions.ts list --workspace "C:/Users/alice/repo" --workspace-mode subtree --limit 5
  node w-agent-sessions.ts search --workspace "C:/Users/alice/repo" --query "auth"
  node w-agent-sessions.ts digest --format text --ids abc123,def456 --max-chars 12000
  node w-agent-sessions.ts rename --title "Arc: url,http,checksum" --dry-run
  node w-agent-sessions.ts prefix --set "(retro)" --skip-if "(retro),(done)" --ids abc123 --dry-run
  node w-agent-sessions.ts test
`;

// ── 2. Pure Strategy, Filtering, and Formatting Helpers ─────────────────
/** Selects the first matching strategy from the ordered registry. */
export function detectStrategy(
  env: Record<string, string | undefined>,
  strategies: readonly SessionStrategy[] = STRATEGIES
): SessionStrategy {
  for (const strategy of strategies) {
    if (strategy.detect(env)) {
      return strategy;
    }
  }
  return genericStrategy;
}

/** Filters candidate sessions and sorts newest first with deterministic ID tie-break. */
export function filterCandidateSessions(
  sessions: readonly SessionRecord[],
  options: {
    workspace: string;
    workspaceMode: WorkspaceMode;
    includeChildren: boolean;
    includeCurrent?: boolean;
    excludePrefixes?: readonly string[];
  }
): SessionRecord[] {
  const excludePrefixes = options.excludePrefixes ?? [];
  const filtered = sessions.filter((session: SessionRecord) => {
    if (!options.includeCurrent && session.isCurrent) return false;
    if (excludePrefixes.some((prefix: string) => hasTitlePrefix(session.title, prefix))) return false;
    if (!options.includeChildren && session.isChild) return false;
    return matchesWorkspace(session.workspaces, options.workspace, options.workspaceMode);
  });

  return filtered.sort((a: SessionRecord, b: SessionRecord) => {
    const ta = Date.parse(a.updatedAt) || 0;
    const tb = Date.parse(b.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return a.id.localeCompare(b.id);
  });
}

/** Resolves transcript path and byte size when available for the active strategy. */
export function resolveTranscriptInfo(
  strategyName: string,
  sessionId: string,
  env: Record<string, string | undefined>
): { transcriptPath: string | null; transcriptBytes: number | null } {
  if (strategyName !== 'agy') {
    return { transcriptPath: null, transcriptBytes: null };
  }
  const appDataDir = dirname(getAgyDbPath(env));
  const candidate = join(appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(candidate)) {
    return { transcriptPath: null, transcriptBytes: null };
  }
  return {
    transcriptPath: candidate,
    transcriptBytes: statSync(candidate).size
  };
}

/** Formats a session record with relative age and UTC YYYY-MM-DD date. */
export function formatSessionOutput(
  session: SessionRecord,
  nowMs: number = Date.now(),
  transcriptInfo?: { transcriptPath: string | null; transcriptBytes: number | null }
): FormattedSession {
  const ageInfo = formatRelativeAge(session.updatedAt, nowMs);
  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    date: ageInfo.date,
    age: ageInfo.age,
    ageDays: ageInfo.ageDays,
    workspace: session.workspace,
    workspaces: session.workspaces,
    ...(session.isActive ? { isActive: true } : {}),
    transcriptPath: transcriptInfo?.transcriptPath ?? null,
    transcriptBytes: transcriptInfo?.transcriptBytes ?? null
  };
}

/** Aggregates candidate counts per normalized workspace sorted by count desc, name asc. */
export function countByWorkspace(
  sessions: readonly SessionRecord[]
): Array<{ workspace: string; count: number }> {
  const counts = new Map<string, number>();

  for (const session of sessions) {
    if (session.workspaces.length === 0) {
      counts.set('(none)', (counts.get('(none)') ?? 0) + 1);
      continue;
    }
    const seenForSession = new Set<string>();
    for (const ws of session.workspaces) {
      const normalized = normalizeWorkspacePath(ws);
      if (!normalized || seenForSession.has(normalized)) continue;
      seenForSession.add(normalized);
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .map(([workspace, count]: [string, number]) => ({ workspace, count }))
    .sort((a: { workspace: string; count: number }, b: { workspace: string; count: number }) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.workspace.localeCompare(b.workspace);
    });
}

/** Scales per-session digest budget when batching multiple IDs without explicit --max-chars. */
export function computeEffectiveDigestMaxChars(
  sessionCount: number,
  maxChars: number,
  maxCharsExplicit: boolean
): number {
  if (maxCharsExplicit || sessionCount <= 1) {
    return maxChars;
  }
  return Math.max(
    MIN_DIGEST_PER_SESSION_CHARS,
    Math.min(maxChars, Math.floor(DEFAULT_DIGEST_BATCH_TOTAL_CHARS / sessionCount))
  );
}

/** Formats `runList` output as compact single-line records for agent prompts. */
export function formatListAsText(payload: Record<string, unknown>): string {
  const sessions = Array.isArray(payload.sessions) ? (payload.sessions as FormattedSession[]) : [];
  const header = `Sessions (${String(payload.returnedCount ?? sessions.length)}/${String(payload.totalMatching ?? sessions.length)}, ${String(payload.workspace ?? '')}, mode=${String(payload.workspaceMode ?? '')}):`;
  const lines = [
    header,
    ...sessions.map(
      (s: FormattedSession) =>
        `${s.id} | ${s.date} (${s.age}) | ${s.workspace ?? '(none)'} | ${s.title}${s.isActive ? ' [active]' : ''}`
    )
  ];
  return `${lines.join('\n')}\n`;
}

/** Formats `runDigest` output as compact event lines to avoid indented JSON overhead. */
export function formatDigestAsText(payload: Record<string, unknown>): string {
  const sessions = Array.isArray(payload.sessions) ? (payload.sessions as SessionDigest[]) : [];
  const blocks: string[] = [];

  for (const session of sessions) {
    const date =
      typeof session.updatedAt === 'string' && session.updatedAt.trim().length >= 10
        ? session.updatedAt.slice(0, 10)
        : 'unknown';
    const lines = [`=== ${session.title} (${session.id}, ${date}) ===`];
    if (!session.found) {
      lines.push('found: false');
    } else {
      lines.push(
        `stats: lines=${session.stats.lines} user=${session.stats.userTurns} tools=${session.stats.toolCalls} err=${session.stats.errorOutputs} omitted=${session.omittedEvents}`
      );
      for (const ev of session.events) {
        lines.push(`[${ev.step} ${ev.kind}] ${ev.text}`);
      }
    }
    blocks.push(lines.join('\n'));
  }

  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

// ── 3. Command Handlers ───────────────────────────────────────────────
async function runDetect(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  workspace: string
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  const currentSession = await strategy.getCurrentSession(env);
  return {
    strategy: strategy.name,
    capabilities,
    currentWorkspace: workspace,
    currentSession
  };
}

export async function runSummary(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: {
    workspace: string;
    includeChildren: boolean;
    excludePrefixes?: readonly string[];
    nowMs?: number;
  }
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  const allSessions = capabilities.canListSessions ? await strategy.listSessions(env) : [];
  const currentSession =
    allSessions.find((s: SessionRecord) => s.isCurrent) ?? (await strategy.getCurrentSession(env));

  const allCandidates = filterCandidateSessions(allSessions, {
    workspace: options.workspace,
    workspaceMode: 'all',
    includeChildren: options.includeChildren,
    excludePrefixes: options.excludePrefixes
  });
  const exactCandidates = capabilities.canFilterWorkspace
    ? filterCandidateSessions(allSessions, {
        workspace: options.workspace,
        workspaceMode: 'exact',
        includeChildren: options.includeChildren,
        excludePrefixes: options.excludePrefixes
      })
    : allCandidates;
  const subtreeCandidates = capabilities.canFilterWorkspace
    ? filterCandidateSessions(allSessions, {
        workspace: options.workspace,
        workspaceMode: 'subtree',
        includeChildren: options.includeChildren,
        excludePrefixes: options.excludePrefixes
      })
    : allCandidates;
  const noneCandidates = capabilities.canFilterWorkspace
    ? filterCandidateSessions(allSessions, {
        workspace: options.workspace,
        workspaceMode: 'none',
        includeChildren: options.includeChildren,
        excludePrefixes: options.excludePrefixes
      })
    : [];
  const otherCandidates = capabilities.canFilterWorkspace
    ? allCandidates.filter(
        (s: SessionRecord) => !matchesWorkspace(s.workspaces, options.workspace, 'subtree')
      )
    : [];

  const nowMs = options.nowMs ?? Date.now();
  const subtreeAgeSpan =
    subtreeCandidates.length > 0
      ? {
          newest: formatRelativeAge(subtreeCandidates[0].updatedAt, nowMs).age,
          oldest: formatRelativeAge(
            subtreeCandidates[subtreeCandidates.length - 1].updatedAt,
            nowMs
          ).age
        }
      : null;
  const defaultPreview = subtreeCandidates
    .slice(0, DEFAULT_SESSION_LIMIT)
    .map((s: SessionRecord) => formatSessionOutput(s, nowMs, resolveTranscriptInfo(strategy.name, s.id, env)));

  return {
    strategy: strategy.name,
    capabilities,
    currentWorkspace: options.workspace,
    currentSession,
    counts: {
      all: allCandidates.length,
      exact: exactCandidates.length,
      subtree: subtreeCandidates.length,
      none: noneCandidates.length
    },
    subtreeAgeSpan,
    workspaces: countByWorkspace(allCandidates),
    otherWorkspaces: countByWorkspace(otherCandidates).map((row: { workspace: string; count: number }) => ({
      ...row,
      subtreeCount: row.workspace === '(none)'
        ? row.count
        : otherCandidates.filter((s: SessionRecord) => matchesWorkspace(s.workspaces, row.workspace, 'subtree')).length
    })),
    defaultPreview
  };
}

export async function runList(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: {
    workspace: string;
    workspaceMode?: WorkspaceMode;
    limit: number | 'all';
    includeChildren: boolean;
    includeCurrent?: boolean;
    excludePrefixes?: readonly string[];
    nowMs?: number;
  }
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  const effectiveMode: WorkspaceMode =
    options.workspaceMode ?? (capabilities.canFilterWorkspace ? 'subtree' : 'all');

  if (effectiveMode !== 'all' && !capabilities.canFilterWorkspace) {
    throw new Error(`Strategy "${strategy.name}" does not support workspace filtering.`);
  }

  const allSessions = capabilities.canListSessions ? await strategy.listSessions(env) : [];
  const matching = filterCandidateSessions(allSessions, {
    workspace: options.workspace,
    workspaceMode: effectiveMode,
    includeChildren: options.includeChildren,
    includeCurrent: options.includeCurrent,
    excludePrefixes: options.excludePrefixes
  });

  const sliced = options.limit === 'all' ? matching : matching.slice(0, options.limit);
  const nowMs = options.nowMs ?? Date.now();

  return {
    strategy: strategy.name,
    workspace: options.workspace,
    workspaceMode: effectiveMode,
    limit: options.limit,
    totalMatching: matching.length,
    returnedCount: sliced.length,
    sessions: sliced.map((s: SessionRecord) => formatSessionOutput(s, nowMs, resolveTranscriptInfo(strategy.name, s.id, env)))
  };
}

function resolveBrainRoot(
  env: Record<string, string | undefined>,
  brainDirOverride?: string
): string {
  if (brainDirOverride) return brainDirOverride;
  if (env.ANTIGRAVITY_BRAIN_DIR?.trim()) return env.ANTIGRAVITY_BRAIN_DIR.trim();
  if (env.ANTIGRAVITY_APP_DATA_DIR?.trim()) {
    return join(env.ANTIGRAVITY_APP_DATA_DIR.trim(), 'brain');
  }
  return join(homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function extractUserRequestText(rawContent: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(rawContent);
  if (reqMatch) return reqMatch[1].trim();
  return rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/m, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

export function extractUserPromptsFromTranscript(transcriptPath: string): string[] {
  if (!existsSync(transcriptPath)) return [];
  const prompts: string[] = [];
  for (const line of readFileSync(transcriptPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; content?: string };
      if (entry.type !== 'USER_INPUT' || typeof entry.content !== 'string') continue;
      const text = extractUserRequestText(entry.content);
      if (text) prompts.push(text);
    } catch {
      // Ignore malformed lines
    }
  }
  return prompts;
}

function clipText(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1))}\u2026`;
}

function stripToolTimestamps(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line: string) => !/^(?:Created At|Completed At):/.test(line.trim()))
    .join('\n')
    .trim();
}

function formatToolCallArg(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return clipText(String(JSON.parse(trimmed)), 120);
      } catch {
        // Fall through to raw string clipping
      }
    }
    return clipText(trimmed, 120);
  }
  return clipText(JSON.stringify(value) ?? '', 120);
}

function formatToolCallList(
  toolCalls: ReadonlyArray<{ name?: string; args?: Record<string, unknown> }>
): string {
  const preferredKeys = ['CommandLine', 'Path', 'query', 'Action', 'Role', 'Prompt'];
  return toolCalls
    .map((call: { name?: string; args?: Record<string, unknown> }) => {
      const name = call.name || 'unknown';
      const args = call.args;
      if (!args || typeof args !== 'object') return `${name}()`;
      for (const key of preferredKeys) {
        if (args[key] !== undefined) {
          return `${name}(${key}=${formatToolCallArg(args[key])})`;
        }
      }
      const firstKey = Object.keys(args)[0];
      if (!firstKey) return `${name}()`;
      return `${name}(${firstKey}=${formatToolCallArg(args[firstKey])})`;
    })
    .join(' | ');
}

const ERROR_OUTPUT_PATTERN = /Command exited with code [1-9]|Tool execution was canceled|Fatal Error:|\[FAIL\]|^\s*\u2716\s/m;

function extractSystemMessageErrorSummary(rawContent: string): string | null {
  const unwrapped = rawContent
    .replace(/^The following is a <SYSTEM_MESSAGE>[^\r\n]*/m, '')
    .replace(/<\/?SYSTEM_MESSAGE>/g, '')
    .trim();
  if (!unwrapped || !ERROR_OUTPUT_PATTERN.test(unwrapped)) {
    return null;
  }

  const lines = unwrapped
    .split(/\r?\n/)
    .map((line: string) => line.trim())
    .filter((line: string) => line.length > 0 && !line.startsWith('Log: file://'));

  const taskLine = lines.find((line: string) => line.includes('Task id ')) ?? '';
  const taskMatch = /Task id "([^"]+)"/.exec(taskLine);
  const exitLine = lines.find((line: string) => /Command exited with code [1-9]/.test(line)) ?? '';
  const header = [taskMatch ? `Task ${taskMatch[1]}` : '', exitLine].filter(Boolean).join(': ');

  const cueLines = lines.filter(
    (line: string) =>
      line !== taskLine &&
      line !== exitLine &&
      !/^npm notice run\b/.test(line) &&
      (/\berror\b|FAIL|^\s*\u2716\s|::action::|AssertionError|Fatal Error:/i.test(line))
  );
  const detailLines = cueLines.length > 0 ? cueLines : lines.filter((line: string) => line !== taskLine && line !== exitLine).slice(-6);
  const detail = detailLines.join(' | ');
  return [header, detail].filter(Boolean).join(' - ') || unwrapped;
}

/** Parses transcript.jsonl text into a bounded timeline of prompts, tool calls, errors, and replies. */
export function digestTranscriptContent(
  rawContent: string,
  maxChars: number = DEFAULT_DIGEST_MAX_CHARS
): {
  stats: SessionDigest['stats'];
  omittedEvents: number;
  events: DigestEvent[];
} {
  const stats: SessionDigest['stats'] = {
    lines: 0,
    userTurns: 0,
    toolCalls: 0,
    errorOutputs: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0
  };
  const allEvents: DigestEvent[] = [];

  for (const line of rawContent.split(/\r?\n/)) {
    if (!line.trim()) continue;
    stats.lines++;
    let entry: {
      step_index?: number;
      type?: string;
      status?: string;
      error?: string;
      content?: string;
      input_tokens?: number;
      cache_read_tokens?: number;
      output_tokens?: number;
      tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const step = typeof entry.step_index === 'number' ? entry.step_index : stats.lines - 1;
    if (entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
      const text = extractUserRequestText(entry.content);
      if (text) {
        stats.userTurns++;
        allEvents.push({ step, kind: 'user', text: clipText(text, 400) });
      }
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      stats.inputTokens += entry.input_tokens || 0;
      stats.cacheReadTokens += entry.cache_read_tokens || 0;
      stats.outputTokens += entry.output_tokens || 0;
      if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        stats.toolCalls += entry.tool_calls.length;
        allEvents.push({ step, kind: 'tools', text: clipText(formatToolCallList(entry.tool_calls), 400) });
      }
      if (typeof entry.content === 'string' && entry.content.trim()) {
        allEvents.push({ step, kind: 'assistant', text: clipText(entry.content, 500) });
      }
      continue;
    }

    if (entry.type === 'SYSTEM_MESSAGE' && typeof entry.content === 'string') {
      const sysErr = extractSystemMessageErrorSummary(entry.content);
      if (sysErr) {
        stats.errorOutputs++;
        allEvents.push({ step, kind: 'error', text: clipText(sysErr, 350) });
      }
      continue;
    }

    if (entry.type === 'GENERIC') {
      const errField = typeof entry.error === 'string' ? entry.error.trim() : '';
      const cleaned = typeof entry.content === 'string' ? stripToolTimestamps(entry.content) : '';
      if (entry.status === 'ERROR' || errField.length > 0) {
        const errorText = errField || cleaned || 'Tool step failed';
        stats.errorOutputs++;
        allEvents.push({ step, kind: 'error', text: clipText(errorText, 350) });
        continue;
      }
      if (!cleaned) continue;
      if (/^Showing lines \d+-\d+ of \d+/.test(cleaned)) continue;
      if (ERROR_OUTPUT_PATTERN.test(cleaned)) {
        stats.errorOutputs++;
        allEvents.push({ step, kind: 'error', text: clipText(cleaned, 350) });
      } else if (/^A\d+:/m.test(cleaned)) {
        allEvents.push({ step, kind: 'answer', text: clipText(cleaned, 250) });
      } else if (cleaned.includes('truncated due to being too long')) {
        const firstLine = cleaned.split(/\r?\n/)[0] ?? cleaned;
        allEvents.push({ step, kind: 'truncated', text: clipText(firstLine, 220) });
      }
    }
  }

  const kept = new Set<number>();
  let usedChars = 0;
  const tryKeep = (index: number, force: boolean = false): void => {
    if (index < 0 || index >= allEvents.length || kept.has(index)) return;
    const cost = allEvents[index].text.length + 24;
    if (!force && usedChars + cost > maxChars) return;
    kept.add(index);
    usedChars += cost;
  };

  const firstUser = allEvents.findIndex((ev: DigestEvent) => ev.kind === 'user');
  let lastAssistant = -1;
  for (let i = allEvents.length - 1; i >= 0; i--) {
    if (allEvents[i].kind === 'assistant') {
      lastAssistant = i;
      break;
    }
  }

  tryKeep(firstUser, true);
  tryKeep(lastAssistant, true);
  for (let i = 0; i < allEvents.length; i++) {
    if (allEvents[i].kind === 'user' || allEvents[i].kind === 'error') {
      tryKeep(i);
    }
  }
  for (let i = 0; i < allEvents.length; i++) {
    tryKeep(i);
  }

  const sortedIndices = Array.from(kept).sort((a: number, b: number) => a - b);
  return {
    stats,
    omittedEvents: allEvents.length - sortedIndices.length,
    events: sortedIndices.map((idx: number) => allEvents[idx])
  };
}

export async function runDigest(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: {
    ids: readonly string[];
    maxChars: number;
    brainDir?: string;
  }
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  const brainRoot = resolveBrainRoot(env, options.brainDir);
  const sessions: SessionDigest[] = [];

  for (const id of options.ids) {
    if (!SAFE_SESSION_ID_PATTERN.test(id) || id.includes('..')) {
      throw new Error(`Invalid session ID for digest: ${id}`);
    }
    const existing = capabilities.canListSessions ? await strategy.getSession(env, id) : null;
    const transcriptPath = join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) {
      sessions.push({
        id,
        title: existing?.title ?? id,
        updatedAt: existing?.updatedAt ?? null,
        transcriptPath,
        found: false,
        stats: {
          lines: 0,
          userTurns: 0,
          toolCalls: 0,
          errorOutputs: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0
        },
        omittedEvents: 0,
        events: []
      });
      continue;
    }

    const parsed = digestTranscriptContent(readFileSync(transcriptPath, 'utf8'), options.maxChars);
    sessions.push({
      id,
      title: existing?.title ?? id,
      updatedAt: existing?.updatedAt ?? null,
      transcriptPath,
      found: true,
      stats: parsed.stats,
      omittedEvents: parsed.omittedEvents,
      events: parsed.events
    });
  }

  return {
    strategy: strategy.name,
    maxChars: options.maxChars,
    returnedCount: sessions.length,
    sessions
  };
}

export async function runSearch(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: {
    query: string;
    workspace: string;
    workspaceMode?: WorkspaceMode;
    limit: number | 'all';
    includeChildren: boolean;
    excludePrefixes?: readonly string[];
    brainDir?: string;
    nowMs?: number;
  }
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  const effectiveMode: WorkspaceMode =
    options.workspaceMode ?? (capabilities.canFilterWorkspace ? 'subtree' : 'all');
  const allSessions = capabilities.canListSessions ? await strategy.listSessions(env) : [];
  const excludePrefixes = options.excludePrefixes ?? [];
  const scoped = allSessions.filter((s: SessionRecord) => {
    if (excludePrefixes.some((prefix: string) => hasTitlePrefix(s.title, prefix))) return false;
    if (!options.includeChildren && s.isChild) return false;
    return matchesWorkspace(s.workspaces, options.workspace, effectiveMode);
  });
  scoped.sort((a: SessionRecord, b: SessionRecord) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const brainRoot = resolveBrainRoot(env, options.brainDir);
  const needle = options.query.toLowerCase();
  const nowMs = options.nowMs ?? Date.now();
  const matches: Array<Record<string, unknown>> = [];

  for (const session of scoped) {
    const matchedIn: string[] = [];
    const snippets: string[] = [];
    if (session.title.toLowerCase().includes(needle)) {
      matchedIn.push('title');
    }
    const transcriptPath = join(brainRoot, session.id, '.system_generated', 'logs', 'transcript.jsonl');
    const prompts = extractUserPromptsFromTranscript(transcriptPath);
    for (const prompt of prompts) {
      if (prompt.toLowerCase().includes(needle)) {
        if (!matchedIn.includes('prompt')) matchedIn.push('prompt');
        snippets.push(prompt.length > 160 ? `${prompt.slice(0, 157)}\u2026` : prompt);
      }
    }
    if (matchedIn.length > 0) {
      matches.push({
        ...formatSessionOutput(session, nowMs),
        matchedIn,
        snippets: snippets.slice(0, 3)
      });
    }
  }

  const sliced = options.limit === 'all' ? matches : matches.slice(0, options.limit);
  return {
    strategy: strategy.name,
    query: options.query,
    workspace: options.workspace,
    workspaceMode: effectiveMode,
    totalScanned: scoped.length,
    matchCount: matches.length,
    returnedCount: sliced.length,
    matches: sliced
  };
}

export async function runRename(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: { title: string; id?: string; dryRun: boolean }
): Promise<RenameResult> {
  const title = normalizeSessionTitle(options.title);
  if (!title) {
    throw new Error('Rename requires a non-empty title.');
  }

  if (strategy.name === 'generic') {
    return {
      strategy: 'generic',
      id: null,
      action: 'unsupported',
      title,
      reason: 'No dedicated rename strategy matched this harness.'
    };
  }

  let target: SessionRecord | null = null;
  if (options.id) {
    target = await strategy.getSession(env, options.id);
    if (!target) {
      throw new Error(`Session ID not found: ${options.id}`);
    }
  } else {
    target = await strategy.getCurrentSession(env);
    if (!target) {
      if (strategy.name === 'opencode' && !env.OPENCODE_SESSION_ID?.trim()) {
        return {
          strategy: 'opencode',
          id: null,
          action: 'needs-harness-rename',
          title,
          reason: 'OPENCODE_SESSION_ID is not set.',
          nextAction: `Call the session.rename tool with title ${JSON.stringify(title)} (or ask the user to run /rename ${JSON.stringify(title)}).`
        };
      }
      if (strategy.name === 'pi' && !env.PI_SESSION_ID?.trim()) {
        return {
          strategy: 'pi',
          id: null,
          action: 'needs-harness-rename',
          title,
          reason: 'PI_SESSION_ID is not set.',
          nextAction: `Ask the user to rename the current session manually to ${JSON.stringify(title)}.`
        };
      }
      if (strategy.name === 'copilot' && env.COPILOT_AGENT_SESSION_ID?.trim()) {
        target = {
          id: env.COPILOT_AGENT_SESSION_ID.trim(),
          title: '',
          updatedAt: '',
          workspace: null,
          workspaces: [],
          isCurrent: true,
          isChild: false
        };
      } else {
        throw new Error(`Current session could not be resolved for strategy "${strategy.name}".`);
      }
    }
  }

  if (target.title.trim() === title) {
    return { strategy: strategy.name, id: target.id, action: 'skipped', title };
  }

  const blocker = strategy.getRenameBlocker(env, target);
  if (blocker) {
    if (target.isCurrent && strategy.prepareHarnessRename) {
      const nextAction = options.dryRun
        ? undefined
        : await strategy.prepareHarnessRename(env, target.id, title);
      return {
        strategy: strategy.name,
        id: target.id,
        action: 'needs-harness-rename',
        title,
        reason: blocker,
        ...(nextAction ? { nextAction } : {})
      };
    }
    return {
      strategy: strategy.name,
      id: target.id,
      action: 'blocked',
      title,
      reason: blocker
    };
  }

  if (options.dryRun) {
    return { strategy: strategy.name, id: target.id, action: 'would-update', title };
  }

  await strategy.renameSession(env, target.id, title);
  return { strategy: strategy.name, id: target.id, action: 'updated', title };
}

export async function runPrefix(
  strategy: SessionStrategy,
  env: Record<string, string | undefined>,
  options: {
    set: string;
    replace?: readonly string[];
    skipIf?: readonly string[];
    ids: readonly string[];
    dryRun: boolean;
  }
): Promise<Record<string, unknown>> {
  const capabilities = strategy.getCapabilities(env);
  if (!capabilities.canRename) {
    throw new Error(`Strategy "${strategy.name}" does not support session renaming.`);
  }

  let updatedCount = 0;
  let skippedCount = 0;
  let blockedCount = 0;
  let needsHarnessRenameCount = 0;
  const results: Array<{
    id: string;
    action: 'updated' | 'skipped' | 'would-update' | 'blocked' | 'needs-harness-rename';
    title: string;
    reason?: string;
    nextAction?: string;
  }> = [];

  for (const id of options.ids) {
    const existing = await strategy.getSession(env, id);
    if (!existing) {
      throw new Error(`Session ID not found: ${id}`);
    }

    const { title, changed } = computePrefixedTitle(existing.title, {
      set: options.set,
      replace: options.replace,
      skipIf: options.skipIf
    });
    if (!changed) {
      skippedCount++;
      results.push({ id, action: 'skipped', title });
      continue;
    }

    const blocker = strategy.getRenameBlocker(env, existing);
    if (blocker) {
      if (existing.isCurrent && strategy.prepareHarnessRename) {
        needsHarnessRenameCount++;
        const nextAction = options.dryRun ? undefined : await strategy.prepareHarnessRename(env, id, title);
        results.push({ id, action: 'needs-harness-rename', title, reason: blocker, ...(nextAction ? { nextAction } : {}) });
        continue;
      }
      blockedCount++;
      results.push({ id, action: 'blocked', title, reason: blocker });
      continue;
    }

    if (options.dryRun) {
      results.push({ id, action: 'would-update', title });
      continue;
    }

    await strategy.renameSession(env, id, title);
    updatedCount++;
    results.push({ id, action: 'updated', title });
  }

  return {
    strategy: strategy.name,
    set: options.set,
    dryRun: options.dryRun,
    updatedCount,
    skippedCount,
    blockedCount,
    needsHarnessRenameCount,
    results
  };
}

// ── 4. CLI Argument Parsing ───────────────────────────────────────────
function exitUsage(message: string): never {
  process.stderr.write(message);
  process.exit(ExitCode.UsageError);
  throw new Error(message);
}

function splitCsvList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s: string) => s.trim())
    .filter(Boolean);
}

function parseCliArguments(argv: readonly string[]): ParsedCli {
  let values: Record<string, string | boolean | undefined> = {};
  let positionals: string[] = [];

  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        workspace: { type: 'string' },
        'workspace-mode': { type: 'string' },
        limit: { type: 'string' },
        'include-children': { type: 'boolean', default: false },
        'include-current': { type: 'boolean', default: false },
        'exclude-prefix': { type: 'string' },
        query: { type: 'string' },
        format: { type: 'string' },
        'max-chars': { type: 'string' },
        title: { type: 'string' },
        id: { type: 'string' },
        set: { type: 'string' },
        replace: { type: 'string' },
        'skip-if': { type: 'string' },
        ids: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      },
      allowPositionals: true
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
    positionals = parsed.positionals as string[];
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    exitUsage(`Argument Error: ${msg}\n${USAGE_TEXT}`);
  }

  if (values.help) {
    process.stdout.write(USAGE_TEXT);
    process.exit(ExitCode.Success);
  }

  const command = positionals[0];
  if (!command || !['detect', 'summary', 'list', 'search', 'digest', 'rename', 'prefix', 'test'].includes(command)) {
    exitUsage(USAGE_TEXT);
  }
  if (positionals.length > 1) {
    exitUsage(`Unexpected positional argument: '${positionals[1]}'.\n${USAGE_TEXT}`);
  }

  const rawWorkspace = typeof values.workspace === 'string' ? values.workspace : process.cwd();
  const workspace = canonicalizeWorkspacePath(rawWorkspace);

  let workspaceMode: WorkspaceMode | undefined;
  if (typeof values['workspace-mode'] === 'string') {
    const mode = values['workspace-mode'];
    if (mode !== 'exact' && mode !== 'subtree' && mode !== 'none' && mode !== 'all') {
      exitUsage(`Invalid --workspace-mode '${mode}'. Expected exact | subtree | none | all.\n`);
    }
    workspaceMode = mode;
  }

  let limit: number | 'all' = DEFAULT_SESSION_LIMIT;
  if (typeof values.limit === 'string') {
    if (values.limit === 'all') {
      limit = 'all';
    } else {
      const parsedLimit = Number(values.limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        exitUsage(`Invalid --limit '${values.limit}'. Expected positive integer or 'all'.\n`);
      }
      limit = parsedLimit;
    }
  }

  const maxCharsExplicit = typeof values['max-chars'] === 'string';
  let maxChars = DEFAULT_DIGEST_MAX_CHARS;
  if (maxCharsExplicit) {
    const parsedMax = Number(values['max-chars']);
    if (!Number.isInteger(parsedMax) || parsedMax < 100) {
      exitUsage(`Invalid --max-chars '${values['max-chars']}'. Expected integer >= 100.\n`);
    }
    maxChars = parsedMax;
  }

  let format: OutputFormat = 'json';
  if (typeof values.format === 'string') {
    if (values.format !== 'json' && values.format !== 'text') {
      exitUsage(`Invalid --format '${values.format}'. Expected json | text.\n`);
    }
    format = values.format;
  }
  if (format === 'text' && command !== 'list' && command !== 'digest') {
    exitUsage("Option --format text is supported only for 'list' and 'digest'.\n");
  }

  const title = normalizeSessionTitle(typeof values.title === 'string' ? values.title : '');
  if (command === 'rename' && !title) {
    exitUsage("Command 'rename' requires non-empty --title <text>.\n");
  }

  const id = typeof values.id === 'string' && values.id.trim() ? values.id.trim() : undefined;
  const setPrefix = typeof values.set === 'string' ? values.set.trim() : '';
  if (command === 'prefix' && !setPrefix) {
    exitUsage("Command 'prefix' requires non-empty --set <prefix>.\n");
  }

  let ids: string[] = [];
  if (command === 'prefix' || command === 'digest') {
    ids = splitCsvList(values.ids);
    if (ids.length === 0) {
      exitUsage(`Command '${command}' requires non-empty --ids <id1,id2,...>.\n`);
    }
  }

  const query = typeof values.query === 'string' ? values.query.trim() : '';
  if (command === 'search' && !query) {
    exitUsage("Command 'search' requires non-empty --query <text>.\n");
  }

  return {
    command,
    workspace,
    workspaceMode,
    limit,
    includeChildren: Boolean(values['include-children']),
    includeCurrent: Boolean(values['include-current']),
    excludePrefixes: splitCsvList(values['exclude-prefix']),
    query,
    maxChars,
    maxCharsExplicit,
    format,
    title,
    id,
    setPrefix,
    replacePrefixes: splitCsvList(values.replace),
    skipIfPrefixes: splitCsvList(values['skip-if']),
    ids,
    dryRun: Boolean(values['dry-run'])
  };
}

// ── 5. Inlined Self-Tests ─────────────────────────────────────────────
async function runSelfTests(): Promise<void> {
  const { test } = await import('node:test');
  const assert: typeof import('node:assert/strict') = await import('node:assert/strict');

  test('normalizeWorkspacePath strips file:///, decodes escapes, and normalizes drive case', () => {
    assert.equal(normalizeWorkspacePath('file:///d:/work/demo/'), 'D:/work/demo');
    assert.equal(normalizeWorkspacePath('file:///C:/Users/alice/repo'), 'C:/Users/alice/repo');
    assert.equal(normalizeWorkspacePath('file:///d%3A/work/demo/sub'), 'D:/work/demo/sub');
    assert.equal(normalizeWorkspacePath('C:\\Users\\alice\\repo\\'), 'C:/Users/alice/repo');
    assert.equal(normalizeWorkspacePath('file:///home/alice/repo/'), '/home/alice/repo');
  });

  test('canonicalizeWorkspacePath resolves junctions, missing child folders, and lowercase drive letters', () => {
    const fakeRealPath = (p: string): string => {
      const lower = p.toLowerCase();
      if (lower === 'c:/tools') return 'C:\\Users\\alice\\tools';
      if (lower === 'c:/tools/sub-app') return 'C:\\Users\\alice\\tools\\sub-app';
      if (lower === 'c:/work/src/myapp') return 'd:\\Work\\Src\\MyApp';
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };
    const canonicalJunction = canonicalizeWorkspacePath('C:\\tools', fakeRealPath);
    assert.equal(canonicalJunction, 'C:/Users/alice/tools');
    assert.equal(
      matchesWorkspace([canonicalizeWorkspacePath('C:/tools/sub-app', fakeRealPath)], canonicalJunction, 'subtree'),
      true
    );
    assert.equal(
      canonicalizeWorkspacePath('C:/tools/deleted/sub', fakeRealPath),
      'C:/Users/alice/tools/deleted/sub'
    );
    assert.equal(
      canonicalizeWorkspacePath('C:/work/Src/MyApp', fakeRealPath),
      'D:/Work/Src/MyApp'
    );
  });

  test('parseWorkspaceUrisJson parses valid arrays and skips malformed entries', () => {
    assert.deepEqual(
      parseWorkspaceUrisJson('["file:///d:/work/demo", "file:///D:/work/demo/", "file:///d%3A/work/demo/ai"]'),
      ['D:/work/demo', 'D:/work/demo/ai']
    );
    assert.deepEqual(parseWorkspaceUrisJson('not-json'), []);
    assert.deepEqual(parseWorkspaceUrisJson(''), []);
  });

  test('matchesWorkspace distinguishes exact, subtree, none, all, and folder boundary prefixes', () => {
    const target = 'C:/Users/alice/repo';
    assert.equal(matchesWorkspace(['C:/Users/alice/repo'], target, 'exact'), true);
    assert.equal(matchesWorkspace(['c:/users/alice/repo/sub'], target, 'exact'), false);
    assert.equal(matchesWorkspace(['C:/Users/alice/repo/sub'], target, 'subtree'), true);
    assert.equal(matchesWorkspace(['C:/Users/alice/repo-old'], target, 'subtree'), false);
    assert.equal(matchesWorkspace([], '', 'none'), true);
    assert.equal(matchesWorkspace(['C:/Users/alice/repo'], target, 'none'), false);
    assert.equal(matchesWorkspace(['D:/other'], target, 'all'), true);
  });

  test('hasTitlePrefix and computePrefixedTitle handle transitions idempotently', () => {
    assert.equal(hasTitlePrefix('(retro) Task', '(retro)'), true);
    assert.equal(hasTitlePrefix('(RETRO) Task', '(retro)'), true);
    assert.equal(hasTitlePrefix('(done) Task', '(done)'), true);
    assert.equal(hasTitlePrefix('Fix (done) bug', '(done)'), false);
    assert.equal(normalizeSessionTitle('  Arc:\n  url,\thttp  '), 'Arc: url, http');

    assert.deepEqual(
      computePrefixedTitle('Normal Task', { set: '(retro)', skipIf: ['(done)'] }),
      { title: '(retro) Normal Task', changed: true }
    );
    assert.deepEqual(
      computePrefixedTitle('(retro) Normal Task', { set: '(retro)', skipIf: ['(done)'] }),
      { title: '(retro) Normal Task', changed: false }
    );
    assert.deepEqual(
      computePrefixedTitle('(done) Normal Task', { set: '(retro)', skipIf: ['(done)'] }),
      { title: '(done) Normal Task', changed: false }
    );
    assert.deepEqual(
      computePrefixedTitle('(retro) Normal Task', { set: '(done)', replace: ['(retro)'] }),
      { title: '(done) Normal Task', changed: true }
    );
    assert.deepEqual(
      computePrefixedTitle('(retro)Task', { set: '(done)', replace: ['(retro)'] }),
      { title: '(done) Task', changed: true }
    );
    assert.deepEqual(
      computePrefixedTitle('Normal Task', { set: '(done)', replace: ['(retro)'] }),
      { title: '(done) Normal Task', changed: true }
    );
    assert.deepEqual(
      computePrefixedTitle('(done) Normal Task', { set: '(done)', replace: ['(retro)'] }),
      { title: '(done) Normal Task', changed: false }
    );
  });

  test('filterCandidateSessions respects excludePrefixes, current, children, and includeCurrent', () => {
    const base = {
      updatedAt: '2026-11-29T10:00:00Z',
      workspace: 'C:/Users/alice/repo',
      workspaces: ['C:/Users/alice/repo']
    };
    const sessions: SessionRecord[] = [
      { ...base, id: 'unlabeled', title: 'Unlabeled', isCurrent: false, isChild: false },
      { ...base, id: 'in-progress', title: '(retro) In Progress', isCurrent: false, isChild: false },
      { ...base, id: 'done', title: '(done) Done', isCurrent: false, isChild: false },
      { ...base, id: 'current', title: 'Current', isCurrent: true, isChild: false },
      { ...base, id: 'child', title: 'Child', isCurrent: false, isChild: true }
    ];

    const withoutChildren = filterCandidateSessions(sessions, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'subtree',
      includeChildren: false,
      excludePrefixes: ['(done)']
    });
    assert.deepEqual(withoutChildren.map((s: SessionRecord) => s.id), ['in-progress', 'unlabeled']);

    const withChildren = filterCandidateSessions(sessions, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'subtree',
      includeChildren: true,
      includeCurrent: true,
      excludePrefixes: ['(done)']
    });
    assert.deepEqual(withChildren.map((s: SessionRecord) => s.id), ['child', 'current', 'in-progress', 'unlabeled']);
  });

  test('formatRelativeAge produces compact age labels across hour, day, month, and year ranges', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    assert.deepEqual(formatRelativeAge('2026-11-29T11:45:00Z', now), { age: '<1h ago', date: '2026-11-29', ageDays: 0 });
    assert.deepEqual(formatRelativeAge('2026-11-29T06:00:00Z', now), { age: '6h ago', date: '2026-11-29', ageDays: 0.3 });
    assert.deepEqual(formatRelativeAge('2026-11-26T12:00:00Z', now), { age: '3d ago', date: '2026-11-26', ageDays: 3 });
    assert.deepEqual(formatRelativeAge('2026-05-23T12:00:00Z', now), { age: '6mo ago', date: '2026-05-23', ageDays: 190 });
  });

  test('detectStrategy picks agy, then copilot, then pi, then opencode, then generic', () => {
    assert.equal(
      detectStrategy({
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
        COPILOT_AGENT_SESSION_ID: 'copilot-1'
      }).name,
      'agy'
    );
    assert.equal(detectStrategy({ COPILOT_AGENT_SESSION_ID: 'copilot-1' }).name, 'copilot');
    assert.equal(detectStrategy({ PI_CODING_AGENT: 'true' }).name, 'pi');
    assert.equal(detectStrategy({ OPENCODE_SESSION_ID: 'ses_x' }).name, 'opencode');
    assert.equal(detectStrategy({ AI_AGENT: 'opencode' }).name, 'opencode');
    assert.equal(detectStrategy({}).name, 'generic');
  });

  test('parseWorkspaceYaml decodes quoted and folded scalars; setWorkspaceYamlName rewrites name and user_named', () => {
    const yamlText = [
      'id: abc',
      'cwd: C:\\Users\\alice\\repo',
      'name: A long plain name that the writer',
      '  folded onto two lines',
      'summary: \'It\'\'s: quoted\'',
      'user_named: false',
      'branch: main',
      ''
    ].join('\n');
    const fields = parseWorkspaceYaml(yamlText);
    assert.equal(fields.get('cwd'), 'C:\\Users\\alice\\repo');
    assert.equal(fields.get('name'), 'A long plain name that the writer folded onto two lines');
    assert.equal(fields.get('summary'), "It's: quoted");
    assert.equal(parseWorkspaceYaml('name: "/copilot\\r\\n/exit"\n').get('name'), '/copilot\r\n/exit');

    assert.equal(
      setWorkspaceYamlName(yamlText, '(retro) Fix: "quotes"'),
      [
        'id: abc',
        'cwd: C:\\Users\\alice\\repo',
        'name: "(retro) Fix: \\"quotes\\""',
        'summary: \'It\'\'s: quoted\'',
        'user_named: true',
        'branch: main',
        ''
      ].join('\n')
    );
    assert.equal(setWorkspaceYamlName('id: abc\r\n', '(done) X'), 'id: abc\r\nname: "(done) X"\r\nuser_named: true\r\n');
  });

  await test('copilot strategy lists non-empty sessions from session-state and updates prefixes only on closed sessions', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const copilotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'w-agent-sessions-copilot-'));

    const writeSession = (
      id: string,
      yamlLines: readonly string[],
      options: { userMessage?: string; lockPid?: number }
    ): void => {
      const dir = path.join(copilotHome, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `${[`id: ${id}`, ...yamlLines].join('\n')}\n`, { encoding: 'utf8' });
      const events = [JSON.stringify({ type: 'session.start', data: {}, id: `${id}-e1`, parentId: null })];
      if (options.userMessage !== undefined) {
        events.push(JSON.stringify({ type: 'user.message', data: { content: options.userMessage }, id: `${id}-e2`, parentId: `${id}-e1` }));
      }
      fs.writeFileSync(path.join(dir, 'events.jsonl'), `${events.join('\n')}\n`, { encoding: 'utf8' });
      if (options.lockPid !== undefined) {
        fs.writeFileSync(path.join(dir, `inuse.${options.lockPid}.lock`), `${options.lockPid}\n`, { encoding: 'utf8' });
      }
    };

    try {
      writeSession('cur', ['cwd: C:\\Users\\alice\\repo', 'name: Current Work', 'updated_at: 2026-11-29T12:00:00.000Z'], { userMessage: '/w-retro', lockPid: 111 });
      writeSession('s1', ['cwd: C:\\Users\\alice\\repo', "name: 'Root: Older'", 'user_named: false', 'updated_at: 2026-11-25T10:00:00.000Z'], { userMessage: 'hi' });
      writeSession('s2', ['cwd: C:\\Users\\alice\\repo\\sub', 'updated_at: 2026-11-28T10:00:00.000Z'], { userMessage: '\n  Fix the   build\nmore detail' });
      writeSession('s3', ['cwd: D:\\other', 'name: Other Repo', 'updated_at: 2026-11-29T09:00:00.000Z'], { userMessage: 'hi' });
      writeSession('s4', ['cwd: C:\\Users\\alice\\repo', "name: '(done) Finished'", 'updated_at: 2026-11-29T11:00:00.000Z'], { userMessage: 'hi' });
      writeSession('s5', ['cwd: C:\\Users\\alice\\repo', 'name: Empty Session', 'updated_at: 2026-11-29T11:30:00.000Z'], {});
      writeSession('s6', ['cwd: C:\\Users\\alice\\repo', 'name: Open Elsewhere', 'updated_at: 2026-11-27T10:00:00.000Z'], { userMessage: 'hi', lockPid: 222 });
      writeSession('s7', ['cwd: C:\\Users\\alice\\repo', 'name: Stale Lock', 'updated_at: 2026-11-26T10:00:00.000Z'], { userMessage: 'hi', lockPid: 333 });

      const strategy = createCopilotStrategy({
        isProcessAlive: (pid: number) => pid === 111 || pid === 222,
        resolveRealPath: (p: string) => p
      });
      const env = { COPILOT_HOME: copilotHome, COPILOT_AGENT_SESSION_ID: 'cur' };
      const nowMs = Date.parse('2026-11-29T12:00:00Z');

      const sum = await runSummary(strategy, env, {
        workspace: 'C:/Users/alice/repo',
        includeChildren: false,
        excludePrefixes: ['(done)'],
        nowMs
      });
      assert.deepEqual(sum.capabilities, { canListSessions: true, canFilterWorkspace: true, canRename: true });
      assert.equal((sum.currentSession as SessionRecord | null)?.title, 'Current Work');
      assert.deepEqual(sum.counts, { all: 5, exact: 3, subtree: 4, none: 0 });
      const preview = sum.defaultPreview as FormattedSession[];
      assert.deepEqual(preview.map((s: FormattedSession) => s.id), ['s2', 's6', 's7', 's1']);
      assert.equal(preview[0].title, 'Fix the build');
      assert.equal(preview[0].workspace, 'C:/Users/alice/repo/sub');

      const s1YamlPath = path.join(copilotHome, 'session-state', 's1', 'workspace.yaml');
      const s1Before = fs.readFileSync(s1YamlPath, 'utf8');
      const dry = await runPrefix(strategy, env, {
        set: '(retro)',
        skipIf: ['(retro)', '(done)'],
        ids: ['s1'],
        dryRun: true
      });
      assert.equal(dry.updatedCount, 0);
      assert.equal(fs.readFileSync(s1YamlPath, 'utf8'), s1Before);

      const prefixed = await runPrefix(strategy, env, {
        set: '(retro)',
        skipIf: ['(retro)', '(done)'],
        ids: ['s1', 'cur', 's6', 's7', 's4'],
        dryRun: false
      });
      assert.equal(prefixed.updatedCount, 2);
      assert.equal(prefixed.blockedCount, 1);
      assert.equal(prefixed.needsHarnessRenameCount, 1);
      assert.equal(prefixed.skippedCount, 1);
      const actions = (prefixed.results as Array<{ id: string; action: string; reason?: string; nextAction?: string }>)
        .map((r: { id: string; action: string; reason?: string; nextAction?: string }) =>
          `${r.id}:${r.action}${r.reason ? `:${r.reason}` : ''}${r.nextAction ? `:${r.nextAction}` : ''}`);
      assert.deepEqual(actions, [
        's1:updated',
        'cur:needs-harness-rename:Session is open in this Copilot CLI process.:Call the rename_session tool with name "(retro) Current Work" (user_named is now false).',
        's6:blocked:Session is open in a running Copilot CLI process (PID 222).',
        's7:updated',
        's4:skipped'
      ]);
      const s1After = parseWorkspaceYaml(fs.readFileSync(s1YamlPath, 'utf8'));
      assert.equal(s1After.get('name'), '(retro) Root: Older');
      assert.equal(s1After.get('user_named'), 'true');
      assert.equal(s1After.get('cwd'), 'C:\\Users\\alice\\repo');

      const sumAfterRetro = await runSummary(strategy, env, {
        workspace: 'C:/Users/alice/repo',
        includeChildren: false,
        excludePrefixes: ['(done)'],
        nowMs
      });
      assert.deepEqual(sumAfterRetro.counts, { all: 5, exact: 3, subtree: 4, none: 0 });
      const previewAfterRetro = sumAfterRetro.defaultPreview as FormattedSession[];
      assert.deepEqual(previewAfterRetro.map((s: FormattedSession) => s.id), ['s2', 's6', 's7', 's1']);
      assert.equal(previewAfterRetro[3].title, '(retro) Root: Older');

      const markedDone = await runPrefix(strategy, env, {
        set: '(done)',
        replace: ['(retro)'],
        skipIf: ['(done)'],
        ids: ['s1'],
        dryRun: false
      });
      assert.equal(markedDone.updatedCount, 1);
      assert.equal(parseWorkspaceYaml(fs.readFileSync(s1YamlPath, 'utf8')).get('name'), '(done) Root: Older');

      const sumAfterDone = await runSummary(strategy, env, {
        workspace: 'C:/Users/alice/repo',
        includeChildren: false,
        excludePrefixes: ['(done)'],
        nowMs
      });
      assert.deepEqual(sumAfterDone.counts, { all: 4, exact: 2, subtree: 3, none: 0 });
      assert.deepEqual(
        (sumAfterDone.defaultPreview as FormattedSession[]).map((s: FormattedSession) => s.id),
        ['s2', 's6', 's7']
      );

      await assert.rejects(
        runPrefix(strategy, env, { set: '(done)', ids: ['../s1'], dryRun: false }),
        /Session ID not found: \.\.\/s1/
      );
    } finally {
      fs.rmSync(copilotHome, { recursive: true, force: true });
    }
  });

  await test('opencode strategy pages through the session API and renames titles', async () => {
    const at = (iso: string): number => Date.parse(iso);
    const fixture: Record<string, OpencodeSessionInfo> = {
      ses_cur: {
        id: 'ses_cur',
        title: 'Current Work',
        time: { created: at('2026-11-29T12:00:00Z'), updated: at('2026-11-29T12:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      },
      ses_s1: {
        id: 'ses_s1',
        title: 'Root Older',
        time: { created: at('2026-11-25T10:00:00Z'), updated: at('2026-11-25T10:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      },
      ses_s2: {
        id: 'ses_s2',
        title: 'Subfolder Newer',
        time: { created: at('2026-11-28T10:00:00Z'), updated: at('2026-11-28T10:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo\\sub' }
      },
      ses_s3: {
        id: 'ses_s3',
        title: 'Other Repo',
        time: { created: at('2026-11-29T09:00:00Z'), updated: at('2026-11-29T09:00:00Z') },
        location: { directory: 'D:\\other' }
      },
      ses_s4: {
        id: 'ses_s4',
        title: '(done) Finished',
        time: { created: at('2026-11-29T11:00:00Z'), updated: at('2026-11-29T11:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      },
      ses_retro: {
        id: 'ses_retro',
        title: '(retro) In Progress',
        time: { created: at('2026-11-28T12:00:00Z'), updated: at('2026-11-28T12:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      },
      ses_child: {
        id: 'ses_child',
        parentID: 'ses_s1',
        title: 'Child Task',
        time: { created: at('2026-11-29T11:30:00Z'), updated: at('2026-11-29T11:30:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      },
      ses_s5: {
        id: 'ses_s5',
        time: { created: at('2026-11-27T08:00:00Z'), updated: at('2026-11-27T08:00:00Z') },
        location: { directory: 'C:\\Users\\alice\\repo' }
      }
    };

    const page1 = {
      data: [fixture.ses_cur, fixture.ses_s1, fixture.ses_s2, fixture.ses_s3, fixture.ses_s4, fixture.ses_retro, fixture.ses_child],
      cursor: { next: 'page2' }
    };
    const page2 = { data: [fixture.ses_s5], cursor: { next: null } };
    const requests: string[] = [];
    const patches: Array<{ id: string; title: string }> = [];

    const callApi = (args: readonly string[]): OpencodeApiResult => {
      requests.push(args.join(' '));
      const verb = args[1] ?? '';
      const path = args[2] ?? '';

      if (verb === 'get' && path.startsWith('/api/session?')) {
        const page = path.includes('cursor=page2') ? page2 : page1;
        return { exitCode: 0, stdout: JSON.stringify(page), stderr: '' };
      }
      if (verb === 'get' && path.startsWith('/api/session/')) {
        const hit = fixture[path.slice('/api/session/'.length)];
        return hit
          ? { exitCode: 0, stdout: JSON.stringify({ data: hit }), stderr: '' }
          : { exitCode: 1, stdout: '{"_tag":"SessionNotFoundError"}', stderr: 'HTTP 404 Not Found' };
      }
      if (verb === 'patch' && args[3] === '-d') {
        const body = JSON.parse(args[4] ?? '{}') as { title?: string };
        patches.push({ id: path.slice('/api/session/'.length), title: body.title ?? '' });
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected OpenCode API call: ${args.join(' ')}`);
    };

    const strategy = createOpencodeStrategy({ callApi, resolveRealPath: (p: string) => p });
    const env = { OPENCODE_SESSION_ID: 'ses_cur', AI_AGENT: 'opencode' };
    const nowMs = at('2026-11-29T12:00:00Z');

    assert.deepEqual(strategy.getCapabilities(env), {
      canListSessions: true,
      canFilterWorkspace: true,
      canRename: true
    });
    assert.equal(strategy.detect(env), true);
    assert.equal(strategy.detect({}), false);

    const sum = await runSummary(strategy, env, {
      workspace: 'C:/Users/alice/repo',
      includeChildren: false,
      excludePrefixes: ['(done)'],
      nowMs
    });
    assert.equal((sum.currentSession as SessionRecord | null)?.title, 'Current Work');
    assert.deepEqual(sum.counts, { all: 5, exact: 3, subtree: 4, none: 0 });
    const preview = sum.defaultPreview as FormattedSession[];
    assert.deepEqual(preview.map((s: FormattedSession) => s.id), ['ses_retro', 'ses_s2', 'ses_s5', 'ses_s1']);
    assert.equal(preview[1].workspace, 'C:/Users/alice/repo/sub');
    assert.equal(preview[2].title, 'New session - 2026-11-27T08:00:00.000Z');
    assert.equal(strategy.getRenameBlocker(env, sum.currentSession as SessionRecord), null);
    assert.ok(requests.some((r: string) => r.includes('archived=false')));
    assert.ok(requests.some((r: string) => r.includes('cursor=page2')));

    const listed = await runList(strategy, env, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'subtree',
      limit: 'all',
      includeChildren: true,
      excludePrefixes: ['(done)'],
      nowMs
    });
    assert.deepEqual(
      (listed.sessions as FormattedSession[]).map((s: FormattedSession) => s.id),
      ['ses_child', 'ses_retro', 'ses_s2', 'ses_s5', 'ses_s1']
    );

    const prefixed = await runPrefix(strategy, env, {
      set: '(retro)',
      skipIf: ['(retro)', '(done)'],
      ids: ['ses_s1', 'ses_s4', 'ses_cur'],
      dryRun: false
    });
    assert.equal(prefixed.updatedCount, 2);
    assert.equal(prefixed.skippedCount, 1);
    assert.equal(prefixed.blockedCount, 0);
    assert.deepEqual(patches, [
      { id: 'ses_s1', title: '(retro) Root Older' },
      { id: 'ses_cur', title: '(retro) Current Work' }
    ]);

    await assert.rejects(
      runPrefix(strategy, env, { set: '(done)', ids: ['ses_missing'], dryRun: false }),
      /Session ID not found: ses_missing/
    );

    const requestsBeforeInvalidId = requests.length;
    await assert.rejects(
      runPrefix(strategy, env, { set: '(done)', ids: ['../ses_s1'], dryRun: false }),
      /Session ID not found: \.\.\/ses_s1/
    );
    assert.equal(requests.length, requestsBeforeInvalidId);

    const failing = createOpencodeStrategy({
      callApi: () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 500 Internal Server Error' }),
      resolveRealPath: (p: string) => p
    });
    await assert.rejects(
      runPrefix(failing, env, { set: '(retro)', ids: ['ses_s1'], dryRun: false }),
      /HTTP 500 Internal Server Error/
    );
  });

  await test('summary, list, and per-ID prefix work without calling ListConversations during prefix', async () => {
    const renamed: Array<{ id: string; title: string }> = [];
    let listCalls = 0;
    let getCalls = 0;
    const mockConversations: Record<string, { id: string; annotations: { title: string }; metadata: { rootConversationId: string }; state: { updateTime: string } }> = {
      cur: { id: 'cur', annotations: { title: 'Current' }, metadata: { rootConversationId: 'cur' }, state: { updateTime: '2026-11-29T12:00:00Z' } },
      s1: { id: 's1', annotations: { title: 'Root Older' }, metadata: { rootConversationId: 's1' }, state: { updateTime: '2026-11-25T10:00:00Z' } },
      s2: { id: 's2', annotations: { title: 'Subfolder Newer' }, metadata: { rootConversationId: 's2' }, state: { updateTime: '2026-11-28T10:00:00Z' } },
      s3: { id: 's3', annotations: { title: 'Other Repo' }, metadata: { rootConversationId: 's3' }, state: { updateTime: '2026-11-29T09:00:00Z' } },
      s4: { id: 's4', annotations: { title: '(done) Finished' }, metadata: { rootConversationId: 's4' }, state: { updateTime: '2026-11-29T11:00:00Z' } },
      s5: { id: 's5', annotations: { title: 'No Workspace' }, metadata: { rootConversationId: 's5' }, state: { updateTime: '2026-11-29T08:00:00Z' } },
      s6: { id: 's6', annotations: { title: '(retro) In Progress' }, metadata: { rootConversationId: 's6' }, state: { updateTime: '2026-11-28T12:00:00Z' } },
      child1: { id: 'child1', annotations: { title: 'Child Task' }, metadata: { rootConversationId: 's1' }, state: { updateTime: '2026-11-29T11:30:00Z' } }
    };
    const mockStrategy = createAgyStrategy({
      fileExists: () => true,
      readWorkspaces: () => new Map([
        ['cur', ['C:/Users/alice/repo']],
        ['s1', ['C:/Users/alice/repo']],
        ['s2', ['C:/Users/alice/repo/sub']],
        ['s3', ['D:/other']],
        ['s4', ['C:/Users/alice/repo']],
        ['s6', ['C:/Users/alice/repo']],
        ['child1', ['C:/Users/alice/repo']]
      ]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string, body: Record<string, unknown>): Promise<T> => {
        if (method === 'GetConversation') {
          getCalls++;
          const id = String(body.conversationId || '');
          const hit = mockConversations[id];
          if (!hit) throw new Error(`Missing mock conversation ${id}`);
          return hit as T;
        }
        if (method === 'ListConversations') {
          listCalls++;
          return { conversations: Object.values(mockConversations) } as T;
        }
        if (method === 'UpdateConversation') {
          const ann = body.annotations as { title: string };
          renamed.push({ id: String(body.conversationId), title: ann.title });
          return { id: String(body.conversationId), annotations: ann } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      }
    });

    const env = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'cur'
    };

    const sum = await runSummary(mockStrategy, env, {
      workspace: 'C:/Users/alice/repo',
      includeChildren: false,
      excludePrefixes: ['(done)'],
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });
    assert.equal(getCalls, 0);
    assert.equal((sum.currentSession as SessionRecord | null)?.id, 'cur');
    assert.deepEqual(sum.counts, { all: 5, exact: 2, subtree: 3, none: 1 });
    assert.deepEqual(sum.subtreeAgeSpan, { newest: '1d ago', oldest: '4d ago' });
    assert.deepEqual(sum.otherWorkspaces, [
      { workspace: '(none)', count: 1, subtreeCount: 1 },
      { workspace: 'D:/other', count: 1, subtreeCount: 1 }
    ]);

    const listed = await runList(mockStrategy, env, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'subtree',
      limit: 5,
      includeChildren: false,
      excludePrefixes: ['(done)'],
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });
    const sessions = listed.sessions as FormattedSession[];
    assert.deepEqual(sessions.map((s: FormattedSession) => s.id), ['s6', 's2', 's1']);
    assert.equal(sessions[0].age, '1d ago');

    const listedNone = await runList(mockStrategy, env, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'none',
      limit: 5,
      includeChildren: false,
      excludePrefixes: ['(done)'],
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });
    const noneSessions = listedNone.sessions as FormattedSession[];
    assert.deepEqual(noneSessions.map((s: FormattedSession) => s.id), ['s5']);

    const listCallsBeforePrefix = listCalls;
    const dry = await runPrefix(mockStrategy, env, {
      set: '(retro)',
      skipIf: ['(retro)', '(done)'],
      ids: ['s1'],
      dryRun: true
    });
    assert.equal(dry.updatedCount, 0);
    assert.equal(renamed.length, 0);
    assert.equal(listCalls, listCallsBeforePrefix);

    const prefixed = await runPrefix(mockStrategy, env, {
      set: '(retro)',
      skipIf: ['(retro)', '(done)'],
      ids: ['s1', 's4'],
      dryRun: false
    });
    assert.equal(prefixed.updatedCount, 1);
    assert.equal(prefixed.skippedCount, 1);
    assert.equal(listCalls, listCallsBeforePrefix);
    assert.deepEqual(renamed, [{ id: 's1', title: '(retro) Root Older' }]);
  });

  test('runSummary computes subtreeCount on otherWorkspaces for nested folders', async () => {
    const nestedStrategy = createAgyStrategy({
      fileExists: () => true,
      readWorkspaces: () => new Map([
        ['cur', ['C:/Users/alice/repo']],
        ['a', ['D:/other']],
        ['b', ['D:/other/child']]
      ]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string): Promise<T> => {
        if (method === 'ListConversations') {
          return {
            conversations: [
              { id: 'cur', annotations: { title: 'Current' }, metadata: { rootConversationId: 'cur' }, state: { updateTime: '2026-11-29T12:00:00Z' } },
              { id: 'a', annotations: { title: 'Parent' }, metadata: { rootConversationId: 'a' }, state: { updateTime: '2026-11-29T10:00:00Z' } },
              { id: 'b', annotations: { title: 'Child' }, metadata: { rootConversationId: 'b' }, state: { updateTime: '2026-11-29T11:00:00Z' } }
            ]
          } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      }
    });
    const sum = await runSummary(nestedStrategy, {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'cur'
    }, {
      workspace: 'C:/Users/alice/repo',
      includeChildren: false,
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });
    assert.deepEqual(sum.otherWorkspaces, [
      { workspace: 'D:/other', count: 1, subtreeCount: 2 },
      { workspace: 'D:/other/child', count: 1, subtreeCount: 1 }
    ]);
  });

  test('agy maps RUN_STATE_RUNNING and RUN_STATE_CANCELLING to isActive and formatListAsText appends [active]', async () => {
    const activeStrategy = createAgyStrategy({
      fileExists: () => true,
      readWorkspaces: () => new Map([
        ['cur', ['C:/Users/alice/repo']],
        ['running', ['C:/Users/alice/repo']],
        ['cancelling', ['C:/Users/alice/repo']],
        ['idle', ['C:/Users/alice/repo']]
      ]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string): Promise<T> => {
        if (method === 'ListConversations') {
          return {
            conversations: [
              { id: 'cur', annotations: { title: 'Current' }, metadata: { rootConversationId: 'cur' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-11-29T12:00:00Z' } },
              { id: 'running', annotations: { title: 'Running Session' }, metadata: { rootConversationId: 'running' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-11-29T11:30:00Z' } },
              { id: 'cancelling', annotations: { title: 'Cancelling Session' }, metadata: { rootConversationId: 'cancelling' }, state: { runState: 'RUN_STATE_CANCELLING', updateTime: '2026-11-29T11:00:00Z' } },
              { id: 'idle', annotations: { title: 'Idle Session' }, metadata: { rootConversationId: 'idle' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-29T10:00:00Z' } }
            ]
          } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      }
    });

    const listed = await runList(activeStrategy, {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'cur'
    }, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'exact',
      limit: 10,
      includeChildren: false,
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });
    const sessions = listed.sessions as FormattedSession[];
    assert.equal(sessions.find((s: FormattedSession) => s.id === 'running')?.isActive, true);
    assert.equal(sessions.find((s: FormattedSession) => s.id === 'cancelling')?.isActive, true);
    assert.equal(sessions.find((s: FormattedSession) => s.id === 'idle')?.isActive, undefined);

    const text = formatListAsText(listed);
    assert.ok(text.includes('Running Session [active]'));
    assert.ok(text.includes('Cancelling Session [active]'));
    assert.ok(!text.includes('Idle Session [active]'));
  });

  test('agy strategy collapses whitespace and caps fallback state.summary titles without truncating explicit titles', async () => {
    const longExplicit = `  Explicit title ${'A'.repeat(110)}  `;
    const multilineLongSummary = `  Line one\n  line two\t${'B'.repeat(110)}  `;
    const fallbackStrategy = createAgyStrategy({
      fileExists: () => true,
      readWorkspaces: () => new Map([
        ['cur', ['C:/Users/alice/repo']],
        ['s-summary', ['C:/Users/alice/repo']],
        ['s-explicit', ['C:/Users/alice/repo']],
        ['s-empty', ['C:/Users/alice/repo']]
      ]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string): Promise<T> => {
        if (method === 'ListConversations') {
          return {
            conversations: [
              { id: 'cur', annotations: { title: 'Current' }, metadata: { rootConversationId: 'cur' }, state: { updateTime: '2026-11-29T12:00:00Z' } },
              { id: 's-summary', annotations: { title: '   ' }, metadata: { rootConversationId: 's-summary' }, state: { summary: multilineLongSummary, updateTime: '2026-11-29T11:00:00Z' } },
              { id: 's-explicit', annotations: { title: longExplicit }, metadata: { rootConversationId: 's-explicit' }, state: { summary: 'ignored', updateTime: '2026-11-29T10:00:00Z' } },
              { id: 's-empty', annotations: { title: '' }, metadata: { rootConversationId: 's-empty' }, state: { summary: ' \n\t ', updateTime: '2026-11-29T09:00:00Z' } }
            ]
          } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      }
    });

    const listed = await runList(fallbackStrategy, {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'cur'
    }, {
      workspace: 'C:/Users/alice/repo',
      workspaceMode: 'subtree',
      limit: 'all',
      includeChildren: false,
      nowMs: Date.parse('2026-11-29T12:00:00Z')
    });

    const sessions = listed.sessions as FormattedSession[];
    assert.deepEqual(sessions.map((s: FormattedSession) => s.id), ['s-summary', 's-explicit', 's-empty']);
    assert.equal(sessions[0].title.includes('\n'), false);
    assert.equal(sessions[0].title.includes('\t'), false);
    assert.ok(sessions[0].title.length <= 100);
    assert.ok(sessions[0].title.endsWith('\u2026'));
    assert.ok(sessions[0].title.startsWith('Line one line two '));
    assert.equal(sessions[1].title, longExplicit.trim());
    assert.equal(sessions[2].title, 's-empty');
  });

  test('digestTranscriptContent strips metadata and timestamps, keeps errors, and bounds output', () => {
    const sample = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nFix build failure\n</USER_REQUEST>\n<ADDITIONAL_METADATA>noise</ADDITIONAL_METADATA>'
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 1000,
        cache_read_tokens: 200,
        output_tokens: 50,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }]
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        content: 'Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\nCommand exited with code 1.\n\nCommand output:\nFAIL src/a.test.ts'
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        content: 'Created At: 2026-12-01T10:00:02Z\nCommand exited with code 0.\n\nCommand output:\nAll good noisy output'
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        content: 'Created At: 2026-12-01T10:00:03Z\nThe tool\'s output was truncated due to being too long. Saved to /tmp/out.txt.'
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        input_tokens: 500,
        cache_read_tokens: 800,
        output_tokens: 100,
        content: 'Fixed the failing test and verified green.'
      })
    ].join('\n');

    const full = digestTranscriptContent(sample, 10_000);
    assert.deepEqual(full.stats, {
      lines: 6,
      userTurns: 1,
      toolCalls: 1,
      errorOutputs: 1,
      inputTokens: 1500,
      cacheReadTokens: 1000,
      outputTokens: 150
    });
    assert.equal(full.omittedEvents, 0);
    assert.deepEqual(
      full.events.map((e: DigestEvent) => e.kind),
      ['user', 'tools', 'error', 'truncated', 'assistant']
    );
    assert.equal(full.events[0].text, 'Fix build failure');
    assert.equal(full.events[1].text, 'run_command(CommandLine=npm test)');
    assert.ok(!full.events[2].text.includes('Created At:'));
    assert.ok(full.events[2].text.includes('FAIL src/a.test.ts'));

    const tight = digestTranscriptContent(sample, 240);
    assert.ok(tight.omittedEvents > 0);
    assert.equal(tight.events[0].kind, 'user');
    assert.equal(tight.events[tight.events.length - 1].kind, 'assistant');
    assert.ok(tight.events.some((e: DigestEvent) => e.kind === 'error'));
  });

  test('digestTranscriptContent ignores read_file outputs matching error keywords', () => {
    const sample = JSON.stringify({
      step_index: 0,
      type: 'GENERIC',
      content: 'Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\nShowing lines 1-20 of 50\n1: Command exited with code 1.\n2: [FAIL] example'
    });
    const parsed = digestTranscriptContent(sample, 10_000);
    assert.equal(parsed.stats.errorOutputs, 0);
    assert.equal(parsed.events.filter((e: DigestEvent) => e.kind === 'error').length, 0);
  });

  test('digestTranscriptContent captures GENERIC status ERROR and failed SYSTEM_MESSAGE task outputs', () => {
    const sample = [
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        status: 'ERROR',
        error: 'target content not found',
        content: 'Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z'
      }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: [
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
          '<SYSTEM_MESSAGE>',
          '[Message] timestamp=2026-12-01T10:00:02Z sender=sess/task-1 priority=HIGH content=Task id "sess/task-1" finished with result:',
          'Duration: 5s',
          'Command exited with code 1.',
          'npm notice run verify',
          'src/cli.ts:10:1 error complexity exceeded',
          '</SYSTEM_MESSAGE>'
        ].join('\n')
      }),
      JSON.stringify({
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\nTask id "sess/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>'
      })
    ].join('\n');
    const parsed = digestTranscriptContent(sample, 10_000);
    assert.equal(parsed.stats.errorOutputs, 2);
    const errors = parsed.events.filter((e: DigestEvent) => e.kind === 'error');
    assert.equal(errors.length, 2);
    assert.equal(errors[0].text, 'target content not found');
    assert.ok(errors[1].text.includes('Task sess/task-1'));
    assert.ok(errors[1].text.includes('src/cli.ts:10:1 error complexity exceeded'));
  });

  test('runDigest reads transcript files, reports missing ones, and rejects path traversal IDs', async () => {
    const fs = await import('node:fs');
    const brainDir = mkdtempSync(join(tmpdir(), 'w-agent-sessions-digest-'));
    try {
      const logDir = join(brainDir, 'sess-1', '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>hello</USER_REQUEST>' })}\n`,
        'utf8'
      );

      const result = await runDigest(genericStrategy, {}, {
        ids: ['sess-1', 'sess-missing'],
        maxChars: 2000,
        brainDir
      });
      const sessions = result.sessions as SessionDigest[];
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].found, true);
      assert.equal(sessions[0].events[0]?.text, 'hello');
      assert.equal(sessions[1].found, false);
      assert.deepEqual(sessions[1].events, []);

      await assert.rejects(
        runDigest(genericStrategy, {}, { ids: ['../escape'], maxChars: 2000, brainDir }),
        /Invalid session ID for digest/
      );
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  test('agy listSessions skips non-current sessions without transcript.jsonl', async () => {
    const strategy = createAgyStrategy({
      fileExists: (p: string) => p.endsWith('conversation_summaries.db') || p.includes('with-log'),
      readWorkspaces: () => new Map([
        ['cur', ['C:/Users/alice/repo']],
        ['with-log', ['C:/Users/alice/repo']],
        ['empty-no-log', ['C:/Users/alice/repo']]
      ]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string): Promise<T> => {
        if (method === 'ListConversations') {
          return {
            conversations: [
              { id: 'cur', annotations: { title: 'Current' }, metadata: { rootConversationId: 'cur' }, state: { updateTime: '2026-11-29T12:00:00Z' } },
              { id: 'with-log', annotations: { title: 'Has Transcript' }, metadata: { rootConversationId: 'with-log' }, state: { updateTime: '2026-11-29T11:00:00Z' } },
              { id: 'empty-no-log', annotations: { title: 'empty-no-log' }, metadata: { rootConversationId: 'empty-no-log' }, state: { updateTime: '2026-11-29T10:00:00Z' } }
            ]
          } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      }
    });

    const sessions = await strategy.listSessions({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'cur'
    });
    assert.deepEqual(sessions.map((s: SessionRecord) => s.id), ['cur', 'with-log']);
  });

  test('computeEffectiveDigestMaxChars scales multi-ID batches unless --max-chars is explicit', () => {
    assert.equal(computeEffectiveDigestMaxChars(1, 12_000, false), 12_000);
    assert.equal(computeEffectiveDigestMaxChars(4, 12_000, false), 6_000);
    assert.equal(computeEffectiveDigestMaxChars(20, 12_000, false), 1_500);
    assert.equal(computeEffectiveDigestMaxChars(8, 10_000, true), 10_000);
  });

  test('formatListAsText and formatDigestAsText emit compact single-line records', () => {
    const listText = formatListAsText({
      returnedCount: 1,
      totalMatching: 3,
      workspace: 'C:/repo',
      workspaceMode: 'subtree',
      sessions: [
        {
          id: 'abc-123',
          title: 'Fix Bug',
          updatedAt: '2026-12-01T10:00:00Z',
          date: '2026-12-01',
          age: '2h ago',
          ageDays: 0.1,
          workspace: null,
          workspaces: [],
          transcriptPath: null,
          transcriptBytes: null
        }
      ]
    });
    assert.equal(
      listText,
      'Sessions (1/3, C:/repo, mode=subtree):\nabc-123 | 2026-12-01 (2h ago) | (none) | Fix Bug\n'
    );

    const digestText = formatDigestAsText({
      sessions: [
        {
          id: 'abc-123',
          title: 'Fix Bug',
          updatedAt: '2026-12-01T10:00:00Z',
          transcriptPath: 'C:/tmp/t.jsonl',
          found: true,
          stats: { lines: 4, userTurns: 1, toolCalls: 1, errorOutputs: 0, inputTokens: 10, cacheReadTokens: 0, outputTokens: 5 },
          omittedEvents: 1,
          events: [{ step: 0, kind: 'user', text: 'Check logs' }]
        },
        {
          id: 'missing-1',
          title: 'Missing',
          updatedAt: null,
          transcriptPath: 'C:/tmp/m.jsonl',
          found: false,
          stats: { lines: 0, userTurns: 0, toolCalls: 0, errorOutputs: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 },
          omittedEvents: 0,
          events: []
        }
      ]
    });
    assert.equal(
      digestText,
      '=== Fix Bug (abc-123, 2026-12-01) ===\nstats: lines=4 user=1 tools=1 err=0 omitted=1\n[0 user] Check logs\n\n=== Missing (missing-1, unknown) ===\nfound: false\n'
    );
  });

  await test('runRename covers agy, copilot, pi, opencode, and generic strategies', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');

    const agyCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const agy = createAgyStrategy({
      readWorkspaces: () => new Map([['conv-1', ['C:/repo']]]),
      callService: async <T>(_env: Record<string, string | undefined>, method: string, body: Record<string, unknown>): Promise<T> => {
        agyCalls.push({ method, body });
        if (method === 'GetConversation') {
          return { id: 'conv-1', annotations: { title: 'Old Title' }, state: { updateTime: '2026-12-01T00:00:00Z' } } as T;
        }
        return {} as T;
      }
    });
    const agyEnv = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-1'
    };

    assert.deepEqual(await runRename(agy, agyEnv, { title: 'Old Title', dryRun: false }), {
      strategy: 'agy',
      id: 'conv-1',
      action: 'skipped',
      title: 'Old Title'
    });
    assert.deepEqual(await runRename(agy, agyEnv, { title: 'New  Title', dryRun: true }), {
      strategy: 'agy',
      id: 'conv-1',
      action: 'would-update',
      title: 'New Title'
    });
    assert.equal(agyCalls.filter((c) => c.method === 'UpdateConversation').length, 0);
    assert.deepEqual(await runRename(agy, agyEnv, { title: 'New  Title', dryRun: false }), {
      strategy: 'agy',
      id: 'conv-1',
      action: 'updated',
      title: 'New Title'
    });
    assert.equal(agyCalls.filter((c) => c.method === 'UpdateConversation').length, 1);

    const copilotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'w-agent-rename-copilot-'));
    try {
      const curDir = path.join(copilotHome, 'session-state', 'cur-1');
      const closedDir = path.join(copilotHome, 'session-state', 'closed-1');
      const lockedDir = path.join(copilotHome, 'session-state', 'locked-1');
      fs.mkdirSync(curDir, { recursive: true });
      fs.mkdirSync(closedDir, { recursive: true });
      fs.mkdirSync(lockedDir, { recursive: true });
      const curYaml = path.join(curDir, 'workspace.yaml');
      const closedYaml = path.join(closedDir, 'workspace.yaml');
      fs.writeFileSync(curYaml, 'id: cur-1\nname: Old\nuser_named: true\n', 'utf8');
      fs.writeFileSync(closedYaml, 'id: closed-1\nname: Old Closed\nuser_named: false\n', 'utf8');
      fs.writeFileSync(path.join(lockedDir, 'workspace.yaml'), 'id: locked-1\nname: Old Locked\n', 'utf8');
      fs.writeFileSync(path.join(lockedDir, 'inuse.777.lock'), '777\n', 'utf8');

      const copilot = createCopilotStrategy({
        isProcessAlive: (pid: number) => pid === 777,
        resolveRealPath: (p: string) => p
      });
      const copEnv = { COPILOT_HOME: copilotHome, COPILOT_AGENT_SESSION_ID: 'cur-1' };

      const curDry = await runRename(copilot, copEnv, { title: 'Fresh Name', dryRun: true });
      assert.equal(curDry.action, 'needs-harness-rename');
      assert.equal(curDry.nextAction, undefined);
      assert.match(fs.readFileSync(curYaml, 'utf8'), /user_named: true/);

      const curLive = await runRename(copilot, copEnv, { title: 'Fresh Name', dryRun: false });
      assert.equal(curLive.action, 'needs-harness-rename');
      assert.match(curLive.nextAction ?? '', /user_named is now false/);
      assert.match(fs.readFileSync(curYaml, 'utf8'), /user_named: false/);

      const closedLive = await runRename(copilot, copEnv, { id: 'closed-1', title: 'Closed Renamed', dryRun: false });
      assert.equal(closedLive.action, 'updated');
      assert.equal(parseWorkspaceYaml(fs.readFileSync(closedYaml, 'utf8')).get('name'), 'Closed Renamed');

      const blocked = await runRename(copilot, copEnv, { id: 'locked-1', title: 'Locked Renamed', dryRun: false });
      assert.equal(blocked.action, 'blocked');
      assert.match(blocked.reason ?? '', /PID 777/);
    } finally {
      fs.rmSync(copilotHome, { recursive: true, force: true });
    }

    const piRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w-agent-rename-pi-'));
    try {
      const installRoot = path.join(piRoot, 'install');
      const wsDir = path.join(piRoot, 'sessions', '--C--repo--');
      fs.mkdirSync(installRoot, { recursive: true });
      fs.mkdirSync(wsDir, { recursive: true });
      const piFile = path.join(wsDir, '2026-12-06_pi-1.jsonl');
      fs.writeFileSync(
        piFile,
        [
          JSON.stringify({ type: 'session', id: 'pi-1', timestamp: '2026-12-06T00:00:00Z' }),
          JSON.stringify({ type: 'message', parentId: 'r1', message: { role: 'user', content: 'Initial' } })
        ].join('\n') + '\n',
        'utf8'
      );

      const piNoId = await runRename(piStrategy, { PI_CODING_AGENT: 'true', PI_MANAGED_INSTALL_ROOT: installRoot }, { title: 'Pi Name', dryRun: false });
      assert.equal(piNoId.action, 'needs-harness-rename');
      assert.equal(piNoId.id, null);

      const piUpdated = await runRename(
        piStrategy,
        { PI_CODING_AGENT: 'true', PI_MANAGED_INSTALL_ROOT: installRoot, PI_SESSION_ID: 'pi-1' },
        { title: 'Pi Name', dryRun: false }
      );
      assert.equal(piUpdated.action, 'updated');
      assert.match(fs.readFileSync(piFile, 'utf8'), /Session renamed: Pi Name/);
    } finally {
      fs.rmSync(piRoot, { recursive: true, force: true });
    }

    const ocPatches: Array<{ path: string; title: string }> = [];
    const oc = createOpencodeStrategy({
      callApi: (args: readonly string[]): OpencodeApiResult => {
        if (args[1] === 'get' && args[2] === '/api/session/ses_1') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: { id: 'ses_1', title: 'Old OC', time: { created: 1, updated: 2 } }
            }),
            stderr: ''
          };
        }
        if (args[1] === 'patch') {
          const body = JSON.parse(args[4] ?? '{}') as { title?: string };
          ocPatches.push({ path: args[2] ?? '', title: body.title ?? '' });
          return { exitCode: 0, stdout: '{}', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'HTTP 404 Not Found' };
      }
    });
    const ocNoId = await runRename(oc, { OPENCODE: '1' }, { title: 'OC Name', dryRun: false });
    assert.equal(ocNoId.action, 'needs-harness-rename');
    assert.match(ocNoId.nextAction ?? '', /session\.rename/);

    const ocUpdated = await runRename(oc, { OPENCODE_SESSION_ID: 'ses_1' }, { title: 'OC Name', dryRun: false });
    assert.equal(ocUpdated.action, 'updated');
    assert.deepEqual(ocPatches, [{ path: '/api/session/ses_1', title: 'OC Name' }]);

    const genRes = await runRename(genericStrategy, {}, { title: 'Generic Name', dryRun: false });
    assert.equal(genRes.action, 'unsupported');
    assert.equal(genRes.strategy, 'generic');
  });
}

// ── 6. Main Entry Point ───────────────────────────────────────────────
async function main(): Promise<void> {
  const cli = parseCliArguments(process.argv.slice(2));

  if (cli.command === 'test') {
    await runSelfTests();
    return;
  }

  const env = process.env as Record<string, string | undefined>;
  const strategy = detectStrategy(env);

  let payload: Record<string, unknown>;
  if (cli.command === 'detect') {
    payload = await runDetect(strategy, env, cli.workspace);
  } else if (cli.command === 'summary') {
    payload = await runSummary(strategy, env, {
      workspace: cli.workspace,
      includeChildren: cli.includeChildren,
      excludePrefixes: cli.excludePrefixes
    });
  } else if (cli.command === 'list') {
    payload = await runList(strategy, env, {
      workspace: cli.workspace,
      workspaceMode: cli.workspaceMode,
      limit: cli.limit,
      includeChildren: cli.includeChildren,
      includeCurrent: cli.includeCurrent,
      excludePrefixes: cli.excludePrefixes
    });
  } else if (cli.command === 'search') {
    payload = await runSearch(strategy, env, {
      query: cli.query,
      workspace: cli.workspace,
      workspaceMode: cli.workspaceMode,
      limit: cli.limit,
      includeChildren: cli.includeChildren,
      excludePrefixes: cli.excludePrefixes
    });
  } else if (cli.command === 'digest') {
    const effectiveMaxChars = computeEffectiveDigestMaxChars(cli.ids.length, cli.maxChars, cli.maxCharsExplicit);
    payload = await runDigest(strategy, env, {
      ids: cli.ids,
      maxChars: effectiveMaxChars
    });
  } else if (cli.command === 'rename') {
    const result = await runRename(strategy, env, {
      title: cli.title,
      id: cli.id,
      dryRun: cli.dryRun
    });
    payload = { ...result };
  } else {
    payload = await runPrefix(strategy, env, {
      set: cli.setPrefix,
      replace: cli.replacePrefixes,
      skipIf: cli.skipIfPrefixes,
      ids: cli.ids,
      dryRun: cli.dryRun
    });
  }

  if (cli.format === 'text') {
    const text = cli.command === 'list' ? formatListAsText(payload) : formatDigestAsText(payload);
    process.stdout.write(text);
    return;
  }

  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function isMainModule(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return pathToFileURL(realpathSync(resolve(argv1))).href === import.meta.url;
  } catch {
    return pathToFileURL(resolve(argv1)).href === import.meta.url;
  }
}

if (isMainModule()) {
  const [nodeMajor] = process.versions.node.split('.').map(Number);
  if (nodeMajor < REQUIRED_NODE_MAJOR) {
    process.stderr.write(
      `Error: Node.js v${REQUIRED_NODE_MAJOR} or higher is required (type stripping enabled by default).\n` +
      `Current runtime version is ${process.version}.\n`
    );
    process.exit(ExitCode.Failure);
  } else {
    main().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal Error: ${msg}\n`);
      process.exit(ExitCode.Failure);
    });
  }
}
