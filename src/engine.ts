/**
 * dsh-better-compact engine — one native-compatible compaction provider.
 *
 * This class extends `BasicCompactionEngine`. In `native` mode every entry
 * point (`compactRegion`, `compactNow`, `summarize`) delegates directly to the
 * inherited native implementation untouched.
 *
 * In the 5 enhanced modes (`handoff`, `pre-handoff`, `agentic-handoff`,
 * `agentic-pre-handoff`, `custom`), execution splits orthogonally via
 * `resolveModeStrategy(snapshot)` into:
 *   - **placement**:
 *     - `'handoff'`: full current surface as summarization input (100% KV cache
 *       hit), committed as `[system, ...recentTail, user(SUMMARY_PREFIX + summary)]`
 *       (using an empty-content `user/message` compact-checkpoint placeholder
 *       stripped before adapter dispatch by a prepended `llm/stream` listener +
 *       appended `user/message` checkpoint when a retained tail exists after
 *       `end`, or a direct `user/message` replacement when there is no tail).
 *     - `'pre-handoff'`: pre-recent span as summarization input, committed as
 *       `[system, user(SUMMARY_PREFIX + summary), ...recentTail]`.
 *   - **generator**:
 *     - `'oneshot'`: direct `ctx.llm.stream()` call with `handoffInstruction()`
 *       (or expanded `customPrompt`).
 *     - `'agentic'`: official in-memory forked sidechat agent writing to
 *       `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`
 *       under a monotonic `tools.guard()`, falling back cleanly to one-shot if
 *       unavailable or if no non-empty file was written.
 *
 * The `BETTER_COMPACT_ROUTE`, `BETTER_COMPACT_BUDGET`, and
 * `BETTER_COMPACT_IMAGE` failure codes are this plugin's own inspect
 * classification vocabulary, carried on `LlmError`.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import type { Context, EventOptions } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import {
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  BlockAssembler,
  LlmError,
  contentHasImage,
  createUserMessage,
  errorChain,
  isAgentLoopRequest,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import type {
  BuiltinLlmFailureCode,
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmResolvedModelInfo,
  Message,
  ReasoningEffortId,
  RequestMessage,
  RequestUserInput,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { ROLE_OVERHEAD, estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import {
  configEquals,
  deepFreeze,
  nativeSupportsCompactionRetries,
  resolveModeStrategy,
  toNativeConfig,
} from './config.ts'
import {
  SUMMARY_IMAGE_CAPTION,
  SUMMARY_IMAGE_MODES,
} from './shared/contract.ts'
import type {
  CompactionMode,
  CompactionPlacement,
  ConfigSnapshot,
  SummaryImageRequest,
} from './shared/contract.ts'
import { renderSummaryImages } from './summary-image.ts'
import { requireFontPath } from './font.ts'
import { extractExactStrings, formatExactStrings } from './exact-strings.ts'
import { BudgetConfigError, resolveTargetPolicy, routedTarget, selectCompactableRange } from './budget.ts'
import {
  SUMMARY_PREFIX,
  agenticHandoffInstruction,
  assertSummaryNonEmpty,
  buildCustomInstruction,
  customPromptVariables,
  frameHandoffSummary,
  handoffInstruction,
} from './prompts.ts'
import type { PromptPolicyView } from './prompts.ts'
import { collectAuthoritativeState } from './state.ts'
import {
  activeSummaryMode,
  isCompactionSidechat,
  lastCompactionFailure,
  markSummaryEnd,
  markSummaryStart,
  recordCompactionFailure,
} from './live.ts'
import { runAgenticHandoff } from './agentic.ts'
import { serviceIdentity } from './identity.ts'
import { optionalService } from './shared/services.ts'
import type { AgentPresetsService } from './shared/services.ts'

/** Empty engine row config: every setting lives on the host companion row. */
const EMPTY_CONFIG: z = z.object({})

/**
 * Request image pixel budget kept under the adapter's 2048×2048 cap. A request
 * carrying more total image pixels than this may have its images offloaded to
 * placeholder text by the adapter, which would drop the checkpoint content the
 * model needs. The renderer's two-page cap stays far below it; this is the
 * guard for a future layout change, and it matches docs/SUMMARY-IMAGE.md.
 */
const REQUEST_IMAGE_PIXEL_BUDGET = 3_932_160

/**
 * Run one summary-image step, mapping any failure to the fail-closed code. A
 * checkpoint the operator asked to rasterize never degrades to text silently.
 * @param what - readable description of the failed step.
 * @param run - step to execute.
 * @returns the step result.
 * @throws {LlmError} with code BETTER_COMPACT_IMAGE when the step rejects.
 */
async function imageStep<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new LlmError(
      `better-compact: ${what}: ${errorChain(error)}`,
      'BETTER_COMPACT_IMAGE' as BuiltinLlmFailureCode,
    )
  }
}

/**
 * The summarizer hook is protected on the inherited class, so its argument and
 * result types are derived from it rather than rebuilt here.
 */
type SummarizeArguments = Parameters<BasicCompactionEngine['summarize']>
/** Replayed conversation prefix handed to the summarizer. */
type SummarizationInput = SummarizeArguments[0]
/** Owner of the summarized session. */
type SummarizeAgent = SummarizeArguments[1]
/** Summary blocks plus the exact auxiliary call envelope. */
type SummaryResult = Awaited<ReturnType<BasicCompactionEngine['summarize']>>

/** One routed summary target. */
interface SummaryTarget {
  readonly provider: string
  readonly model: string
}

/** Effective policy resolved for one routed target. */
type ResolvedPolicy = ReturnType<typeof resolveTargetPolicy>

/**
 * The snapshot-derived fallback when no request was routed yet. Only these
 * fields exist in that branch, and only these are read from it.
 */
type SummaryRoutePolicy = Pick<ResolvedPolicy, 'summarizationProvider' | 'summarizationModel' | 'maxTokens'>

/** Resolved route, policy, and whether summarization follows the session's own model. */
interface ResolvedSummaryRoute {
  readonly target: SummaryTarget
  readonly policy: ResolvedPolicy | SummaryRoutePolicy
  readonly followsSessionModel: boolean
}

/** The exact argument the tool-schema estimator accepts; only its `tools` field is priced. */
type ToolsHeader = Parameters<typeof estimateToolsTokens>[0]

/** The host companion row's frozen configuration face, as the engine reads it. */
interface CompanionService {
  snapshot(): ConfigSnapshot
}

