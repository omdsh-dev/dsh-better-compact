/**
 * Read-only live-state collection shared by enhanced summaries and the
 * handoff continuation guard.
 *
 * Optional services may be absent. A registered projection read must succeed:
 * treating an unreadable pending question or Timeline pause request as empty
 * could wrongly auto-continue. The plugin never mutates goals, timelines,
 * todos, questions, jobs, or child agents.
 */

import type { Context } from '@deepseek-ai/cordis'
import { optionalService } from './shared/services.ts'
import type {
  AgentView,
  AgentsService,
  GoalsService,
  JobsService,
  SessionProjectionsService,
  TimelineWireTask,
  TimelineWireView,
} from './shared/services.ts'
import type {
  AuthoritativeState,
  GoalSnapshot,
  PendingQuestion,
  RunningChildSnapshot,
  RunningJobSnapshot,
  TimelineAnnotationSnapshot,
  TimelinePriority,
  TimelineSnapshot,
  TimelineTaskSnapshot,
  TimelineTaskStatus,
  TimelineTreeSummary,
  TodoSnapshot,
} from './shared/contract.ts'

/** The projection values one authoritative-state cut reads. */
export type AuthoritativeProjectionValues = ReturnType<SessionProjectionsService['getProjections']>['values']

/** One question inside a pending group. */
type PendingQuestionItem = PendingQuestion['questions'][number]

/** The goal half of one authoritative-state read. */
export interface GoalReadResult {
  readonly goal: GoalSnapshot | null
  /** Present when the goal service was registered but unreadable. */
  readonly goalError?: string
}

/** Blockers plus the state they were derived from. */
export interface ContinuationGuard {
  readonly blockers: string[]
  readonly state: AuthoritativeState
}

const VALID_TIMELINE_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'active',
  'paused',
  'blocked',
  'done',
  'retired',
])

const VALID_TIMELINE_PRIORITIES: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P3'])

function normalizeTimelineStatus(value: unknown): TimelineTaskStatus {
  return typeof value === 'string' && VALID_TIMELINE_STATUSES.has(value)
    ? (value as TimelineTaskStatus)
    : 'pending'
}

function normalizeTimelinePriority(value: unknown): TimelinePriority | null {
  return typeof value === 'string' && VALID_TIMELINE_PRIORITIES.has(value)
    ? (value as TimelinePriority)
    : null
}

function normalizeDonePair(value: unknown, status: TimelineTaskStatus): readonly [number, number] {
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[1] > 0
  ) {
    return [value[0], value[1]]
  }
  return status === 'done' ? [1, 1] : [0, 1]
}

/**
 * Compute effective priorities (explicit child priority overrides inherited parent priority),
 * matching `@deepseek-ai/dsh-timeline/src/tasks.ts`.
 */
function resolveEffectivePriorities(tasks: readonly TimelineWireTask[]): ReadonlyMap<string, TimelinePriority | null> {
  const byId = new Map<string, TimelineWireTask>(tasks.map((task) => [task.id, task]))
  const resolved = new Map<string, TimelinePriority | null>()
  const visiting = new Set<string>()
  const visit = (task: TimelineWireTask): TimelinePriority | null => {
    if (resolved.has(task.id)) return resolved.get(task.id) ?? null
    if (visiting.has(task.id)) return null
    visiting.add(task.id)
    const own = normalizeTimelinePriority(task.priority)
    const parent = task.parent === null ? undefined : byId.get(task.parent)
    const priority = own ?? (parent === undefined ? null : visit(parent))
    visiting.delete(task.id)
    resolved.set(task.id, priority)
    return priority
  }
  for (const task of tasks) visit(task)
  return resolved
}

/**
 * Derive aggregate status for a tree or group using the same precedence as
 * `@deepseek-ai/dsh-timeline`'s `measureAll`: done > active > blocked > paused > pending.
 */
function deriveTreeStatus(tasks: readonly TimelineTaskSnapshot[]): TimelineTaskStatus {
  if (tasks.length === 0) return 'pending'
  const byParent = new Map<string | null, TimelineTaskSnapshot[]>()
  for (const task of tasks) {
    const siblings = byParent.get(task.parent)
    if (siblings === undefined) byParent.set(task.parent, [task])
    else siblings.push(task)
  }
  const visiting = new Set<string>()
  const combine = (states: readonly TimelineTaskStatus[]): TimelineTaskStatus => {
    if (states.length === 0) return 'pending'
    if (states.every((status) => status === 'done')) return 'done'
    if (states.includes('active')) return 'active'
    if (states.includes('blocked')) return 'blocked'
    if (states.includes('paused')) return 'paused'
    return 'pending'
  }
  const visit = (parentId: string | null): TimelineTaskStatus => {
    const children = byParent.get(parentId)
    if (children === undefined || children.length === 0) return 'pending'
    const states = children.map((child) => {
      if (visiting.has(child.id)) return child.status
      const grandChildren = byParent.get(child.id)
      if (grandChildren === undefined || grandChildren.length === 0) return child.status
      visiting.add(child.id)
      const derived = visit(child.id)
      visiting.delete(child.id)
      return derived
    })
    return combine(states)
  }
  return visit(null)
}

