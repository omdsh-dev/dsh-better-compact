import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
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
import { createSystemMessage, createUserMessage, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, CreateAgentFromDataOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import {
  AGENTIC_FIRST_NUDGE_STEP,
  AGENTIC_MAX_STEPS,
  createCompactionToolGuard,
  isReadOnlyShellCommand,
  runAgenticHandoff,
} from '../src/agentic.ts'
import type { CompactionToolGuard } from '../src/agentic.ts'
import { isCompactionSidechat, resetLiveRegistry } from '../src/live.ts'
import { agenticHandoffInstruction, agenticNudgeFinal, agenticNudgeFirst } from '../src/prompts.ts'

const tempDirs: string[] = []
after(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function stubSessionDataService(): SessionDataService {
  return {
    getState: () => undefined,
    getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
  } as unknown as SessionDataService
}

function createSampleSession(id: string, cwd: string): { session: Session; data: ArraySessionData } {
  const sessionId = SessionId(id)
  const header = buildSessionHeader(sessionId, { cwd, agentPreset: 'eng-preset' })
  const log = checkSessionLog(sessionId, header, [], SessionLogOffset(0), 'snapshot')
  const data = new ArraySessionData(log, stubSessionDataService())
  const session = ConcreteSession.fromData(data, { mode: 'create' })

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'system/message',
    { turn: 1, step: 1, message: createSystemMessage('System prompt') },
    { surfaceOp: 'append' },
  )
  session.append('request/header', {
    header: { config: { provider: 'p', model: 'm', maxTokens: 100 } },
    reason: 'initial',
  })
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: 'Earlier message' }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Earlier answer' }],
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
    createUserMessage({ content: [{ type: 'text', text: 'Recent tail question' }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Recent tail reply' }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  return { session, data }
}

test('createCompactionToolGuard allows read-only tools and exact targetPath writes only', async () => {
  const dir = await makeTempDir('bc-guard-')
  const targetPath = join(dir, 'handoff_v1.md')
  const workspaceDir = join(dir, 'workspace')
  const guard = createCompactionToolGuard(targetPath, workspaceDir)

  // Read-only tools are allowed.
  for (const name of ['read_file', 'read', 'grep', 'glob', 'ls', 'find_files', 'git_status', 'view_file', 'search_web']) {
    assert.equal(guard({ name, arguments: { path: join(workspaceDir, 'src/index.ts') } }), undefined, name)
  }

  // Write/edit/patch to exact targetPath is allowed (including relative path resolving to targetPath).
  assert.equal(guard({ name: 'write_file', arguments: { path: targetPath, content: '# Handoff' } }), undefined)
  assert.equal(guard({ name: 'edit_file', arguments: { file_path: '../handoff_v1.md' } }), undefined)
  assert.equal(
    guard({
      name: 'apply_patch',
      arguments: { patch: `*** Begin Patch\n*** Add File: ${targetPath}\n+# Handoff\n*** End Patch` },
    }),
    undefined,
  )

  // Write/edit/patch to ANY other path is denied.
  assert.match(
    guard({ name: 'write_file', arguments: { path: join(workspaceDir, 'src/index.ts'), content: 'x' } }) ?? '',
    /only write the handoff document/,
  )
  assert.match(
    guard({ name: 'write_file', arguments: { path: join(dir, 'handoff_v2.md'), content: 'x' } }) ?? '',
    /only write the handoff document/,
  )
  assert.match(
    guard({
      name: 'multi_edit',
      arguments: { files: [{ path: targetPath }, { path: join(workspaceDir, 'other.ts') }] },
    }) ?? '',
    /only write the handoff document/,
  )
  assert.match(
    guard({
      name: 'apply_patch',
      arguments: { patch: `*** Begin Patch\n*** Delete File: ${targetPath}\n*** End Patch` },
    }) ?? '',
    /only write the handoff document/,
  )
  // Remote host write is denied even when path string matches.
  assert.match(
    guard({ name: 'write_file', arguments: { path: targetPath }, host: { id: 'remote-1' } }) ?? '',
    /not on a remote host/,
  )

  // Always-denied tools (destructive FS, interactive, subagent, goal/todo/timeline mutation, run_code).
  for (const name of ['ask_user', 'question', 'subagent', 'invoke_subagent', 'swarm', 'run_code', 'delete_file', 'rm', 'todo_write', 'goal_update', 'timeline_write']) {
    const denial = guard({ name, arguments: {} })
    assert.ok(typeof denial === 'string' && denial.length > 0, `${name} must be denied`)
  }

  // Unknown tools fail closed unless clearly read-only without mutating verbs.
  assert.equal(guard({ name: 'inspect_metrics', arguments: {} }), undefined)
  assert.ok(guard({ name: 'deploy_service', arguments: {} }) !== undefined)
  assert.ok(guard({ name: 'read_and_write', arguments: {} }) !== undefined)
})

test('isReadOnlyShellCommand permits strictly read-only inspection and blocks mutations', () => {
  const allowed = [
    'git status',
    'git -C /repo diff --stat',
    'git log -n 5 --oneline',
    'git branch --show-current',
    'git branch -a',
    'git tag --list',
    'git stash list',
    'git remote -v',
    'git config --get user.name',
    'ls -la src',
    'rg "TODO" src | head -n 20',
    'cat package.json && wc -l README.md',
    'find src -name "*.ts" 2>/dev/null',
    'sed -n "1,20p" src/engine.ts',
    'gh pr view 123',
  ]
  for (const cmd of allowed) {
    assert.equal(isReadOnlyShellCommand(cmd), true, `expected allowed: ${cmd}`)
  }

  const denied = [
    '',
    'rm -rf /tmp/foo',
    'echo hi > file.txt',
    'cat a >> b',
    'git commit -m "wip"',
    'git checkout main',
    'git branch new-branch',
    'git branch -D old',
    'git reset --hard',
    'git push origin main',
    'sed -i "s/a/b/" file.ts',
    'find . -delete',
    'find . -exec rm {} +',
    'ls $(whoami)',
    'ls `pwd`',
    'npm install',
    'python -c "print(1)"',
    'node -e "process.exit(0)"',
    'ls\nrm foo',
    'awk \'BEGIN { system("rm x") }\'',
    'gh pr merge 123',
  ]
  for (const cmd of denied) {
    assert.equal(isReadOnlyShellCommand(cmd), false, `expected denied: ${cmd}`)
  }

  const guard = createCompactionToolGuard('/tmp/handoff_v1.md')
  assert.equal(guard({ name: 'bash', arguments: { command: 'git status && ls' } }), undefined)
  assert.match(
    guard({ name: 'bash', arguments: { command: 'git commit -m "nope"' } }) ?? '',
    /read-only inspection commands/,
  )
})

test('runAgenticHandoff forks in-memory, preserves preset/model/effort, enforces guard, and reads verified file + usage', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-home-')
  const { session: parentSession } = createSampleSession('sess-agentic-1', dshHome)
  const ctx = new Context()
  const parentCtx = ctx.extend({})
  const parentAgent = {
    id: parentSession.id,
    ctx: parentCtx,
    session: parentSession,
    options: { provider: 'p', model: 'm' },
  } as unknown as Agent

  let capturedData: SessionData | undefined
  let capturedOptions: CreateAgentFromDataOptions | undefined
  let composedFromParent = false
  let selectedModel: ModelSelection | undefined
  let installedGuard: CompactionToolGuard | undefined
  let disposed = false
  let sidechatWasMarkedDuringRun = false

  const sessionDataSvc = stubSessionDataService()
  ctx.provide('sessionData', sessionDataSvc)
  ctx.provide('agentPresets', {
    composeFrom: (_childCtx: Context, pCtx: Context) => {
      if (pCtx === parentCtx) composedFromParent = true
      return 'eng-preset'
    },
  })
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      capturedData = data
      capturedOptions = options
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      const childCtx = ctx.extend({})
      childCtx.provide('tools', {
        guard: (g: CompactionToolGuard) => {
          installedGuard = g
          return () => undefined
        },
      })
      let promptReceived = ''
      const childAgent = {
        id: childSession.id,
        ctx: childCtx,
        session: childSession,
        model: {
          select: (sel: ModelSelection) => {
            selectedModel = sel
          },
        },
        followup: (msg: { content: readonly { type: string; text?: string }[] }) => {
          promptReceived = msg.content[0]?.text ?? ''
        },
        steer: () => undefined,
        cancel: () => undefined,
        whenIdle: async () => {
          sidechatWasMarkedDuringRun = isCompactionSidechat(childSession.id)
          // Extract targetPath from prompt and simulate tool guard check + file write + assistant usage.
          const match = /EXACT file path: `([^`]+)`/.exec(promptReceived)
          assert.ok(match !== null, 'prompt must contain exact target path')
          const targetPath = match[1]!
          assert.ok(installedGuard !== undefined, 'tool guard must be installed')
          assert.equal(installedGuard({ name: 'write_file', arguments: { path: targetPath } }), undefined)
          assert.ok(installedGuard({ name: 'write_file', arguments: { path: join(dshHome, 'other.md') } }) !== undefined)
          await writeFile(targetPath, '# Agentic Handoff\n\nVerified summary body.', 'utf8')
          childSession.append('turn/start', { turn: 3 })
          childSession.append('step/start', { turn: 3, step: 1 })
          childSession.append(
            'assistant/message',
            {
              turn: 3,
              step: 1,
              message: createAssistantMessage({
                content: [{ type: 'text', text: 'Done.' }],
                source: { provider: 'p', model: 'm' },
              }),
              stream: [],
              usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 100 },
            },
            { surfaceOp: 'append' },
          )
          childSession.append('step/end', { turn: 3, step: 1 })
          childSession.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
        },
      } as unknown as Agent

      await options.setup?.(childCtx, childAgent)
      return {
        agent: childAgent,
        dispose: async () => {
          disposed = true
        },
      }
    },
  })

  try {
    const boundarySeq = SessionSeq(parentSession.seq - 1)
    const result = await runAgenticHandoff({
      ctx,
      parentAgent,
      boundarySeq,
      target: { provider: 'p', model: 'm' },
      effort: 'high' as never,
      maxTokens: 2048,
      instruction: (path) => agenticHandoffInstruction(path, '2026-12-25T00:00:00Z'),
      dshHome,
    })

    assert.ok(result !== null)
    assert.equal(result.version, 1)
    assert.equal(result.body, '# Agentic Handoff\n\nVerified summary body.')
    assert.equal(await readFile(result.path, 'utf8'), result.body)
    assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 45, cacheReadTokens: 100 })
    assert.equal(composedFromParent, true, 'must inherit parent preset composition')
    assert.deepEqual(selectedModel, { provider: 'p', model: 'm', reasoningEffort: 'high' })
    assert.equal(capturedData instanceof ArraySessionData, true, 'sidechat must use in-memory ArraySessionData')
    assert.equal(capturedData?.header.origin, 'side')
    assert.equal(capturedData?.header.parentSession, parentSession.id)
    assert.equal(capturedOptions?.mode, 'create')
    assert.equal(sidechatWasMarkedDuringRun, true, 'sidechat must be marked during run to prevent recursive compaction')
    assert.equal(disposed, true, 'handle must always be disposed')
    assert.equal(isCompactionSidechat(capturedData!.header.id), false, 'sidechat mark must be cleaned up after dispose')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runAgenticHandoff forks at pre-recent boundary for agentic-pre-handoff', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-pre-')
  const { session: parentSession } = createSampleSession('sess-pre-1', dshHome)
  // Find the seq of the first turn's assistant message (before turn 2 recent tail).
  let preBoundary: SessionSeq | undefined
  for (let i = 0; i < parentSession.seq; i += 1) {
    const ev = parentSession.eventAt(SessionSeq(i))
    if (ev?.type === 'assistant/message' && ev.data.turn === 1) {
      preBoundary = ev.seq
      break
    }
  }
  assert.ok(preBoundary !== undefined)

  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent
  let inheritedTexts: string[] = []

  ctx.provide('sessionData', stubSessionDataService())
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      inheritedTexts = childSession
        .deriveMessages()
        .flatMap((m) => m.content)
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)

      const childCtx = ctx.extend({})
      let targetPath = ''
      const childAgent = {
        id: childSession.id,
        ctx: childCtx,
        session: childSession,
        model: { select: () => undefined },
        followup: (msg: { content: readonly { type: string; text?: string }[] }) => {
          const match = /EXACT file path: `([^`]+)`/.exec(msg.content[0]?.text ?? '')
          targetPath = match?.[1] ?? ''
        },
        steer: () => undefined,
        cancel: () => undefined,
        whenIdle: async () => {
          await writeFile(targetPath, 'Pre-handoff summary', 'utf8')
        },
      } as unknown as Agent
      await options.setup?.(childCtx, childAgent)
      return { agent: childAgent, dispose: async () => undefined }
    },
  })

  try {
    const result = await runAgenticHandoff({
      ctx,
      parentAgent,
      boundarySeq: preBoundary,
      target: { provider: 'p', model: 'm' },
      instruction: (path) => agenticHandoffInstruction(path),
      dshHome,
    })
    assert.ok(result !== null)
    assert.equal(result.body, 'Pre-handoff summary')
    assert.ok(inheritedTexts.includes('Earlier message'))
    assert.ok(inheritedTexts.includes('Earlier answer'))
    assert.equal(inheritedTexts.includes('Recent tail question'), false, 'pre-handoff fork must exclude recent tail')
    assert.equal(inheritedTexts.includes('Recent tail reply'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runAgenticHandoff fires step 10 first nudge, step 12 final nudge, and force-stops at step 13', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-steps-')
  const { session: parentSession } = createSampleSession('sess-steps', dshHome)
  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent

  const preStepMessagesByStep = new Map<number, string[]>()
  let cancelCause: unknown
  let step13Decision: unknown

  ctx.provide('sessionData', stubSessionDataService())
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      const childCtx = ctx.extend({})
      let preStepHandler: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
      const wrappedCtx = Object.assign(Object.create(childCtx), {
        on: (event: string, listener: (...args: any[]) => any) => {
          if (event === 'agent/pre-step') preStepHandler = listener
          return () => true
        },
      }) as Context

      const childAgent = {
        id: childSession.id,
        ctx: wrappedCtx,
        session: childSession,
        model: { select: () => undefined },
        followup: () => undefined,
        steer: () => undefined,
        cancel: (cause: unknown) => {
          cancelCause = cause
        },
        whenIdle: async () => {
          assert.ok(preStepHandler !== undefined)
          for (let step = 1; step <= AGENTIC_MAX_STEPS + 1; step += 1) {
            const decision = (await preStepHandler(
              { agent: childAgent, turn: 1, step, messages: [], signal: new AbortController().signal },
              async () => ({ kind: 'enter', messages: [] }),
            )) as { kind: string; messages?: { content: { text?: string }[] }[] }
            if (step === AGENTIC_MAX_STEPS + 1) {
              step13Decision = decision
            } else {
              preStepMessagesByStep.set(
                step,
                (decision.messages ?? []).map((m) => m.content[0]?.text ?? ''),
              )
            }
          }
        },
      } as unknown as Agent

      await options.setup?.(wrappedCtx, childAgent)
      return { agent: childAgent, dispose: async () => undefined }
    },
  })

  try {
    const result = await runAgenticHandoff({
      ctx,
      parentAgent,
      boundarySeq: SessionSeq(parentSession.seq - 1),
      target: { provider: 'p', model: 'm' },
      instruction: (path) => agenticHandoffInstruction(path),
      dshHome,
    })

    // File was never written, so returns null (triggers one-shot fallback in engine).
    assert.equal(result, null)
    assert.deepEqual(preStepMessagesByStep.get(9), [])
    const step10 = preStepMessagesByStep.get(AGENTIC_FIRST_NUDGE_STEP) ?? []
    assert.equal(step10.length, 1)
    assert.ok(step10[0]!.includes('wrap up your investigation'))
    assert.deepEqual(preStepMessagesByStep.get(11), [])
    const step12 = preStepMessagesByStep.get(AGENTIC_MAX_STEPS) ?? []
    assert.equal(step12.length, 1)
    assert.ok(step12[0]!.includes('FINAL WARNING'))
    assert.deepEqual(step13Decision, { kind: 'reject' })
    assert.deepEqual(cancelCause, { kind: 'hook', reason: 'compaction-step-limit' })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runAgenticHandoff steers first and final nudges on premature agent/turn-stopping until file is written', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-stop-')
  const { session: parentSession } = createSampleSession('sess-stop', dshHome)
  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent

  const steered: string[] = []
  let targetPath = ''

  ctx.provide('sessionData', stubSessionDataService())
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      const childCtx = ctx.extend({})
      let turnStoppingHandler: (() => Promise<void>) | undefined
      const wrappedCtx = Object.assign(Object.create(childCtx), {
        on: (event: string, listener: (...args: any[]) => any) => {
          if (event === 'agent/turn-stopping') turnStoppingHandler = listener
          return () => true
        },
      }) as Context

      const childAgent = {
        id: childSession.id,
        ctx: wrappedCtx,
        session: childSession,
        model: { select: () => undefined },
        followup: (msg: { content: readonly { type: string; text?: string }[] }) => {
          const match = /EXACT file path: `([^`]+)`/.exec(msg.content[0]?.text ?? '')
          targetPath = match?.[1] ?? ''
        },
        steer: (msg: { content: readonly { type: string; text?: string }[] }) => {
          steered.push(msg.content[0]?.text ?? '')
        },
        cancel: () => undefined,
        whenIdle: async () => {
          assert.ok(turnStoppingHandler !== undefined)
          // 1st premature stop: no file yet -> steers nudge #1.
          await turnStoppingHandler()
          // 2nd premature stop: still no file -> steers nudge #2.
          await turnStoppingHandler()
          // Now model writes file; 3rd turn-stopping should NOT steer again.
          await writeFile(targetPath, 'Written after final nudge', 'utf8')
          await turnStoppingHandler()
        },
      } as unknown as Agent

      await options.setup?.(wrappedCtx, childAgent)
      return { agent: childAgent, dispose: async () => undefined }
    },
  })

  try {
    const result = await runAgenticHandoff({
      ctx,
      parentAgent,
      boundarySeq: SessionSeq(parentSession.seq - 1),
      target: { provider: 'p', model: 'm' },
      instruction: (path) => agenticHandoffInstruction(path),
      dshHome,
    })

    assert.ok(result !== null)
    assert.equal(result.body, 'Written after final nudge')
    assert.deepEqual(steered, [agenticNudgeFirst(targetPath), agenticNudgeFinal(targetPath)])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runAgenticHandoff forwards parent abort and rethrows instead of falling back', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-abort-')
  const { session: parentSession } = createSampleSession('sess-abort', dshHome)
  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent

  const controller = new AbortController()
  let cancelledCause: unknown
  let disposed = false

  ctx.provide('sessionData', stubSessionDataService())
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      const childCtx = ctx.extend({})
      let releaseIdle: (() => void) | undefined
      const idlePromise = new Promise<void>((resolve) => {
        releaseIdle = resolve
      })
      const childAgent = {
        id: childSession.id,
        ctx: childCtx,
        session: childSession,
        model: { select: () => undefined },
        followup: () => {
          queueMicrotask(() => controller.abort(new Error('user aborted compaction')))
        },
        steer: () => undefined,
        cancel: (cause: unknown) => {
          cancelledCause = cause
          releaseIdle?.()
        },
        whenIdle: () => idlePromise,
      } as unknown as Agent
      await options.setup?.(childCtx, childAgent)
      return {
        agent: childAgent,
        dispose: async () => {
          disposed = true
        },
      }
    },
  })

  try {
    await assert.rejects(
      () =>
        runAgenticHandoff({
          ctx,
          parentAgent,
          boundarySeq: SessionSeq(parentSession.seq - 1),
          target: { provider: 'p', model: 'm' },
          instruction: (path) => agenticHandoffInstruction(path),
          dshHome,
          signal: controller.signal,
        }),
      /user aborted compaction/,
    )
    assert.deepEqual(cancelledCause, { kind: 'parent' })
    assert.equal(disposed, true)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runAgenticHandoff returns null cleanly when sidechat services are unavailable', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-nosvc-')
  const { session: parentSession } = createSampleSession('sess-nosvc', dshHome)
  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent

  try {
    const result = await runAgenticHandoff({
      ctx,
      parentAgent,
      boundarySeq: SessionSeq(parentSession.seq - 1),
      target: { provider: 'p', model: 'm' },
      instruction: (path) => agenticHandoffInstruction(path),
      dshHome,
    })
    assert.equal(result, null)
  } finally {
    await ctx.fiber.dispose()
  }
})
