/**
 * Official-sidechat agentic compaction runner (`agentic-handoff`,
 * `agentic-pre-handoff`, and `custom` with `customGenerator: 'agentic'`).
 *
 * Forks the parent session in memory via DSH's official sidechat primitives
 * (`buildForkSeed` + `ArraySessionData` + `ctx.agents.createFromData`) so:
 *   1. Nothing is persisted to disk as a real session.
 *   2. The parent's preset composition, tool schemas, system prompt, model, and
 *      reasoning effort stay 100% identical — preserving KV cache without
 *      calling `tools.restrict()`.
 *   3. A monotonic `tools.guard()` locks the sidechat to read-only inspection
 *      plus writing ONLY to the designated versioned handoff file
 *      `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`.
 *   4. Two-stage nudges fire at step 10 and step 12 (and on premature
 *      `agent/turn-stopping`), force-stopping past step 12 so the caller can
 *      verify the written file or fall back cleanly to one-shot summarization.
 */

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentFromDataOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId, TokenUsage } from '@deepseek-ai/dsh-llm'
import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildForkSeed,
  buildSessionHeader,
  checkSessionLog,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { prepareVersionedHandoffFile, readVerifiedHandoffFile } from './handoff.ts'
import { markCompactionSidechat, unmarkCompactionSidechat } from './live.ts'
import { agenticNudgeFinal, agenticNudgeFirst } from './prompts.ts'
import { optionalService } from './shared/services.ts'

/** Step number at which the first wrap-up nudge is injected. */
export const AGENTIC_FIRST_NUDGE_STEP = 10
/** Maximum steps allowed before the sidechat is force-cancelled. */
export const AGENTIC_MAX_STEPS = 12

/** Target provider/model for the sidechat agent. */
export interface AgenticSummaryTarget {
  readonly provider: string
  readonly model: string
}

/** Inputs for {@link runAgenticHandoff}. */
export interface RunAgenticHandoffOptions {
  readonly ctx: Context
  readonly parentAgent: Agent
  /** Inclusive source event seq in `parentAgent.session` to fork through. */
  readonly boundarySeq: SessionSeq
  readonly target: AgenticSummaryTarget
  readonly effort?: ReasoningEffortId
  readonly maxTokens?: number
  /** Builds the prompt sent to the sidechat given the allocated `handoff_v{n}.md` path. */
  readonly instruction: (targetPath: string) => string
  /** Optional `$DSH_HOME` override (used by tests). */
  readonly dshHome?: string
  /** Optional cancellation signal forwarded from the parent compaction request. */
  readonly signal?: AbortSignal
}

/** Verified output returned when the sidechat wrote a non-empty handoff file. */
export interface AgenticHandoffResult {
  readonly body: string
  readonly bytes: number
  readonly path: string
  readonly version: number
  readonly usage?: TokenUsage
}

/** Structural `agents` face required to spawn an in-memory sidechat. */
interface SidechatAgentsService {
  createFromData(data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle>
}

/** Structural `agentPresets` face used to inherit the parent's exact preset revision. */
interface SidechatAgentPresetsService {
  composeFrom?(childCtx: Context, parentCtx: Context): string | undefined
}

/** Minimal structural view of a tool execution checked by `tools.guard()`. */
export interface CompactionToolExecution {
  readonly name: string
  readonly arguments: unknown
  readonly host?: unknown
}

/** Monotonic guard callback compatible with `@deepseek-ai/dsh-tools` `ToolGuard`. */
export type CompactionToolGuard = (execution: Readonly<CompactionToolExecution>) => string | undefined

/** Structural `tools` face used to install a monotonic execution guard. */
interface SidechatToolsService {
  guard(guard: CompactionToolGuard): () => void
}

/** Known file-write / file-edit / patch tool names (lowercased). */
const FILE_MUTATION_TOOLS = new Set([
  'write',
  'write_file',
  'writefile',
  'write_to_file',
  'create_file',
  'createfile',
  'save_file',
  'savefile',
  'edit',
  'edit_file',
  'editfile',
  'multi_edit',
  'multiedit',
  'patch',
  'apply_patch',
  'applypatch',
  'replace_in_file',
  'replace_file_content',
  'multi_replace_file_content',
  'insert_text',
  'str_replace',
  'str_replace_editor',
  'append_file',
  'notebook_edit',
  'fs_write',
  'fs_edit',
  'file_write',
  'file_edit',
])

/** Known shell / command execution tool names (lowercased). */
const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'exec',
  'run_command',
  'run_shell',
  'run_terminal_command',
  'terminal',
  'cmd',
  'command',
  'execute_command',
  'sh',
  'zsh',
  'powershell',
])