/** One durable image reference, as the summary content blocks carry it. */
type SummaryImageRef = Extract<ContentBlock, { type: 'image' }>['attachment']

/**
 * The `attachments` face this engine needs: durably store the rendered pages
 * and get back the references the checkpoint content cites.
 */
interface AttachmentsService {
  saveImages(
    inputs: readonly {
      readonly data: Uint8Array
      readonly mediaType: 'image/png'
      readonly name?: string
    }[],
  ): Promise<readonly SummaryImageRef[]>
}

/** First dispatch argument shared by every event this engine's gate wraps. */
interface GatedEventPayload {
  readonly agent: Agent
}

/** One waterfall continuation as the dispatch passes it. */
type NextContinuation = () => unknown

/** A cordis listener addressed dynamically by the registration gate. */
type DynamicListener = (this: unknown, ...args: any[]) => any

/** `ctx.on` addressed by event name resolved at runtime. */
type DynamicOn = (
  event: string,
  listener: DynamicListener,
  options?: EventOptions,
) => () => boolean

/** One validated inclusive span of current surface positions. */
interface SurfaceSelection {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
}

/** A selection with its priced snapshot, replay input, and sidechat fork cut. */
interface PreparedCompaction extends SurfaceSelection {
  readonly measurement: TokenMeasurement
  readonly selectedNodes: TokenMeasurement['nodes']
  readonly shadowedTokenCount: number
  readonly shadowedRouteTokenCount: number
  readonly inputSeqs: readonly SessionSeq[]
  readonly input: SummarizationInput
  readonly forkBoundarySeq: SessionSeq
}

type SummarizedCompaction = PreparedCompaction & SummaryResult & {
  readonly checkpointMessage: UserMessage
}

interface EnhancedTransactionOptions {
  readonly owner: 'current-turn' | null
  readonly stability: 'whole-surface' | 'selected-span'
  readonly placement: CompactionPlacement
  readonly summaryPrefix: string
  readonly flush?: () => Promise<void>
  readonly sourceCommandId?: CommandId
}

interface CompactionEntryState {
  readonly openTurn: number | null
  readonly unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  readonly latestEndSeedSeq: SessionSeq | undefined
}

/**
 * Rejects a summary whose replacement boundaries are no longer the ones it was
 * built from, matching upstream `SurfaceChangedError` classification.
 */
class SurfaceChangedError extends Error {}

interface TransactionFailure {
  readonly error: unknown
  readonly stage: 'summary' | 'commit'
}

/**
 * The instruction the auxiliary request ends with, priced as a user message.
 * @param text - rendered instruction.
 * @returns one user-role message carrying exactly that text.
 */
function instructionMessage(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/**
 * Whether an error is a cancellation/abort rather than a content failure.
 * @param error - caught value.
 * @returns true for code or message naming an abort/cancellation.
 */
function isCancellation(error: unknown): boolean {
  const carrier = error as { code?: unknown; message?: unknown } | null | undefined
  const code = typeof carrier?.code === 'string' ? carrier.code : ''
  const message = typeof carrier?.message === 'string' ? carrier.message : String(error)
  return /abort|cancel/i.test(code) || /abort|cancel/i.test(message)
}

/**
 * Map a terminal summarization finish to the native fail-closed error.
 * @param finish - assembler finish reason.
 * @returns the error to raise, or undefined when the finish is usable.
 */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted':
      return new LlmError(
        finish.failure.message,
        finish.failure.code as BuiltinLlmFailureCode,
        finish.failure,
      )
    case 'max-tokens': {
      const error = new Error(
        'summarization truncated at the token cap (incomplete checkpoint)',
      ) as Error & { code: string }
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/**
 * Classify a failure for the inspect status vocabulary.
 * @param error - caught value.
 * @returns the inspect status for that failure.
 */
function classifyFailure(error: unknown): 'cancelled' | 'persistence-error' | 'failed' {
  if (error instanceof ManualCompactionError) {
    if (error.code === 'cancelled') return 'cancelled'
    if (error.code === 'persistence') return 'persistence-error'
    return 'failed'
  }
  return isCancellation(error) ? 'cancelled' : 'failed'
}

/**
 * Build the target-resolution failure used when no route exists.
 * @returns the actionable route failure.
 */
function noTargetError(): LlmError {
  return new LlmError(
    'no provider/model available for summarization: set both summarizationProvider and summarizationModel, route one request, or set both AgentOptions fields',
    'BETTER_COMPACT_ROUTE' as BuiltinLlmFailureCode,
  )
}

/** Fall back to `agent.model.current()` when no request header was logged yet. */
function routeFromModelSelection(agent: Agent): SummaryTarget | undefined {
  const current = agent.model?.current?.()
  if (current === undefined) return undefined
  if (typeof current.provider !== 'string' || current.provider.length === 0) return undefined
  if (typeof current.model !== 'string' || current.model.length === 0) return undefined
  return { provider: current.provider, model: current.model }
}

/**
 * Fall back to the AgentOptions pair when no request was routed yet.
 * @param agent - agent whose routing options are read.
 * @returns the configured target, or undefined when either side is empty.
 */
function routeFromAgentOptions(agent: Agent): SummaryTarget | undefined {
  const provider = agent.options?.provider
  const model = agent.options?.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** Return the `system/message` holding surface node 0, if any. */
function systemHead(session: Session, headSeq: SessionSeq): SessionEvent<'system/message'> | undefined {
  const head = session.eventAt(headSeq)
  return head?.type === 'system/message' ? head : undefined
}

/** Inspect open-turn, unmatched-compaction, and latest seed-boundary state. */
function inspectCompactionEntryState(session: Session): CompactionEntryState {
  let openTurn: number | null = null
  let openTurnStateKnown = false
  let unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  let compactionEntryStateKnown = false
  let latestEndSeedSeq: SessionSeq | undefined
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') {
      latestEndSeedSeq = event.seq
    }
    if (!compactionEntryStateKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event
        compactionEntryStateKnown = true
      } else if (event.type === 'compaction/end') {
        compactionEntryStateKnown = true
      }
    }
    if (!openTurnStateKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openTurnStateKnown = true
      } else if (event.type === 'turn/end') {
        openTurnStateKnown = true
      }
    }
    if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== undefined) break
  }
  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq }
}

