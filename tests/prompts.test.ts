import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHECKPOINT_SECTIONS,
  GOAL_SECTIONS,
  HANDOFF_SECTIONS,
  HANDOFF_TITLE,
  assertSummaryStructure,
  buildCustomInstruction,
  buildInstruction,
  composeHandoffDocument,
  continuationText,
  customPromptVariables,
  detectSummaryMode,
  goalInstruction,
  handoffInstruction,
  redactSecrets,
  renderStateBlock,
} from '../src/prompts.ts'

const validGoal = ['# Goal checkpoint', ...CHECKPOINT_SECTIONS.map((heading) => `${heading}\n- fact`)].join('\n')
const validHandoff = [HANDOFF_TITLE, ...CHECKPOINT_SECTIONS.map((heading) => `${heading}\n- fact`)].join('\n')

test('goal and handoff share the unified 5-section structure and core rules', () => {
  assert.equal(GOAL_SECTIONS, CHECKPOINT_SECTIONS)
  assert.equal(HANDOFF_SECTIONS, CHECKPOINT_SECTIONS)
  assert.equal(CHECKPOINT_SECTIONS.length, 5)
  const goal = goalInstruction()
  const handoff = handoffInstruction()
  for (const heading of CHECKPOINT_SECTIONS) {
    assert.ok(goal.includes(heading), `goal missing ${heading}`)
    assert.ok(handoff.includes(heading), `handoff missing ${heading}`)
  }
  assert.ok(handoff.includes(HANDOFF_TITLE))
  assert.equal(handoff.includes('## Current State'), false)
  assert.equal(handoff.includes('## Suggested Skills'), false)
  for (const instruction of [goal, handoff]) {
    assert.ok(instruction.includes('<compacted-summary>'))
    assert.ok(instruction.includes('[modified]'))
    assert.ok(instruction.includes('[read]'))
    assert.ok(instruction.includes('[searched]'))
    assert.ok(instruction.includes('[done/verified]'))
    assert.ok(instruction.includes('ruled-out dead ends'))
    assert.ok(instruction.includes('retained recent conversation tail'))
    assert.ok(instruction.includes('Timeline'))
    assert.ok(instruction.includes('Never mark incomplete work complete'))
  }
})

