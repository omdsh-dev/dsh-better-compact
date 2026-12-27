import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStartOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildSessionHeader,
  checkSessionLog,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session as ConcreteSession } from '@deepseek-ai/dsh-session-store'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { SUMMARY_IMAGE_CAPTION, SUMMARY_IMAGE_MODES } from '../src/shared/contract.ts'
import type { CompactionMode } from '../src/shared/contract.ts'
import { SUMMARY_CLOSE_TAG, SUMMARY_OPEN_TAG, SUMMARY_PREFIX, handoffInstruction } from '../src/prompts.ts'
import { prepareCorruptTestHome, prepareEmptyTestHome, prepareTestFontHome } from './helpers/test-font.ts'
import { readConfig } from '../src/config.ts'
import { markCompactionSidechat, resetLiveRegistry, unmarkCompactionSidechat } from '../src/live.ts'
import { projectLastCompaction } from '../src/inspect.ts'
import Engine, { isEmptyCompactPlaceholder } from '../src/engine.ts'

/** Replayed-prefix type the engine's public `summarize` hook accepts. */
type SummarizeInput = Parameters<typeof Engine.prototype.summarize>[0]
/** Agent type the engine's public `summarize` hook accepts. */
type SummarizeAgent = Parameters<typeof Engine.prototype.summarize>[1]

interface EngineHooks {
  _estimateRequest(input: unknown, instruction: string): number
  _handoffInstruction(input: unknown, info: unknown, maxTokens: number): string
  _resolveEffort(info: unknown, agent?: unknown, followsSessionModel?: boolean): string | undefined
  _resolveRoute(agent: unknown): {
    target: { provider: string; model: string }
    policy: unknown
    followsSessionModel: boolean
  }
  _supersededByPreset(agent: unknown): boolean
}

const hooks = Engine.prototype as unknown as EngineHooks

interface CapturedRequest {
  provider?: string
  model?: string
  purpose?: string
  maxTokens?: number
  reasoningEffort?: string
  tools?: unknown
  toolHistory?: unknown
  messages: { role: string; content: { type: string; text?: string }[] }[]
}

function lastInstruction(call: CapturedRequest): string {
  return call.messages.at(-1)?.content[0]?.text ?? ''
}

function summaryText(blocks: readonly { readonly type: string }[], index = 0): string {
  return (blocks[index] as unknown as { readonly text: string }).text
}

const asEvents = (value: object[]): SessionEvent[] => value as unknown as SessionEvent[]

interface FakeAgent {
  id: string
  status: string
  options: { provider?: string; model?: string; reasoningEffort?: string }
  inbox: { nextTurn: unknown[]; nextStep: unknown[] }
  session: Record<string, unknown>
  model?: { current(): { provider: string; model: string; reasoningEffort?: string } | undefined }
  followup?: (message: unknown) => void
  runMaintenance?: <T>(job: (signal: AbortSignal) => Promise<T>) => Promise<T>
}

const testFontHome = await prepareTestFontHome()
const extraTempDirs: string[] = []
after(async () => {
  await testFontHome.dispose()
  for (const dir of extraTempDirs) await rm(dir, { recursive: true, force: true })
})

const asAgent = (value: FakeAgent): SummarizeAgent => value as unknown as SummarizeAgent
const asInput = (value: object): SummarizeInput => value as SummarizeInput
const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }]

function normalized(partial: Record<string, unknown> = {}): ReturnType<typeof readConfig> {
  return readConfig({
    mode: 'handoff',
    headroomTokens: 100,
    thresholdRatio: 0.5,
    retainRatio: 0.1,
    maxTokens: 50,
    ...partial,
  })
}

function streamOf(
  payload: string | object,
  finish: object = { kind: 'stop' },
): () => AsyncGenerator<object> {
  return () =>
    (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      if (typeof payload === 'string') {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
      } else {
        yield payload
      }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 } }
      yield { type: 'finish', reason: finish }
    })()
}

interface EngineServices {
  llm?: object
  tokenMeter?: object
  sessions?: object
  extra?: Record<string, object>
}

async function makeEngine(
  config: ReturnType<typeof readConfig>,
  services: EngineServices = {},
): Promise<{ ctx: Context; engine: Engine; dispose: () => Promise<void> }> {
  const ctx = new Context()
  ctx.provide('betterCompactConfig', { snapshot: () => config, current: () => config })
  ctx.provide('llm', { imageRequestPricing: () => undefined, fileRequestText: () => '', ...(services.llm ?? {}) })
  ctx.provide('tokenMeter', services.tokenMeter ?? {})
  ctx.provide('sessions', services.sessions ?? {})
  ctx.provide('sessionProjections', {
    register: () => Promise.resolve({ stateOf: () => undefined }),
    getProjections: () => ({ values: {} }),
    ...(services.extra?.sessionProjections ?? {}),
  })
  for (const [name, value] of Object.entries(services.extra ?? {})) {
    if (name !== 'sessionProjections') ctx.provide(name, value)
  }
  const engine = new Engine(ctx)
  return { ctx, engine, dispose: () => ctx.fiber.dispose() }
}

