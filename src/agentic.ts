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
  readonly parent?: unknown
}

/** Monotonic guard callback compatible with `@deepseek-ai/dsh-tools` `ToolGuard`. */
export type CompactionToolGuard = (execution: Readonly<CompactionToolExecution>) => string | undefined

/** Structural `tools` face used to install a monotonic execution guard. */
interface SidechatToolsService {
  guard(guard: CompactionToolGuard): () => void
}

/** Structural `sandboxPolicy` face used to grant write access to the handoff directory only. */
interface SidechatSandboxPolicyService {
  registerWritableRoot?(session: Session, directory: string): () => void
  resolve?(options?: { readonly session?: Session }): { readonly mode?: string } | undefined
}

/** Reserved DSH PTC root program entry name (`@deepseek-ai/dsh-tools` `RUN_CODE_NAME`). */
const RUN_CODE_NAME = 'run_code'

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
  'pwsh',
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
  // Interactive / user-blocking / plan-review / UI presentation tools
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
  'exit_plan_mode',
  'present',
  // Subagent / delegation / scheduling / job-control / host-switch tools
  'subagent',
  'subagent_fork',
  'spawn_subagent',
  'invoke_subagent',
  'delegate',
  'task',
  'agent',
  'create_agent',
  'run_agent',
  'wait_agent',
  'send_message',
  'interrupt_agent',
  'workflow',
  'run_workflow',
  'swarm',
  'schedule',
  'cron',
  'manage_task',
  'job_kill',
  'change_exec_host',
  // Document / output-writing tools
  'document_render',
  'document_convert',
  'document_recalculate',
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
  // Arbitrary code execution tools (NOTE: DSH's reserved PTC transport `run_code`
  // is handled separately by `checkPtcProgramSafety` + nested `tools.guard` checks)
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
  'read_image',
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
  'job_list',
  'job_status',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'cordis_inspect',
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

/** Pure-utility modules permitted via static import inside a compaction PTC `run_code` program. */
const SAFE_PTC_IMPORT_MODULES = new Set([
  'path',
  'node:path',
  'url',
  'node:url',
  'util',
  'node:util',
  'crypto',
  'node:crypto',
  'buffer',
  'node:buffer',
  'querystring',
  'node:querystring',
  'zlib',
  'node:zlib',
])

/** Read-only `process.*` properties permitted inside a compaction PTC `run_code` program. */
const SAFE_PTC_PROCESS_PROPS = new Set([
  'cwd',
  'platform',
  'arch',
  'version',
  'versions',
  'hrtime',
  'uptime',
])

/** Host-escape / network / dynamic-eval identifiers blocked outside strings/comments in PTC `run_code`. */
const FORBIDDEN_PTC_IDENTIFIERS = new Set([
  'eval',
  'Function',
  'globalThis',
  'global',
  'Deno',
  'Bun',
  'WebAssembly',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
])

/** Host-escape property accesses blocked after `.` / `?.` in PTC `run_code`. */
const FORBIDDEN_PTC_PROPERTIES = new Set([
  'getBuiltinModule',
  'dlopen',
  'binding',
  'constructor',
  '__proto__',
])

/** Lightweight JS/TS token emitted by {@link tokenizePtcCode} (strings/comments stripped, `${...}` scanned). */
type PtcToken =
  | { readonly kind: 'id'; readonly value: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'punct'; readonly value: string }

/** Keywords after which `/` starts a regular-expression literal rather than division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
])

/** Punctuation after which `/` starts a regular-expression literal rather than division. */
const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '=>',
])

/** Read a quoted JS string literal starting at `start`, returning its decoded text and next index. */
function readJsString(code: string, start: number, quote: "'" | '"'): { value: string; next: number } {
  let value = ''
  let i = start + 1
  while (i < code.length) {
    const ch = code[i]!
    if (ch === '\\' && i + 1 < code.length) {
      value += code[i + 1]!
      i += 2
      continue
    }
    if (ch === quote) return { value, next: i + 1 }
    value += ch
    i += 1
  }
  return { value, next: i }
}