test('renderStateBlock includes authoritative goal, timeline, todos, questions, jobs and children without list truncation', () => {
  const todos = Array.from({ length: 45 }, (_, index) => ({ content: `todo ${index}`, status: 'pending' }))
  const block = renderStateBlock(
    {
      goal: {
        id: 'goal-1',
        revision: 1,
        objective: 'Ship 0.3 Timeline support',
        phase: 'active',
        roundsStarted: 2,
        maxGoalRounds: 8,
        blockedReason: undefined,
      },
      timeline: {
        activeTreeId: 'tree-1',
        activeTreeStatus: 'active',
        trees: [
          {
            id: 'tree-1',
            title: 'Compact prompt refresh',
            description: 'Streamline sections and support Timeline',
            status: 'active',
            active: true,
            total: 3,
            done: 1,
            unfinished: 2,
            paused: 0,
            blocked: 1,
          },
          {
            id: 'tree-2',
            title: 'Follow-up docs',
            description: '',
            status: 'pending',
            active: false,
            total: 2,
            done: 0,
            unfinished: 2,
            paused: 0,
            blocked: 0,
          },
        ],
        activeTasks: [
          {
            id: 'g-1',
            parent: null,
            title: 'Core engine',
            status: 'active',
            done: [0, 1],
            priority: 'P0',
            note: '',
            details: '',
          },
          {
            id: 't-1',
            parent: 'g-1',
            title: 'Read Timeline projection',
            status: 'done',
            done: [1, 1],
            priority: 'P0',
            note: 'Uses getProjections',
            details: 'Verified against DSH 0.3',
          },
          {
            id: 't-2',
            parent: 'g-1',
            title: 'Update prompts',
            status: 'active',
            done: [2, 4],
            priority: 'P1',
            note: 'Unified 5 sections',
            details: '',
          },
        ],
        openAnnotations: [
          {
            id: 'ann-1',
            targetKind: 'task',
            targetTree: 'tree-1',
            targetTask: 't-2',
            text: 'Keep headings in English',
          },
          {
            id: 'ann-2',
            targetKind: 'tree',
            targetTree: 'tree-1',
            text: 'Pause before pushing',
            requestedAction: 'pause',
          },
        ],
        hasPendingPause: true,
        error: null,
      },
      todos,
      questions: [
        { callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: 'Which provider?' }] },
      ],
      jobs: [{ id: 'bash-1', kind: 'bash', label: 'npm test', status: 'running' }],
      children: [{ id: 'child-1', depth: 1, label: 'child preset better-compact' }],
    },
    'goal',
  )
  assert.match(block.text, /phase active, rounds 2\/8/)
  assert.match(block.text, /Ship 0\.3 Timeline support/)
  assert.match(block.text, /Active tree tree-1 \(active, 1\/3 leaves done\): Compact prompt refresh/)
  assert.match(block.text, /Other tree tree-2 \(pending, 0\/2 leaves done, 2 unfinished\): Follow-up docs/)
  assert.match(block.text, /- \[active\] g-1 \(P0\): Core engine/)
  assert.match(block.text, /  - \[done\] t-1 \(P0\): Read Timeline projection — Uses getProjections \| details: Verified against DSH 0\.3/)
  assert.match(block.text, /  - \[active\] t-2 \(P1\) \[2\/4\]: Update prompts — Unified 5 sections/)
  assert.match(block.text, /annotation ann-1 \(tree=tree-1 task=t-2\): Keep headings in English/)
  assert.match(block.text, /annotation ann-2 \(tree=tree-1\) \[REQUESTED ACTION: PAUSE\]: Pause before pushing/)
  assert.match(block.text, /Timeline pause request is pending/)
  assert.match(block.text, /\[pending\] todo 0/)
  assert.match(block.text, /\[pending\] todo 44/)
  assert.equal(block.text.includes('more todos omitted'), false)
  assert.match(block.text, /callId call-1 \(continued\): Which provider\?/)
  assert.match(block.text, /bash-1 \(bash, running\): npm test/)
  assert.match(block.text, /child-1 \(depth 1\)/)
})

test('renderStateBlock warns about paused goals, paused timeline trees, and missing goal state', () => {
  const paused = renderStateBlock(
    {
      goal: { id: 'g', revision: 1, objective: 'Paused objective', phase: 'paused', roundsStarted: 1, maxGoalRounds: 2 },
      timeline: {
        activeTreeId: 'tree-1',
        activeTreeStatus: 'paused',
        trees: [
          {
            id: 'tree-1',
            title: 'Paused tree',
            description: '',
            status: 'paused',
            active: true,
            total: 1,
            done: 0,
            unfinished: 1,
            paused: 1,
            blocked: 0,
          },
        ],
        activeTasks: [],
        openAnnotations: [],
        hasPendingPause: false,
        error: 'storage read warning',
      },
    },
    'goal',
  )
  assert.match(paused.text, /Do not resume it, re-arm it, or claim completion/)
  assert.match(paused.text, /active Timeline task tree is paused/)
  assert.match(paused.text, /Timeline error: storage read warning/)
  const none = renderStateBlock({ goal: null }, 'goal')
  assert.match(none.text, /No authoritative goal is set/)
  const unavailable = renderStateBlock({ goal: null, goalError: 'not live' }, 'goal')
  assert.match(unavailable.text, /Goal state unavailable: not live/)
})

test('customPromptVariables exposes timeline alongside existing variables', () => {
  const empty = customPromptVariables({ goal: null, timeline: null })
  assert.equal(empty.timeline, '(no active timeline)')
  const populated = customPromptVariables({
    goal: null,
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
  })
  assert.match(populated.timeline, /Active tree tree-1/)
  assert.match(populated.timeline, /- \[active\] t-1: Do work/)
  assert.match(buildCustomInstruction('Timeline:\n{{timeline}}', populated), /Active tree tree-1/)
})

