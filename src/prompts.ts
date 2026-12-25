/**
 * Host-side prompt helpers, minimal output validation, and inspect mode detection.
 *
 * The fixed directives, handoff framing prefix, and agentic nudges live in
 * `./shared/prompts.ts` so the browser custom editor uses the exact same
 * templates with no drift.
 *
 * Built-in handoff/pre-handoff/agentic modes do NOT inject authoritative state
 * blocks automatically and do NOT enforce multi-heading structure or regex
 * secret redaction; output validation only rejects empty summaries. Custom mode
 * may still opt into state variables via `{{...}}` placeholders.
 */

import { MODES } from './shared/contract.ts'
import type {
  AuthoritativeState,
  CompactionMode,
  PromptVariableValues,
  TimelineAnnotationSnapshot,
  TimelineSnapshot,
  TimelineTaskSnapshot,
} from './shared/contract.ts'
import { SUMMARY_OPEN_TAG, SUMMARY_PREFIX } from './shared/prompts.ts'

export {
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  SUMMARY_PREFIX,
  agenticHandoffInstruction,
  agenticNudgeFinal,
  agenticNudgeFirst,
  frameHandoffSummary,
  handoffInstruction,
} from './shared/prompts.ts'
export type { SummaryTextBlock } from './shared/prompts.ts'
export { PROMPT_VARIABLES } from './shared/contract.ts'

/** Native DSH checkpoint preamble recognized by {@link detectSummaryMode}. */
const NATIVE_CHECKPOINT_PREAMBLE_MARKER =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation'

/**
 * Authoritative state as the variable builder accepts it: the collected
 * projection when available, a partial one, or nothing at all.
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

/** Render the authoritative Timeline projection as plain Markdown lines for `{{timeline}}`. */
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
  /** Target handoff file path for agentic custom runs (`{{handoffPath}}`). */
  readonly handoffPath?: string
  /** Clock seam for tests. */
  readonly now?: Date
}

/**
 * Build the value map for the custom-mode variables. This is the single place
 * where authoritative state becomes custom-prompt text; built-in modes never
 * inject authoritative state automatically.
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
    handoffPath: context.handoffPath ?? '',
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
 * Build the custom-mode instruction: the expanded prompt as-is, with no
 * built-in structure, state block, or redaction rules.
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
 * Verify the model produced non-empty checkpoint text.
 *
 * @param text - combined summary text.
 * @throws {CodedError} with `code = 'BETTER_COMPACT_STRUCTURE'` when text is empty.
 */
export function assertSummaryNonEmpty(text: unknown): void {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw codedError('summary output is empty', 'BETTER_COMPACT_STRUCTURE')
  }
}

/**
 * Thin compatibility alias for {@link assertSummaryNonEmpty}: checks only that
 * the summary text is non-empty (no heading or format enforcement).
 */
export function assertSummaryStructure(text: unknown, _mode?: CompactionMode): void {
  assertSummaryNonEmpty(text)
}

/** Optional metadata hints for {@link detectSummaryMode}. */
export interface DetectSummaryModeMetadata {
  /** Explicit mode recorded by the engine or live tracker, if known. */
  readonly mode?: CompactionMode | null
  /** Framed checkpoint message text (e.g. from the `compact-checkpoint` user message). */
  readonly checkpointText?: string | null
  /** Configured custom summary prefix override, if any. */
  readonly customSummaryPrefix?: string | null
}

/**
 * Identify which compaction mode produced a persisted checkpoint from optional
 * metadata and/or checkpoint framing text (`SUMMARY_PREFIX`, `<compacted-summary>`,
 * or native preamble/headings). Unknown records return `null`.
 *
 * @param text - summary or checkpoint text.
 * @param metadata - optional explicit mode or framed checkpoint text.
 * @returns detected compaction mode, or `null` when unknown.
 */
export function detectSummaryMode(
  text: unknown,
  metadata?: DetectSummaryModeMetadata | null,
): CompactionMode | null {
  if (metadata?.mode !== undefined && metadata.mode !== null) {
    if ((MODES as readonly unknown[]).includes(metadata.mode)) {
      return metadata.mode
    }
  }
  const candidates: string[] = []
  if (typeof metadata?.checkpointText === 'string' && metadata.checkpointText.length > 0) {
    candidates.push(metadata.checkpointText)
  }
  if (typeof text === 'string' && text.length > 0) {
    candidates.push(text)
  }
  if (candidates.length === 0) return null

  const combined = candidates.join('\n')
  if (
    combined.includes(NATIVE_CHECKPOINT_PREAMBLE_MARKER) ||
    (combined.includes('## Primary Request and Intent') && combined.includes('## Critical Context'))
  ) {
    return 'native'
  }
  if (combined.includes(SUMMARY_PREFIX)) {
    return 'handoff'
  }
  const customPrefix = typeof metadata?.customSummaryPrefix === 'string' ? metadata.customSummaryPrefix.trim() : ''
  if (customPrefix.length > 0 && combined.includes(customPrefix)) {
    return 'custom'
  }
  if (combined.includes(SUMMARY_OPEN_TAG)) {
    return 'handoff'
  }
  return null
}