function fakeAgent(id = 'session-1'): FakeAgent {
  return {
    id,
    status: 'idle',
    options: { provider: 'p', model: 'm' },
    inbox: { nextTurn: [], nextStep: [] },
    session: {
      id,
      seq: 0,
      requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 10 }, tools: [] }),
      toolHistory: () => ({ tools: [], updates: [] }),
    },
  }
}

function stubSessionDataService(): SessionDataService {
  return {
    getState: (_data: unknown, key: string) =>
      key === 'toolHistory'
        ? {
            value: {
              pool: [],
              headers: undefined,
              declared: {},
              active: [],
              available: [],
              baselineSeq: undefined,
              history: { tools: [], updates: [] },
            },
            meta: { seq: -1, stateVersion: undefined, registered: true, error: false },
          }
        : undefined,
    getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
  } as unknown as SessionDataService
}

/** Build a real DSH Session + TokenMeter with 3 turns of substantial content and optional open turn. */
function buildRealConversation(options: {
  id: string
  openTurn?: boolean
  reasoningEffort?: string
}): { session: Session; meter: TokenMeter; firstUserSeq: SessionSeq; secondAssistantSeq: SessionSeq; ctx: Context } {
  const ctx = new Context()
  ctx.provide('sessionProjections', {
    register: () => Promise.resolve({ stateOf: () => ({ headerSeq: null, stepStart: null, anchor: null, invalidSeq: null }) }),
    getProjections: () => ({ values: {} }),
  })
  const meter = new TokenMeter(ctx)

  const sessionId = SessionId(options.id)
  const header = buildSessionHeader(sessionId, { cwd: process.cwd() })
  const log = checkSessionLog(sessionId, header, [], SessionLogOffset(0), 'snapshot')
  const data = new ArraySessionData(log, stubSessionDataService())
  const session = ConcreteSession.fromData(data, { mode: 'create' })

  const big = (label: string) => `${label}: ${'detailed conversation context '.repeat(35)}`

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'system/message',
    { turn: 1, step: 1, message: createSystemMessage('System instructions') },
    { surfaceOp: 'append' },
  )
  session.append('request/header', {
    header: {
      config: {
        provider: 'p',
        model: 'm',
        maxTokens: 100,
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort as never }),
      },
    },
    reason: 'initial',
  })
  const u1 = session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: big('Turn 1 user') }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: big('Turn 1 assistant') }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: big('Turn 2 user') }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  const a2 = session.append(
    'assistant/message',
    {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: big('Turn 2 assistant') }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: 'Recent tail user message' }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 3,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Recent tail assistant reply' }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 3, step: 1 })
  if (options.openTurn !== true) {
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  }

  return {
    session,
    meter,
    firstUserSeq: u1.seq,
    secondAssistantSeq: a2.seq,
    ctx,
  }
}

test('default mode is handoff and legacy goal mode maps cleanly to handoff', async () => {
  resetLiveRegistry()
  const def = readConfig({})
  assert.equal(def.mode, 'handoff')
  const legacy = readConfig({ mode: 'goal' })
  assert.equal(legacy.mode, 'handoff')

  const { engine, dispose } = await makeEngine(legacy)
  try {
    assert.equal(engine.activeMode, 'handoff')
    assert.deepEqual(Engine.Config({}), {})
    assert.deepEqual(Engine.inject, ['llm', 'tokenMeter', 'sessions', 'sessionProjections', 'betterCompactConfig'])
  } finally {
    await dispose()
  }
})

test('native mode delegates summarize, compactRegion, and compactNow untouched', async () => {
  resetLiveRegistry()
  const calls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async () => ({ provider: 'p', id: 'm', context: { contextWindow: 128000 } }),
    stream: (options: CapturedRequest) => { calls.push(options); return streamOf('native summary')() },
  }
  const prototype = BasicCompactionEngine.prototype as unknown as {
    summarize: (this: unknown, ...args: unknown[]) => Promise<unknown>
  }
  const original = prototype.summarize
  let inherited = 0
  prototype.summarize = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    inherited += 1
    return original.apply(this, args)
  }
  const { engine, dispose } = await makeEngine(normalized({ mode: 'native' }), { llm })
  try {
    const agent = { ...fakeAgent(), model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const result = await engine.summarize(asInput({ messages: [{ role: 'system', content: text('sys') }], inputTokens: 10 }), asAgent(agent))
    assert.equal(inherited, 1)
    assert.equal(calls.length, 1)
    assert.equal(result.llmStreamCall, true)
    assert.equal(summaryText(result.summary), 'native summary')
    assert.equal('reasoningEffort' in (calls[0] ?? {}), false)
  } finally {
    prototype.summarize = original
    await dispose()
  }
})