test('buildInstruction appends full authoritative state at the end with no budget note', () => {
  const state = renderStateBlock({ goal: null, todos: [{ content: 'x', status: 'pending' }] }, 'goal')
  const full = buildInstruction('goal', state)
  assert.ok(full.startsWith(goalInstruction()))
  assert.ok(full.indexOf('## Authoritative state at compaction time') > full.indexOf('## Next Actions'))
  assert.match(full, /\[pending\] x/)
  assert.equal(full.includes('## Budget note'), false)
})

test('assertSummaryStructure is fail-closed for the unified 5-section contract', () => {
  assert.doesNotThrow(() => assertSummaryStructure(validGoal, 'goal'))
  assert.doesNotThrow(() => assertSummaryStructure(validHandoff, 'handoff'))
  assert.throws(() => assertSummaryStructure('', 'goal'), /empty/)
  assert.throws(() => assertSummaryStructure('# only a title', 'goal'), /missing required sections/)
  assert.throws(
    () => assertSummaryStructure(validHandoff.replace(HANDOFF_TITLE, '# Something else'), 'handoff'),
    /must start with/,
  )
})

test('detectSummaryMode proves only DSH 0.3 structures and native format', () => {
  assert.equal(detectSummaryMode(validGoal), 'goal')
  assert.equal(detectSummaryMode(validHandoff), 'handoff')
  assert.equal(
    detectSummaryMode('## Primary Request and Intent\nx\n## Critical Context\ny'),
    'native',
  )
  // Legacy 8/10-section checkpoints are no longer matched.
  assert.equal(detectSummaryMode('## Current Goal and Unresolved Requests\n- old'), null)
  assert.equal(detectSummaryMode(`${HANDOFF_TITLE}\n## Suggested Skills\n- old`), null)
  assert.equal(detectSummaryMode('some old summary without headings'), null)
  assert.equal(detectSummaryMode(undefined), null)
})

test('redactSecrets removes recognizable credentials and leaves normal text', () => {
  const raw = [
    'key sk-abcdefghijklmnopqrstuvwx and token ghp_abcdefghijklmnopqrstuvwxyz0123',
    'aws AKIAABCDEFGHIJKLMNOP',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz.1234',
    'password="hunter2hunter2"',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
    'normal text: file /tmp/x and error ENOENT',
  ].join('\n')
  const redacted = redactSecrets(raw)
  assert.equal(redacted.includes('sk-abcdefghijklmnopqrstuvwx'), false)
  assert.equal(redacted.includes('ghp_abcdefghijklmnopqrstuvwxyz0123'), false)
  assert.equal(redacted.includes('AKIAABCDEFGHIJKLMNOP'), false)
  assert.equal(redacted.includes('abcdefghijklmnopqrstuvwxyz.1234'), false)
  assert.equal(redacted.includes('hunter2hunter2'), false)
  assert.equal(redacted.includes('MIIE...'), false)
  assert.match(redacted, /\[REDACTED PRIVATE KEY\]/)
  assert.match(redacted, /normal text: file \/tmp\/x and error ENOENT/)
})

test('composeHandoffDocument carries the real path and a single title', () => {
  const document = composeHandoffDocument({
    body: `${HANDOFF_TITLE}\n\n## Progress & Status\n- [in-progress] x`,
    path: '/tmp/dsh-better-compact-abc/session.md',
    createdAt: '2026-10-28T00:00:00.000Z',
    sessionId: 'session-1',
  })
  assert.equal(document.startsWith(`${HANDOFF_TITLE}\n`), true)
  assert.equal(document.match(/# Session Handoff/g)!.length, 1)
  assert.match(document, /Handoff file: \/tmp\/dsh-better-compact-abc\/session\.md/)
  assert.match(document, /Session: session-1/)
  assert.match(document, /self-contained|convenience copy/)
  assert.match(document, /## Progress & Status/)
})

test('continuationText is an ordinary same-session instruction', () => {
  const text = continuationText({ shadowedSeqs: [1, 2, 3] }, '/tmp/handoff.md')
  assert.match(text, /Continue the same task in this session/)
  assert.match(text, /\/tmp\/handoff\.md/)
  assert.match(text, /Do not create or switch sessions/)
  assert.match(text, /3 history items/)
})
