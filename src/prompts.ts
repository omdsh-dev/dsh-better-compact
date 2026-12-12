/**
 * Structured prompt construction for the goal and handoff enhanced modes.
 *
 * The fixed directive lives in `./shared/prompts.ts` so the browser custom
 * editor uses the exact same template with no drift. The instruction is
 * appended as the final user message after the replayed conversation prefix, so
 * the native warm prefix stays intact and authoritative live state (goal,
 * Timeline, todos, pending questions, jobs, child agents) sits at the end.
 *
 * Structure checks are deliberately shallow: required sections and non-empty
 * text catch truncation, filtering, and degenerate output, but they are not a
 * proof that no fact was lost.
 */

import { deepFreeze } from './config.ts'
import {
  CHECKPOINT_SECTIONS,
  GOAL_SECTIONS,
  HANDOFF_SECTIONS,
  HANDOFF_TITLE,
  goalInstruction,
  handoffInstruction,
} from './shared/prompts.ts'
import type {
  AuthoritativeState,
  CompactionMode,
  EnhancedMode,
  PendingQuestion,
  PromptVariableValues,
  RunningChildSnapshot,
  RunningJobSnapshot,
  StateBlock,
  TimelineAnnotationSnapshot,
  TimelineSnapshot,
  TimelineTaskSnapshot,
  TodoSnapshot,
} from './shared/contract.ts'

export {
  CHECKPOINT_SECTIONS,
  GOAL_SECTIONS,
  HANDOFF_SECTIONS,
  HANDOFF_TITLE,
  goalInstruction,
  handoffInstruction,
} from './shared/prompts.ts'
export type { CheckpointSection, GoalSection, HandoffSection } from './shared/prompts.ts'
export { PROMPT_VARIABLES } from './shared/contract.ts'

/**
 * Authoritative state as the renderers accept it: the collected projection
 * when available, a partial one, or nothing at all.
 */
export type StateInput = Partial<AuthoritativeState> | null | undefined

/** Single-line sanitized label for a state item with a generous ceiling. */
function clip(value: unknown, max = 2000): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** A plugin error carrying a machine-readable `code`. */
export interface CodedError extends Error {
  readonly code: string
}

/** Build one plugin error with its stable `code`. */
function codedError(message: string, code: string): CodedError {
  return Object.assign(new Error(message), { code })
}

/** Format the target of one Timeline annotation. */
function formatAnnotationTarget(annotation: TimelineAnnotationSnapshot): string {
  if (annotation.targetKind === 'task') {
    return `tree=${annotation.targetTree ?? '?'} task=${annotation.targetTask ?? '?'}`
  }
  if (annotation.targetKind === 'tree') {
    return `tree=${annotation.targetTree ?? '?'}`
  }
  return `report=${annotation.targetReport ?? '?'}`
}

/** Format active Timeline tasks in hierarchical parent-first order with indentation. */
function formatTimelineTasks(tasks: readonly TimelineTaskSnapshot[]): string[] {
  if (tasks.length === 0) return []
  const byId = new Map<string, TimelineTaskSnapshot>(tasks.map((task) => [task.id, task]))
  const childrenByParent = new Map<string | null, TimelineTaskSnapshot[]>()
  for (const task of tasks) {
    const key = task.parent !== null && byId.has(task.parent) ? task.parent : null
    const list = childrenByParent.get(key)
    if (list === undefined) childrenByParent.set(key, [task])
    else list.push(task)
  }

  const lines: string[] = []
  const visited = new Set<string>()
  const emit = (task: TimelineTaskSnapshot, depth: number): void => {
    if (visited.has(task.id)) return
    visited.add(task.id)
    const indent = '  '.repeat(Math.min(depth, 6))
    const prio = task.priority === null ? '' : ` (${task.priority})`
    const showDone =
      !(task.done[0] === 0 && task.done[1] === 1) &&
      !(task.status === 'done' && task.done[0] === 1 && task.done[1] === 1)
    const progress = showDone ? ` [${task.done[0]}/${task.done[1]}]` : ''
    const note = clip(task.note, 2000)
    const details = clip(task.details, 1000)
    const notePart = note.length > 0 ? ` — ${note}` : ''
    const detailPart = details.length > 0 && details !== note ? ` | details: ${details}` : ''
    lines.push(`${indent}- [${task.status}] ${task.id}${prio}${progress}: ${clip(task.title, 500)}${notePart}${detailPart}`)
    for (const child of childrenByParent.get(task.id) ?? []) {
      emit(child, depth + 1)
    }
  }

  for (const root of childrenByParent.get(null) ?? []) emit(root, 0)
  for (const task of tasks) emit(task, 0)
  return lines
}

