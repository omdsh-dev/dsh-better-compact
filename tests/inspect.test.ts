import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { readConfig } from '../src/config.ts'
import {
  HANDOFF_CHECKPOINT_FRAMING_TOKENS,
  InspectError,
  NATIVE_CHECKPOINT_FRAMING_TOKENS,
  buildBudgetPreview,
  checkpointFramingTokensForConfig,
  inspectPlugin,
  projectLastCompaction,
} from '../src/inspect.ts'
import type { InspectCompanion, ModelInfoFace } from '../src/inspect.ts'
import {
  markSummaryEnd,
  markSummaryStart,
  recordCompactionFailure,
  resetLiveRegistry,
} from '../src/live.ts'
import { SUMMARY_PREFIX, frameHandoffSummary } from '../src/prompts.ts'
import type { ConfigSnapshot } from '../src/shared/contract.ts'

const text = (value: string) => [{ type: 'text' as const, text: value }]

/** Type the loose log-event fixtures; every assertion still reads real fields. */
function event(type: string, data: unknown, seq: number, time = seq * 10) {
  return { type, seq, time, data } as unknown as import('@deepseek-ai/dsh-session').SessionEvent
}

const sessionOf = (value: unknown) => value as Session
const measurementOf = (value: unknown) => value as TokenMeasurement
const configOf = (value: unknown) => value as ConfigSnapshot

const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

function fakeSession(
  events: readonly import('@deepseek-ai/dsh-session').SessionEvent[],
  header?: EpochHeader,
): Session {
  return sessionOf({
    id: 'session-1',
    seq: events.length,
    surface: {
      nodes: events.filter((item) => SURFACE_TYPES.has(item.type)).map((item) => item.seq),
      replaceGeneration: 0,
      contentGeneration: 0,
    },
    eventAt: (seq: number) => events[Number(seq)],
    requestHeader: () => header,
  })
}

function normalized(partial: Record<string, unknown> = {}): ConfigSnapshot {
  return configOf(readConfig({
    mode: 'handoff',
    headroomTokens: 100,
    thresholdRatio: 0.5,
    retainRatio: 0.1,
    maxTokens: 50,
    ...partial,
  }))
}

function eventsOfSession(session: Session) {
  const events: import('@deepseek-ai/dsh-session').SessionEvent[] = []
  for (let seq = 0; seq < session.seq; seq += 1) events.push(session.eventAt(seq as SessionSeq)!)
  return events
}

test('projectLastCompaction reports a completed handoff compaction with SUMMARY_PREFIX framing (both pre and post placement)', () => {
  resetLiveRegistry()
  const framedContent = frameHandoffSummary([{ type: 'text', text: 'Structured summary' }])
  const events = [
    event('compaction/start', { compactionId: 'c1', turn: null }, 0, 100),
    event(
      'compaction/summary',
      {
        compactionId: 'c1',
        summary: text('Structured summary'),
        shadowedRange: { start: 1, end: 2 },
        shadowedSeqs: [1, 2],
        shadowedTokenCount: 1234,
        provider: 'p',
        model: 'm',
        usage: { cacheReadTokens: 11, cacheWriteTokens: 22 },
      },
      1,
      140,
    ),
    // Empty developer/message placeholder (handoff placement when tail exists)
    event(
      'developer/message',
      {
        turn: 0,
        step: 0,
        message: { role: 'developer', id: 'd1', content: [], source: { kind: 'compact-checkpoint', compactionId: 'c1' } },
      },
      2,
      145,
    ),
    event(
      'user/message',
      {
        role: 'user',
        id: 'u1',
        content: framedContent,
        source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      },
      3,
      150,
    ),
    event('compaction/end', { compactionId: 'c1', turn: null }, 4, 180),
  ]
  const record = projectLastCompaction(events, 'session-1')!
  assert.equal(record.id, 'c1')
  assert.equal(record.trigger, 'manual')
  assert.equal(record.status, 'completed')
  assert.equal(record.mode, 'handoff')
  assert.equal(record.beforeTokens, 1234)
  assert.equal(typeof record.afterTokens, 'number')
  assert.ok((record.afterTokens ?? 0) > 0)
  assert.equal(record.durationMs, 80)
  assert.equal(record.cacheReadTokens, 11)
  assert.equal(record.cacheWriteTokens, 22)
  assert.equal(record.error, null)
})