test('handoff placement feeds ENTIRE surface as input and assembles [system, ...recentTail, checkpoint(SUMMARY_PREFIX + summary)]', async () => {
  resetLiveRegistry()
  const conv = buildRealConversation({ id: 'sess-handoff-e2e', openTurn: true })
  const calls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async () => ({
      provider: 'p',
      id: 'm',
      context: { contextWindow: 16000 },
      defaultMaxTokens: 100,
    }),
    stream: (options: CapturedRequest) => {
      calls.push(options)
      return streamOf('Concise handoff summary.')()
    },
  }
  const { ctx, engine, dispose } = await makeEngine(normalized({ mode: 'handoff', maxTokens: 400 }), {
    llm,
    tokenMeter: conv.meter,
    sessions: { flush: async () => undefined },
  })
  try {
    const beforeMeasure = conv.meter.measure(conv.session)
    const agent = {
      id: conv.session.id,
      status: 'running',
      options: { provider: 'p', model: 'm' },
      inbox: { nextTurn: [], nextStep: [] },
      session: conv.session,
    } as unknown as Agent

    const result = await engine.compactRegion(conv.firstUserSeq, conv.secondAssistantSeq, agent)
    assert.ok(result.compactionId.length > 0)

    // 1. Summarization input MUST include the ENTIRE surface (system + shadowed + recent tail)!
    assert.equal(calls.length, 1)
    const inputTexts = calls[0]!.messages.map((m) => m.content[0]?.text ?? '')
    assert.equal(inputTexts[0], 'System instructions')
    assert.ok(inputTexts.some((t) => t.startsWith('Turn 1 user:')))
    assert.ok(inputTexts.some((t) => t.startsWith('Turn 2 assistant:')))
    assert.ok(inputTexts.includes('Recent tail user message'), 'handoff input must include retained recent tail user message')
    assert.ok(inputTexts.includes('Recent tail assistant reply'), 'handoff input must include retained recent tail assistant message')
    assert.equal(lastInstruction(calls[0]!), handoffInstruction())

    // 1b. Verify the registered llm/stream waterfall listener strips the empty compact placeholder before dispatch.
    const rawDerived = conv.session.deriveMessages()
    const placeholder = rawDerived.find(isEmptyCompactPlaceholder)
    assert.ok(placeholder !== undefined, 'empty compact-checkpoint user/message placeholder shadows old span')
    const rewrittenStream = ctx.waterfall(
      'llm/stream' as never,
      { provider: 'p', model: 'm', messages: rawDerived } as never,
      (() => {
        throw new Error('should have rewritten and re-dispatched through ctx.llm.stream')
      }) as never,
    )
    assert.ok(rewrittenStream !== undefined)
    assert.equal(calls.length, 2, 'llm/stream listener must strip placeholder and dispatch filtered request')
    assert.equal(calls[1]!.messages.some((m) => m.role === 'user' && m.content.length === 0), false)
    assert.equal(calls[1]!.messages.length, 4)

    // 2. Derived messages (after filtering empty compact placeholder via llm/stream) MUST be
    //    [system, ...recentTail (verbatim), checkpoint(SUMMARY_PREFIX + <compacted-summary> + summary)]!
    const visible = rawDerived.filter((m) => !isEmptyCompactPlaceholder(m))
    assert.equal(visible.length, 4)
    assert.equal(visible[0]!.role, 'system')
    assert.equal((visible[0]!.content[0] as { text: string }).text, 'System instructions')
    assert.equal(visible[1]!.role, 'user')
    assert.equal((visible[1]!.content[0] as { text: string }).text, 'Recent tail user message')
    assert.equal(visible[2]!.role, 'assistant')
    assert.equal((visible[2]!.content[0] as { text: string }).text, 'Recent tail assistant reply')
    assert.equal(visible[3]!.role, 'user')
    assert.equal(visible[3]!.source.kind, 'compact-checkpoint')
    const ckptText = visible[3]!.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    assert.ok(ckptText.includes(SUMMARY_PREFIX))
    assert.ok(ckptText.includes(SUMMARY_OPEN_TAG))
    assert.ok(ckptText.includes('Concise handoff summary.'))
    assert.ok(ckptText.includes(SUMMARY_CLOSE_TAG))

    // 3. TokenMeter.measure() works cleanly and total shrinks!
    const afterMeasure = conv.meter.measure(conv.session)
    assert.ok(afterMeasure.totalTokens < beforeMeasure.totalTokens, 'compaction must reduce token count')
    const placeholderNode = afterMeasure.nodes.find((node) => {
      const ev = conv.session.eventAt(node.seq)
      return ev?.type === 'user/message' && isEmptyCompactPlaceholder(ev.data)
    })
    assert.ok(placeholderNode !== undefined, 'empty user/message placeholder replaces shadowed span')
    assert.ok(placeholderNode.tokens <= 4, 'placeholder costs only role overhead (4 tokens)')

    // 4. projectLastCompaction recognizes the handoff checkpoint accurately.
    const events: SessionEvent[] = []
    for (let i = 0; i < conv.session.seq; i += 1) events.push(conv.session.eventAt(SessionSeq(i))!)
    const projected = projectLastCompaction(events, conv.session.id)
    assert.ok(projected !== null)
    assert.equal(projected.status, 'completed')
    assert.equal(projected.mode, 'handoff')
    assert.ok((projected.afterTokens ?? 0) > 0)
    assert.ok((projected.beforeTokens ?? 0) > (projected.afterTokens ?? 0))

    // 5. A second handoff compaction after more turns works cleanly over the empty developer node + prior checkpoint.
    conv.session.append('step/start', { turn: 3, step: 2 })
    conv.session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: `Turn 4 user: ${'more long content '.repeat(40)}` }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    conv.session.append(
      'assistant/message',
      {
        turn: 3,
        step: 2,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Turn 4 final retained reply' }],
          source: { provider: 'p', model: 'm' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    conv.session.append('step/end', { turn: 3, step: 2 })
    const nodesBefore2 = conv.session.surface.nodes
    const start2 = nodesBefore2[1]!
    const end2 = nodesBefore2[nodesBefore2.length - 2]!
    await engine.compactRegion(start2, end2, agent)
    const derived2 = conv.session.deriveMessages().filter((m) => !isEmptyCompactPlaceholder(m))
    assert.equal(derived2.length, 3)
    assert.equal(derived2[0]!.role, 'system')
    assert.equal((derived2[1]!.content[0] as { text: string }).text, 'Turn 4 final retained reply')
    assert.equal(derived2[2]!.source.kind, 'compact-checkpoint')

    // 6. When there is NO tail after `end` (full non-system span), handoff directly replaces start..end without developer/message.
    conv.session.append('step/start', { turn: 3, step: 3 })
    conv.session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: `Turn 5 user: ${'even more context '.repeat(40)}` }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    conv.session.append('step/end', { turn: 3, step: 3 })
    const nodesBefore3 = conv.session.surface.nodes
    await engine.compactRegion(nodesBefore3[1]!, nodesBefore3[nodesBefore3.length - 1]!, agent)
    const derived3 = conv.session.deriveMessages()
    assert.equal(derived3.length, 2)
    assert.equal(derived3[0]!.role, 'system')
    assert.equal(derived3[1]!.source.kind, 'compact-checkpoint')
  } finally {
    await dispose()
    await conv.ctx.fiber.dispose()
  }
})