/** Render the complete authoritative Timeline projection as plain Markdown lines. */
function renderTimelineLines(timeline: TimelineSnapshot): string[] {
  const lines: string[] = []
  if (timeline.error !== null) {
    lines.push(`- Timeline error: ${clip(timeline.error, 2000)}`)
  }
  for (const tree of timeline.trees) {
    const desc = clip(tree.description, 1000)
    if (tree.active) {
      lines.push(
        `- Active tree ${tree.id} (${tree.status}, ${tree.done}/${tree.total} leaves done): ${clip(tree.title, 500)}${desc.length > 0 ? ` — ${desc}` : ''}`,
      )
    } else {
      lines.push(
        `- Other tree ${tree.id} (${tree.status}, ${tree.done}/${tree.total} leaves done, ${tree.unfinished} unfinished): ${clip(tree.title, 500)}`,
      )
    }
  }
  if (timeline.activeTasks.length > 0) {
    lines.push('Active Timeline tasks:')
    lines.push(...formatTimelineTasks(timeline.activeTasks))
  }
  if (timeline.activeTreeStatus === 'paused') {
    lines.push(
      '- The active Timeline task tree is paused. Do not resume it or claim completion; record what is paused for a later explicit resume.',
    )
  }
  if (timeline.openAnnotations.length > 0) {
    lines.push('Open Timeline discussions / control requests (still awaiting agent reply or action):')
    for (const annotation of timeline.openAnnotations) {
      const action =
        annotation.requestedAction === undefined
          ? ''
          : ` [REQUESTED ACTION: ${annotation.requestedAction.toUpperCase()}]`
      lines.push(
        `- annotation ${annotation.id} (${formatAnnotationTarget(annotation)})${action}: ${clip(annotation.text, 2000)}`,
      )
    }
  }
  if (timeline.hasPendingPause) {
    lines.push(
      '- A Timeline pause request is pending. Do not ignore or override it; record it prominently so the next turn honors the pause at a safe checkpoint.',
    )
  }
  return lines
}

/**
 * Render the full authoritative state block injected at the end of the
 * instruction. Always includes all collected state without artificial drops so
 * compaction quality is never degraded by arbitrary list caps.
 *
 * @param state - collected live authoritative state.
 * @param mode - which document is being produced.
 * @returns state block.
 */
export function renderStateBlock(state: StateInput, mode: EnhancedMode): StateBlock {
  const lines: string[] = []
  const goal = state?.goal ?? null
  const timeline = state?.timeline ?? null
  const todos: readonly TodoSnapshot[] = Array.isArray(state?.todos) ? state.todos : []
  const questions: readonly PendingQuestion[] = Array.isArray(state?.questions) ? state.questions : []
  const jobs: readonly RunningJobSnapshot[] = Array.isArray(state?.jobs) ? state.jobs : []
  const children: readonly RunningChildSnapshot[] = Array.isArray(state?.children) ? state.children : []

  if (state?.goalError !== undefined) {
    lines.push(`- Goal state unavailable: ${clip(state.goalError, 2000)}`)
  } else if (goal === null) {
    lines.push('- No authoritative goal is set in this session. Do not infer a goal from prior checkpoint text.')
  } else {
    const rounds =
      Number.isSafeInteger(goal.roundsStarted) && Number.isSafeInteger(goal.maxGoalRounds)
        ? `, rounds ${goal.roundsStarted}/${goal.maxGoalRounds}`
        : ''
    lines.push(`- Goal (phase ${goal.phase}${rounds}): ${clip(goal.objective, 4000)}`)
    if (goal.blockedReason !== undefined) {
      lines.push(`- Goal blocked reason: ${clip(goal.blockedReason.message, 2000)}`)
    }
    if (goal.phase === 'paused' || goal.phase === 'blocked') {
      lines.push('- The goal is paused or blocked. Do not resume it, re-arm it, or claim completion; record the next action for the user or a later explicit resume.')
    }
  }

  if (timeline !== null) {
    const timelineLines = renderTimelineLines(timeline)
    if (timelineLines.length > 0) {
      lines.push('', 'Timeline (authoritative `timeline` projection at compaction time):', ...timelineLines)
    }
  }

  if (todos.length > 0) {
    lines.push('', 'Todos (authoritative `todo` projection at compaction time):')
    for (const todo of todos) {
      lines.push(`- [${todo.status}] ${clip(todo.content, 2000)}`)
    }
  }

  if (questions.length > 0) {
    lines.push('', 'Pending user questions (still awaiting the user — do not answer on their behalf):')
    for (const question of questions) {
      const items = Array.isArray(question.questions) ? question.questions : []
      const text = items.map((item) => clip(item.question, 2000)).filter(Boolean).join(' | ')
      lines.push(`- callId ${question.callId} (${question.state}): ${text.length > 0 ? text : '(no question text)'}`)
    }
  }

  if (jobs.length > 0) {
    lines.push('', 'Running background jobs (owned by this session):')
    for (const job of jobs) {
      lines.push(`- ${job.id} (${job.kind}, ${job.status}): ${clip(job.label, 2000)}`)
    }
  }

  if (children.length > 0) {
    lines.push('', 'Running child agents (the parent still has to collect their results):')
    for (const child of children) {
      lines.push(
        `- ${child.id}${child.depth === undefined ? '' : ` (depth ${child.depth})`}: ${clip(child.label ?? 'running', 2000)}`,
      )
    }
  }

  if (mode === 'handoff') {
    lines.push(
      '',
      'Handoff note: the temporary file is a convenience copy. The checkpoint itself is self-contained; never instruct the next agent to rely on the file path alone.',
    )
  }

  return deepFreeze<StateBlock>({
    text: lines.join('\n'),
  })
}