test('projectLastCompaction detects custom mode when customSummaryPrefix matches checkpoint', () => {
  resetLiveRegistry()
  const framed = frameHandoffSummary([{ type: 'text', text: 'Custom body' }], 'MY CUSTOM PREFIX:')
  const events = [
    event('compaction/start', { compactionId: 'c-custom', turn: null }, 0, 10),
    event(
      'compaction/summary',
      { compactionId: 'c-custom', summary: text('Custom body'), shadowedTokenCount: 500 },
      1,
      20,
    ),
    event(
      'user/message',
      { role: 'user', id: 'u-c', content: framed, source: { kind: 'compact-checkpoint', compactionId: 'c-custom' } },
      2,
      30,
    ),
    event('compaction/end', { compactionId: 'c-custom', turn: null }, 3, 40),
  ]
  const record = projectLastCompaction(events, 'session-1', { customSummaryPrefix: 'MY CUSTOM PREFIX:' })!
  assert.equal(record.mode, 'custom')
})

test('projectLastCompaction distinguishes automatic, failed, cancelled, running and persistence-error', () => {
  resetLiveRegistry()
  const automatic = projectLastCompaction(
    [
      event('compaction/start', { compactionId: 'c2', turn: 3 }, 0, 10),
      event('compaction/end', { compactionId: 'c2', turn: 3, error: 'provider failed' }, 1, 20),
    ],
    'session-1',
  )!
  assert.equal(automatic.trigger, 'automatic')
  assert.equal(automatic.status, 'failed')
  assert.equal(automatic.error, 'provider failed')
  assert.equal(automatic.mode, null)
  assert.equal(automatic.beforeTokens, null)

  const cancelled = projectLastCompaction(
    [
      event('compaction/start', { compactionId: 'c3', turn: null }, 0, 10),
      event('compaction/end', { compactionId: 'c3', turn: null, error: 'This operation was aborted' }, 1, 20),
    ],
    'session-1',
  )!
  assert.equal(cancelled.status, 'cancelled')

  const start = event('compaction/start', { compactionId: 'c4', turn: null }, 0, 10)
  const runningSession = fakeSession([start])
  markSummaryStart(runningSession, 'agentic-handoff')
  const running = projectLastCompaction([start], 'session-1')!
  assert.equal(running.status, 'running')
  assert.equal(running.mode, 'agentic-handoff')
  markSummaryEnd('session-1')
  const orphaned = projectLastCompaction([start], 'session-1')!
  assert.equal(orphaned.status, 'failed')

  const session = fakeSession([
    event('compaction/start', { compactionId: 'c5', turn: null }, 0, 10),
    event(
      'compaction/summary',
      { compactionId: 'c5', summary: text('plain unknown'), shadowedTokenCount: 1 },
      1,
      20,
    ),
    event(
      'user/message',
      { role: 'user', id: 'u', content: text('x'), source: { kind: 'compact-checkpoint', compactionId: 'c5' } },
      2,
      30,
    ),
    event('compaction/end', { compactionId: 'c5', turn: null }, 3, 40),
  ])
  recordCompactionFailure(session, 'persistence-error', 'flush failed')
  const persistence = projectLastCompaction(eventsOfSession(session), 'session-1')!
  assert.equal(persistence.status, 'persistence-error')
  assert.equal(persistence.error, 'flush failed')
  assert.equal(persistence.mode, null)
})

test('projectLastCompaction surfaces a recorded failure on an open bracket', () => {
  resetLiveRegistry()
  const events = [event('compaction/start', { compactionId: 'c9', turn: null }, 0, 10)]
  const session = fakeSession(events)
  recordCompactionFailure(session, 'failed', 'simulated append failure', 'c9')
  const record = projectLastCompaction(events, 'session-1')!
  assert.equal(record.status, 'failed')
  assert.equal(record.error, 'simulated append failure')
  assert.equal(record.mode, null)
})

test('projectLastCompaction returns null when no compaction exists', () => {
  resetLiveRegistry()
  assert.equal(projectLastCompaction([], 'session-1'), null)
  assert.equal(projectLastCompaction([event('turn/start', { turn: 1 }, 0)], 'session-1'), null)
})

function fakeBudgetCtx(measurement: TokenMeasurement, info: ModelInfoFace | undefined) {
  return {
    get: (name: string) => {
      if (name === 'tokenMeter') return { measure: () => measurement }
      if (name === 'llm') return { resolveModelInfo: async () => info, stream: () => { throw new Error('stream must not run') } }
      return undefined
    },
  }
}