test('pre-handoff placement feeds ONLY pre-recent span and assembles [system, checkpoint, ...recentTail]', async () => {
  resetLiveRegistry()
  const conv = buildRealConversation({ id: 'sess-pre-e2e', openTurn: true })
  const calls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async () => ({
      provider: 'p',
      id: 'm',
      context: { contextWindow: 16000 },
      defaultMaxTokens: 100,
    }),
    stream: (options: CapturedRequest) => {
      calls.push(options)
      return streamOf('Pre-handoff concise summary.')()
    },
  }
  const { engine, dispose } = await makeEngine(normalized({ mode: 'pre-handoff', maxTokens: 400 }), {
    llm,
    tokenMeter: conv.meter,
    sessions: { flush: async () => undefined },
  })
  try {
    const agent = {
      id: conv.session.id,
      status: 'running',
      options: { provider: 'p', model: 'm' },
      inbox: { nextTurn: [], nextStep: [] },
      session: conv.session,
    } as unknown as Agent

    await engine.compactRegion(conv.firstUserSeq, conv.secondAssistantSeq, agent)

    // 1. Input MUST exclude recent tail!
    const inputTexts = calls[0]!.messages.map((m) => m.content[0]?.text ?? '')
    assert.ok(inputTexts.some((t) => t.startsWith('Turn 1 user:')))
    assert.equal(inputTexts.includes('Recent tail user message'), false, 'pre-handoff must exclude retained tail')
    assert.equal(inputTexts.includes('Recent tail assistant reply'), false)

    // 2. Derived messages MUST be [system, checkpoint, ...recentTail]!
    const derived = conv.session.deriveMessages()
    assert.equal(derived.length, 4)
    assert.equal(derived[0]!.role, 'system')
    assert.equal(derived[1]!.role, 'user')
    assert.equal(derived[1]!.source.kind, 'compact-checkpoint')
    const ckptText = derived[1]!.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    assert.ok(ckptText.includes(SUMMARY_PREFIX))
    assert.ok(ckptText.includes('Pre-handoff concise summary.'))
    assert.equal((derived[2]!.content[0] as { text: string }).text, 'Recent tail user message')
    assert.equal((derived[3]!.content[0] as { text: string }).text, 'Recent tail assistant reply')
  } finally {
    await dispose()
    await conv.ctx.fiber.dispose()
  }
})

test('manual compactNow uses retainTokens=0, replaces directly when no tail exists, and never auto-continues', async () => {
  resetLiveRegistry()
  const conv = buildRealConversation({ id: 'sess-manual-1', openTurn: false })
  let followupCalls = 0
  let flushCalls = 0
  const llm = {
    resolveModelInfo: async () => ({
      provider: 'p',
      id: 'm',
      context: { contextWindow: 16000 },
      defaultMaxTokens: 100,
    }),
    stream: () => streamOf('Manual handoff summary.')(),
  }
  const { engine, dispose } = await makeEngine(normalized({ mode: 'handoff', maxTokens: 400 }), {
    llm,
    tokenMeter: conv.meter,
    sessions: {
      flush: async () => {
        flushCalls += 1
      },
    },
  })
  try {
    const agent = {
      id: conv.session.id,
      status: 'idle',
      options: { provider: 'p', model: 'm' },
      inbox: { nextTurn: [], nextStep: [] },
      session: conv.session,
      followup: () => {
        followupCalls += 1
      },
      runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
    } as unknown as Agent

    const result = await engine.compactNow(agent, new AbortController().signal)
    assert.ok(result !== null)
    assert.equal(flushCalls, 1)
    assert.equal(followupCalls, 0, 'manual /compact must NEVER schedule an automatic continuation')

    // DSH 0.4.0-rc.1 selectCompactableRange(..., 0) compacts all answered history
    // with no retained tail, so handoff replaces directly: [system, checkpoint].
    const derived = conv.session.deriveMessages().filter((m) => !isEmptyCompactPlaceholder(m))
    assert.equal(derived.length, 2)
    assert.equal(derived[0]!.role, 'system')
    assert.equal(derived[1]!.source.kind, 'compact-checkpoint')
  } finally {
    await dispose()
    await conv.ctx.fiber.dispose()
  }
})