/** Format a ratio as a stable percentage string. */
function percentText(ratio: number): string {
  return `${Math.round(ratio * 1000) / 10}%`
}

/** Render one complete list variable. */
function listVariable<T>(
  items: readonly T[] | undefined,
  render: (item: T) => string,
  empty: string,
): string {
  const list: readonly T[] = Array.isArray(items) ? items : []
  if (list.length === 0) return empty
  return list.map(render).join('\n')
}

/** Resolved summary target facts exposed as prompt variables. */
export interface PromptTargetView {
  readonly provider: string
  readonly model: string
}

/** Resolved effective policy facts exposed as prompt variables. */
export interface PromptPolicyView {
  readonly thresholdRatio?: number
  readonly retainRatio?: number
  readonly retainTokens?: number | null
}

/** Effective route facts for {@link customPromptVariables}. */
export interface CustomPromptContext {
  /** Resolved summary target. */
  readonly target?: PromptTargetView | null
  /** Resolved effective policy. */
  readonly policy?: PromptPolicyView | null
  /** Current session id. */
  readonly sessionId?: string
  /** Clock seam for tests. */
  readonly now?: Date
}

/**
 * Build the value map for the custom-mode variables. This is the single place
 * where authoritative state becomes custom-prompt text; the custom instruction
 * itself receives no automatic state block.
 *
 * @param state - collected authoritative state.
 * @param context - effective route facts.
 * @returns variable values.
 */
export function customPromptVariables(state: StateInput, context: CustomPromptContext = {}): PromptVariableValues {
  const goal = state?.goal ?? null
  const timeline = state?.timeline ?? null
  const policy = context.policy ?? null
  const timelineLines = timeline === null ? [] : renderTimelineLines(timeline)
  return {
    goal:
      goal === null
        ? state?.goalError === undefined
          ? '(no authoritative goal)'
          : `(goal state unavailable: ${clip(state.goalError, 2000)})`
        : clip(goal.objective, 4000),
    timeline: timelineLines.length > 0 ? timelineLines.join('\n') : '(no active timeline)',
    todos: listVariable(
      state?.todos,
      (todo) => `- [${todo.status}] ${clip(todo.content, 2000)}`,
      '(no todos)',
    ),
    questions: listVariable(
      state?.questions,
      (question) => {
        const items = Array.isArray(question.questions) ? question.questions : []
        const text = items.map((item) => clip(item.question, 2000)).filter(Boolean).join(' | ')
        return `- callId ${question.callId} (${question.state}): ${text.length > 0 ? text : '(no question text)'}`
      },
      '(no pending questions)',
    ),
    jobs: listVariable(
      state?.jobs,
      (job) => `- ${job.id} (${job.kind}, ${job.status}): ${clip(job.label, 2000)}`,
      '(no running jobs)',
    ),
    children: listVariable(
      state?.children,
      (child) => `- ${child.id}${child.depth === undefined ? '' : ` (depth ${child.depth})`}: ${clip(child.label ?? 'running', 2000)}`,
      '(no running child agents)',
    ),
    date: (context.now instanceof Date ? context.now : new Date()).toISOString(),
    session: context.sessionId ?? '',
    model:
      context.target === undefined || context.target === null
        ? '(unknown summary model)'
        : `${context.target.provider}/${context.target.model}`,
    trigger:
      policy !== null && typeof policy.thresholdRatio === 'number' && Number.isFinite(policy.thresholdRatio)
        ? percentText(policy.thresholdRatio)
        : '(unknown trigger)',
    retain:
      policy === null
        ? '(unknown retention)'
        : policy.retainTokens !== undefined && policy.retainTokens !== null
          ? `${policy.retainTokens} tokens`
          : typeof policy.retainRatio === 'number' && Number.isFinite(policy.retainRatio)
            ? percentText(policy.retainRatio)
            : '(unknown retention)',
  }
}