test('buildBudgetPreview uses mode-appropriate checkpoint framing tokens and reports budget accurately', () => {
  const header = { config: { provider: 'p', model: 'm', maxTokens: 20 }, tools: [] }
  const events = [
    event('request/header', { header, reason: 'initial' }, 0),
    event('system/message', { role: 'system', content: text('sys') }, 1),
    event('user/message', { role: 'user', id: 'u1', content: text('a'), source: { kind: 'user' } }, 2),
    event('user/message', { role: 'user', id: 'u2', content: text('b'), source: { kind: 'user' } }, 3),
    event('user/message', { role: 'user', id: 'u3', content: text('c'), source: { kind: 'user' } }, 4),
  ]
  const session = fakeSession(events, header)
  const measurement = measurementOf({
    nodes: [
      { seq: 1, tokens: 10, heuristicTokens: 10 },
      { seq: 2, tokens: 100, heuristicTokens: 100 },
      { seq: 3, tokens: 100, heuristicTokens: 100 },
      { seq: 4, tokens: 100, heuristicTokens: 100 },
    ],
    totalTokens: 310,
    surfaceTokens: 310,
    baseline: { kind: 'estimated', tokens: 0 },
  })
  const activeConfig = normalized({ mode: 'handoff' })
  const info = { provider: 'p', id: 'm', name: 'm', context: { contextWindow: 1000 }, defaultMaxTokens: 20 }
  const { budget, preview } = buildBudgetPreview({
    ctx: fakeBudgetCtx(measurement, info),
    session,
    events,
    activeConfig,
    measurement,
    modelInfo: info,
  })
  assert.deepEqual(budget, {
    target: { provider: 'p', model: 'm' },
    contextWindow: 1000,
    reservedCompletionTokens: 20,
    messageBudgetTokens: 980,
    headroomTokens: 100,
    pressureBudgetTokens: 880,
    ratioThresholdTokens: 500,
    currentTokens: 310,
    measurement: 'estimated',
    fixedTokens: 10,
    thresholdTokens: 500,
    retainTokens: 98,
    summaryMaxTokens: 50,
  })
  assert.equal(preview!.beforeTokens, 310)
  assert.equal(preview!.retainedTokens, 100)
  assert.equal(preview!.replacedTokens, 200)
  assert.equal(preview!.checkpointFramingTokens, HANDOFF_CHECKPOINT_FRAMING_TOKENS)
  assert.equal(preview!.rangeStart, 2)
  assert.equal(preview!.rangeEnd, 3)
  assert.equal(preview!.afterUpperBoundTokens, 160 + HANDOFF_CHECKPOINT_FRAMING_TOKENS)
  assert.match(preview!.reason!, /below the automatic trigger 500/)

  // Native mode uses NATIVE_CHECKPOINT_FRAMING_TOKENS.
  const nativePreview = buildBudgetPreview({
    ctx: fakeBudgetCtx(measurement, info),
    session,
    events,
    activeConfig: normalized({ mode: 'native' }),
    measurement,
    modelInfo: info,
  })
  assert.equal(nativePreview.preview!.checkpointFramingTokens, NATIVE_CHECKPOINT_FRAMING_TOKENS)
  assert.equal(nativePreview.preview!.afterUpperBoundTokens, 160 + NATIVE_CHECKPOINT_FRAMING_TOKENS)

  // Custom prefix uses custom framing overhead.
  const customCfg = normalized({ mode: 'custom', customPrompt: 'Summarize', customSummaryPrefix: 'SHORT:' })
  const customFraming = checkpointFramingTokensForConfig(customCfg)
  assert.ok(customFraming < HANDOFF_CHECKPOINT_FRAMING_TOKENS)
  const customPreview = buildBudgetPreview({
    ctx: fakeBudgetCtx(measurement, info),
    session,
    events,
    activeConfig: customCfg,
    measurement,
    modelInfo: info,
  })
  assert.equal(customPreview.preview!.checkpointFramingTokens, customFraming)

  const disabled = buildBudgetPreview({
    ctx: fakeBudgetCtx(measurement, info),
    session,
    events,
    activeConfig: normalized({ auto: false }),
    measurement,
    modelInfo: info,
  })
  assert.match(disabled.preview!.reason!, /automatic compaction is disabled \(auto=false\)/)
})

