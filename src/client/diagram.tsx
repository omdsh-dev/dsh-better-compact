/**
 * dsh-better-compact — 3-stage compaction process diagram.
 *
 * Pure presentation: token values are labelled estimates, never measured usage.
 * Designed as three clean top-to-bottom horizontal bands with zero crossing
 * arrows: (1) Context before compaction & input scope, (2) Summary generator,
 * and (3) Resulting message order sent on the next turn.
 */
import React from 'react'
import type { InspectPreview } from '../shared/contract.ts'
import { DEFAULT_RETAIN_RATIO, type ConfigDraft } from './draft.ts'
import { t } from './locales/index.ts'
import { processText, ratioText, tokensText, type ProjectedBudget } from './controls.tsx'


export interface CompactionFlowProps {
  mode: string
  draft: ConfigDraft
  projected?: ProjectedBudget | null
  preview?: InspectPreview | null
  fixedTokens?: number | null
}

interface FlowSpec {
  readonly fullHistory: boolean
  readonly summaryFirst: boolean
  readonly agentic: boolean
  readonly processBadge: string
  readonly processTitle: string
  readonly processBody: string | null
  readonly orderBadge: string
  readonly resultTitle: string
  readonly resultSub: string
  readonly final: string
  readonly aria: string
}

/** Estimate pill width cleanly for mixed CJK/ASCII badges inside SVG nodes. */
function pillWidth(label: string): number {
  let width = 16
  for (const ch of label) width += ch.charCodeAt(0) > 127 ? 10.5 : 6.2
  return Math.max(44, Math.ceil(width))
}

function resolveFlowSpec(mode: string, draft: ConfigDraft): FlowSpec {
  if (mode === 'native') {
    return {
      fullHistory: false,
      summaryFirst: true,
      agentic: false,
      processBadge: t('svgNativeSideTag'),
      processTitle: t('svgNativeTitle'),
      processBody: t('svgNativeBody'),
      orderBadge: t('svgOrderNativeBadge'),
      resultTitle: t('svgNativeResult'),
      resultSub: t('svgNativeResultBody'),
      final: t('svgNativeFinal'),
      aria: t('svgNativeAria'),
    }
  }
  if (mode === 'pre-handoff') {
    return {
      fullHistory: false,
      summaryFirst: true,
      agentic: false,
      processBadge: t('svgPreHandoffSideTag'),
      processTitle: t('svgPreHandoffTitle'),
      processBody: t('svgPreHandoffBody'),
      orderBadge: t('svgOrderPreBadge'),
      resultTitle: t('svgPreHandoffResult'),
      resultSub: t('svgPreHandoffResultBody'),
      final: t('svgPreHandoffFinal'),
      aria: t('svgPreHandoffAria'),
    }
  }
  if (mode === 'agentic-handoff') {
    return {
      fullHistory: true,
      summaryFirst: false,
      agentic: true,
      processBadge: t('svgAgenticSideTag'),
      processTitle: t('svgAgenticHandoffTitle'),
      processBody: null,
      orderBadge: t('svgOrderPostBadge'),
      resultTitle: t('svgAgenticHandoffResult'),
      resultSub: t('svgAgenticHandoffResultBody'),
      final: t('svgAgenticHandoffFinal'),
      aria: t('svgAgenticHandoffAria'),
    }
  }
  if (mode === 'agentic-pre-handoff') {
    return {
      fullHistory: false,
      summaryFirst: true,
      agentic: true,
      processBadge: t('svgAgenticSideTag'),
      processTitle: t('svgAgenticPreHandoffTitle'),
      processBody: null,
      orderBadge: t('svgOrderPreBadge'),
      resultTitle: t('svgAgenticPreHandoffResult'),
      resultSub: t('svgAgenticPreHandoffResultBody'),
      final: t('svgAgenticPreHandoffFinal'),
      aria: t('svgAgenticPreHandoffAria'),
    }
  }
  if (mode === 'custom') {
    const summaryFirst = draft.customPlacement === 'pre-handoff'
    const agentic = draft.customGenerator === 'agentic'
    const hasCustomPrefix = draft.customSummaryPrefix.trim().length > 0
    return {
      fullHistory: !summaryFirst,
      summaryFirst,
      agentic,
      processBadge: agentic ? t('svgCustomAgenticTag') : t('svgCustomOneshotTag'),
      processTitle: agentic ? t('svgCustomTitleAgentic') : t('svgCustomTitleOneshot'),
      processBody: agentic
        ? null
        : (hasCustomPrefix ? t('svgCustomBodyCustomPrefix') : t('svgCustomBodyDefaultPrefix')),
      orderBadge: summaryFirst ? t('svgOrderPreBadge') : t('svgOrderPostBadge'),
      resultTitle: t('svgCustomResult'),
      resultSub: summaryFirst
        ? (hasCustomPrefix ? t('svgCustomResultPreCustom') : t('svgCustomResultPreDefault'))
        : (hasCustomPrefix ? t('svgCustomResultPostCustom') : t('svgCustomResultPostDefault')),
      final: agentic
        ? (summaryFirst ? t('svgCustomFinalAgenticPre') : t('svgCustomFinalAgenticPost'))
        : (summaryFirst ? t('svgCustomFinalPre') : t('svgCustomFinalPost')),
      aria: summaryFirst ? t('svgCustomAriaPre') : t('svgCustomAriaPost'),
    }
  }
  return {
    fullHistory: true,
    summaryFirst: false,
    agentic: false,
    processBadge: t('svgHandoffSideTag'),
    processTitle: t('svgHandoffTitle'),
    processBody: t('svgHandoffBody'),
    orderBadge: t('svgOrderPostBadge'),
    resultTitle: t('svgHandoffResult'),
    resultSub: t('svgHandoffResultBody'),
    final: t('svgHandoffFinal'),
    aria: t('svgHandoffAria'),
  }
}

