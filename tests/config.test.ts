import { test } from 'node:test'
import assert from 'node:assert/strict'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import {
  COMPACTION_GENERATORS,
  COMPACTION_PLACEMENTS,
  Config,
  DEFAULTS,
  ENGINE_ENTRY_ID,
  ENHANCED_CONFIG_KEYS,
  MAX_CUSTOM_SUMMARY_PREFIX_CHARS,
  MODES,
  ROW_CONFIG_KEYS,
  ROW_CONFIG_KEY,
  SUMMARY_IMAGE_MODES,
  deepFreeze,
  nativeSupportsCompactionRetries,
  readConfig,
  resolveModeStrategy,
  toNativeConfig,
} from '../src/config.ts'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** A mutable fake volatile reference with the real cosmokit shape. */
function fakeRef(initial: unknown) {
  let value: unknown = initial
  return {
    get: () => value,
    [VOLATILE_WRITE]: () => undefined,
    set: (next: unknown) => {
      value = next
    },
  }
}

/** Parse a raw (possibly invalid) row config through the real schema. */
function parseConfig(raw: unknown) {
  return Config(raw as Parameters<typeof Config>[0])
}

/** Build a normalized config from a partial raw config object. */
function normalize(partial: Record<string, unknown> = {}) {
  return readConfig({ ...rawDefaults(), ...partial })
}

/** Default raw values in plain (non-volatile) form. */
function rawDefaults() {
  return {
    mode: DEFAULTS.mode,
    auto: DEFAULTS.auto,
    thresholdRatio: DEFAULTS.thresholdRatio,
    headroomTokens: DEFAULTS.headroomTokens,
    summarizationProvider: DEFAULTS.summarizationProvider,
    summarizationModel: DEFAULTS.summarizationModel,
    reasoningEffort: DEFAULTS.reasoningEffort,
    customPlacement: DEFAULTS.customPlacement,
    customGenerator: DEFAULTS.customGenerator,
    customSummaryPrefix: DEFAULTS.customSummaryPrefix,
    cachePriority: DEFAULTS.cachePriority,
    summaryImage: DEFAULTS.summaryImage,
    compactionRetries: DEFAULTS.compactionRetries,
    maxOverflowRetries: DEFAULTS.maxOverflowRetries,
    modelPolicies: [],
  }
}

test('Config schema exposes every documented volatile field with defaults', () => {
  const parsed = Config({})
  assert.equal(parsed.mode.get(), 'handoff')
  assert.equal(parsed.auto.get(), true)
  assert.equal(parsed.thresholdRatio.get(), 0.8)
  assert.equal(parsed.headroomTokens.get(), 65536)
  assert.equal(parsed.retainRatio.get(), undefined)
  assert.equal(parsed.retainTokens.get(), undefined)
  assert.equal(parsed.summarizationProvider.get(), '')
  assert.equal(parsed.summarizationModel.get(), '')
  assert.equal(parsed.reasoningEffort.get(), '')
  assert.equal(parsed.customPrompt.get(), '')
  assert.equal(parsed.customPlacement.get(), 'handoff')
  assert.equal(parsed.customGenerator.get(), 'oneshot')
  assert.equal(parsed.customSummaryPrefix.get(), '')
  assert.equal(parsed.cachePriority.get(), true)
  assert.equal(parsed.summaryImage.get(), false)
  assert.equal(parsed.maxTokens.get(), undefined)
  assert.equal(parsed.compactionRetries.get(), 1)
  assert.equal(parsed.maxOverflowRetries.get(), 1)
  assert.deepEqual(parsed.modelPolicies.get(), [])
  for (const [key, field] of Object.entries(Config.dict!)) {
    assert.equal(field.meta.volatile === true, true, `${key} must be volatile`)
  }
})

test('readConfig normalizes defaults with handoff as the default mode', () => {
  assert.deepEqual(normalize(), {
    mode: 'handoff',
    auto: true,
    thresholdRatio: 0.8,
    headroomTokens: 65536,
    retainRatio: 0.16,
    retainTokens: null,
    summarizationProvider: '',
    summarizationModel: '',
    reasoningEffort: '',
    customPrompt: '',
    customPlacement: 'handoff',
    customGenerator: 'oneshot',
    customSummaryPrefix: '',
    cachePriority: true,
    summaryImage: false,
    summaryImageFontSize: 12,
    summaryImageLineHeight: 17,
    summaryImagePadding: 22,
    summaryImagePageIndex: false,
    maxTokens: 65536,
    compactionRetries: 1,
    maxOverflowRetries: 1,
    modelPolicies: [],
  })
})