/**
 * Tokenize JS/TS code for PTC safety inspection:
 * - Skips line/block comments and regex literals.
 * - Preserves single/double-quoted strings (and interpolation-free template literals) as `string` tokens.
 * - Discards template literal raw text while tokenizing `${ ... }` expressions as live code.
 * This prevents false positives on handoff markdown/code snippets inside string literals while
 * catching real imports/host-escape calls anywhere in executable code.
 */
function tokenizePtcCode(code: string): PtcToken[] {
  const tokens: PtcToken[] = []
  const templateBraceDepths: number[] = []
  let braceDepth = 0
  let i = 0

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1]
    if (prev === undefined) return true
    if (prev.kind === 'punct') return REGEX_PRECEDING_PUNCT.has(prev.value)
    if (prev.kind === 'id') return REGEX_PRECEDING_KEYWORDS.has(prev.value)
    return false
  }

  const scanTemplateChunk = (startIdx: number, isStart: boolean): number => {
    let raw = ''
    let idx = startIdx
    while (idx < code.length) {
      const ch = code[idx]!
      if (ch === '\\' && idx + 1 < code.length) {
        raw += code[idx + 1]!
        idx += 2
        continue
      }
      if (ch === '`') {
        if (isStart) tokens.push({ kind: 'string', value: raw })
        return idx + 1
      }
      if (ch === '$' && code[idx + 1] === '{') {
        templateBraceDepths.push(braceDepth)
        braceDepth += 1
        tokens.push({ kind: 'punct', value: '${' })
        return idx + 2
      }
      raw += ch
      idx += 1
    }
    return idx
  }

  while (i < code.length) {
    const ch = code[i]!
    const next = code[i + 1]

    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2
      while (i < code.length && code[i] !== '\n') i += 1
      continue
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    // Regex literal
    if (ch === '/' && canStartRegex()) {
      i += 1
      let inClass = false
      while (i < code.length) {
        const rc = code[i]!
        if (rc === '\\' && i + 1 < code.length) {
          i += 2
          continue
        }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) {
          i += 1
          while (i < code.length && /[a-zA-Z]/.test(code[i]!)) i += 1
          break
        } else if (rc === '\n') {
          break
        }
        i += 1
      }
      tokens.push({ kind: 'string', value: '' })
      continue
    }
    // String literal
    if (ch === "'" || ch === '"') {
      const str = readJsString(code, i, ch)
      tokens.push({ kind: 'string', value: str.value })
      i = str.next
      continue
    }
    // Template literal
    if (ch === '`') {
      i = scanTemplateChunk(i + 1, true)
      continue
    }
    // Closing brace of `${ ... }` template interpolation
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop()
        tokens.push({ kind: 'punct', value: '}' })
        i = scanTemplateChunk(i + 1, false)
        continue
      }
      tokens.push({ kind: 'punct', value: '}' })
      i += 1
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      tokens.push({ kind: 'punct', value: '{' })
      i += 1
      continue
    }
    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < code.length && /[A-Za-z0-9_$]/.test(code[end]!)) end += 1
      tokens.push({ kind: 'id', value: code.slice(i, end) })
      i = end
      continue
    }
    // Number literal (skip cleanly so decimals don't look like property `.`)
    if (/[0-9]/.test(ch)) {
      let end = i + 1
      while (end < code.length && /[0-9a-zA-Z._]/.test(code[end]!)) end += 1
      tokens.push({ kind: 'string', value: '' })
      i = end
      continue
    }
    // Two-character punctuation relevant to JS syntax
    if ((ch === '?' && next === '.') || (ch === '=' && next === '>')) {
      tokens.push({ kind: 'punct', value: ch + next })
      i += 2
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i += 1
  }

  return tokens
}