/** Reject a durable unmatched compaction marker unless superseded by a seed cut. */
function assertCompactionInactive(
  unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined,
  latestEndSeedSeq: SessionSeq | undefined,
  stage: string,
): void {
  if (
    unmatchedCompactionStart === undefined ||
    (latestEndSeedSeq !== undefined && latestEndSeedSeq > unmatchedCompactionStart.seq)
  ) {
    return
  }
  throw new ManualCompactionError(
    'busy',
    `${stage}: compaction already in progress; the session compaction lock is already active`,
  )
}

/** Validate one requested inclusive surface-position span before async work begins. */
function validateSurfaceRegion(session: Session, start: SessionSeq, end: SessionSeq): SurfaceSelection {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
  if (startIdx > endIdx) {
    throw new Error(
      `compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`,
    )
  }
  if (startIdx === 0 && systemHead(session, nodes[0]!) !== undefined) {
    throw new Error('compactRegion: the selected range includes the protected initial system message')
  }
  if (!toolPairingBalancedBefore(session, nodes[startIdx]!)) {
    throw new Error(
      `compactRegion: start seq ${start} is not a balanced boundary (would split a step's tool-call/result pair)`,
    )
  }
  if (!toolPairingBalancedAfter(session, nodes[endIdx]!)) {
    throw new Error(
      `compactRegion: end seq ${end} is not a balanced boundary (would split a step, or the step is still open)`,
    )
  }
  return { start, end, startIdx, endIdx, shadowedSeqs: nodes.slice(startIdx, endIdx + 1) }
}

/**
 * Identify the empty-content `user/message` placeholder written by `handoff`
 * placement to shadow `start..end` in-place (V4 persistence-valid outside open
 * steps) while the real checkpoint `user/message` is appended after `recentTail`.
 */
export function isEmptyCompactPlaceholder(message: RequestMessage): boolean {
  return (
    message.role === 'user' &&
    message.content.length === 0 &&
    'source' in message &&
    message.source?.kind === 'compact-checkpoint'
  )
}

/** Reconstruct the cacheable replay input for the chosen surface sequence list. */
function buildSummarizationInput(
  session: Session,
  inputSeqs: readonly SessionSeq[],
): SummarizationInput {
  const header = session.requestHeader()
  const firstNode = session.surface.nodes[0]
  const head = firstNode === undefined ? undefined : systemHead(session, firstNode)
  const system = head === undefined ? null : session.deriveEventMessage(head)
  const regionMessages = inputSeqs
    .map((seq) => {
      const event = session.eventAt(seq)
      return event === undefined ? null : session.deriveEventMessage(event)
    })
    .filter((message): message is Message => message !== null && !isEmptyCompactPlaceholder(message))
  const messages = system === null ? regionMessages : [system, ...regionMessages]
  let inputTokens = 0
  for (const message of messages) inputTokens += estimateMessage(message)
  if (header?.tools !== undefined) {
    inputTokens += estimateToolsTokens({ tools: [...header.tools] } as ToolsHeader)
  }
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages,
    inputTokens,
  }
}

/** Classify one closed manual attempt without weakening cancellation precedence. */
function throwManualFailure(failure: TransactionFailure): never {
  if (failure.stage === 'commit') {
    throw new ManualCompactionError(
      'commit',
      'manual compaction did not commit cleanly',
      { cause: failure.error },
    )
  }
  if (failure.error instanceof SurfaceChangedError) {
    throw new ManualCompactionError(
      'changed',
      'the compacted history changed during manual compaction',
      { cause: failure.error },
    )
  }
  throw new ManualCompactionError(
    'summary',
    'manual compaction could not produce a smaller summary',
    { cause: failure.error },
  )
}

export class BetterCompactEngine extends BasicCompactionEngine {
  static override inject = [...BasicCompactionEngine.inject, 'betterCompactConfig']
  static override Config: z = EMPTY_CONFIG
  /** Marker used by tests and diagnostics; never a behavioral branch. */
  static betterCompactEngine = true

  // Declared (not defined) fields: the constructor assigns them after `super()`,
  // so the class emits no field initializers of its own.
  /** Frozen load-time configuration actually in force. */
  declare readonly snapshot: ConfigSnapshot
  /** Mode in force for this engine instance. */
  declare readonly mode: CompactionMode
  /** True when this row config is the shipped empty config. */
  declare readonly rowConfigEmpty: boolean

  /**
   * @param ctx - engine context.
   * @param rowConfig - engine row config (always empty in shipped patches).
   */
  constructor(ctx: Context, rowConfig: Record<string, unknown> = {}) {
    const companion: CompanionService | undefined = ctx.get('betterCompactConfig')
    if (companion === undefined) {
      throw new Error(
        'dsh-better-compact/engine: the host companion row "dsh-better-compact" is not mounted; the engine cannot read its configuration snapshot',
      )
    }
    const snapshot = companion.snapshot()
    // Gate the native listeners at their public registration boundary so:
    // 1. A preset-owned compaction engine is never double-compacted by the host.
    // 2. An internal agentic compaction sidechat never triggers recursive compaction.
    let engine: BetterCompactEngine
    const engineCtx = ctx.extend({
      on(event: string, listener: DynamicListener, options?: EventOptions): () => boolean {
        if (!['agent/pre-step', 'agent/request', 'agent/request-error', 'agent/request-finish'].includes(event)) {
          return (ctx.on as DynamicOn)(event, listener, options)
        }
        return (ctx.on as DynamicOn)(event, function (this: unknown, payload: GatedEventPayload, next: NextContinuation) {
          if (isCompactionSidechat(payload.agent.session.id) || engine._supersededByPreset(payload.agent)) {
            return next()
          }
          return listener.call(this, payload, next)
        }, options)
      },
    })
    super(
      engineCtx,
      toNativeConfig(snapshot, {
        includeCompactionRetries: nativeSupportsCompactionRetries(BasicCompactionEngine.Config),
      }),
    )
    engine = this
    this.snapshot = snapshot
    this.mode = snapshot.mode
    this.rowConfigEmpty = Object.keys(rowConfig ?? {}).length === 0

    // DSH 0.4.0-rc.1 routes automatic step-pressure and model-switch compaction
    // through BasicCompactionEngine's internal `compactRange()` instead of
    // calling `compactRegion()`. Bridge `current-turn` calls back to
    // `compactRegion()` in enhanced modes so handoff / pre-handoff / custom
    // framing and placement apply consistently across all triggers.
    const baseCompactRange = (this as unknown as {
      compactRange?: (
        start: SessionSeq,
        end: SessionSeq,
        agent: Agent,
        options: { owner?: 'current-turn' | null },
        signal?: AbortSignal,
      ) => Promise<CompactionResult>
    }).compactRange
    if (typeof baseCompactRange === 'function') {
      ;(this as unknown as { compactRange: typeof baseCompactRange }).compactRange = async (
        start,
        end,
        agent,
        options,
        signal,
      ) => {
        if (this.mode === 'native' || options?.owner !== 'current-turn') {
          return await baseCompactRange.call(this, start, end, agent, options, signal)
        }
        return await this.compactRegion(start, end, agent, signal)
      }
    }

    // Strip empty handoff placeholder nodes from outgoing LLM requests before
    // other `llm/stream` listeners run (`prepend: true`) so middleware runs once
    // on the stripped request and no adapter sees a content-less user turn.
    if (this.mode !== 'native') {
      ctx.on(
        'llm/stream',
        (options, next) => {
          if (!Array.isArray(options?.messages) || !options.messages.some(isEmptyCompactPlaceholder)) return next()
          const filteredMessages: RequestMessage[] = options.messages.filter(
            (message) => !isEmptyCompactPlaceholder(message),
          )
          Object.freeze(filteredMessages)
          const rewritten: GenerateOptions = Object.freeze({
            ...options,
            messages: filteredMessages,
          })
          if (isAgentLoopRequest(options)) markAgentLoopRequest(rewritten)
          return ctx.llm.stream(rewritten)
        },
        { prepend: true },
      )
    }
  }