test('legacy mode "goal" migrates gracefully to "handoff" while unknown modes still fail', () => {
  const fromPlain = readConfig({ ...rawDefaults(), mode: 'goal' })
  assert.equal(fromPlain.mode, 'handoff')

  const parsed = parseConfig({ mode: 'goal' })
  assert.equal(readConfig(parsed).mode, 'handoff')

  assert.throws(() => readConfig({ ...rawDefaults(), mode: 'legacy' }), /mode must be one of/)
  assert.throws(() => parseConfig({ mode: 'off' }))
})

test('resolveModeStrategy maps all 5 non-native modes orthogonally and rejects native', () => {
  assert.deepEqual(
    resolveModeStrategy({ mode: 'handoff', customPlacement: 'pre-handoff', customGenerator: 'agentic' }),
    { placement: 'handoff', generator: 'oneshot' },
  )
  assert.deepEqual(
    resolveModeStrategy({ mode: 'pre-handoff', customPlacement: 'handoff', customGenerator: 'agentic' }),
    { placement: 'pre-handoff', generator: 'oneshot' },
  )
  assert.deepEqual(
    resolveModeStrategy({ mode: 'agentic-handoff', customPlacement: 'pre-handoff', customGenerator: 'oneshot' }),
    { placement: 'handoff', generator: 'agentic' },
  )
  assert.deepEqual(
    resolveModeStrategy({ mode: 'agentic-pre-handoff', customPlacement: 'handoff', customGenerator: 'oneshot' }),
    { placement: 'pre-handoff', generator: 'agentic' },
  )
  for (const placement of COMPACTION_PLACEMENTS) {
    for (const generator of COMPACTION_GENERATORS) {
      assert.deepEqual(
        resolveModeStrategy({ mode: 'custom', customPlacement: placement, customGenerator: generator }),
        { placement, generator },
      )
    }
  }
  assert.throws(
    () => resolveModeStrategy({ mode: 'native', customPlacement: 'handoff', customGenerator: 'oneshot' }),
    TypeError,
  )
})

test('custom mode fields validate bounds and strip cleanly in toNativeConfig', () => {
  const custom = normalize({
    mode: 'custom',
    customPrompt: 'Write handoff to {{handoffPath}}',
    customPlacement: 'pre-handoff',
    customGenerator: 'agentic',
    customSummaryPrefix: 'Custom prefix:',
  })
  assert.equal(custom.customPlacement, 'pre-handoff')
  assert.equal(custom.customGenerator, 'agentic')
  assert.equal(custom.customSummaryPrefix, 'Custom prefix:')

  assert.throws(() => normalize({ customPlacement: 'post' }), /customPlacement/)
  assert.throws(() => normalize({ customGenerator: 'loop' }), /customGenerator/)
  assert.throws(() => normalize({ customSummaryPrefix: 42 }), /customSummaryPrefix/)
  assert.throws(
    () => normalize({ customSummaryPrefix: 'x'.repeat(MAX_CUSTOM_SUMMARY_PREFIX_CHARS + 1) }),
    /customSummaryPrefix must be at most/,
  )
  assert.throws(() => normalize({ mode: 'custom', customPrompt: '   ' }), /customPrompt is required/)

  const native = toNativeConfig(custom)
  for (const key of ['mode', 'customPrompt', 'customPlacement', 'customGenerator', 'customSummaryPrefix']) {
    assert.equal(key in native, false, `${key} must be stripped from native config`)
  }
})

test('summaryImage defaults to off, keeps explicit true, and supports all 5 enhanced modes', () => {
  assert.equal(normalize().summaryImage, false)
  assert.equal(normalize({ summaryImage: true }).summaryImage, true)
  assert.equal(normalize({ summaryImage: false }).summaryImage, false)
  assert.equal(DEFAULTS.summaryImage, false)
  assert.deepEqual(SUMMARY_IMAGE_MODES, [
    'handoff',
    'pre-handoff',
    'agentic-handoff',
    'agentic-pre-handoff',
    'custom',
  ])
})

test('readConfig resolves maxTokens from headroom when omitted and keeps explicit values', () => {
  assert.equal(normalize({ headroomTokens: 1234 }).maxTokens, 1234)
  assert.equal(normalize({ headroomTokens: 1234, maxTokens: 999 }).maxTokens, 999)
})

