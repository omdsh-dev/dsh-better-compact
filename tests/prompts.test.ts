import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as promptsModule from '../src/prompts.ts'
import {
  PROMPT_VARIABLES,
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  SUMMARY_PREFIX,
  agenticHandoffInstruction,
  agenticNudgeFinal,
  agenticNudgeFirst,
  assertSummaryNonEmpty,
  assertSummaryStructure,
  buildCustomInstruction,
  customPromptVariables,
  detectSummaryMode,
  expandCustomPrompt,
  frameHandoffSummary,
  handoffInstruction,
} from '../src/prompts.ts'

test('SUMMARY_PREFIX and frameHandoffSummary wrap blocks with default or custom prefix', () => {
  assert.equal(
    SUMMARY_PREFIX,
    'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:',
  )
  assert.equal(SUMMARY_OPEN_TAG, '<compacted-summary>')
  assert.equal(SUMMARY_CLOSE_TAG, '</compacted-summary>')

  const framedDefault = frameHandoffSummary([{ type: 'text', text: 'summary body' }])
  assert.deepEqual(framedDefault, [
    { type: 'text', text: `${SUMMARY_PREFIX}\n\n<compacted-summary>` },
    { type: 'text', text: 'summary body' },
    { type: 'text', text: '</compacted-summary>' },
  ])

  const framedBlankPrefix = frameHandoffSummary([{ type: 'text', text: 'body' }], '   ')
  assert.equal((framedBlankPrefix[0] as { text: string }).text, `${SUMMARY_PREFIX}\n\n<compacted-summary>`)

  const framedCustom = frameHandoffSummary(
    [
      { type: 'text', text: 'caption' },
      { type: 'image', attachment: { id: 'img-1' } },
    ],
    'Custom handoff header:',
  )
  assert.deepEqual(framedCustom, [
    { type: 'text', text: 'Custom handoff header:\n\n<compacted-summary>' },
    { type: 'text', text: 'caption' },
    { type: 'image', attachment: { id: 'img-1' } },
    { type: 'text', text: '</compacted-summary>' },
  ])
})

test('handoffInstruction matches the concise codex checkpoint prompt with merge rule and no redaction clause', () => {
  const text = handoffInstruction()
  assert.ok(text.includes('You are performing a CONTEXT CHECKPOINT COMPACTION.'))
  assert.ok(text.includes('Current progress and key decisions made'))
  assert.ok(text.includes('Important context, constraints, or user preferences'))
  assert.ok(text.includes('What remains to be done (clear next steps)'))
  assert.ok(text.includes('Any critical data, examples, or references needed to continue'))
  assert.ok(text.includes('Output only the checkpoint text: do not call any tool.'))
  assert.ok(text.includes('<compacted-summary>'))
  assert.equal(/redact|secret|credential/i.test(text), false)
})

test('agenticHandoffInstruction targets exact path with timestamp, staleness warning, suggested skills, and no redaction clause', () => {
  const target = '/home/user/.dsh/cache/better-compact/handoffs/sess-1/handoff_v3.md'
  const iso = '2026-12-25T08:00:00.000Z'
  const text = agenticHandoffInstruction(target, iso)
  assert.ok(text.includes(target))
  assert.ok(text.includes(iso))
  assert.ok(text.includes('Do NOT save it in the current workspace'))
  assert.ok(text.includes('every claim was true then but may have moved on'))
  assert.ok(text.includes('Suggested skills'))
  assert.ok(text.includes('reference them by path or URL'))
  assert.ok(text.includes('<compacted-summary>'))
  assert.equal(/redact|secret|credential/i.test(text), false)

  // Default timestamp falls back to an ISO timestamp when omitted.
  const withDefaultDate = agenticHandoffInstruction(target)
  assert.match(withDefaultDate, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
})

test('agenticNudgeFirst and agenticNudgeFinal name the exact target path', () => {
  const target = '/tmp/dsh/cache/better-compact/handoffs/s1/handoff_v1.md'
  const first = agenticNudgeFirst(target)
  const final = agenticNudgeFinal(target)
  assert.ok(first.includes(target))
  assert.match(first, /wrap up/i)
  assert.ok(final.includes(target))
  assert.match(final, /FINAL WARNING/)
  assert.match(final, /terminated/i)
})

test('assertSummaryNonEmpty and assertSummaryStructure check only non-empty text (no heading validation)', () => {
  assert.doesNotThrow(() => assertSummaryNonEmpty('Free-form summary with no H2 headings at all.'))
  assert.doesNotThrow(() => assertSummaryStructure('Just one line of notes.', 'handoff'))
  assert.throws(() => assertSummaryNonEmpty(''), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'BETTER_COMPACT_STRUCTURE')
    return true
  })
  assert.throws(() => assertSummaryNonEmpty('   \n\t '), /empty/)
  assert.throws(() => assertSummaryNonEmpty(null), /empty/)
  assert.throws(() => assertSummaryStructure('   ', 'pre-handoff'), /empty/)
})