test('buildBudgetPreview reports unknown capacity and no safe range without inventing numbers', () => {
  const events = [event('user/message', { role: 'user', id: 'u', content: text('a') }, 0)]
  const session = fakeSession(events, undefined)
  const measurement = measurementOf({
    nodes: [{ seq: 0, tokens: 10, heuristicTokens: 10 }],
    totalTokens: 10,
    surfaceTokens: 10,
    baseline: { kind: 'none' },
  })
  const activeConfig = normalized()
  const first = buildBudgetPreview({
    ctx: fakeBudgetCtx(measurement, undefined),
    session,
    events,
    activeConfig,
    measurement,
    modelInfo: undefined,
  })
  assert.equal(first.budget.target, null)
  assert.equal(first.budget.contextWindow, null)
  assert.equal(first.budget.thresholdTokens, null)
  assert.equal(first.preview!.afterUpperBoundTokens, null)
  assert.match(first.preview!.reason!, /no routed request/)

  const header = { config: { provider: 'p', model: 'm' } }
  const routedEvents = [
    event('request/header', { header, reason: 'initial' }, 0),
    event('user/message', { role: 'user', id: 'u', content: text('a') }, 1),
  ]
  const routedMeasurement = measurementOf({
    nodes: [{ seq: 1, tokens: 10, heuristicTokens: 10 }],
    totalTokens: 10,
    surfaceTokens: 10,
    baseline: { kind: 'none' },
  })
  const second = buildBudgetPreview({
    ctx: {},
    session: fakeSession(routedEvents, header),
    events: routedEvents,
    activeConfig,
    measurement: routedMeasurement,
    modelInfo: { provider: 'p', id: 'm', name: 'm', context: { contextWindow: 1000 } },
  })
  assert.equal(second.budget.thresholdTokens, 500)
  assert.equal(second.preview!.rangeStart, null)
  assert.match(second.preview!.reason!, /no safe compactable range/)
})

function companionFor(config: ConfigSnapshot): InspectCompanion {
  return {
    snapshot: () => config,
    current: () => config,
  }
}