/** Read and normalize `@deepseek-ai/dsh-timeline`'s projection view when present. */
function readTimeline(values: AuthoritativeProjectionValues): TimelineSnapshot | null {
  const view: TimelineWireView | undefined = values.timeline
  if (view === undefined || view === null) return null

  const rawTrees = Array.isArray(view.trees) ? view.trees : []
  const rawAnnotations = Array.isArray(view.annotations) ? view.annotations : []
  const activeTreeId = typeof view.activeTreeId === 'string' && view.activeTreeId.length > 0 ? view.activeTreeId : null
  const error = typeof view.error === 'string' && view.error.trim().length > 0 ? view.error : null

  const trees: TimelineTreeSummary[] = []
  let activeTasks: TimelineTaskSnapshot[] = []
  let activeTreeStatus: TimelineTaskStatus | null = null

  for (const tree of rawTrees) {
    const rawTasks = Array.isArray(tree.tasks) ? tree.tasks : []
    const priorities = resolveEffectivePriorities(rawTasks)
    const liveTasks: TimelineTaskSnapshot[] = []
    for (const task of rawTasks) {
      const status = normalizeTimelineStatus(task.status)
      if (status === 'retired') continue
      liveTasks.push({
        id: task.id,
        parent: task.parent ?? null,
        title: typeof task.title === 'string' ? task.title : '',
        status,
        done: normalizeDonePair(task.done, status),
        priority: priorities.get(task.id) ?? null,
        note: typeof task.note === 'string' ? task.note : '',
        details: typeof task.details === 'string' ? task.details : '',
      })
    }

    const parentIds = new Set<string>(
      liveTasks.map((task) => task.parent).filter((parent): parent is string => parent !== null),
    )
    const leaves = liveTasks.filter((task) => !parentIds.has(task.id))
    const doneCount = leaves.filter((task) => task.status === 'done').length
    const pausedCount = leaves.filter((task) => task.status === 'paused').length
    const blockedCount = leaves.filter((task) => task.status === 'blocked').length
    const status = deriveTreeStatus(liveTasks)
    const active = tree.id === activeTreeId

    trees.push({
      id: tree.id,
      title: typeof tree.title === 'string' ? tree.title : '',
      description: typeof tree.description === 'string' ? tree.description : '',
      status,
      active,
      total: leaves.length,
      done: doneCount,
      unfinished: leaves.length - doneCount,
      paused: pausedCount,
      blocked: blockedCount,
    })

    if (active) {
      activeTasks = liveTasks
      activeTreeStatus = status
    }
  }

  const openAnnotations: TimelineAnnotationSnapshot[] = []
  let hasPendingPause = false

  for (const annotation of rawAnnotations) {
    if (annotation.control?.action === 'pause' && annotation.control.outcome === null) {
      hasPendingPause = true
    }
    const isOpen =
      annotation.reply === null &&
      (annotation.control === undefined || annotation.control.outcome === null)
    if (!isOpen) continue
    const target = annotation.target
    openAnnotations.push({
      id: annotation.id,
      targetKind: target.kind,
      ...(target.kind === 'tree' || target.kind === 'task' ? { targetTree: target.tree } : {}),
      ...(target.kind === 'task' ? { targetTask: target.task } : {}),
      ...(target.kind === 'report' ? { targetReport: target.report } : {}),
      text: typeof annotation.text === 'string' ? annotation.text : '',
      ...(annotation.control === undefined ? {} : { requestedAction: annotation.control.action }),
    })
  }

  if (trees.length === 0 && openAnnotations.length === 0 && !hasPendingPause && error === null) {
    return null
  }

  return {
    activeTreeId,
    activeTreeStatus,
    trees,
    activeTasks,
    openAnnotations,
    hasPendingPause,
    error,
  }
}

/**
 * Read the goal with its exact live-agent identity, or a diagnostic.
 *
 * The lookup is deliberately not routed through {@link optionalService}: an
 * unreadable goal service must surface as `goalError` (and thus as a prompt
 * diagnostic), not look like "this session has no goal".
 */