  /**
   * Summarize the replayed conversation region.
   * Native mode delegates entirely to the inherited implementation.
   * @param input - replayed conversation prefix to condense.
   * @param agent - owner of the summarized session.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe summary blocks and the exact auxiliary call envelope.
   */
  override async summarize(
    input: SummarizationInput,
    agent: SummarizeAgent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    markSummaryStart(agent.session, this.mode)
    try {
      if (this.mode === 'native') return await super.summarize(input, agent, signal)
      return await this._summarizeEnhanced(input, agent, signal)
    } finally {
      markSummaryEnd(agent.session.id)
    }
  }

  /**
   * Automatic pressure/overflow entry. Skips internal compaction sidechats and
   * sessions owned by a preset's own compaction engine.
   * @param agent - agent whose latest routed request is measured.
   * @param trigger - normal step-boundary pressure or overflow recovery.
   * @param signal - live turn cancellation signal.
   * @returns the compaction result, or null when nothing was compacted.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    if (isCompactionSidechat(agent.session.id) || this._supersededByPreset(agent)) return null
    try {
      return await super.compactIfNeeded(agent, trigger, signal)
    } catch (error) {
      recordCompactionFailure(agent.session, classifyFailure(error), errorChain(error))
      throw error
    }
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface.
   * Native mode delegates to `BasicCompactionEngine.compactRegion` untouched;
   * enhanced modes execute the orthogonal `handoff` / `pre-handoff` transaction.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session.
   * @param signal - optional summarization cancellation signal.
   * @returns the committed durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    if (this.mode === 'native') {
      return await super.compactRegion(start, end, agent, signal)
    }
    const { placement } = resolveModeStrategy(this.snapshot)
    return await this._compactEnhancedRegion(
      agent.session,
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        placement,
        summaryPrefix: this._resolvedSummaryPrefix(),
      },
      signal,
    )
  }

  /**
   * Manual idle compaction (`retainTokens = 0`, matching native).
   * Commits the checkpoint according to the configured mode and stops cleanly
   * with no automatic continuation.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation.
   * @returns the committed result, or null when no safe useful range exists.
   */
  override async compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    if (this.mode === 'native') {
      try {
        return await super.compactNow(agent, signal, sourceCommandId)
      } catch (error) {
        if (!(error instanceof ManualCompactionError && error.code === 'busy')) {
          recordCompactionFailure(agent.session, classifyFailure(error), errorChain(error))
        }
        throw error
      }
    }

    signal.throwIfAborted()
    const { placement } = resolveModeStrategy(this.snapshot)
    const summaryPrefix = this._resolvedSummaryPrefix()
    let runPromise: Promise<CompactionResult | null>
    try {
      runPromise = agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await this._compactEnhancedRegion(
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              placement,
              summaryPrefix,
              ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }

    try {
      return await runPromise
    } catch (error) {
      if (!(error instanceof ManualCompactionError && error.code === 'busy')) {
        recordCompactionFailure(agent.session, classifyFailure(error), errorChain(error))
      }
      throw error
    }
  }

  /** Effective checkpoint prefix for enhanced modes. */
  _resolvedSummaryPrefix(): string {
    if (this.mode === 'custom' && this.snapshot.customSummaryPrefix.trim().length > 0) {
      return this.snapshot.customSummaryPrefix.trim()
    }
    return SUMMARY_PREFIX
  }

  /**
   * Whether a preset-owned engine supersedes this host-plane instance.
   * @param agent - agent whose isolated compaction service is inspected.
   * @returns true when another engine owns this agent's compaction.
   */
  _supersededByPreset(agent: Agent): boolean {
    const presets = optionalService<AgentPresetsService>(this.ctx, 'agentPresets')
    if (presets === undefined) return false
    try {
      const mounted = presets.serviceFor(agent, 'compaction')
      return mounted !== undefined && serviceIdentity(mounted) !== serviceIdentity(this)
    } catch {
      return false
    }
  }

  /**
   * Resolve the summary route and whether summarization follows the session's
   * own model (no explicit `summarizationProvider`/`summarizationModel`).
   * @param agent - agent whose routed target and options are read.
   * @returns the resolved target, effective policy, and inheritance flag.
   * @throws with code BETTER_COMPACT_ROUTE when no route exists.
   */
  _resolveRoute(agent: Agent): ResolvedSummaryRoute {
    const snapshot = this.snapshot
    const conversationTarget =
      routedTarget(agent.session) ?? routeFromModelSelection(agent) ?? routeFromAgentOptions(agent)
    const policy =
      conversationTarget === undefined
        ? {
            summarizationProvider: snapshot.summarizationProvider,
            summarizationModel: snapshot.summarizationModel,
            maxTokens: snapshot.maxTokens,
          }
        : resolveTargetPolicy(snapshot, conversationTarget)
    const configured =
      policy.summarizationProvider.length > 0
        ? { provider: policy.summarizationProvider, model: policy.summarizationModel }
        : undefined
    const target = configured ?? conversationTarget
    if (target === undefined) throw noTargetError()
    return {
      target,
      policy,
      followsSessionModel: configured === undefined,
    }
  }