/**
 * Expand one custom instruction. Known variables are replaced once; unknown
 * variables stay literal and values are never recursively expanded.
 * @param template - user-authored instruction.
 * @param variables - variable values.
 * @returns expanded text.
 */
export function expandCustomPrompt(template: unknown, variables: Readonly<Record<string, string>> = {}): string {
  if (typeof template !== 'string') return ''
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match: string, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name) && variables[name] !== undefined
      ? String(variables[name])
      : match,
  )
}

/**
 * Build the custom-mode instruction. Unlike goal/handoff, this is exactly the
 * expanded prompt: no built-in structure, state block, or safety rules.
 * @param template - user-authored instruction.
 * @param variables - variable values.
 * @returns final instruction text.
 * @throws {CodedError} with code `BETTER_COMPACT_PROMPT` when the result is empty.
 */
export function buildCustomInstruction(template: string, variables: Readonly<Record<string, string>> = {}): string {
  const text = expandCustomPrompt(template, variables).trim()
  if (text.length === 0) {
    throw codedError(
      'custom prompt is empty after variable expansion; write an instruction or choose another mode',
      'BETTER_COMPACT_PROMPT',
    )
  }
  return text
}

/**
 * Assemble the final instruction used as the last user message.
 * @param mode - enhanced mode.
 * @param stateBlock - full authoritative state block.
 * @returns instruction text.
 */
export function buildInstruction(mode: EnhancedMode, stateBlock: StateBlock): string {
  const directive = mode === 'handoff' ? handoffInstruction() : goalInstruction()
  return [
    directive,
    '',
    '## Authoritative state at compaction time',
    '',
    stateBlock.text,
  ].join('\n')
}

/**
 * Verify the model produced the required unified 5-section structure. This is a
 * fail-closed shape check, not a completeness proof.
 *
 * @param text - combined summary text.
 * @param mode - compaction mode.
 * @throws {CodedError} with `code = 'BETTER_COMPACT_STRUCTURE'` when required text is missing.
 */
export function assertSummaryStructure(text: unknown, mode: CompactionMode): void {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw codedError('summary output is empty', 'BETTER_COMPACT_STRUCTURE')
  }
  // Custom mode deliberately accepts any non-empty text; the user owns the
  // instruction and there is no built-in section contract to enforce.
  if (mode === 'custom') return
  const missing = CHECKPOINT_SECTIONS.filter((heading) => !text.includes(heading))
  if (missing.length > 0) {
    throw codedError(
      `summary output is missing required sections: ${missing.join(', ')}; the attempt was rejected instead of installing a degenerate checkpoint`,
      'BETTER_COMPACT_STRUCTURE',
    )
  }
  if (mode === 'handoff' && !/^\s*#\s+Session Handoff\b/m.test(text)) {
    throw codedError('handoff output must start with the "# Session Handoff" title', 'BETTER_COMPACT_STRUCTURE')
  }
}

/**
 * Identify which known backend wrote a persisted checkpoint from its structure
 * alone (DSH 0.3 unified 5-section format). Unknown records return `null`.
 * @param text - checkpoint summary text.
 * @returns provable mode.
 */
export function detectSummaryMode(text: unknown): CompactionMode | null {
  if (typeof text !== 'string') return null
  const hasCoreSections =
    text.includes('## Goal & Requests') && text.includes('## Progress & Status')
  if (text.includes(HANDOFF_TITLE) && hasCoreSections) return 'handoff'
  if (hasCoreSections) return 'goal'
  if (text.includes('## Primary Request and Intent') && text.includes('## Critical Context')) return 'native'
  return null
}