test('retention is one of ratio/tokens and supports the absolute form', () => {
  const ratio = normalize({ retainRatio: 0.1 })
  assert.equal(ratio.retainRatio, 0.1)
  assert.equal(ratio.retainTokens, null)
  const absolute = normalize({ retainTokens: 2048 })
  assert.equal(absolute.retainRatio, null)
  assert.equal(absolute.retainTokens, 2048)
  assert.equal(toNativeConfig(absolute).retainTokens, 2048)
  assert.equal(toNativeConfig(absolute).retainRatio, undefined)
})

test('toNativeConfig strips enhanced-only keys and keeps native meanings', () => {
  const native = toNativeConfig(normalize({ mode: 'agentic-handoff', reasoningEffort: 'high', cachePriority: false }))
  for (const key of ENHANCED_CONFIG_KEYS) {
    assert.equal(key in native, false, `${key} must be stripped`)
  }
  for (const key of ['thresholdRatio', 'headroomTokens', 'retainRatio', 'summarizationProvider', 'maxTokens', 'auto']) {
    assert.ok(key in native, key)
  }
})

test('toNativeConfig omits compactionRetries when the host engine drops it (DSH 0.3.0-rc.4+)', () => {
  const snapshot = normalize({
    compactionRetries: 2,
    modelPolicies: [
      { provider: 'deepseek', model: 'deepseek-chat', compactionRetries: 3, maxOverflowRetries: 2 },
    ],
  })

  const legacy = toNativeConfig(snapshot, { includeCompactionRetries: true }) as Record<string, unknown>
  assert.equal(legacy.compactionRetries, 2)
  assert.equal((legacy.modelPolicies as Record<string, unknown>[])?.[0]?.compactionRetries, 3)

  const modern = toNativeConfig(snapshot, { includeCompactionRetries: false })
  assert.equal('compactionRetries' in modern, false)
  assert.equal('compactionRetries' in (modern.modelPolicies?.[0] ?? {}), false)
  assert.equal(modern.modelPolicies?.[0]?.maxOverflowRetries, 2)
  assert.equal(modern.maxOverflowRetries, snapshot.maxOverflowRetries)
})

test('nativeSupportsCompactionRetries inspects real Schemastery BasicCompactionEngine.Config schemas', () => {
  // Schemastery object schemas are callable functions (`typeof schema === 'function'`) with a `.dict` map.
  const rc2Schema = z.object({ thresholdRatio: z.number(), compactionRetries: z.natural() })
  const rc4Schema = z.object({ thresholdRatio: z.number(), maxPressureFailures: z.natural() })
  assert.equal(nativeSupportsCompactionRetries(rc2Schema), true)
  assert.equal(nativeSupportsCompactionRetries(rc4Schema), false)
  assert.equal(nativeSupportsCompactionRetries(BasicCompactionEngine.Config), false)
  assert.equal(nativeSupportsCompactionRetries(undefined), true)
  assert.equal(nativeSupportsCompactionRetries({}), true)
})

test('the Config schema rejects exclusive ratio boundaries before readConfig runs', () => {
  assert.throws(() => Config({ thresholdRatio: 0 }))
  assert.throws(() => Config({ thresholdRatio: 1 }))
  assert.throws(() => Config({ retainRatio: 0 }))
  assert.throws(() => Config({ retainRatio: 1 }))
  assert.throws(() => Config({ modelPolicies: [{ provider: 'p', model: 'm', retainRatio: 0 }] }))
  assert.throws(() => Config({ modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 1 }] }))
  const parsed = Config({})
  assert.equal(parsed.thresholdRatio.get(), 0.8)
})

test('the Config schema is Web-client rehydratable and contains no transform node', () => {
  const json = Config.toJSON()
  const visit = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object') return false
    const record = node as typeof json
    if (record.type === 'transform') return true
    if (Array.isArray(record.list) && record.list.some(visit)) return true
    if (record.dict && Object.values(record.dict).some(visit)) return true
    return false
  }
  const roots = [json, ...Object.values(json.refs ?? {})]
  assert.equal(roots.some(visit), false, 'Config schema must not contain transform nodes')
})