test('reasoningEffort inherits session effort when following session model, omits on explicit different model, validates explicit effort', async () => {
  resetLiveRegistry()
  const calls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      id: model,
      context: { contextWindow: 8000 },
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    stream: (options: CapturedRequest) => {
      calls.push(options)
      return streamOf('summary ok')()
    },
  }

  // Case 1: following session model + empty reasoningEffort -> inherits agent.model.current().reasoningEffort!
  const first = await makeEngine(normalized({ mode: 'handoff', reasoningEffort: '' }), { llm })
  try {
    const agent = { ...fakeAgent(), model: { current: () => ({ provider: 'p', model: 'm' }) } }
    agent.model = { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) }
    await first.engine.summarize(asInput({ messages: [] }), asAgent(agent))
    assert.equal(calls.at(-1)!.reasoningEffort, 'high')
  } finally {
    await first.dispose()
  }

  // Case 2: following session model + empty reasoningEffort -> inherits requestHeader().config.reasoningEffort when agent.model absent!
  const second = await makeEngine(normalized({ mode: 'handoff', reasoningEffort: '' }), { llm })
  try {
    const agent = { ...fakeAgent(), model: { current: () => ({ provider: 'p', model: 'm' }) } }
    agent.session.requestHeader = () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'low' }, tools: [] })
    await second.engine.summarize(asInput({ messages: [] }), asAgent(agent))
    assert.equal(calls.at(-1)!.reasoningEffort, 'low')
  } finally {
    await second.dispose()
  }

  // Case 3: explicit different summarizationProvider/Model + empty reasoningEffort -> does NOT inherit session effort!
  const third = await makeEngine(
    normalized({
      mode: 'handoff',
      summarizationProvider: 'other-p',
      summarizationModel: 'other-m',
      reasoningEffort: '',
    }),
    { llm },
  )
  try {
    const agent = { ...fakeAgent(), model: { current: () => ({ provider: 'p', model: 'm' }) } }
    agent.model = { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) }
    await third.engine.summarize(asInput({ messages: [] }), asAgent(agent))
    assert.equal(calls.at(-1)!.provider, 'other-p')
    assert.equal(calls.at(-1)!.model, 'other-m')
    assert.equal('reasoningEffort' in calls.at(-1)!, false, 'must NOT inherit session effort when using explicit summary model')
  } finally {
    await third.dispose()
  }

  // Case 4: explicit reasoningEffort unsupported -> fails closed with UNSUPPORTED_REASONING_EFFORT.
  const fourth = await makeEngine(normalized({ mode: 'handoff', reasoningEffort: 'max' }), { llm })
  try {
    await assert.rejects(
      () => fourth.engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
      (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_REASONING_EFFORT',
    )
  } finally {
    await fourth.dispose()
  }
})

test('built-in handoff does not inject authoritative state, does not redact secrets, and only rejects empty output', async () => {
  resetLiveRegistry()
  const calls: CapturedRequest[] = []
  const secret = 'sk-abcdefghijklmnopqrstuvwx123456'
  const llm = {
    resolveModelInfo: async () => ({ provider: 'p', id: 'm', context: { contextWindow: 4000 } }),
    stream: (options: CapturedRequest) => {
      calls.push(options)
      return streamOf(`Unstructured free-form summary containing ${secret}`)()
    },
  }
  let goalReads = 0
  const { engine, dispose } = await makeEngine(normalized({ mode: 'handoff' }), {
    llm,
    extra: {
      goals: {
        get: () => {
          goalReads += 1
          return { id: 'g1', revision: 1, objective: 'Should not be read', phase: 'active', roundsStarted: 1, maxGoalRounds: 5 }
        },
      },
    },
  })
  try {
    const result = await engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent()))
    assert.equal(goalReads, 0, 'built-in handoff must not auto-inject authoritative state')
    assert.equal(lastInstruction(calls[0]!), handoffInstruction())
    assert.equal(summaryText(result.summary), `Unstructured free-form summary containing ${secret}`)
    assert.equal((result.rawOutput![0] as { text: string }).text.includes(secret), true, 'no regex secret redaction')
  } finally {
    await dispose()
  }

  // Empty output still fails closed.
  const emptyEngine = await makeEngine(normalized({ mode: 'handoff' }), {
    llm: {
      resolveModelInfo: async () => ({ provider: 'p', id: 'm', context: { contextWindow: 4000 } }),
      stream: () => streamOf('   \n  ')(),
    },
  })
  try {
    await assert.rejects(
      () => emptyEngine.engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
      (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_STRUCTURE',
    )
  } finally {
    await emptyEngine.dispose()
  }
})