/** One secret pattern and its redaction replacement. */
type SecretPattern = readonly [RegExp, string]

/** Secret/credential patterns redacted conservatively before a handoff file is written. */
const SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  // Private-key blocks (PEM).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  // OpenAI/Anthropic-style keys and generic sk- tokens.
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED API KEY]'],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED API KEY]'],
  // GitHub tokens.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED GITHUB TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED GITHUB TOKEN]'],
  // AWS access key ids and common secret forms.
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED AWS KEY]'],
  [/\baws_secret_access_key\s*[=:]\s*[A-Za-z0-9/+=]{32,}\b/gi, 'aws_secret_access_key=[REDACTED]'],
  // Slack and Google API keys.
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED SLACK TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED GOOGLE KEY]'],
  // Authorization headers.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, 'Bearer [REDACTED]'],
  // Assignment-style credentials in commands/config snippets.
  [
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|client[_-]?secret)\b(\s*[=:]\s*)("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"',;]{6,})/gi,
    '$1$2[REDACTED]',
  ],
])

/**
 * Conservatively redact recognizable secrets. Documented as pattern-based, not
 * perfect detection: it cannot recognize every credential format.
 * @param text - raw text.
 * @returns redacted text.
 */
export function redactSecrets(text: unknown): string {
  if (typeof text !== 'string') return ''
  let output = text
  for (const [pattern, replacement] of SECRET_PATTERNS) output = output.replace(pattern, replacement)
  return output
}

/** The text-bearing fields of one provider output block. */
export interface ContentBlockView {
  readonly type?: string
  readonly text?: string
  readonly arguments?: string
}

/**
 * Redact every text-bearing content block. Used for the handoff summary body
 * and for the raw provider output persisted on `compaction/summary`, so a
 * secret cannot survive in the trajectory view after the visible summary was
 * redacted.
 *
 * @param blocks - provider output blocks.
 * @returns blocks with text/reasoning/tool-call payloads redacted.
 */
export function redactContentBlocks<T>(blocks: readonly T[]): T[] {
  return blocks.map((block) => {
    const view = block as ContentBlockView
    if (view.type === 'text' || view.type === 'reasoning') {
      return { ...block, text: redactSecrets(view.text) } as T
    }
    if (view.type === 'tool-call') {
      return { ...block, arguments: redactSecrets(view.arguments ?? '') } as T
    }
    return block
  })
}

/** Inputs for {@link composeHandoffDocument}. */
export interface HandoffDocumentInput {
  /** Redacted model output. */
  readonly body: string
  /** Actual verified file path. */
  readonly path: string
  /** ISO timestamp. */
  readonly createdAt: string
  /** Session identity shown for correlation. */
  readonly sessionId: string
}

/**
 * Compose the final handoff document: our own deterministic header (with the
 * actual path and a self-containedness note), followed by the model's body
 * without a duplicate title.
 *
 * @param input - document inputs.
 * @returns complete Markdown document.
 */
export function composeHandoffDocument(input: HandoffDocumentInput): string {
  const body = input.body.replace(/^\s*#\s+Session Handoff\s*\n?/m, '').trimStart()
  return [
    HANDOFF_TITLE,
    '',
    `> Handoff file: ${input.path}`,
    `> Session: ${input.sessionId}`,
    `> Created: ${input.createdAt}`,
    '> This temporary file is a convenience copy. The complete document below is also stored in the session checkpoint, so replay does not depend on the file surviving.',
    '',
    body,
    '',
  ].join('\n')
}

/** The committed compaction result facts the continuation message states. */
export interface ContinuationResultView {
  /** Inclusively shadowed history positions. */
  readonly shadowedSeqs: readonly number[]
}

/**
 * Build the one ordinary same-session continuation message.
 * @param result - committed compaction result.
 * @param path - verified handoff path, when written.
 * @returns continuation text.
 */
export function continuationText(result: ContinuationResultView, path: string | null): string {
  return [
    `A file-handoff checkpoint just replaced earlier history in this session (${result.shadowedSeqs.length} history items condensed).`,
    ...(path === null
      ? []
      : [`The temporary handoff document is at ${path}; its full text is already embedded in the checkpoint above.`]),
    'Continue the same task in this session from that checkpoint. Do not ask the user to re-provide context the checkpoint already contains. Re-check current state against the repository and tools before trusting remembered details, then take the next action.',
    'Do not create or switch sessions.',
  ].join('\n')
}