  /**
   * Resolve the reasoning effort for one summarization call:
   * - Explicit `snapshot.reasoningEffort`: validate strictly against
   *   `info.reasoning.efforts` and fail closed with `UNSUPPORTED_REASONING_EFFORT`.
   * - Empty `snapshot.reasoningEffort` while following the session's own model:
   *   inherit `agent.model?.current()?.reasoningEffort ?? agent.session.requestHeader()?.config.reasoningEffort`
   *   so KV cache is never invalidated by switching thinking level.
   * - Empty `snapshot.reasoningEffort` with an explicit summary model override:
   *   return `undefined` so the target summary model uses its own default.
   *
   * @param info - resolved model facts for the summary target.
   * @param agent - optional owning agent supplying active session effort.
   * @param followsSessionModel - true when no separate summary model override was configured.
   * @returns the resolved reasoning effort, or undefined.
   * @throws with code UNSUPPORTED_REASONING_EFFORT when an explicit effort is unsupported.
   */
  _resolveEffort(
    info: LlmResolvedModelInfo,
    agent?: Agent,
    followsSessionModel = true,
  ): ReasoningEffortId | undefined {
    const configuredEffort = this.snapshot.reasoningEffort
    if (configuredEffort.length > 0) {
      const reasoning = info.reasoning
      if (reasoning === undefined || !reasoning.efforts.some((candidate) => candidate.id === configuredEffort)) {
        throw new LlmError(
          `provider "${info.provider}" model "${info.id}" does not support reasoning effort "${configuredEffort}"; choose a supported effort or clear reasoningEffort (no substitution is performed)`,
          'UNSUPPORTED_REASONING_EFFORT',
        )
      }
      return configuredEffort as ReasoningEffortId
    }
    if (!followsSessionModel || agent === undefined) return undefined
    const inherited =
      agent.model?.current?.()?.reasoningEffort ??
      agent.session.requestHeader()?.config.reasoningEffort
    if (typeof inherited !== 'string' || inherited.length === 0) return undefined
    const efforts = info.reasoning?.efforts
    if (efforts !== undefined && efforts.length > 0 && !efforts.some((candidate) => candidate.id === inherited)) {
      return undefined
    }
    return inherited as ReasoningEffortId
  }

  /**
   * Estimate the auxiliary request size under the fixed token-meter heuristic.
   * @param input - replayed conversation prefix.
   * @param instruction - rendered instruction added as the final user message.
   * @returns estimated prompt tokens for that request.
   */
  _estimateRequest(input: SummarizationInput, instruction: string): number {
    let tokens = 0
    for (const message of input.messages) tokens += estimateMessage(message as Message)
    tokens += estimateMessage(instructionMessage(instruction))
    if (this.snapshot.cachePriority && input.tools !== undefined) {
      tokens += estimateToolsTokens({ tools: [...input.tools] } as ToolsHeader)
    }
    return tokens
  }

  /**
   * Build the one-shot handoff instruction and fail closed with
   * `BETTER_COMPACT_BUDGET` if the request exceeds the model's context window.
   */
  _handoffInstruction(
    input: SummarizationInput,
    info: LlmResolvedModelInfo,
    maxTokens: number,
  ): string {
    const instruction = handoffInstruction()
    const contextWindow = info.context?.contextWindow
    if (contextWindow !== undefined) {
      const estimated = this._estimateRequest(input, instruction)
      if (estimated + maxTokens > contextWindow) {
        throw new LlmError(
          `the summary request does not fit ${info.provider}/${info.id}: the replayed conversation plus maxTokens ${maxTokens} exceeds the ${contextWindow}-token context window; compact a smaller span, lower maxTokens, or choose a larger summary model`,
          'BETTER_COMPACT_BUDGET' as BuiltinLlmFailureCode,
        )
      }
    }
    return instruction
  }

  /**
   * Build the custom-mode instruction; expands optional `{{...}}` variables
   * (including `{{handoffPath}}`) and checks the model context window.
   */
  _customInstruction(
    input: SummarizationInput,
    state: ReturnType<typeof collectAuthoritativeState>,
    info: LlmResolvedModelInfo,
    maxTokens: number,
    sessionId: string,
    target: SummaryTarget,
    policy: ResolvedPolicy | SummaryRoutePolicy,
    handoffPath?: string,
  ): string {
    const variables = customPromptVariables(state, {
      target,
      policy: policy as PromptPolicyView,
      sessionId,
      ...(handoffPath === undefined ? {} : { handoffPath }),
    })
    const instruction = buildCustomInstruction(this.snapshot.customPrompt, variables)
    const contextWindow = info?.context?.contextWindow
    if (contextWindow !== undefined) {
      const estimated = this._estimateRequest(input, instruction)
      if (estimated + maxTokens > contextWindow) {
        throw new LlmError(
          `the custom prompt plus the replayed conversation plus maxTokens ${maxTokens} exceeds the ${contextWindow}-token context window of ${target.provider}/${target.model}; shorten the prompt, lower maxTokens, or choose a larger summary model`,
          'BETTER_COMPACT_BUDGET' as BuiltinLlmFailureCode,
        )
      }
    }
    return instruction
  }