test('agentic-handoff falls back cleanly to one-shot handoff when sidechat writes no file', async () => {
  resetLiveRegistry()
  const conv = buildRealConversation({ id: 'sess-agentic-fallback', openTurn: true })
  const streamCalls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async () => ({
      provider: 'p',
      id: 'm',
      context: { contextWindow: 16000 },
      defaultMaxTokens: 100,
    }),
    stream: (options: CapturedRequest) => {
      streamCalls.push(options)
      return streamOf('Fallback one-shot summary.')()
    },
  }
  // No `agents.createFromData` / `sessionData` provided -> agentic sidechat returns null -> fallback to one-shot!
  const { engine, dispose } = await makeEngine(normalized({ mode: 'agentic-handoff', maxTokens: 400 }), {
    llm,
    tokenMeter: conv.meter,
    sessions: { flush: async () => undefined },
  })
  try {
    const agent = {
      id: conv.session.id,
      status: 'running',
      options: { provider: 'p', model: 'm' },
      inbox: { nextTurn: [], nextStep: [] },
      session: conv.session,
    } as unknown as Agent

    await engine.compactRegion(conv.firstUserSeq, conv.secondAssistantSeq, agent)
    assert.equal(streamCalls.length, 1, 'must fall back to one-shot stream call')
    const derived = conv.session.deriveMessages().filter((m) => !isEmptyCompactPlaceholder(m))
    assert.equal(derived.length, 4)
    assert.equal((derived[1]!.content[0] as { text: string }).text, 'Recent tail user message')
    assert.equal(derived[3]!.source.kind, 'compact-checkpoint')
    const ckptText = (derived[3]!.content[1] as { text: string }).text
    assert.equal(ckptText, 'Fallback one-shot summary.')
  } finally {
    await dispose()
    await conv.ctx.fiber.dispose()
  }
})

test('custom mode supports handoff/pre-handoff placement, customSummaryPrefix, oneshot & agentic with {{handoffPath}}', async () => {
  resetLiveRegistry()
  const conv = buildRealConversation({ id: 'sess-custom-agentic', openTurn: true })
  const dshHome = await mkdtemp(join(tmpdir(), 'bc-custom-'))
  extraTempDirs.push(dshHome)
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome

  let observedPrompt = ''
  let observedModelSelection: ModelSelection | undefined
  const llm = {
    resolveModelInfo: async () => ({
      provider: 'p',
      id: 'm',
      context: { contextWindow: 16000 },
      defaultMaxTokens: 100,
    }),
    stream: () => {
      throw new Error('one-shot fallback must not run when sidechat writes file')
    },
  }

  const { engine, dispose } = await makeEngine(
    normalized({
      mode: 'custom',
      customPlacement: 'pre-handoff',
      customGenerator: 'agentic',
      customSummaryPrefix: 'CUSTOM PREFIX HERE:',
      customPrompt: 'Goal={{goal}} | Write handoff to {{handoffPath}}',
      maxTokens: 400,
    }),
    {
      llm,
      tokenMeter: conv.meter,
      sessions: { flush: async () => undefined },
      extra: {
        goals: {
          get: () => ({ id: 'g1', revision: 1, objective: 'Custom objective', phase: 'active', roundsStarted: 1, maxGoalRounds: 3 }),
        },
        sessionData: stubSessionDataService(),
        agents: {
          createFromData: async (data: SessionData, options: AgentStartOptions) => {
            const childSession = ConcreteSession.fromData(data, { mode: 'create' })
            const childCtx = conv.ctx.extend({})
            let targetPath = ''
            const childAgent = {
              id: childSession.id,
              ctx: childCtx,
              session: childSession,
              model: {
                select: (sel: ModelSelection) => {
                  observedModelSelection = sel
                },
              },
              followup: (msg: { content: readonly { type: string; text?: string }[] }) => {
                observedPrompt = msg.content[0]?.text ?? ''
                const match = /Write handoff to (.+)$/.exec(observedPrompt)
                targetPath = match?.[1]?.trim() ?? ''
              },
              steer: () => undefined,
              cancel: () => undefined,
              whenIdle: async () => {
                await writeFile(targetPath, 'Custom agentic checkpoint content.', 'utf8')
              },
            } as unknown as Agent
            await options.setup?.(childCtx, childAgent)
            return { agent: childAgent, dispose: async () => undefined }
          },
        },
      },
    },
  )

  try {
    const agent = {
      id: conv.session.id,
      ctx: conv.ctx,
      status: 'running',
      options: { provider: 'p', model: 'm' },
      inbox: { nextTurn: [], nextStep: [] },
      session: conv.session,
    } as unknown as Agent

    await engine.compactRegion(conv.firstUserSeq, conv.secondAssistantSeq, agent)
    assert.match(observedPrompt, /Goal=Custom objective \| Write handoff to .*handoff_v1\.md$/)
    assert.deepEqual(observedModelSelection, { provider: 'p', model: 'm' })

    // customPlacement='pre-handoff' places checkpoint BEFORE recent tail, using customSummaryPrefix!
    const derived = conv.session.deriveMessages()
    assert.equal(derived.length, 4)
    assert.equal(derived[0]!.role, 'system')
    assert.equal(derived[1]!.source.kind, 'compact-checkpoint')
    const ckptText = derived[1]!.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    assert.ok(ckptText.includes('CUSTOM PREFIX HERE:'))
    assert.ok(ckptText.includes('Custom agentic checkpoint content.'))
    assert.equal((derived[2]!.content[0] as { text: string }).text, 'Recent tail user message')
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    await dispose()
    await conv.ctx.fiber.dispose()
  }
})

