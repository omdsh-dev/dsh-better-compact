import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import {
  collectAuthoritativeState,
  handoffContinuationBlockers,
  readRunningChildren,
  readRunningJobs,
} from '../src/state.ts'
import type { AgentView } from '../src/shared/services.ts'

/**
 * Minimal context double: only the optional-service lookup is read, and the
 * registered faces are deliberately untyped so each scenario can supply a
 * partial document/service shape exactly like the runtime does.
 */
function fakeCtx(services: Record<string, unknown>): Context {
  return { get: (name: string) => services[name] } as unknown as Context
}

/** Minimal live-agent double. */
function fakeAgent(
  { id = 'agent-1', status = 'idle', parentSession, preset }: {
    id?: string
    status?: string
    parentSession?: string
    preset?: string
  } = {},
): AgentView {
  return {
    id,
    status,
    options: {},
    inbox: { nextTurn: [], nextStep: [] },
    session: {
      id,
      header: {
        ...(parentSession === undefined ? {} : { parentSession }),
        ...(preset === undefined ? {} : { agentPreset: preset }),
      },
    },
  }
}

test('collectAuthoritativeState reads goal, timeline, todos, questions, jobs and children via getProjections without writes', () => {
  const agent = fakeAgent()
  const writes: unknown[] = []
  const ctx = fakeCtx({
    goals: {
      get: (target: unknown) => {
        assert.equal(target, agent)
        return {
          id: 'goal-1',
          revision: 2,
          objective: 'Ship S2',
          phase: 'active',
          roundsStarted: 1,
          maxGoalRounds: 5,
        }
      },
    },
    sessionProjections: {
      getProjections: (session: unknown, keys: ReadonlySet<string>) => {
        assert.equal(session, agent.session)
        assert.deepEqual([...keys], ['todos', 'userQuestions', 'timeline'])
        return {
          values: {
            todos: [{ content: 'tests', status: 'in_progress' }],
            userQuestions: {
              active: [{ callId: 'c1', state: 'continued', questions: [{ id: 'q', question: 'ok?' }] }],
            },
            timeline: {
              activeTreeId: 'tree-1',
              trees: [
                {
                  id: 'tree-1',
                  title: 'Refactor',
                  description: 'Main plan',
                  tasks: [
                    { id: 'grp-1', parent: null, title: 'Group', status: 'active', priority: 'P0', note: '', details: '' },
                    { id: 't-1', parent: 'grp-1', title: 'Done task', status: 'done', done: [1, 1], priority: null, note: 'ok', details: '' },
                    { id: 't-2', parent: 'grp-1', title: 'Active task', status: 'active', done: [1, 3], priority: 'P1', note: 'wip', details: 'more info' },
                    { id: 't-old', parent: 'grp-1', title: 'Retired task', status: 'retired', done: [0, 1], priority: null, note: 'drop', details: '' },
                  ],
                },
                {
                  id: 'tree-2',
                  title: 'Secondary',
                  description: '',
                  tasks: [
                    { id: 's-1', parent: null, title: 'Later', status: 'pending', done: [0, 1], priority: null, note: '', details: '' },
                  ],
                },
              ],
              annotations: [
                {
                  id: 'ann-open',
                  target: { kind: 'task', tree: 'tree-1', task: 't-2' },
                  text: 'Please check edge case',
                  reply: null,
                },
                {
                  id: 'ann-replied',
                  target: { kind: 'tree', tree: 'tree-1' },
                  text: 'Already handled',
                  reply: { text: 'Done', createdAt: 10 },
                },
                {
                  id: 'ann-resolved-pause',
                  target: { kind: 'tree', tree: 'tree-1' },
                  text: 'Old pause',
                  reply: null,
                  control: { action: 'pause', outcome: { status: 'applied', at: 5 } },
                },
              ],
              error: null,
            },
          },
        }
      },
      snapshot: () => {
        throw new Error('deprecated snapshot() must not be called')
      },
      stateOf: () => {
        throw new Error('deprecated projection reads are forbidden')
      },
    },
    jobs: {
      list: () => [
        { id: 'job-1', kind: 'bash', label: 'npm test', owner: 'agent-1', status: 'running' },
        { id: 'job-2', kind: 'bash', label: 'done', owner: 'agent-1', status: 'completed' },
        { id: 'job-3', kind: 'bash', label: 'other', owner: 'agent-2', status: 'running' },
        { id: 'job-4', kind: 'bash', label: 'unowned', status: 'running' },
      ],
    },
    agents: { list: () => [agent] },
  })
  const state = collectAuthoritativeState(ctx, agent)
  assert.equal(state.goal!.objective, 'Ship S2')
  assert.deepEqual(state.todos, [{ content: 'tests', status: 'in_progress' }])
  assert.equal(state.questions[0]!.callId, 'c1')
  assert.deepEqual(state.jobs.map((job) => job.id), ['job-1'])
  assert.deepEqual(state.children, [])
  assert.ok(state.timeline !== null)
  assert.equal(state.timeline.activeTreeId, 'tree-1')
  assert.equal(state.timeline.activeTreeStatus, 'active')
  assert.equal(state.timeline.hasPendingPause, false)
  assert.equal(state.timeline.trees.length, 2)
  assert.deepEqual(state.timeline.trees[0], {
    id: 'tree-1',
    title: 'Refactor',
    description: 'Main plan',
    status: 'active',
    active: true,
    total: 2,
    done: 1,
    unfinished: 1,
    paused: 0,
    blocked: 0,
  })
  // Retired task is filtered; t-1 inherits P0 from grp-1; t-2 keeps explicit P1.
  assert.deepEqual(
    state.timeline.activeTasks.map((task) => [task.id, task.priority, task.status]),
    [
      ['grp-1', 'P0', 'active'],
      ['t-1', 'P0', 'done'],
      ['t-2', 'P1', 'active'],
    ],
  )
  assert.deepEqual(state.timeline.openAnnotations, [
    {
      id: 'ann-open',
      targetKind: 'task',
      targetTree: 'tree-1',
      targetTask: 't-2',
      text: 'Please check edge case',
    },
  ])
  assert.deepEqual(writes, [])
})