test('unknown top-level and policy keys are rejected with actionable messages', () => {
  assert.throws(
    () => readConfig({ ...rawDefaults(), bogus: true }),
    /unknown configuration key "bogus"; supported keys:/,
  )
  const parsed = parseConfig({ mode: 'handoff', bogus: true })
  assert.throws(() => readConfig(parsed), /unknown configuration key "bogus"/)
  assert.throws(
    () => readConfig({ ...rawDefaults(), modelPolicies: [{ provider: 'p', model: 'm', bogus: true }] }),
    /modelPolicies\[0\]: unknown key "bogus"/,
  )
  const parsedPolicy = parseConfig({ modelPolicies: [{ provider: 'p', model: 'm', bogus: true }] })
  assert.throws(() => readConfig(parsedPolicy), /modelPolicies\[0\]: unknown key "bogus"/)
})

test('readConfig rejects conflicting or invalid settings', () => {
  const cases: Array<() => unknown> = [
    () => readConfig({ ...rawDefaults(), retainRatio: 0.2, retainTokens: 100 }),
    () => readConfig({ ...rawDefaults(), summarizationProvider: 'p' }),
    () => readConfig({ ...rawDefaults(), summarizationModel: 'm' }),
    () => readConfig({ ...rawDefaults(), retainRatio: 0.8 }),
    () => readConfig({ ...rawDefaults(), retainRatio: 0 }),
    () => readConfig({ ...rawDefaults(), retainRatio: 1 }),
    () => readConfig({ ...rawDefaults(), thresholdRatio: 0 }),
    () => readConfig({ ...rawDefaults(), thresholdRatio: 1 }),
    () => readConfig({ ...rawDefaults(), mode: 'off' }),
    () => readConfig({ ...rawDefaults(), headroomTokens: -1 }),
    () => readConfig({ ...rawDefaults(), headroomTokens: 1.5 }),
    () => readConfig({ ...rawDefaults(), maxTokens: 0 }),
    () => readConfig({ ...rawDefaults(), headroomTokens: 0 }),
    () => readConfig({ ...rawDefaults(), compactionRetries: -1 }),
    () => readConfig({ ...rawDefaults(), maxOverflowRetries: 0.5 }),
    () => readConfig({ ...rawDefaults(), reasoningEffort: '   ' }),
    () => readConfig({ ...rawDefaults(), cachePriority: 'yes' }),
    () => readConfig({ ...rawDefaults(), summaryImage: 'yes' }),
    () => readConfig({ ...rawDefaults(), modelPolicies: {} }),
  ]
  for (const [index, run] of cases.entries()) {
    assert.throws(run, TypeError, `case ${index} must be rejected`)
  }
})

test('modelPolicies preserve native exact-target semantics and validation', () => {
  const config = normalize({
    modelPolicies: [
      {
        provider: 'it-noop',
        model: 'noop',
        thresholdRatio: 0.5,
        retainRatio: 0.1,
        summarizationProvider: 'sum',
        summarizationModel: 'sum-model',
      },
    ],
  })
  assert.equal(config.modelPolicies.length, 1)
  assert.deepEqual(config.modelPolicies[0], {
    provider: 'it-noop',
    model: 'noop',
    thresholdRatio: 0.5,
    retainRatio: 0.1,
    summarizationProvider: 'sum',
    summarizationModel: 'sum-model',
  })

  assert.throws(
    () => normalize({ modelPolicies: [{ provider: 'a', model: 'b', extra: 1 }] }),
    /unknown key "extra"/,
  )
  assert.throws(
    () => normalize({ modelPolicies: [{ provider: 'a', model: 'b' }, { provider: 'a', model: 'b' }] }),
    /duplicate model policy/,
  )
  assert.throws(
    () => normalize({ modelPolicies: [{ provider: 'a', model: 'b', retainRatio: 0.9, thresholdRatio: 0.5 }] }),
    /must be less than/,
  )
  assert.throws(
    () => normalize({ modelPolicies: [{ provider: 'a', model: 'b', retainRatio: 0.1, retainTokens: 5 }] }),
    /mutually exclusive/,
  )
  assert.throws(
    () => normalize({ modelPolicies: [{ provider: 'a', model: 'b', summarizationProvider: 'p' }] }),
    /must be set together/,
  )
  const emptyPair = normalize({
    modelPolicies: [{ provider: 'a', model: 'b', summarizationProvider: '', summarizationModel: '' }],
  })
  assert.equal(emptyPair.modelPolicies[0]!.summarizationProvider, '')
  assert.equal(emptyPair.modelPolicies[0]!.summarizationModel, '')
})