/** Known tools that must ALWAYS be denied during compaction sidechat. */
const ALWAYS_DENIED_TOOLS = new Set([
  // Destructive filesystem tools
  'delete',
  'delete_file',
  'remove_file',
  'rm',
  'unlink',
  'rmdir',
  'mv',
  'move_file',
  'rename',
  'rename_file',
  'mkdir',
  'chmod',
  'chown',
  'cp',
  'copy_file',
  // Interactive / user-blocking tools
  'ask',
  'ask_user',
  'ask_user_question',
  'askuser',
  'question',
  'user_question',
  'request_user_input',
  'confirm',
  'prompt_user',
  'approval',
  // Subagent / delegation / scheduling tools
  'subagent',
  'spawn_subagent',
  'invoke_subagent',
  'delegate',
  'task',
  'agent',
  'create_agent',
  'run_agent',
  'swarm',
  'schedule',
  'cron',
  'manage_task',
  // Goal / todo / timeline / memory mutation tools
  'goal_set',
  'goal_update',
  'goal_complete',
  'goal_pause',
  'goal_cancel',
  'set_goal',
  'update_goal',
  'todo_write',
  'todowrite',
  'write_todos',
  'todo_add',
  'todo_update',
  'timeline_write',
  'timeline_update',
  'timeline_create',
  'timeline_edit',
  'timeline_delete',
  'memory_write',
  'save_memory',
  // Arbitrary code execution
  'run_code',
  'eval',
  'python',
  'node_eval',
  'repl',
  'jupyter',
])

/** Known read-only / inspection tool names (lowercased). */
const READ_ONLY_TOOLS = new Set([
  'read',
  'read_file',
  'readfile',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'cat',
  'ls',
  'list_dir',
  'list_files',
  'glob',
  'find',
  'find_files',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'search',
  'search_files',
  'stat',
  'file_info',
  'tree',
  'diff',
  'git_status',
  'git_diff',
  'git_log',
  'read_notebook',
  'notebook_read',
  'fetch',
  'web_fetch',
  'web_search',
  'search_web',
  'read_resource',
  'list_resources',
  'skill',
  'load_skill',
  'read_skill',
  'timeline_read',
  'goal_read',
  'todo_read',
  'todos_read',
  'get_todos',
  'list_jobs',
  'job_status',
  'job_output',
  'read_terminal',
])

/** Argument keys commonly used by file-write / edit tools to name a target file. */
const PATH_ARGUMENT_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_path',
  'targetPath',
  'TargetFile',
  'filename',
  'file',
  'destination',
  'dest',
  'AbsolutePath',
] as const

/** Strictly read-only shell commands permitted inside shell tools. */
const READ_ONLY_SHELL_BINARIES = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'which',
  'type',
  'echo',
  'printf',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'fd',
  'tree',
  'du',
  'df',
  'diff',
  'cmp',
  'sort',
  'uniq',
  'cut',
  'tr',
  'jq',
  'yq',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'date',
  'uname',
  'whoami',
  'id',
  'env',
  'printenv',
  'ps',
  'nl',
  'less',
  'more',
  'true',
  'false',
  'test',
  '[',
])

/** Unconditionally read-only `git` subcommands. */
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'describe',
  'shortlog',
  'ls-files',
  'ls-tree',
  'blame',
  'reflog',
  'grep',
  'merge-base',
  'name-rev',
  'cat-file',
  'rev-list',
  'for-each-ref',
  'show-ref',
  'check-ignore',
  'ls-remote',
  'count-objects',
])