/**
 * Inspect a PTC `run_code` program before execution to ensure it cannot bypass
 * `tools.guard()` via direct Node/Deno/Bun filesystem, process, network, or
 * dynamic-loader APIs (relevant when `ptc-runtime-node` runs with
 * `disableNodeApi: false`). Pure JS/TS logic and `tools.*` SDK calls pass
 * cleanly; every nested `tools.*` call is still independently checked by
 * {@link createCompactionToolGuard}.
 */
export function checkPtcProgramSafety(code: unknown, targetPath: string): string | undefined {
  if (typeof code !== 'string') {
    return `Compaction sidechat requires a string \`code\` program for ${RUN_CODE_NAME}.`
  }

  const guidance =
    `Use the PTC SDK tools inside ${RUN_CODE_NAME} (e.g. tools.read, tools.grep, tools.glob, tools.bash for read-only inspection, and tools.write to save "${targetPath}").`
  const tokens = tokenizePtcCode(code)

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    const prev = i > 0 ? tokens[i - 1] : undefined
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined
    const isPropAccess = prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')
    const isObjectKey =
      next?.kind === 'punct' &&
      next.value === ':' &&
      prev?.kind === 'punct' &&
      (prev.value === '{' || prev.value === ',')

    if (tok.kind === 'string') {
      // Block computed bracket lookups targeting forbidden properties (e.g. `(() => {})['constructor']`, `obj['__proto__']`),
      // while allowing plain string array literals like `const keys = ['constructor', '__proto__']`.
      if (
        FORBIDDEN_PTC_PROPERTIES.has(tok.value) &&
        prev?.kind === 'punct' &&
        prev.value === '[' &&
        next?.kind === 'punct' &&
        next.value === ']'
      ) {
        const beforeBracket = i >= 2 ? tokens[i - 2] : undefined
        const isIndexingTarget =
          beforeBracket !== undefined &&
          (beforeBracket.kind === 'string' ||
            (beforeBracket.kind === 'id' && !REGEX_PRECEDING_KEYWORDS.has(beforeBracket.value)) ||
            (beforeBracket.kind === 'punct' &&
              (beforeBracket.value === ')' || beforeBracket.value === ']')))
        if (isIndexingTarget) {
          return `Computed property ["${tok.value}"] is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
        }
      }
      continue
    }

    if (tok.kind !== 'id') continue

    // Block dangerous property lookups like `fn.constructor(...)` or `p.getBuiltinModule(...)`.
    if (isPropAccess) {
      if (FORBIDDEN_PTC_PROPERTIES.has(tok.value)) {
        return `Property ".${tok.value}" is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
      }
      continue
    }

    if (isObjectKey) continue

    // 1. Static and dynamic `import`
    if (tok.value === 'import') {
      if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2]
        const close = tokens[i + 3]
        if (
          arg?.kind === 'string' &&
          close?.kind === 'punct' &&
          close.value === ')' &&
          SAFE_PTC_IMPORT_MODULES.has(arg.value)
        ) {
          continue
        }
        return `Direct module import is restricted inside ${RUN_CODE_NAME} during compaction sidechat (only pure utility modules are allowed; do not import filesystem/process/network modules). ${guidance}`
      }
      if (next?.kind === 'punct' && next.value === '.') {
        return `\`import.meta\` is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
      }
      if (next?.kind === 'string') {
        if (SAFE_PTC_IMPORT_MODULES.has(next.value)) continue
        return `Importing "${next.value}" is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
      }
      // Static `import ... from 'specifier'`
      let specifier: string | undefined
      for (let j = i + 1; j < tokens.length; j += 1) {
        const candidate = tokens[j]!
        if (candidate.kind === 'punct' && candidate.value === ';') break
        if (candidate.kind === 'id' && candidate.value === 'from') {
          const modTok = tokens[j + 1]
          if (modTok?.kind === 'string') specifier = modTok.value
          break
        }
      }
      if (specifier !== undefined && SAFE_PTC_IMPORT_MODULES.has(specifier)) continue
      return `Direct module import is restricted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
    }

    // 2. `require` (both direct `require(...)` and aliasing `const r = require`)
    if (tok.value === 'require') {
      return `\`require\` is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
    }

    // 3. `process`: permit only explicit read-only metadata accesses (`process.cwd()`, `process.platform`, etc.).
    if (tok.value === 'process') {
      const propTok = tokens[i + 2]
      if (
        next?.kind === 'punct' &&
        (next.value === '.' || next.value === '?.') &&
        propTok?.kind === 'id' &&
        SAFE_PTC_PROCESS_PROPS.has(propTok.value)
      ) {
        continue
      }
      return `Direct \`process\` access is restricted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
    }

    // 4. Host-escape / network / dynamic-code globals
    if (FORBIDDEN_PTC_IDENTIFIERS.has(tok.value)) {
      return `Global "${tok.value}" is not permitted inside ${RUN_CODE_NAME} during compaction sidechat. ${guidance}`
    }
  }

  return undefined
}

/**
 * Build the monotonic `tools.guard()` callback for an agentic compaction
 * sidechat. Keeps tool schemas untouched (no `tools.restrict()`, preserving
 * 100% KV cache) while enforcing workspace safety at execution time:
 * - Allows DSH's reserved PTC root entry (`run_code`, `exec.parent === undefined`)
 *   after checking {@link checkPtcProgramSafety} and rejecting sandbox escalations;
 *   every nested `tools.*` call inside `run_code` still flows back through this
 *   exact guard!
 * - Allows read-only inspection tools (and `goal` with `action: 'get'`).
 * - Allows file write/edit/patch tools ONLY when every target path resolves to
 *   the exact designated `targetPath` (`handoff_v{n}.md`) on the local host.
 * - Allows foreground shell commands ONLY when they pass {@link isReadOnlyShellCommand}.
 * - Denies destructive FS, interactive/user-blocking, subagent/delegation,
 *   goal/todo/timeline mutation, code execution, sandbox escalations, and
 *   unknown tools fail-closed.
 */
export function createCompactionToolGuard(targetPath: string, cwd?: string): CompactionToolGuard {
  const canonicalTarget = canonicalFilePath(targetPath, cwd)

  return (exec: Readonly<CompactionToolExecution>): string | undefined => {
    const tool = exec.name.trim().toLowerCase()
    const args =
      exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
        ? (exec.arguments as Record<string, unknown>)
        : undefined

    // 0. DSH reserved PTC root transport (`run_code`): allow root calls only after program safety check.
    //    Nested calls dispatched from inside `run_code` carry `exec.parent` and are checked below.
    if (tool === RUN_CODE_NAME) {
      if (exec.parent !== undefined) {
        return `Nested "${exec.name}" calls are not permitted during compaction sidechat.`
      }
      if (args?.sandbox_permissions !== undefined) {
        return `Sandbox escalation is disabled during compaction sidechat. Run ${RUN_CODE_NAME} without \`sandbox_permissions\` and write the handoff document to "${targetPath}".`
      }
      return checkPtcProgramSafety(args?.code, targetPath)
    }

    // 1. File-write / edit / patch tools: allow ONLY the exact designated targetPath on local host.
    if (FILE_MUTATION_TOOLS.has(tool)) {
      if (exec.host !== undefined) {
        return `Compaction sidechat must write the handoff document locally to "${targetPath}", not on a remote host.`
      }
      if (args?.sandbox_permissions !== undefined) {
        return `Sandbox escalation is disabled during compaction sidechat. Write the handoff document directly to "${targetPath}" without \`sandbox_permissions\`.`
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

    // 2. Shell / command execution tools: allow only strictly read-only foreground inspection commands.
    if (SHELL_TOOLS.has(tool)) {
      if (args?.sandbox_permissions !== undefined) {
        return `Sandbox escalation is disabled during compaction sidechat. Use read-only inspection commands without \`sandbox_permissions\`.`
      }
      if (args?.background === true) {
        return `Background shell jobs are disabled during compaction sidechat. Run only short, read-only foreground commands.`
      }
      const command =
        args !== undefined
          ? (args.command ?? args.cmd ?? args.script ?? args.CommandLine)
          : undefined
      if (isReadOnlyShellCommand(command)) return undefined
      return `Compaction sidechat only permits read-only inspection commands. Do not run mutating shell commands; write the handoff document to "${targetPath}" using a file-write tool.`
    }

    // 3. Better DSH `goal` tool: allow read-only `action: 'get'` only; deny all mutations.
    if (tool === 'goal') {
      if (args?.action === 'get') return undefined
      return `Tool "goal" may only be called with action "get" during compaction sidechat. Inspect read-only state if needed and write the handoff document to "${targetPath}".`
    }

    // 4. Always-denied tools (destructive FS, interactive user prompts, subagents, state mutations, code eval).
    if (ALWAYS_DENIED_TOOLS.has(tool)) {
      return `Tool "${exec.name}" is disabled during compaction sidechat. Inspect read-only state if needed and write the handoff document to "${targetPath}".`
    }

    // 5. Explicitly allowed read-only / inspection tools.
    if (READ_ONLY_TOOLS.has(tool)) {
      return undefined
    }

    // 6. Unknown tools: fail-closed unless clearly read-only with no mutating verb.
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
  let disposeWritableRoot: (() => void) | undefined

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

        // 3. Grant the sidechat session write access to the handoff directory only
        //    under DSH's file sandbox (`workspace-write` / `read-only`). The monotonic
        //    `tools.guard()` installed below still forbids writing to any workspace file
        //    and permits writes ONLY to `targetPath`.
        const sandboxPolicy = optionalService<SidechatSandboxPolicyService>(childCtx, 'sandboxPolicy')
        if (sandboxPolicy !== undefined) {
          const canonicalTargetDir = dirname(canonicalFilePath(targetPath, childHeader.cwd))
          if (typeof sandboxPolicy.resolve === 'function') {
            try {
              const resolved = sandboxPolicy.resolve({ session: childAgent.session })
              if (resolved?.mode === 'read-only') {
                const dynamicSession = childAgent.session as unknown as {
                  append(type: string, data: unknown): unknown
                }
                dynamicSession.append('sandbox/mode', { mode: 'workspace-write' })
              }
            } catch {
              // Best-effort: hosts without sandbox/mode event support simply continue.
            }
          }
          if (typeof sandboxPolicy.registerWritableRoot === 'function') {
            try {
              const disposer = sandboxPolicy.registerWritableRoot(childAgent.session, canonicalTargetDir)
              if (typeof disposer === 'function') {
                let rootDisposed = false
                const releaseRoot = (): void => {
                  if (rootDisposed) return
                  rootDisposed = true
                  disposer()
                }
                disposeWritableRoot = releaseRoot
                if (typeof childCtx.effect === 'function') {
                  childCtx.effect(() => releaseRoot, 'better-compact: sidechat writable root')
                }
              }
            } catch (error) {
              ctx.logger?.warn?.(
                `better-compact: could not register writable root for agentic handoff (${errorChain(error)})`,
              )
            }
          }
        }

        // 4. Install monotonic execution guard without restricting tool schemas.
        const tools = optionalService<SidechatToolsService>(childCtx, 'tools')
        tools?.guard(createCompactionToolGuard(targetPath, childHeader.cwd))

        // 5. Step counter, two-stage nudges (step 10 & step 12), turn-stopping nudge, and step-12 cap.
        let stepCount = 0
        let firstNudgeSent = false
        let finalNudgeSent = false

        childCtx.on('agent/pre-step', async (payload, next) => {
          if (payload?.agent !== undefined && payload.agent !== childAgent) {
            return next()
          }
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

        childCtx.on('agent/turn-stopping', async (payload) => {
          if (payload?.agent !== undefined && payload.agent !== childAgent) return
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
      disposeWritableRoot?.()
    } catch {
      // Best-effort cleanup; handle.dispose() also tears down childCtx effects.
    }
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