test('collectAuthoritativeState degrades to empty/unknown without optional services', () => {
  const agent = fakeAgent()
  const state = collectAuthoritativeState(fakeCtx({}), agent)
  assert.deepEqual(state, { goal: null, timeline: null, todos: [], questions: [], jobs: [], children: [] })
  const broken = collectAuthoritativeState(
    fakeCtx({
      goals: {
        get: () => {
          throw new Error('GOAL_AGENT_NOT_LIVE')
        },
      },
    }),
    agent,
  )
  assert.equal(broken.goal, null)
  assert.match(broken.goalError!, /GOAL_AGENT_NOT_LIVE/)
})

test('authoritative projection failure cannot masquerade as no pending work', () => {
  const ctx = fakeCtx({
    sessionProjections: {
      getProjections: () => {
        throw new Error('projection unavailable')
      },
    },
  })
  assert.throws(() => collectAuthoritativeState(ctx, fakeAgent()), /projection unavailable/)
  assert.throws(() => handoffContinuationBlockers(ctx, fakeAgent()), /projection unavailable/)
})

test('readRunningChildren follows parentSession lineage and running status', () => {
  const root = fakeAgent({ id: 'root' })
  const child = fakeAgent({ id: 'child', status: 'running', parentSession: 'root' })
  const grandchild = fakeAgent({ id: 'grandchild', status: 'running', parentSession: 'child', preset: 'eng' })
  const idleChild = fakeAgent({ id: 'idle-child', parentSession: 'root' })
  const stranger = fakeAgent({ id: 'stranger', status: 'running', parentSession: 'elsewhere' })
  const ctx = fakeCtx({ agents: { list: () => [root, child, grandchild, idleChild, stranger] } })
  const running = readRunningChildren(ctx, root)
  assert.deepEqual(running.map((entry) => [entry.id, entry.depth]), [
    ['child', 1],
    ['grandchild', 2],
  ])
  assert.match(running[1]!.label!, /eng/)
})

test('readRunningJobs filters by owner and live status', () => {
  const agent = fakeAgent({ id: 'owner' })
  const ctx = fakeCtx({
    jobs: {
      list: () => [
        { id: 'a', owner: 'owner', status: 'running', kind: 'bash', label: 'a' },
        { id: 'b', owner: 'owner', status: 'stopping', kind: 'bash', label: 'b' },
        { id: 'c', owner: 'owner', status: 'failed', kind: 'bash', label: 'c' },
        { id: 'd', owner: 'other', status: 'running', kind: 'bash', label: 'd' },
        { id: 'e', status: 'running', kind: 'bash', label: 'e' },
      ],
    },
  })
  assert.deepEqual(readRunningJobs(ctx, agent).map((job) => job.id), ['a', 'b'])
})