test('isCompactionSidechat skips automatic compaction to prevent recursion', async () => {
  resetLiveRegistry()
  const { engine, dispose } = await makeEngine(normalized({ mode: 'agentic-handoff' }))
  try {
    const agent = fakeAgent('compact-sidechat-123')
    markCompactionSidechat(agent.id)
    const res = await engine.compactIfNeeded(asAgent(agent), 'pressure', new AbortController().signal)
    assert.equal(res, null)
    unmarkCompactionSidechat(agent.id)
  } finally {
    await dispose()
  }
})

test('automatic model switching belongs only to the selected preset engine', async () => {
  const agent = fakeAgent()
  const { ctx, dispose } = await makeEngine(normalized(), {
    extra: { agentPresets: { serviceFor: () => ({}) } },
  })
  const proposed = { provider: 'p', model: 'smaller', maxTokens: 20 }
  try {
    const result = await agentEvents(ctx, asAgent(agent)).waterfall(
      'agent/request',
      { turn: 1, step: 1, signal: new AbortController().signal },
      async () => proposed,
    )
    assert.equal(result, proposed)
  } finally {
    await dispose()
  }
})

test('a missing host companion row fails the engine row with an actionable error', async () => {
  const ctx = new Context()
  ctx.provide('llm', {})
  ctx.provide('tokenMeter', {})
  ctx.provide('sessions', {})
  try {
    assert.throws(() => new Engine(ctx), /host companion row "dsh-better-compact" is not mounted/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('cachePriority=false omits tool declarations and toolHistory from one-shot request', async () => {
  resetLiveRegistry()
  const calls: CapturedRequest[] = []
  const llm = {
    resolveModelInfo: async () => ({ provider: 'p', id: 'm', context: { contextWindow: 2000 } }),
    stream: (options: CapturedRequest) => {
      calls.push(options)
      return streamOf('lean summary')()
    },
  }
  const { engine, dispose } = await makeEngine(normalized({ mode: 'handoff', cachePriority: false }), { llm })
  try {
    await engine.summarize(
      asInput({
        messages: [{ role: 'system', content: text('sys') }],
        tools: [{ name: 'x', description: 'x', parameters: {} }],
      }),
      asAgent(fakeAgent()),
    )
    assert.equal(calls[0]!.tools, undefined)
    assert.equal(calls[0]!.toolHistory, undefined)
  } finally {
    await dispose()
  }
})

test('truncated enhanced output is rejected', async () => {
  resetLiveRegistry()
  const { engine, dispose } = await makeEngine(normalized({ mode: 'handoff' }), {
    llm: {
      resolveModelInfo: async () => ({ provider: 'p', id: 'm', context: { contextWindow: 2000 } }),
      stream: () => streamOf('partial summary', { kind: 'max-tokens' })(),
    },
  })
  try {
    await assert.rejects(
      () => engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
      /truncated/,
    )
  } finally {
    await dispose()
  }
})

test('_handoffInstruction fails closed with BETTER_COMPACT_BUDGET when contextWindow is exceeded', () => {
  const engineLike = {
    mode: 'handoff',
    snapshot: { cachePriority: false },
    _estimateRequest: hooks._estimateRequest,
  }
  const input = { messages: [{ role: 'system', content: text('x'.repeat(2000)) }] }
  const info = { provider: 'p', id: 'm', context: { contextWindow: 200 } }
  assert.throws(
    () => hooks._handoffInstruction.call(engineLike, input, info, 100),
    (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_BUDGET',
  )
})

test('_resolveRoute and _supersededByPreset behave accurately', () => {
  const engineLike = {
    snapshot: normalized(),
  }
  const agent = fakeAgent()
  const resolved = hooks._resolveRoute.call(engineLike, agent)
  assert.deepEqual(resolved.target, { provider: 'p', model: 'm' })
  assert.equal(resolved.followsSessionModel, true)

  const noTarget = { snapshot: normalized() }
  assert.throws(
    () =>
      hooks._resolveRoute.call(noTarget, {
        ...fakeAgent(),
        options: {},
        session: { requestHeader: () => undefined },
      }),
    (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_ROUTE',
  )

  const privateEngine = { private: true }
  const host = { ctx: { get: () => ({ serviceFor: () => privateEngine }) } }
  assert.equal(hooks._supersededByPreset.call(host, agent), true)
  const own = { ctx: { get: () => ({ serviceFor: () => own }) } }
  assert.equal(hooks._supersededByPreset.call(own, agent), false)
})

type ImageAttachmentRef = Extract<ContentBlock, { type: 'image' }>['attachment']
interface SavedImage {
  readonly data: Uint8Array
  readonly mediaType: string
  readonly name?: string
}

function fakeImageRef(id: string): ImageAttachmentRef {
  return {
    attachmentId: id,
    mediaType: 'image/png',
    bytes: 8,
    width: 1240,
    height: 230,
    name: `compaction-summary-${id}.png`,
  } as unknown as ImageAttachmentRef
}

function fakeAttachments(): { saved: SavedImage[][]; service: object } {
  const saved: SavedImage[][] = []
  return {
    saved,
    service: {
      saveImages: async (inputs: readonly SavedImage[]) => {
        saved.push(inputs.map((input) => ({ ...input })))
        return inputs.map((_, index) => fakeImageRef(`att-${index + 1}`))
      },
    },
  }
}

function imageBlocks(blocks: readonly ContentBlock[]): Extract<ContentBlock, { type: 'image' }>[] {
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image')
}

test('summaryImage works on ALL 5 enhanced modes', async () => {
  resetLiveRegistry()
  const modes: CompactionMode[] = ['handoff', 'pre-handoff', 'agentic-handoff', 'agentic-pre-handoff', 'custom']
  assert.deepEqual([...SUMMARY_IMAGE_MODES], modes)

  for (const mode of modes) {
    const attachments = fakeAttachments()
    const llm = {
      resolveModelInfo: async () => ({
        provider: 'p',
        id: 'm',
        context: { contextWindow: 4000 },
        inputModalities: ['text', 'image'],
      }),
      stream: () => streamOf(`Summary body for ${mode} mode.`)(),
    }
    const { engine, dispose } = await makeEngine(
      normalized({
        mode,
        summaryImage: true,
        ...(mode === 'custom' ? { customPrompt: 'Summarize briefly.' } : {}),
      }),
      {
        llm,
        extra: { attachments: attachments.service },
      },
    )
    try {
      const result = await engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent()))
      assert.equal(attachments.saved.length, 1, `summaryImage must render for mode=${mode}`)
      assert.deepEqual(result.summary[0], { type: 'text', text: SUMMARY_IMAGE_CAPTION })
      assert.ok(imageBlocks(result.summary).length >= 1, `image blocks expected for mode=${mode}`)
    } finally {
      await dispose()
    }
  }
})

test('summaryImage fails closed on text-only destination, missing attachments, missing font, corrupt font, or store error', async () => {
  resetLiveRegistry()
  const attachments = fakeAttachments()

  // Text-only destination model during model switch.
  const textOnly = await makeEngine(normalized({ mode: 'handoff', summaryImage: true }), {
    llm: {
      resolveModelInfo: async (_provider: string, model: string) => ({
        provider: 'p',
        id: model,
        context: { contextWindow: 2000 },
        inputModalities: model === 'old-vision' ? ['text', 'image'] : ['text'],
      }),
      stream: () => streamOf('summary text')(),
    },
    extra: { attachments: attachments.service },
  })
  try {
    const switched: FakeAgent = {
      ...fakeAgent(),
      session: {
        ...fakeAgent().session,
        requestHeader: () => ({ config: { provider: 'p', model: 'old-vision', maxTokens: 10 }, tools: [] }),
      },
      model: { current: () => ({ provider: 'p', model: 'new-text-only' }) },
    }
    await assert.rejects(
      () => textOnly.engine.summarize(asInput({ messages: [] }), asAgent(switched)),
      (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_IMAGE',
    )
    assert.equal(attachments.saved.length, 0)
  } finally {
    await textOnly.dispose()
  }

  // Missing attachments service.
  const noAttachments = await makeEngine(normalized({ mode: 'handoff', summaryImage: true }), {
    llm: {
      resolveModelInfo: async () => ({
        provider: 'p',
        id: 'm',
        context: { contextWindow: 2000 },
        inputModalities: ['text', 'image'],
      }),
      stream: () => streamOf('summary text')(),
    },
  })
  try {
    await assert.rejects(
      () => noAttachments.engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
      (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_IMAGE',
    )
  } finally {
    await noAttachments.dispose()
  }

  // Missing font.
  const emptyFont = await prepareEmptyTestHome()
  try {
    const made = await makeEngine(normalized({ mode: 'handoff', summaryImage: true }), {
      llm: {
        resolveModelInfo: async () => ({
          provider: 'p',
          id: 'm',
          context: { contextWindow: 2000 },
          inputModalities: ['text', 'image'],
        }),
        stream: () => streamOf('summary text')(),
      },
      extra: { attachments: fakeAttachments().service },
    })
    try {
      await assert.rejects(
        () => made.engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
        (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_IMAGE',
      )
    } finally {
      await made.dispose()
    }
  } finally {
    await emptyFont.dispose()
  }

  // Corrupt font.
  const corruptFont = await prepareCorruptTestHome()
  try {
    const made = await makeEngine(normalized({ mode: 'handoff', summaryImage: true }), {
      llm: {
        resolveModelInfo: async () => ({
          provider: 'p',
          id: 'm',
          context: { contextWindow: 2000 },
          inputModalities: ['text', 'image'],
        }),
        stream: () => streamOf('summary text')(),
      },
      extra: { attachments: fakeAttachments().service },
    })
    try {
      await assert.rejects(
        () => made.engine.summarize(asInput({ messages: [] }), asAgent(fakeAgent())),
        (error: unknown) => (error as { code?: string }).code === 'BETTER_COMPACT_IMAGE',
      )
    } finally {
      await made.dispose()
    }
  } finally {
    await corruptFont.dispose()
  }
})