/** Mutating or interactive verb substrings that reject unknown tools fail-closed. */
const MUTATING_TOOL_VERBS_RE =
  /(?:^|[_-])(write|edit|patch|delete|remove|create|update|set|put|post|exec|run|shell|bash|ask|prompt|spawn|invoke|send|commit|push|kill|cancel|stop|start|pause|resume|move|rename|copy|mkdir|install|apply|submit|publish|modify|append|insert|replace)(?:$|[_-])/

/** Clear read-only verb prefixes/segments for unknown tools that lack mutating verbs. */
const READ_ONLY_TOOL_VERBS_RE =
  /(?:^|[_-])(read|get|list|find|search|grep|glob|view|inspect|show|describe|stat|check|lookup|query|ls|cat|diff|fetch)(?:$|[_-])/

/**
 * Canonicalize a file path against `cwd`, resolving symlinks on its parent
 * directory when present (important on macOS where `/var` symlinks to `/private/var`).
 */
export function canonicalFilePath(filePath: string, cwd?: string): string {
  const base = cwd !== undefined && cwd.length > 0 ? cwd : process.cwd()
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath)
  try {
    return join(realpathSync(dirname(abs)), basename(abs))
  } catch {
    return abs
  }
}

/** Extract target file paths from a unified/apply_patch diff payload; returns null on delete/move or parse failure. */
function extractPatchPaths(patchText: string): string[] | null {
  const paths: string[] = []
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('*** Delete File:') || line.startsWith('*** Move to:')) {
      return null
    }
    const updateMatch = /^\*\*\*\s+(?:Update|Add)\s+File:\s+(.+)$/.exec(line)
    if (updateMatch !== null) {
      paths.push(updateMatch[1]!.trim())
      continue
    }
    const plusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line)
    if (plusMatch !== null) {
      const candidate = plusMatch[1]!.trim()
      if (candidate === '/dev/null') return null
      paths.push(candidate)
    }
  }
  return paths.length > 0 ? paths : null
}

/**
 * Extract all target file paths from a file-mutation tool's arguments.
 * Returns `null` when arguments are malformed or carry unsafe operations (e.g., patch delete/move).
 */
function extractTargetPaths(args: unknown): string[] | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  const paths: string[] = []

  for (const key of PATH_ARGUMENT_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      paths.push(value.trim())
    }
  }

  // Multi-file edit / patch arrays
  for (const arrayKey of ['files', 'edits', 'patches', 'operations']) {
    const list = record[arrayKey]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const entry = item as Record<string, unknown>
      for (const key of PATH_ARGUMENT_KEYS) {
        const value = entry[key]
        if (typeof value === 'string' && value.trim().length > 0) {
          paths.push(value.trim())
        }
      }
    }
  }

  // Patch/diff text payloads (e.g. apply_patch)
  for (const patchKey of ['patch', 'diff', 'input']) {
    const raw = record[patchKey]
    if (typeof raw !== 'string') continue
    if (raw.includes('*** ') || raw.includes('+++ ')) {
      const extracted = extractPatchPaths(raw)
      if (extracted === null) return null
      paths.push(...extracted)
    }
  }

  return paths.length > 0 ? paths : null
}