function readGoal(ctx: Context, agent: AgentView): GoalReadResult {
  try {
    const goals = ctx.get('goals') as GoalsService | undefined
    if (goals === undefined) return { goal: null }
    const goal = goals.get(agent)
    if (goal === undefined) return { goal: null }
    return {
      goal: {
        id: goal.id,
        revision: goal.revision,
        objective: goal.objective,
        phase: goal.phase,
        roundsStarted: goal.roundsStarted,
        maxGoalRounds: goal.maxGoalRounds,
        ...(goal.blockedReason === undefined ? {} : { blockedReason: goal.blockedReason }),
      },
    }
  } catch (error) {
    return {
      goal: null,
      goalError: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Read the native todo projection from the owning session. */
function readTodos(values: AuthoritativeProjectionValues): TodoSnapshot[] {
  const todos = values.todos
  return Array.isArray(todos) ? todos.map((todo) => ({ content: todo.content, status: todo.status })) : []
}

/** Read pending user questions (all still-answerable entries, read-only). */
function readQuestions(values: AuthoritativeProjectionValues): PendingQuestion[] {
  try {
    const active = values.userQuestions?.active
    if (!Array.isArray(active)) return []
    return active.map((question) => {
      const items: readonly PendingQuestionItem[] = Array.isArray(question.questions) ? question.questions : []
      return {
        callId: question.callId,
        state: question.state,
        questions: items.map((item) => ({
          id: item.id,
          question: item.question,
          ...(item.header === undefined ? {} : { header: item.header }),
        })),
      }
    })
  } catch {
    return []
  }
}

/** Read jobs owned by this exact session that are still running. */
export function readRunningJobs(ctx: Context, agent: AgentView): RunningJobSnapshot[] {
  try {
    const jobs = optionalService<JobsService>(ctx, 'jobs')
    if (jobs === undefined) return []
    return jobs
      .list(agent.id)
      .filter((job) => job.owner === agent.id && (job.status === 'running' || job.status === 'stopping'))
      .map((job) => ({ id: job.id, kind: job.kind, label: job.label, status: job.status }))
  } catch {
    return []
  }
}

/** Read live child agents of this agent that are currently running a turn. */
export function readRunningChildren(ctx: Context, agent: AgentView): RunningChildSnapshot[] {
  try {
    const agents = optionalService<AgentsService>(ctx, 'agents')
    if (agents === undefined) return []
    const all = agents.list()
    const byId = new Map<string, AgentView>(all.map((candidate) => [candidate.id, candidate]))
    const running: RunningChildSnapshot[] = []
    for (const candidate of all) {
      if (candidate.id === agent.id || candidate.status !== 'running') continue
      let cursor: AgentView | undefined = candidate
      let depth = 0
      let matched = false
      const seen = new Set<string>()
      while (cursor !== undefined && depth < 64) {
        const parentId = cursor.session?.header?.parentSession
        if (parentId === undefined) break
        depth += 1
        if (parentId === agent.id) {
          matched = true
          break
        }
        if (seen.has(parentId)) break
        seen.add(parentId)
        cursor = byId.get(parentId)
      }
      if (matched) {
        running.push({
          id: candidate.id,
          depth,
          ...(candidate.session?.header?.agentPreset === undefined
            ? {}
            : { label: `child preset ${candidate.session.header.agentPreset}` }),
        })
      }
    }
    return running
  } catch {
    return []
  }
}

/**
 * Collect the authoritative state injected into an enhanced summary.
 *
 * The projection lookup is deliberately not routed through
 * {@link optionalService}: an unreadable registered projection must fail the
 * whole collection instead of masquerading as "no pending work".
 *
 * @param ctx - engine context.
 * @param agent - target live agent.
 * @returns state.
 */
export function collectAuthoritativeState(ctx: Context, agent: AgentView): AuthoritativeState {
  const { goal, goalError } = readGoal(ctx, agent)
  // Read the public DSH 0.3 projection wire views at one synchronous cut.
  let values: AuthoritativeProjectionValues = {}
  const projections = ctx.get('sessionProjections') as SessionProjectionsService | undefined
  if (projections !== undefined) {
    values = projections.getProjections(agent.session, new Set(['todos', 'userQuestions', 'timeline'])).values
  }
  return {
    goal,
    ...(goalError === undefined ? {} : { goalError }),
    timeline: readTimeline(values),
    todos: readTodos(values),
    questions: readQuestions(values),
    jobs: readRunningJobs(ctx, agent),
    children: readRunningChildren(ctx, agent),
  }
}

/**
 * Reasons the handoff mode must NOT schedule an automatic continuation.
 * An empty array means continuing is allowed by the read-only state.
 *
 * @param ctx - engine context.
 * @param agent - target live agent.
 * @returns blockers plus collected state.
 */
export function handoffContinuationBlockers(ctx: Context, agent: AgentView): ContinuationGuard {
  const state = collectAuthoritativeState(ctx, agent)
  const blockers: string[] = []
  if (agent.status !== 'idle') blockers.push(`agent status is ${String(agent.status)}, not idle`)
  const inbox = agent.inbox
  if (inbox !== undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) {
    blockers.push('the agent has queued input; that input owns the next turn')
  }
  if (state.goal !== null && (state.goal.phase === 'paused' || state.goal.phase === 'blocked')) {
    blockers.push(`the goal is ${state.goal.phase}; a handoff continuation must not resume it`)
  }
  if (state.timeline?.hasPendingPause) {
    blockers.push('a Timeline pause request is pending; a handoff continuation must not override it')
  } else if (state.timeline?.activeTreeStatus === 'paused') {
    blockers.push('the active Timeline task tree is paused; a handoff continuation must not resume it')
  }
  if (state.questions.length > 0) blockers.push('a user question is still pending')
  if (state.jobs.length > 0) blockers.push('a background job owned by this session is still running')
  if (state.children.length > 0) blockers.push('a child agent is still running')
  return { blockers, state }
}