test('customPromptVariables exposes handoffPath alongside timeline and session variables', () => {
  assert.ok(PROMPT_VARIABLES.some((entry) => entry.token === 'handoffPath'))
  const vars = customPromptVariables(
    {
      goal: {
        id: 'goal-1',
        revision: 1,
        objective: 'Finish compaction refactor',
        phase: 'active',
        roundsStarted: 1,
        maxGoalRounds: 5,
      },
      timeline: {
        activeTreeId: 'tree-1',
        activeTreeStatus: 'active',
        trees: [
          {
            id: 'tree-1',
            title: 'Plan A',
            description: '',
            status: 'active',
            active: true,
            total: 1,
            done: 0,
            unfinished: 1,
            paused: 0,
            blocked: 0,
          },
        ],
        activeTasks: [
          {
            id: 't-1',
            parent: null,
            title: 'Do work',
            status: 'active',
            done: [0, 1],
            priority: null,
            note: '',
            details: '',
          },
        ],
        openAnnotations: [],
        hasPendingPause: false,
        error: null,
      },
    },
    {
      sessionId: 'sess-42',
      handoffPath: '/tmp/dsh/cache/better-compact/handoffs/sess-42/handoff_v2.md',
      target: { provider: 'openai', model: 'gpt-5' },
      policy: { thresholdRatio: 0.8, retainRatio: 0.16 },
      now: new Date('2026-12-25T10:00:00.000Z'),
    },
  )
  assert.equal(vars.handoffPath, '/tmp/dsh/cache/better-compact/handoffs/sess-42/handoff_v2.md')
  assert.equal(vars.session, 'sess-42')
  assert.equal(vars.model, 'openai/gpt-5')
  assert.equal(vars.date, '2026-12-25T10:00:00.000Z')
  assert.match(vars.timeline, /Active tree tree-1/)

  const expanded = buildCustomInstruction('Save to {{handoffPath}} for {{session}} ({{unknown}})', vars)
  assert.equal(
    expanded,
    'Save to /tmp/dsh/cache/better-compact/handoffs/sess-42/handoff_v2.md for sess-42 ({{unknown}})',
  )

  // Values are never recursively expanded.
  assert.equal(expandCustomPrompt('{{a}}', { a: '{{b}}', b: 'nope' }), '{{b}}')
  assert.throws(() => buildCustomInstruction('   ', vars), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'BETTER_COMPACT_PROMPT')
    return true
  })
})

test('detectSummaryMode recognizes explicit metadata, native preamble, SUMMARY_PREFIX, custom prefix, and compacted tags', () => {
  assert.equal(detectSummaryMode('anything', { mode: 'agentic-handoff' }), 'agentic-handoff')
  assert.equal(detectSummaryMode('anything', { mode: 'pre-handoff' }), 'pre-handoff')

  const nativeFramed =
    'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n\n<compacted-summary>\nfoo\n</compacted-summary>'
  assert.equal(detectSummaryMode(nativeFramed), 'native')
  assert.equal(detectSummaryMode('## Primary Request and Intent\nx\n## Critical Context\ny'), 'native')

  const handoffFramed = `${SUMMARY_PREFIX}\n\n<compacted-summary>\nProgress notes\n</compacted-summary>`
  assert.equal(detectSummaryMode(handoffFramed), 'handoff')
  assert.equal(detectSummaryMode('raw summary', { checkpointText: handoffFramed }), 'handoff')

  assert.equal(
    detectSummaryMode('My custom header:\n\n<compacted-summary>\nbody\n</compacted-summary>', {
      customSummaryPrefix: 'My custom header:',
    }),
    'custom',
  )
  assert.equal(detectSummaryMode('<compacted-summary>\nbody\n</compacted-summary>'), 'handoff')
  assert.equal(detectSummaryMode('plain text with no markers'), null)
  assert.equal(detectSummaryMode(undefined), null)
})

test('removed legacy helpers (secret redaction, 5-heading contract, auto-continuation, state block) are not exported', () => {
  const exports = promptsModule as Record<string, unknown>
  for (const removed of [
    'redactSecrets',
    'redactContentBlocks',
    'CHECKPOINT_SECTIONS',
    'GOAL_SECTIONS',
    'HANDOFF_SECTIONS',
    'HANDOFF_TITLE',
    'goalInstruction',
    'renderStateBlock',
    'buildInstruction',
    'composeHandoffDocument',
    'continuationText',
  ]) {
    assert.equal(removed in exports, false, `${removed} should be removed`)
  }
})