test('handoffContinuationBlockers allows an idle, quiet agent — including open Timeline discussion or single blocked task', () => {
  const agent = fakeAgent()
  const ctx = fakeCtx({
    agents: { list: () => [agent] },
    sessionProjections: {
      getProjections: () => ({
        values: {
          timeline: {
            activeTreeId: 'tree-1',
            trees: [
              {
                id: 'tree-1',
                title: 'Active work',
                tasks: [
                  { id: 't-1', parent: null, title: 'Blocked leaf', status: 'blocked', done: [0, 1] },
                  { id: 't-2', parent: null, title: 'Active leaf', status: 'active', done: [0, 1] },
                ],
              },
            ],
            annotations: [
              {
                id: 'ann-1',
                target: { kind: 'tree', tree: 'tree-1' },
                text: 'User left feedback for the agent to read',
                reply: null,
              },
            ],
            error: null,
          },
        },
      }),
    },
  })
  assert.deepEqual(handoffContinuationBlockers(ctx, agent).blockers, [])
})

test('handoffContinuationBlockers refuses every documented unsafe state including Timeline pause states', () => {
  const base = fakeAgent()
  const cases: Array<{ name: string; agent: AgentView; services: Record<string, unknown>; expected: RegExp }> = [
    {
      name: 'running',
      agent: { ...base, status: 'running' },
      services: { agents: { list: () => [] } },
      expected: /not idle/,
    },
    {
      name: 'queued input',
      agent: { ...base, inbox: { nextTurn: [{}], nextStep: [] } },
      services: { agents: { list: () => [] } },
      expected: /queued input/,
    },
    {
      name: 'paused goal',
      agent: base,
      services: {
        agents: { list: () => [] },
        goals: {
          get: () => ({ objective: 'x', phase: 'paused', roundsStarted: 1, maxGoalRounds: 2 }),
        },
      },
      expected: /goal is paused/,
    },
    {
      name: 'pending timeline pause request',
      agent: base,
      services: {
        agents: { list: () => [] },
        sessionProjections: {
          getProjections: () => ({
            values: {
              timeline: {
                activeTreeId: 'tree-1',
                trees: [{ id: 'tree-1', title: 'Plan', tasks: [{ id: 't-1', parent: null, title: 'A', status: 'active' }] }],
                annotations: [
                  {
                    id: 'ann-pause',
                    target: { kind: 'tree', tree: 'tree-1' },
                    text: 'Pause',
                    reply: null,
                    control: { action: 'pause', outcome: null },
                  },
                ],
                error: null,
              },
            },
          }),
        },
      },
      expected: /Timeline pause request is pending/,
    },
    {
      name: 'paused active timeline tree',
      agent: base,
      services: {
        agents: { list: () => [] },
        sessionProjections: {
          getProjections: () => ({
            values: {
              timeline: {
                activeTreeId: 'tree-1',
                trees: [
                  {
                    id: 'tree-1',
                    title: 'Paused plan',
                    tasks: [
                      { id: 't-1', parent: null, title: 'Done', status: 'done' },
                      { id: 't-2', parent: null, title: 'Paused', status: 'paused' },
                    ],
                  },
                ],
                annotations: [],
                error: null,
              },
            },
          }),
        },
      },
      expected: /active Timeline task tree is paused/,
    },
    {
      name: 'pending question',
      agent: base,
      services: {
        agents: { list: () => [] },
        sessionProjections: {
          getProjections: () => ({
            values: {
              userQuestions: { active: [{ callId: 'c', state: 'open', questions: [] }] },
            },
          }),
        },
      },
      expected: /question is still pending/,
    },
    {
      name: 'running job',
      agent: base,
      services: {
        agents: { list: () => [] },
        jobs: { list: () => [{ id: 'j', owner: base.id, status: 'running', kind: 'bash', label: 'x' }] },
      },
      expected: /background job/,
    },
    {
      name: 'running child',
      agent: base,
      services: {
        agents: {
          list: () => [base, fakeAgent({ id: 'child', status: 'running', parentSession: base.id })],
        },
      },
      expected: /child agent is still running/,
    },
  ]
  for (const item of cases) {
    const ctx = fakeCtx(item.services)
    assert.match(handoffContinuationBlockers(ctx, item.agent).blockers.join('; '), item.expected, item.name)
  }
})