/** Split a shell line on unquoted `&&`, `||`, `;`, `|` into command segments. */
function splitShellSegments(command: string): string[] | null {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    const next = command[i + 1]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    // Reject subshells, command/process substitution, backgrounding, and output redirection outside quotes.
    if (ch === '`' || (ch === '$' && next === '(') || ((ch === '<' || ch === '>') && next === '(')) {
      return null
    }
    if (ch === '(' || ch === ')') return null
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (ch === '&') return null
    if (ch === '|' || ch === ';') {
      segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (quote !== null || escaped) return null
  segments.push(current.trim())
  return segments.filter((segment) => segment.length > 0)
}

/** Tokenize one simple shell segment respecting single/double quotes. */
function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

/** Check whether a single `git ...` segment is strictly read-only. */
function isReadOnlyGit(args: readonly string[]): boolean {
  let index = 0
  while (index < args.length) {
    const token = args[index]!
    if (token === '-C' || token === '--git-dir' || token === '--work-tree' || token === '-c') {
      index += 2
      continue
    }
    if (
      token === '--no-pager' ||
      token === '-P' ||
      token.startsWith('--git-dir=') ||
      token.startsWith('--work-tree=')
    ) {
      index += 1
      continue
    }
    break
  }
  const sub = args[index]
  if (sub === undefined) return false
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true
  const rest = args.slice(index + 1)
  if (sub === 'branch') {
    const mutatingFlags = new Set(['-d', '-D', '-m', '-M', '-c', '-C', '-f', '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream'])
    const allowedPositionals = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])
    let skipNext = false
    for (const token of rest) {
      if (skipNext) {
        skipNext = false
        continue
      }
      if (mutatingFlags.has(token) || token.startsWith('--set-upstream-to=')) return false
      if (allowedPositionals.has(token)) {
        skipNext = true
        continue
      }
      if (!token.startsWith('-')) return false
    }
    return true
  }
  if (sub === 'tag') {
    return rest.length === 0 || rest.includes('-l') || rest.includes('--list')
  }
  if (sub === 'stash') {
    return rest[0] === 'list' || rest[0] === 'show'
  }
  if (sub === 'remote') {
    return rest.length === 0 || rest[0] === '-v' || rest[0] === '--verbose' || rest[0] === 'show' || rest[0] === 'get-url'
  }
  if (sub === 'config') {
    return rest.some((token) => token === '--get' || token === '--get-all' || token === '--list' || token === '-l' || token === '--show-origin')
      && !rest.some((token) => token === '--unset' || token === '--unset-all' || token === '--add' || token === '--replace-all')
  }
  return false
}

/** Check whether a single `gh ...` segment is strictly read-only. */
function isReadOnlyGh(args: readonly string[]): boolean {
  const [group, action] = args
  if (group === 'pr') return action === 'view' || action === 'list' || action === 'status' || action === 'diff' || action === 'checks'
  if (group === 'issue') return action === 'view' || action === 'list' || action === 'status'
  if (group === 'repo') return action === 'view'
  if (group === 'run') return action === 'list' || action === 'view'
  return false
}

/** Check whether one tokenized shell segment is strictly read-only. */
function isReadOnlyShellSegment(segment: string): boolean {
  // Allow only harmless stderr redirections (2>/dev/null, 2>&1); reject any other output redirection.
  const stripped = segment
    .replace(/\b2>\s*\/dev\/null\b/g, '')
    .replace(/\b2>&1\b/g, '')
  if (/[>]/.test(stripped)) return false
  const tokens = tokenizeShellSegment(stripped)
  if (tokens.length === 0) return false

  // Skip leading VAR=value env assignments.
  let start = 0
  while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start]!)) {
    start += 1
  }
  const binary = tokens[start]
  if (binary === undefined) return false
  const baseBinary = basename(binary)
  const args = tokens.slice(start + 1)

  if (READ_ONLY_SHELL_BINARIES.has(baseBinary)) return true
  if (baseBinary === 'git') return isReadOnlyGit(args)
  if (baseBinary === 'gh') return isReadOnlyGh(args)
  if (baseBinary === 'find') {
    const dangerousFind = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fprint0', '-fls'])
    return !args.some((arg) => dangerousFind.has(arg))
  }
  if (baseBinary === 'sed') {
    return !args.some((arg) => arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place='))
  }
  if (baseBinary === 'awk' || baseBinary === 'gawk') {
    return !segment.includes('system(') && !segment.includes('getline')
  }
  return false
}

/**
 * Conservative allowlist heuristic for shell commands executed inside a
 * compaction sidechat. Only strictly read-only inspection commands (e.g.
 * `git status`, `git diff`, `ls`, `cat`, `rg`, `find` without `-delete`/`-exec`)
 * are permitted; anything with output redirection, command substitution, or
 * mutating binaries is denied.
 */