/** Three-stage horizontal SVG process diagram for the selected compaction strategy. */
export function CompactionFlow(props: CompactionFlowProps): React.ReactElement {
  const { draft, projected, preview } = props
  const mode = props.mode === 'goal' ? 'handoff' : props.mode
  const ratio = Number(draft.thresholdRatio === '' ? 0.8 : draft.thresholdRatio)
  const retainRatio = Number(draft.retainRatio === '' ? DEFAULT_RETAIN_RATIO : draft.retainRatio)
  const fixed = typeof props.fixedTokens === 'number' && Number.isFinite(props.fixedTokens) ? props.fixedTokens : null
  const earlier = projected && fixed !== null ? Math.max(0, projected.threshold - projected.retain - fixed) : null
  const retain = projected ? projected.retain : null
  const marker = 'bc-flow-' + React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const accentMarker = marker + '-accent'
  const spec = resolveFlowSpec(mode, draft)

  const fixedSub = draft.cachePriority && mode !== 'native' ? t('svgFixedCachedSub') : t('svgFixedSub')
  const earlierSub = earlier === null ? t('svgPendingTag') : '\u2248 ' + tokensText(earlier)
  const retainSub = retain === null ? t('svgKeepTag') : '\u2248 ' + tokensText(retain)
  const previewText = preview && Number.isFinite(preview.beforeTokens) && Number.isFinite(preview.afterUpperBoundTokens)
    ? t('svgPreview', { before: tokensText(preview.beforeTokens), after: tokensText(preview.afterUpperBoundTokens) })
    : projected ? t('svgProjected', { summary: tokensText(projected.summary) }) : null

  const segment = (
    id: string,
    x: number,
    y: number,
    width: number,
    height: number,
    title: string,
    sub: string,
    tone: string,
  ): React.ReactElement => (
    <g data-node={id}>
      <rect className={'dsh-bc-node ' + tone} x={x} y={y} width={width} height={height} rx={6} />
      <text x={x + width / 2} y={y + height / 2 - 4} textAnchor="middle" className="dsh-bc-svg-seg-title">{title}</text>
      <text x={x + width / 2} y={y + height / 2 + 13} textAnchor="middle" className="dsh-bc-svg-seg-sub">{sub}</text>
    </g>
  )

  const pill = (
    cx: number,
    cy: number,
    label: string,
    accent: boolean,
  ): React.ReactElement => {
    const w = pillWidth(label)
    return (
      <g>
        <rect
          className={'dsh-bc-svg-tag ' + (accent ? 'dsh-bc-svg-tag-accent' : '')}
          x={cx - w / 2} y={cy - 10} width={w} height={20} rx={10}
        />
        <text
          x={cx} y={cy + 3.5} textAnchor="middle"
          className={'dsh-bc-svg-tag-text ' + (accent ? 'dsh-bc-svg-tag-text-accent' : '')}
        >
          {label}
        </text>
      </g>
    )
  }

  const processBadgeW = pillWidth(spec.processBadge)
  const bracketCenter = spec.fullHistory ? 220 : 151
  const bracketRight = spec.fullHistory ? 424 : 286
  const scopeLabel = spec.fullHistory ? t('svgScopeFullBadge') : t('svgScopeEarlierBadge')

  return (
    <svg className="dsh-bc-strategy-svg" viewBox="0 0 440 426" role="img" aria-label={spec.aria}
      data-bc="compaction-flow" data-mode-flow={mode}>
      <title>{spec.aria}</title>
      <desc>{spec.aria}</desc>
      <defs>
        <marker id={marker} viewBox="0 0 6 6" refX={6} refY={3} markerWidth={6} markerHeight={6}
          orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0 0 L6 3 L0 6 Z" fill="var(--cfg-subtle)" />
        </marker>
        <marker id={accentMarker} viewBox="0 0 6 6" refX={6} refY={3} markerWidth={6} markerHeight={6}
          orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0 0 L6 3 L0 6 Z" fill="var(--cfg-accent)" />
        </marker>
      </defs>

      {/* ── Stage 1: Before compaction & input scope ─────────────────── */}
      <g data-stage="before">
        <text x={12} y={18} className="dsh-bc-svg-stage">{t('svgStageBefore')}</text>
        {segment('fixed', 12, 26, 88, 50, t('svgFixedShort'), fixedSub, '')}
        {segment('earlier', 104, 26, 186, 50, processText('earlier'), earlierSub, 'dsh-bc-node-strong')}
        {segment('recent', 294, 26, 134, 50, processText('recent'), retainSub, 'dsh-bc-node-strong')}

        {/* Clean input-scope bracket (zero crossings) */}
        <path
          className={spec.fullHistory ? 'dsh-bc-edge dsh-bc-edge-accent' : 'dsh-bc-edge'}
          d={`M16 80 L16 88 L${bracketRight} 88 L${bracketRight} 80`}
        />
        <path
          className={spec.fullHistory ? 'dsh-bc-edge dsh-bc-edge-accent' : 'dsh-bc-edge'}
          d={`M${bracketCenter} 88 L${bracketCenter} 96`}
        />
        {pill(bracketCenter, 106, scopeLabel, spec.fullHistory)}
        {!spec.fullHistory ? pill(361, 106, t('svgScopeSkippedBadge'), false) : null}
        <path
          className={spec.fullHistory ? 'dsh-bc-edge dsh-bc-edge-accent' : 'dsh-bc-edge'}
          data-from="input" data-to="compress"
          d={`M${bracketCenter} 116 L${bracketCenter} 134`}
          markerEnd={'url(#' + (spec.fullHistory ? accentMarker : marker) + ')'}
        />
      </g>

      {/* ── Stage 2: Generator process card ──────────────────────────── */}
      <g data-stage="generate" data-node="compress">
        <rect className="dsh-bc-node dsh-bc-node-strong" x={12} y={136} width={416} height={86} rx={8} />
        <text x={24} y={155} className="dsh-bc-svg-stage">{t('svgStageGenerate')}</text>
        <g aria-hidden={true}>
          <rect
            className={'dsh-bc-svg-tag ' + (mode !== 'native' ? 'dsh-bc-svg-tag-accent' : '')}
            x={416 - processBadgeW} y={142} width={processBadgeW} height={18} rx={9}
          />
          <text
            x={416 - processBadgeW / 2} y={154} textAnchor="middle"
            className={'dsh-bc-svg-tag-text ' + (mode !== 'native' ? 'dsh-bc-svg-tag-text-accent' : '')}
          >
            {spec.processBadge}
          </text>
        </g>
        <text x={24} y={179} className="dsh-bc-svg-card-title">{spec.processTitle}</text>
        {spec.agentic ? (
          <g data-bc="agentic-steps">
            <rect className="dsh-bc-node" x={24} y={190} width={88} height={22} rx={5} />
            <text x={68} y={204.5} textAnchor="middle" className="dsh-bc-svg-step">{t('svgStepVerify')}</text>
            <text x={119} y={204.5} textAnchor="middle" className="dsh-bc-svg-arrow-glyph">{'\u2192'}</text>
            <rect className="dsh-bc-node dsh-bc-node-accent" x={126} y={190} width={134} height={22} rx={5} />
            <text x={193} y={204.5} textAnchor="middle" className="dsh-bc-svg-step dsh-bc-svg-step-accent">{t('svgStepWrite')}</text>
            <text x={267} y={204.5} textAnchor="middle" className="dsh-bc-svg-arrow-glyph">{'\u2192'}</text>
            <rect className="dsh-bc-node" x={274} y={190} width={142} height={22} rx={5} />
            <text x={345} y={204.5} textAnchor="middle" className="dsh-bc-svg-step">{t('svgStepNudge')}</text>
          </g>
        ) : (
          <text x={24} y={204} className="dsh-bc-svg-card-sub">{spec.processBody}</text>
        )}
      </g>

      {/* Single centered flow arrow into Stage 3 */}
      <path
        className="dsh-bc-edge dsh-bc-edge-accent"
        data-from="compress" data-to="after"
        d="M220 222 L220 246"
        markerEnd={'url(#' + accentMarker + ')'}
      />

      {/* ── Stage 3: Next-turn message order ─────────────────────────── */}
      <g data-stage="after">
        <text x={12} y={262} className="dsh-bc-svg-stage">{t('svgStageAfter')}</text>
        <text x={428} y={262} textAnchor="end" className="dsh-bc-svg-order-note">{spec.orderBadge}</text>
        {segment('after-fixed', 12, 270, 88, 56, t('svgFixedShort'), fixedSub, '')}
        {spec.summaryFirst ? (
          <React.Fragment>
            {segment('summary', 104, 270, 174, 56, spec.resultTitle, spec.resultSub, 'dsh-bc-node-accent')}
            {segment('retained', 282, 270, 146, 56, t('svgRetained'), t('svgRetainedSub'), 'dsh-bc-node-strong')}
          </React.Fragment>
        ) : (
          <React.Fragment>
            {segment('retained', 104, 270, 146, 56, t('svgRetained'), t('svgRetainedSub'), 'dsh-bc-node-strong')}
            {segment('summary', 254, 270, 174, 56, spec.resultTitle, spec.resultSub, 'dsh-bc-node-accent')}
          </React.Fragment>
        )}

        <g data-node="continue">
          <rect className="dsh-bc-node" x={12} y={334} width={416} height={34} rx={6} />
          <text x={220} y={355} textAnchor="middle" className="dsh-bc-svg-result"
            data-bc="process-result" data-mode-result={mode}>{spec.final}</text>
        </g>
      </g>

      {/* ── Footer summary notes ─────────────────────────────────────── */}
      <text x={12} y={392} className="dsh-bc-svg-note">
        {draft.auto ? t('svgAuto', { ratio: ratioText(ratio), retain: ratioText(retainRatio) }) : t('svgManual')}
      </text>
      {previewText ? <text x={12} y={412} className="dsh-bc-svg-note">{previewText}</text> : null}
    </svg>
  )
}