  /**
   * Run the enhanced compaction transaction with orthogonal `handoff` vs
   * `pre-handoff` input selection and surface assembly.
   */
  async _compactEnhancedRegion(
    session: Session,
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    options: EnhancedTransactionOptions,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    if (options.owner === null) signal?.throwIfAborted()
    const selection = validateSurfaceRegion(session, start, end)
    const entryState = inspectCompactionEntryState(session)
    assertCompactionInactive(
      entryState.unmatchedCompactionStart,
      entryState.latestEndSeedSeq,
      'compaction',
    )

    let owner: number | null
    if (options.owner === null) {
      if (entryState.openTurn !== null) {
        throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
      }
      owner = null
    } else {
      if (entryState.openTurn === null) {
        throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
      }
      owner = entryState.openTurn
    }

    const compactionId = CompactionId(randomUUID())
    const lifecycle = {
      compactionId,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
      turn: owner,
    }
    const startEvent = session.append('compaction/start', lifecycle)

    const assertStable = (prepared: PreparedCompaction): void => {
      if (options.stability === 'whole-surface') {
        const current = this.ctx.tokenMeter.measure(session)
        if (!isDeepStrictEqual(current.nodes, prepared.measurement.nodes)) {
          throw new SurfaceChangedError('compaction: session surface changed during summarization')
        }
        return
      }
      let current: SurfaceSelection
      try {
        current = validateSurfaceRegion(session, prepared.start, prepared.end)
      } catch (error: unknown) {
        throw new SurfaceChangedError(
          'compaction: the selected span is no longer a valid replacement target',
          { cause: error },
        )
      }
      if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) {
        throw new SurfaceChangedError('compaction: the selected span changed during summarization')
      }
      const measured = this.ctx.tokenMeter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1)
      if (!isDeepStrictEqual(measured, prepared.selectedNodes)) {
        throw new SurfaceChangedError('compaction: the selected span was rewritten during summarization')
      }
    }

    const prepare = (currentSelection: SurfaceSelection): PreparedCompaction => {
      const measurement = this.ctx.tokenMeter.measure(session)
      const selectedNodes = measurement.nodes.slice(currentSelection.startIdx, currentSelection.endIdx + 1)
      if (
        selectedNodes.length !== currentSelection.shadowedSeqs.length ||
        selectedNodes.some((node, index) => node.seq !== currentSelection.shadowedSeqs[index])
      ) {
        throw new SurfaceChangedError('compaction: selected surface changed before summarization began')
      }
      const surfaceNodes = session.surface.nodes
      const firstNonSystemIdx =
        surfaceNodes.length > 0 && systemHead(session, surfaceNodes[0]!) !== undefined ? 1 : 0
      const inputSeqs =
        options.placement === 'handoff'
          ? surfaceNodes.slice(firstNonSystemIdx)
          : currentSelection.shadowedSeqs

      // Fork boundary for agentic sidechat:
      // - handoff placement: last event before `compaction/start` (full history + tail).
      // - pre-handoff placement: highest seq in `shadowedSeqs` (usually `end`, clamped before `startEvent.seq`).
      const maxBeforeStart = Math.max(0, Number(startEvent.seq) - 1)
      const forkBoundarySeq =
        options.placement === 'handoff'
          ? SessionSeq(maxBeforeStart)
          : SessionSeq(
              Math.min(
                maxBeforeStart,
                currentSelection.shadowedSeqs.reduce(
                  (max, seq) => (Number(seq) > max ? Number(seq) : max),
                  Number(currentSelection.end),
                ),
              ),
            )

      return {
        ...currentSelection,
        measurement,
        selectedNodes,
        shadowedTokenCount: selectedNodes.reduce((total, node) => total + node.heuristicTokens, 0),
        shadowedRouteTokenCount: selectedNodes.reduce((total, node) => total + node.tokens, 0),
        inputSeqs,
        input: buildSummarizationInput(session, inputSeqs),
        forkBoundarySeq,
      }
    }

    let failure: TransactionFailure | undefined
    let flushFailure: unknown
    let result: CompactionResult | undefined
    let closed = false
    let closing = false
    let stage: TransactionFailure['stage'] = 'summary'

    try {
      let prepared = prepare(selection)
      let summaryResult: SummaryResult
      for (;;) {
        signal?.throwIfAborted()
        try {
          summaryResult = await this._summarizeForTransaction(
            prepared.input,
            agent,
            signal,
            prepared.forkBoundarySeq,
          )
          break
        } catch (error: unknown) {
          if (signal?.aborted === true) throw error
          assertStable(prepared)
          const recovered = this.ctx.waterfall(
            'compaction/summary-error',
            {
              session: agent.session,
              sourceEventSeqs: prepared.inputSeqs,
              error,
              ...(signal === undefined ? {} : { signal }),
            },
            () => false,
          )
          if (!recovered) throw error
          prepared = prepare(validateSurfaceRegion(agent.session, prepared.start, prepared.end))
        }
      }

      const checkpointMessage = createUserMessage({
        content: frameHandoffSummary(summaryResult.summary, options.summaryPrefix) as ContentBlock[],
        source: compactCheckpointSource(compactionId, options.sourceCommandId),
      })
      const currentNodes = session.surface.nodes
      const endIndex = currentNodes.indexOf(end)
      const hasTailAfterEnd = endIndex >= 0 && endIndex < currentNodes.length - 1
      const placeholderOverhead = options.placement === 'handoff' && hasTailAfterEnd ? ROLE_OVERHEAD : 0
      const framedSummaryTokenCount = this.ctx.tokenMeter.estimateMessage(checkpointMessage) + placeholderOverhead
      if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) {
        throw new Error(
          `summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`,
        )
      }

      const summarized: SummarizedCompaction = {
        ...prepared,
        ...summaryResult,
        checkpointMessage,
      }

      if (options.owner === null) signal?.throwIfAborted()
      assertStable(summarized)
      stage = 'commit'

      const callRecord =
        summarized.llmStreamCall === true
          ? { rawOutput: summarized.rawOutput, llmStreamCall: true as const }
          : summarized.rawOutput === undefined
            ? {}
            : { rawOutput: summarized.rawOutput }

      const summaryEvent = session.append('compaction/summary', {
        compactionId: startEvent.data.compactionId,
        ...(startEvent.data.sourceCommandId === undefined
          ? {}
          : { sourceCommandId: startEvent.data.sourceCommandId }),
        summary: summarized.summary,
        ...callRecord,
        shadowedRange: { start: summarized.start, end: summarized.end },
        shadowedSeqs: [...summarized.shadowedSeqs],
        shadowedTokenCount: summarized.shadowedTokenCount,
        provider: summarized.provider,
        model: summarized.model,
        ...(summarized.maxTokens === undefined ? {} : { maxTokens: summarized.maxTokens }),
        ...(summarized.usage === undefined ? {} : { usage: summarized.usage }),
      })

      // Check whether retained recent tail nodes exist after `end` on the current surface.
      const commitNodes = session.surface.nodes
      const commitEndIndex = commitNodes.indexOf(summarized.end)
      const commitHasTail = commitEndIndex >= 0 && commitEndIndex < commitNodes.length - 1

      if (options.placement === 'handoff' && commitHasTail) {
        // Replace shadowed span in place with an empty compact-checkpoint user/message
        // (100% V4 persistence-valid outside open steps and across cold restore;
        // stripped before adapter dispatch by our `llm/stream` listener), then
        // append the real framed checkpoint user/message after the retained tail.
        const placeholder = createUserMessage({
          content: [],
          source: compactCheckpointSource(compactionId, options.sourceCommandId),
        })
        session.append('user/message', placeholder, {
          surfaceOp: { op: 'replace', startSeq: summarized.start, endSeq: summarized.end },
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...summarized.shadowedSeqs],
        })
        session.append('user/message', summarized.checkpointMessage, {
          surfaceOp: 'append',
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq],
        })
      } else {
        // Either `pre-handoff` placement or no retained tail after `end`.
        session.append('user/message', summarized.checkpointMessage, {
          surfaceOp: { op: 'replace', startSeq: summarized.start, endSeq: summarized.end },
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...summarized.shadowedSeqs],
        })
      }

      closing = true
      const endEvent = session.append('compaction/end', lifecycle)
      closed = true
      result = {
        compactionId: startEvent.data.compactionId,
        ...(startEvent.data.sourceCommandId === undefined
          ? {}
          : { sourceCommandId: startEvent.data.sourceCommandId }),
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        summary: summarized.summary,
        shadowedRange: { start: summarized.start, end: summarized.end },
        shadowedSeqs: [...summarized.shadowedSeqs],
        shadowedTokenCount: summarized.shadowedTokenCount,
      }
    } catch (error: unknown) {
      failure = { error, stage: closing ? 'commit' : stage }
      if (!closing) {
        closing = true
        try {
          session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
          closed = true
        } catch (closeError: unknown) {
          failure = { error: closeError, stage: 'commit' }
        }
      }
    }

    if (closed && options.flush !== undefined) {
      try {
        await options.flush()
      } catch (error: unknown) {
        flushFailure = error
      }
    }

    if (options.owner === null) signal?.throwIfAborted()
    if (failure !== undefined) {
      if (options.owner === null) throwManualFailure(failure)
      throw failure.error
    }
    if (flushFailure !== undefined) {
      throw new ManualCompactionError(
        'persistence',
        'manual compaction durability checkpoint failed',
        { cause: flushFailure },
      )
    }
    if (result === undefined) throw new Error('compaction committed without a result')
    return result
  }

  /** Transaction-internal summary call carrying the exact sidechat fork boundary. */
  async _summarizeForTransaction(
    input: SummarizationInput,
    agent: SummarizeAgent,
    signal?: AbortSignal,
    forkBoundarySeq?: SessionSeq,
  ): Promise<SummaryResult> {
    markSummaryStart(agent.session, this.mode)
    try {
      return await this._summarizeEnhanced(input, agent, signal, forkBoundarySeq)
    } finally {
      markSummaryEnd(agent.session.id)
    }
  }

  /**
   * Dispatch non-native summarization by orthogonal generator (`agentic` vs `oneshot`).
   * Agentic runs fall back cleanly to one-shot when sidechat services are
   * unavailable or no non-empty handoff file was produced.
   */
  async _summarizeEnhanced(
    input: SummarizationInput,
    agent: SummarizeAgent,
    signal?: AbortSignal,
    forkBoundarySeq?: SessionSeq,
  ): Promise<SummaryResult> {
    const { generator } = resolveModeStrategy(this.snapshot)
    if (generator === 'agentic') {
      const agenticResult = await this._summarizeAgentic(agent, signal, forkBoundarySeq)
      if (agenticResult !== null) return agenticResult
    }
    return await this._summarizeOneShot(input, agent, signal)
  }

  /**
   * Agentic sidechat summarization (`agentic-handoff`, `agentic-pre-handoff`,
   * or `custom` with `customGenerator: 'agentic'`).
   * Returns `null` when sidechat cannot run or produced no verified file so the
   * caller falls back to one-shot summarization.
   */
  async _summarizeAgentic(
    agent: SummarizeAgent,
    signal?: AbortSignal,
    forkBoundarySeq?: SessionSeq,
  ): Promise<SummaryResult | null> {
    const { target, policy, followsSessionModel } = this._resolveRoute(agent)
    const maxTokens = policy.maxTokens
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const effort = this._resolveEffort(info, agent, followsSessionModel)

    const sessionSeq = typeof agent.session.seq === 'number' ? agent.session.seq : 0
    const boundarySeq =
      forkBoundarySeq !== undefined
        ? forkBoundarySeq
        : sessionSeq > 0
          ? SessionSeq(sessionSeq - 1)
          : undefined
    if (boundarySeq === undefined) return null

    const customState = this.mode === 'custom' ? collectAuthoritativeState(this.ctx, agent) : undefined
    const instruction = (targetPath: string): string => {
      if (this.mode === 'custom') {
        const variables = customPromptVariables(customState, {
          target,
          policy: policy as PromptPolicyView,
          sessionId: agent.session.id,
          handoffPath: targetPath,
        })
        return buildCustomInstruction(this.snapshot.customPrompt, variables)
      }
      return agenticHandoffInstruction(targetPath)
    }

    const agentic = await runAgenticHandoff({
      ctx: this.ctx,
      parentAgent: agent,
      boundarySeq,
      target,
      ...(effort === undefined ? {} : { effort }),
      maxTokens,
      instruction,
      ...(signal === undefined ? {} : { signal }),
    })
    if (agentic === null) return null

    assertSummaryNonEmpty(agentic.body)
    const summary: ContentBlock[] =
      this.snapshot.summaryImage && SUMMARY_IMAGE_MODES.includes(this.mode)
        ? await this.summaryImageBlocks(agentic.body, agent, signal)
        : [{ type: 'text', text: agentic.body }]

    return {
      summary,
      rawOutput: [{ type: 'text', text: agentic.body }],
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...(agentic.usage === undefined ? {} : { usage: agentic.usage }),
    }
  }

  /**
   * One-shot auxiliary `ctx.llm.stream()` summarization (also the fallback path
   * for agentic modes when no verified handoff file was written).
   */
  async _summarizeOneShot(
    input: SummarizationInput,
    agent: SummarizeAgent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const { target, policy, followsSessionModel } = this._resolveRoute(agent)
    const maxTokens = policy.maxTokens
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const effort = this._resolveEffort(info, agent, followsSessionModel)
    const instruction =
      this.mode === 'custom'
        ? this._customInstruction(
            input,
            collectAuthoritativeState(this.ctx, agent),
            info,
            maxTokens,
            agent.session.id,
            target,
            policy,
          )
        : this._handoffInstruction(input, info, maxTokens)
    const finalMessage: RequestUserInput = deepFreeze({
      role: 'user',
      content: [{ type: 'text', text: instruction }],
    })
    const messages: RequestMessage[] = [...input.messages, finalMessage]
    const options: GenerateOptions = {
      provider: target.provider,
      model: target.model,
      messages,
      maxTokens,
      sessionId: agent.session.id,
      purpose: 'compaction',
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(signal === undefined ? {} : { signal }),
    }
    if (this.snapshot.cachePriority) {
      options.toolHistory = agent.session.toolHistory()
      if (input.tools !== undefined) options.tools = [...input.tools]
    }
    const assembler = new BlockAssembler()
    for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk)
    const error = finishError(assembler.finish)
    if (error !== undefined) throw error
    const rawOutput = assembler.blocks()
    if (contentHasImage(rawOutput)) {
      throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
    }
    const textBlocks = rawOutput.filter(
      (block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text',
    )
    const text = textBlocks.map((block) => block.text).join('\n')
    assertSummaryNonEmpty(text)

    const summary: ContentBlock[] =
      this.snapshot.summaryImage && SUMMARY_IMAGE_MODES.includes(this.mode)
        ? await this.summaryImageBlocks(text, agent, signal)
        : [{ type: 'text', text }]

    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    }
  }

  /**
   * Render the checkpoint as image attachment(s) and cite them in place of the
   * text block. Supported on all 5 enhanced modes; fail-closed on any error.
   * @param text - final checkpoint text to rasterize.
   * @param agent - owner of the compacted session, named in the page title.
   * @param signal - cancellation forwarded to model-capability resolution.
   * @returns the caption block, the exact-string list when present, then image blocks.
   * @throws {LlmError} with code BETTER_COMPACT_IMAGE on any failure.
   */
  async summaryImageBlocks(
    text: string,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<ContentBlock[]> {
    const attachments = optionalService<AttachmentsService>(this.ctx, 'attachments')
    if (attachments === undefined) {
      throw new LlmError(
        'better-compact: summaryImage is enabled but the host attachments service is unavailable; the checkpoint cannot carry rendered images',
        'BETTER_COMPACT_IMAGE' as BuiltinLlmFailureCode,
      )
    }
    await this.assertConversationAcceptsImages(agent, signal)
    const request: SummaryImageRequest = {
      text,
      title: `better-compact ${this.mode} checkpoint · ${agent.session.id}`,
    }
    const pages = await imageStep('could not render the summary image checkpoint', async () => {
      const fontPath = await requireFontPath()
      return renderSummaryImages(request, {
        fontPath,
        fontSize: this.snapshot.summaryImageFontSize,
        lineHeight: this.snapshot.summaryImageLineHeight,
        padding: this.snapshot.summaryImagePadding,
        pageIndex: this.snapshot.summaryImagePageIndex,
      })
    })
    const refs = await imageStep('could not store the rendered summary image checkpoint', () =>
      attachments.saveImages(
        pages.map((page) => ({
          data: page.data,
          mediaType: page.mediaType,
          name: page.name,
        })),
      ),
    )
    const totalBytes = pages.reduce((total, page) => total + page.data.byteLength, 0)
    const totalPixels = pages.reduce((total, page) => total + page.width * page.height, 0)
    this.ctx.logger.info(
      `better-compact: attached ${pages.length} summary image page(s), ${totalBytes} bytes, ${totalPixels} pixels total`,
    )
    if (totalPixels > REQUEST_IMAGE_PIXEL_BUDGET) {
      this.ctx.logger.warn(
        `better-compact: the attached summary image(s) total ${totalPixels} pixels, above the ${REQUEST_IMAGE_PIXEL_BUDGET}-pixel request budget; the adapter may offload them to placeholder text and drop the checkpoint content`,
      )
    }
    const exact = extractExactStrings(text)
    const exactStrings = formatExactStrings(exact)
    if (exact.length > 0) {
      this.ctx.logger.info(`better-compact: repeated ${exact.length} exact string(s) beside the checkpoint image(s)`)
    }
    return [
      { type: 'text', text: SUMMARY_IMAGE_CAPTION },
      ...(exactStrings === '' ? [] : [{ type: 'text' as const, text: exactStrings }]),
      ...refs.map((attachment): ContentBlock => ({ type: 'image', attachment })),
    ]
  }

  /**
   * Reject a rendered checkpoint the conversation's own model could not read.
   * Uses the next step's model selection (`agent.model.current()`) when present.
   * @param agent - owner of the compacted session.
   * @param signal - cancellation forwarded to model resolution.
   * @throws {LlmError} with code BETTER_COMPACT_IMAGE when the model is text-only.
   */
  async assertConversationAcceptsImages(agent: Agent, signal?: AbortSignal): Promise<void> {
    const selection = agent.model?.current?.()
    const conversationTarget =
      selection !== undefined
        ? { provider: selection.provider, model: selection.model }
        : routedTarget(agent.session) ?? routeFromAgentOptions(agent)
    if (conversationTarget === undefined) return
    const { provider, model } = conversationTarget
    const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
    const inputModalities = info.inputModalities
    if (inputModalities === undefined) {
      this.ctx.logger.warn(
        `better-compact: image input capability unknown for ${provider}/${model}; attaching the rendered checkpoint anyway`,
      )
      return
    }
    if (inputModalities.includes('image')) return
    throw new LlmError(
      `the conversation model ${provider}/${model} does not accept image input, so summaryImage cannot be used; turn it off or switch to a vision-capable model`,
      'BETTER_COMPACT_IMAGE' as BuiltinLlmFailureCode,
    )
  }

  /** Test/inspection helper: the mode this exact engine instance holds. */
  get activeMode(): CompactionMode {
    return this.mode
  }

  /**
   * Test/inspection helper: last process-observed failure for a session.
   * @param sessionId - session identity.
   * @returns the recorded failure, or undefined.
   */
  failureFor(sessionId: string): ReturnType<typeof lastCompactionFailure> {
    return lastCompactionFailure(sessionId)
  }

  /**
   * Test/inspection helper: whether a live summary attempt owns a session.
   * @param sessionId - session identity.
   * @returns the running attempt's mode, or null.
   */
  activeSummaryFor(sessionId: string): CompactionMode | null {
    return activeSummaryMode(sessionId)
  }

  /**
   * Test helper: compare the frozen snapshot with a candidate config.
   * @param candidate - configuration value to compare.
   * @returns true when both normalize identically.
   */
  snapshotEquals(candidate: unknown): boolean {
    return configEquals(this.snapshot, candidate)
  }
}

/** Re-exported for tests that assert the budget error type. */
export { BudgetConfigError }

export default BetterCompactEngine