test('a policy threshold cannot fall below an inherited global ratio retention', () => {
  assert.throws(
    () =>
      normalize({
        retainRatio: 0.5,
        modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.4 }],
      }),
    /inherited retainRatio \(0.5\) must be less than the resolved thresholdRatio \(0.4\)/,
  )
  const absolute = normalize({
    retainTokens: 100,
    modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.4 }],
  })
  assert.equal(absolute.modelPolicies[0]!.thresholdRatio, 0.4)
  assert.throws(
    () =>
      normalize({
        retainRatio: 0.1,
        modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.4, retainRatio: 0.45 }],
      }),
    /must be less than/,
  )
})

test('a policy-level headroom becomes that policy maxTokens only when global maxTokens is absent', () => {
  const implicit = normalize({
    modelPolicies: [{ provider: 'p', model: 'm', headroomTokens: 2048 }],
  })
  assert.equal(implicit.modelPolicies[0]!.maxTokens, 2048)
  assert.equal(implicit.maxTokens, 65536)

  const explicit = normalize({
    maxTokens: 4096,
    modelPolicies: [{ provider: 'p', model: 'm', headroomTokens: 2048 }],
  })
  assert.equal(explicit.modelPolicies[0]!.maxTokens, undefined)

  assert.throws(
    () =>
      normalize({
        modelPolicies: [{ provider: 'p', model: 'm', headroomTokens: 0 }],
      }),
    /maxTokens is required/,
  )
})

test('volatile references are read live and snapshots stay frozen', () => {
  const refs = Object.fromEntries(
    Object.entries({
      ...rawDefaults(),
      retainTokens: undefined,
      maxTokens: undefined,
    }).map(([key, value]) => [key, fakeRef(value)]),
  ) as Record<string, ReturnType<typeof fakeRef>>
  const before = readConfig(refs)
  assert.equal(before.mode, 'handoff')
  refs.mode!.set('agentic-pre-handoff')
  refs.thresholdRatio!.set(0.5)
  const after = readConfig(refs)
  assert.equal(after.mode, 'agentic-pre-handoff')
  assert.equal(before.mode, 'handoff')
  assert.notDeepEqual(after, before)
  const frozen = deepFreeze(before)
  assert.equal(Object.isFrozen(frozen), true)
  assert.equal(Object.isFrozen(frozen.modelPolicies), true)
})

test('stable row identities and keys match the published contract', () => {
  assert.equal(ENGINE_ENTRY_ID, 'dsh-better-compact-engine')
  assert.deepEqual(MODES, [
    'native',
    'handoff',
    'pre-handoff',
    'agentic-handoff',
    'agentic-pre-handoff',
    'custom',
  ])
  assert.equal(ROW_CONFIG_KEY, 'dsh-better-compact#dsh-better-compact')
  assert.deepEqual(ROW_CONFIG_KEYS, [
    'dsh-better-compact#dsh-better-compact',
    'dsh-better-dsh#dsh-better-compact',
    '@menghuan1918/dsh-apollo#dsh-better-compact',
    'dsh-apollo#dsh-better-compact',
  ])
})

test('checkpoint image layout defaults, ranges and the line-height coupling', () => {
  const defaults = normalize()
  assert.equal(defaults.summaryImageFontSize, 12)
  assert.equal(defaults.summaryImageLineHeight, 17)
  assert.equal(defaults.summaryImagePadding, 22)
  assert.equal(defaults.summaryImagePageIndex, false)
  const custom = normalize({
    summaryImageFontSize: 10,
    summaryImageLineHeight: 15,
    summaryImagePadding: 12,
    summaryImagePageIndex: true,
  })
  assert.equal(custom.summaryImageFontSize, 10)
  assert.equal(custom.summaryImageLineHeight, 15)
  assert.equal(custom.summaryImagePadding, 12)
  assert.equal(custom.summaryImagePageIndex, true)
  assert.throws(() => normalize({ summaryImageFontSize: 8 }), /summaryImageFontSize/)
  assert.throws(() => normalize({ summaryImageFontSize: 17 }), /summaryImageFontSize/)
  assert.throws(() => normalize({ summaryImageFontSize: 12, summaryImageLineHeight: 12 }), /summaryImageLineHeight/)
  assert.throws(() => normalize({ summaryImagePadding: 50 }), /summaryImagePadding/)
  assert.throws(() => normalize({ summaryImagePageIndex: 'yes' as unknown as boolean }), /summaryImagePageIndex/)
})