test('inspectPlugin without a session returns only plugin state with handoffContinuation: null', async () => {
  const config = normalized()
  const payload = await inspectPlugin({ get: () => undefined }, companionFor(config), null)
  assert.deepEqual(payload, {
    activeConfig: config,
    requiresReload: false,
    sessionId: null,
    engine: null,
    diagnostics: [],
    budget: null,
    preview: null,
    lastCompaction: null,
    handoffContinuation: null,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload)
})

test('inspectPlugin distinguishes a saved value from the active snapshot', async () => {
  const active = normalized({ mode: 'handoff' })
  const live = normalized({ mode: 'native' })
  const payload = await inspectPlugin({ get: () => undefined }, {
    snapshot: () => active,
    current: () => live,
  }, null)
  assert.equal(payload.requiresReload, true)
  assert.equal(payload.activeConfig.mode, 'handoff')
})

test('inspectPlugin inspects a live session without calling LLM and keeps handoffContinuation null', async () => {
  resetLiveRegistry()
  const events = [
    event('request/header', { header: { config: { provider: 'p', model: 'm', maxTokens: 20 }, tools: [] }, reason: 'initial' }, 0),
    event('system/message', { role: 'system', content: text('sys') }, 1),
    event('user/message', { role: 'user', id: 'u1', content: text('a'), source: { kind: 'user' } }, 2),
    event('user/message', { role: 'user', id: 'u2', content: text('b'), source: { kind: 'user' } }, 3),
    event('user/message', { role: 'user', id: 'u3', content: text('c'), source: { kind: 'user' } }, 4),
    event('compaction/start', { compactionId: 'c1', turn: null }, 5),
    event('compaction/summary', {
      compactionId: 'c1',
      summary: text('Handoff summary text'),
      shadowedTokenCount: 10,
    }, 6),
    event('user/message', {
      role: 'user',
      id: 'u4',
      content: text(`${SUMMARY_PREFIX}\n\n<compacted-summary>\nHandoff summary text\n</compacted-summary>`),
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    }, 7),
    event('compaction/end', { compactionId: 'c1', turn: null }, 8),
  ]
  const surface = [1, 2, 3, 4, 7]
  const session = sessionOf({
    id: 'session-1',
    seq: events.length,
    surface: { nodes: surface, replaceGeneration: 1, contentGeneration: 1 },
    eventAt: (seq: number) => events[Number(seq)],
    requestHeader: () => (events[0] as any).data.header,
  })
  const measurement = measurementOf({
    nodes: [
      { seq: 1, tokens: 10, heuristicTokens: 10 },
      { seq: 2, tokens: 400, heuristicTokens: 400 },
      { seq: 3, tokens: 400, heuristicTokens: 400 },
      { seq: 4, tokens: 400, heuristicTokens: 400 },
      { seq: 7, tokens: 20, heuristicTokens: 20 },
    ],
    totalTokens: 1230,
    surfaceTokens: 1230,
    baseline: { kind: 'usage', tokens: 0 },
  })
  const info = { provider: 'p', id: 'm', name: 'm', context: { contextWindow: 1000 }, defaultMaxTokens: 20 }
  let measured = 0
  let streamed = 0
  const ctx = {
    get: (name: string) => {
      if (name === 'agents') return { get: () => ({ id: 'session-1', session }) }
      if (name === 'tokenMeter') return { measure: () => { measured += 1; return measurement } }
      if (name === 'llm') return { resolveModelInfo: async () => info, stream: () => { streamed += 1 } }
      return undefined
    },
  }
  const payload = await inspectPlugin(ctx, companionFor(normalized()), 'session-1')
  assert.equal(measured, 1)
  assert.equal(streamed, 0)
  assert.equal(payload.sessionId, 'session-1')
  assert.equal(payload.budget!.measurement, 'measured')
  assert.equal(payload.lastCompaction!.mode, 'handoff')
  assert.equal(payload.lastCompaction!.status, 'completed')
  assert.equal(payload.lastCompaction!.trigger, 'manual')
  assert.equal(payload.preview!.checkpointFramingTokens, HANDOFF_CHECKPOINT_FRAMING_TOKENS)
  assert.equal(payload.preview!.afterUpperBoundTokens, 480 + HANDOFF_CHECKPOINT_FRAMING_TOKENS)
  assert.equal(payload.handoffContinuation, null)
})

test('inspectPlugin maps unknown, invisible and unavailable sessions', async () => {
  const config = normalized()
  const notFoundCtx = {
    get: (name: string) => {
      if (name === 'agents' || name === 'sessions') return { get: () => undefined }
      if (name === 'sessionQuery') {
        return {
          observeSession: async () => {
            const error = new Error('missing') as Error & { code?: string }
            error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
            throw error
          },
        }
      }
      return undefined
    },
  }
  await assert.rejects(
    () => inspectPlugin(notFoundCtx, companionFor(config), 'missing'),
    (error) => error instanceof InspectError && error.status === 404,
  )
  const unavailable = { get: () => undefined }
  await assert.rejects(
    () => inspectPlugin(unavailable, companionFor(config), 'missing'),
    (error) => error instanceof InspectError && error.status === 503,
  )
})

test('inspect flags a foreign preset engine and keeps only real-event lastCompaction', async () => {
  resetLiveRegistry()
  const events = [
    event('request/header', { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' }, 0),
    event('user/message', { role: 'user', id: 'u', content: text('a'), source: { kind: 'user' } }, 1),
    event('compaction/start', { compactionId: 'foreign-1', turn: null }, 2, 10),
    event('compaction/summary', {
      compactionId: 'foreign-1',
      summary: text('## Primary Request and Intent\n## Critical Context'),
      shadowedTokenCount: 30,
    }, 3, 20),
    event('user/message', {
      role: 'user',
      id: 'u2',
      content: text('ckpt'),
      source: { kind: 'compact-checkpoint', compactionId: 'foreign-1' },
    }, 4, 30),
    event('compaction/end', { compactionId: 'foreign-1', turn: null }, 5, 40),
  ]
  const session = fakeSession(events, { config: { provider: 'p', model: 'm' } })
  const agent = { id: 'session-1', session, ctx: {} }
  class NativeEngine {}
  const native = new NativeEngine()
  let measured = 0
  const ctx = {
    get: (name: string) => {
      if (name === 'agents') return { get: () => agent }
      if (name === 'agentPresets') return { serviceFor: () => native }
      if (name === 'compaction') return { constructor: { betterCompactEngine: true } }
      if (name === 'tokenMeter') return { measure: () => { measured += 1; return { nodes: [], totalTokens: 0, surfaceTokens: 0, baseline: { kind: 'none' } } } }
      return undefined
    },
  }
  const payload = await inspectPlugin(ctx, companionFor(normalized()), 'session-1')
  assert.equal(measured, 0)
  assert.equal(payload.engine!.owner, 'foreign-preset')
  assert.equal(payload.engine!.inspectApplies, false)
  assert.equal(payload.budget, null)
  assert.equal(payload.preview, null)
  assert.equal(payload.lastCompaction!.mode, 'native')
  assert.equal(payload.handoffContinuation, null)
})