export function isReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false
  const trimmed = command.trim()
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return false
  // Reject command substitution inside double quotes too (e.g. "$(rm -rf /)" or "`...`").
  if (/\$\(|`/.test(trimmed)) return false
  const segments = splitShellSegments(trimmed)
  if (segments === null || segments.length === 0) return false
  return segments.every((segment) => isReadOnlyShellSegment(segment))
}

/**
 * Build the monotonic `tools.guard()` callback for an agentic compaction
 * sidechat. Keeps tool schemas untouched (no `tools.restrict()`, preserving
 * 100% KV cache) while enforcing workspace safety at execution time:
 * - Allows read-only inspection tools.
 * - Allows file write/edit/patch tools ONLY when every target path resolves to
 *   the exact designated `targetPath` (`handoff_v{n}.md`) on the local host.
 * - Allows shell commands ONLY when they pass {@link isReadOnlyShellCommand}.
 * - Denies destructive FS, interactive/user-blocking, subagent/delegation,
 *   goal/todo/timeline mutation, code execution, and unknown tools fail-closed.
 */
export function createCompactionToolGuard(targetPath: string, cwd?: string): CompactionToolGuard {
  const canonicalTarget = canonicalFilePath(targetPath, cwd)

  return (exec: Readonly<CompactionToolExecution>): string | undefined => {
    const tool = exec.name.trim().toLowerCase()

    // 1. File-write / edit / patch tools: allow ONLY the exact designated targetPath on local host.
    if (FILE_MUTATION_TOOLS.has(tool)) {
      if (exec.host !== undefined) {
        return `Compaction sidechat must write the handoff document locally to "${targetPath}", not on a remote host.`
      }
      const paths = extractTargetPaths(exec.arguments)
      if (paths === null) {
        return `Compaction sidechat may only write the handoff document to "${targetPath}". Provide that exact path without deleting or moving files.`
      }
      for (const candidate of paths) {
        if (canonicalFilePath(candidate, cwd) !== canonicalTarget) {
          return `Compaction sidechat is read-only for workspace files. You may only write the handoff document to "${targetPath}" (refused "${candidate}").`
        }
      }
      return undefined
    }

    // 2. Shell / command execution tools: allow only strictly read-only inspection commands.
    if (SHELL_TOOLS.has(tool)) {
      const args = exec.arguments as Record<string, unknown> | null | undefined
      const command =
        args !== null && typeof args === 'object'
          ? (args.command ?? args.cmd ?? args.script ?? args.CommandLine)
          : undefined
      if (isReadOnlyShellCommand(command)) return undefined
      return `Compaction sidechat only permits read-only inspection commands. Do not run mutating shell commands; write the handoff document to "${targetPath}" using a file-write tool.`
    }

    // 3. Always-denied tools (destructive FS, interactive user prompts, subagents, state mutations, code eval).
    if (ALWAYS_DENIED_TOOLS.has(tool)) {
      return `Tool "${exec.name}" is disabled during compaction sidechat. Inspect read-only state if needed and write the handoff document to "${targetPath}".`
    }

    // 4. Explicitly allowed read-only / inspection tools.
    if (READ_ONLY_TOOLS.has(tool)) {
      return undefined
    }

    // 5. Unknown tools: fail-closed unless clearly read-only with no mutating verb.
    if (!MUTATING_TOOL_VERBS_RE.test(tool) && READ_ONLY_TOOL_VERBS_RE.test(tool)) {
      return undefined
    }
    return `Tool "${exec.name}" is not permitted during compaction sidechat. Use read-only inspection tools or write the handoff document to "${targetPath}".`
  }
}

/** Snapshot contiguous source events from a session without mutating it. */
function snapshotSourceEvents(session: Session): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let seq = 0; seq < session.seq; seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) break
    events.push(event)
  }
  return events
}

/** Accumulate provider token usage across all assistant messages generated by the sidechat. */
function accumulateSidechatUsage(session: Session, fromSeq: number): TokenUsage | undefined {
  let found = false
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let hasTotal = false
  let cacheReadTokens = 0
  let hasCacheRead = false
  let cacheWriteTokens = 0
  let hasCacheWrite = false
  let reasoningTokens = 0
  let hasReasoning = false

  for (let seq = fromSeq; seq < session.seq; seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'assistant/message' || event.data.usage === undefined) continue
    found = true
    const usage = event.data.usage
    inputTokens += usage.inputTokens
    outputTokens += usage.outputTokens
    if (usage.totalTokens !== undefined) {
      totalTokens += usage.totalTokens
      hasTotal = true
    }
    if (usage.cacheReadTokens !== undefined) {
      cacheReadTokens += usage.cacheReadTokens
      hasCacheRead = true
    }
    if (usage.cacheWriteTokens !== undefined) {
      cacheWriteTokens += usage.cacheWriteTokens
      hasCacheWrite = true
    }
    if (usage.reasoningTokens !== undefined) {
      reasoningTokens += usage.reasoningTokens
      hasReasoning = true
    }
  }

  if (!found) return undefined
  return {
    inputTokens,
    outputTokens,
    ...(hasTotal ? { totalTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheWrite ? { cacheWriteTokens } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
  }
}

/**
 * Run an in-memory forked sidechat agent to produce a verified handoff document
 * at `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`.
 *
 * Returns the verified file body and accumulated usage on success, or `null`
 * when sidechat services are unavailable or the sidechat finishes without
 * writing a non-empty file (so the caller falls back cleanly to one-shot).
 * Re-throws if the parent `signal` aborts.
 */
export async function runAgenticHandoff(
  options: RunAgenticHandoffOptions,
): Promise<AgenticHandoffResult | null> {
  const { ctx, parentAgent, boundarySeq, target, effort, maxTokens, instruction, dshHome, signal } = options
  signal?.throwIfAborted()

  const agents = optionalService<SidechatAgentsService>(ctx, 'agents')
  const sessionData = optionalService<SessionDataService>(ctx, 'sessionData')
  if (
    agents === undefined ||
    typeof agents.createFromData !== 'function' ||
    sessionData === undefined
  ) {
    ctx.logger?.warn?.(
      'better-compact: agentic sidechat unavailable (agents.createFromData or sessionData missing); falling back to one-shot summarization',
    )
    return null
  }

  const sourceEvents = snapshotSourceEvents(parentAgent.session)
  if (boundarySeq < 0 || boundarySeq >= sourceEvents.length || sourceEvents[boundarySeq]?.seq !== boundarySeq) {
    ctx.logger?.warn?.(
      `better-compact: agentic sidechat cannot fork at boundary ${String(boundarySeq)} (session length ${sourceEvents.length}); falling back to one-shot summarization`,
    )
    return null
  }

  const prepared = await prepareVersionedHandoffFile({
    sessionId: parentAgent.session.id,
    ...(dshHome === undefined ? {} : { dshHome }),
  })
  const targetPath = prepared.path
  const promptText = instruction(targetPath)

  const childId = SessionId(`compact-sidechat-${randomUUID()}`)
  const seed = buildForkSeed(sourceEvents, boundarySeq)
  const parentHeader = parentAgent.session.header
  const childHeader = buildSessionHeader(childId, {
    ...(parentHeader?.cwd === undefined ? {} : { cwd: parentHeader.cwd }),
    parentSession: parentAgent.session.id,
    origin: 'side',
    isSeeded: true,
    ...(parentHeader?.agentPreset === undefined ? {} : { agentPreset: parentHeader.agentPreset }),
  })
  const checkedLog = checkSessionLog(
    childId,
    childHeader,
    seed,
    SessionLogOffset(boundarySeq + 1),
    'snapshot',
  )
  const childSeedLength = checkedLog.events.length
  const childData = new ArraySessionData(checkedLog, sessionData)

  let handle: AgentHandle | undefined
  let usage: TokenUsage | undefined
  let removeAbortListener: (() => void) | undefined

  markCompactionSidechat(childId)
  try {
    const selection: ModelSelection = {
      provider: target.provider,
      model: target.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }
    const agentOptions = {
      ...selection,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    }

    handle = await agents.createFromData(childData, {
      mode: 'create',
      agentOptions,
      ...(signal === undefined ? {} : { signal }),
      setup: (childCtx, childAgent) => {
        // 1. Reuse the parent's exact preset revision (keeps tools & system prompt identical for KV cache).
        const presets = optionalService<SidechatAgentPresetsService>(ctx, 'agentPresets')
        if (
          presets !== undefined &&
          typeof presets.composeFrom === 'function' &&
          parentAgent.ctx !== undefined
        ) {
          presets.composeFrom(childCtx, parentAgent.ctx)
        }

        // 2. Align model & reasoningEffort explicitly (overrides inherited request/header lastUsed when needed).
        childAgent.model?.select?.(selection)

        // 3. Install monotonic execution guard without restricting tool schemas.
        const tools = optionalService<SidechatToolsService>(childCtx, 'tools')
        tools?.guard(createCompactionToolGuard(targetPath, childHeader.cwd))

        // 4. Step counter, two-stage nudges (step 10 & step 12), turn-stopping nudge, and step-12 cap.
        let stepCount = 0
        let firstNudgeSent = false
        let finalNudgeSent = false

        childCtx.on('agent/pre-step', async (_payload, next) => {
          stepCount += 1
          if (stepCount > AGENTIC_MAX_STEPS) {
            childAgent.cancel({ kind: 'hook', reason: 'compaction-step-limit' })
            return { kind: 'reject' as const }
          }
          const decision = await next()
          if (decision.kind !== 'enter') return decision

          if (stepCount === AGENTIC_FIRST_NUDGE_STEP && !firstNudgeSent) {
            if ((await readVerifiedHandoffFile(targetPath)) === null) {
              firstNudgeSent = true
              return {
                ...decision,
                messages: [
                  ...decision.messages,
                  createUserMessage({
                    content: [{ type: 'text', text: agenticNudgeFirst(targetPath) }],
                    source: { kind: 'user' },
                  }),
                ],
              }
            }
          } else if (stepCount === AGENTIC_MAX_STEPS && !finalNudgeSent) {
            if ((await readVerifiedHandoffFile(targetPath)) === null) {
              finalNudgeSent = true
              return {
                ...decision,
                messages: [
                  ...decision.messages,
                  createUserMessage({
                    content: [{ type: 'text', text: agenticNudgeFinal(targetPath) }],
                    source: { kind: 'user' },
                  }),
                ],
              }
            }
          }
          return decision
        })

        childCtx.on('agent/turn-stopping', async () => {
          if (signal?.aborted === true) return
          if ((await readVerifiedHandoffFile(targetPath)) !== null) return
          if (stepCount >= AGENTIC_MAX_STEPS) return
          if (!firstNudgeSent) {
            firstNudgeSent = true
            childAgent.steer(
              createUserMessage({
                content: [{ type: 'text', text: agenticNudgeFirst(targetPath) }],
                source: { kind: 'user' },
              }),
            )
            return
          }
          if (!finalNudgeSent) {
            finalNudgeSent = true
            childAgent.steer(
              createUserMessage({
                content: [{ type: 'text', text: agenticNudgeFinal(targetPath) }],
                source: { kind: 'user' },
              }),
            )
          }
        })
      },
    })

    const childAgent = handle.agent
    if (signal !== undefined) {
      const onAbort = (): void => {
        childAgent.cancel({ kind: 'parent' })
      }
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      }
    }

    childAgent.followup(
      createUserMessage({
        content: [{ type: 'text', text: promptText }],
        source: { kind: 'user' },
      }),
    )

    await childAgent.whenIdle()
    usage = accumulateSidechatUsage(childAgent.session, childSeedLength)
  } catch (error) {
    if (signal?.aborted === true) throw error
    ctx.logger?.warn?.(
      `better-compact: agentic sidechat failed (${errorChain(error)}); falling back to one-shot summarization`,
    )
    return null
  } finally {
    removeAbortListener?.()
    try {
      await handle?.dispose()
    } catch (disposeError) {
      ctx.logger?.warn?.(
        `better-compact: failed to dispose compaction sidechat ${childId}: ${errorChain(disposeError)}`,
      )
    }
    unmarkCompactionSidechat(childId)
  }

  signal?.throwIfAborted()

  const verified = await readVerifiedHandoffFile(targetPath)
  if (verified === null) {
    ctx.logger?.warn?.(
      `better-compact: agentic sidechat completed without writing a non-empty handoff file at ${targetPath}; falling back to one-shot summarization`,
    )
    return null
  }

  return {
    body: verified.body,
    bytes: verified.bytes,
    path: targetPath,
    version: prepared.version,
    ...(usage === undefined ? {} : { usage }),
  }
}
