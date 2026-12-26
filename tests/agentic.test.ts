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
  canonicalFilePath,
  checkPtcProgramSafety,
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

  // Read-only tools (including real DSH 0.3.0-rc.4 eng-ptc tool names) are allowed.
  for (const name of [
    'read',
    'read_file',
    'read_image',
    'grep',
    'glob',
    'ls',
    'find_files',
    'git_status',
    'view_file',
    'search_web',
    'web_search',
    'web_fetch',
    'skill',
    'job_list',
    'job_output',
    'list_agents',
    'list_subagent_models',
    'cordis_inspect',
  ]) {
    assert.equal(guard({ name, arguments: { path: join(workspaceDir, 'src/index.ts') } }), undefined, name)
  }
  // Better DSH `goal` tool allows read-only `action: 'get'` and denies mutations.
  assert.equal(guard({ name: 'goal', arguments: { action: 'get' } }), undefined)
  for (const action of ['set', 'pause', 'resume', 'complete', undefined]) {
    assert.ok(guard({ name: 'goal', arguments: action === undefined ? {} : { action } }) !== undefined)
  }

  // Write/edit/patch to exact targetPath is allowed (including DSH `write`/`edit`/`apply_patch` arg keys & relative paths).
  assert.equal(guard({ name: 'write', arguments: { file_path: targetPath, content: '# Handoff' } }), undefined)
  assert.equal(guard({ name: 'edit', arguments: { file_path: targetPath, old_string: 'a', new_string: 'b' } }), undefined)
  assert.equal(guard({ name: 'write_file', arguments: { path: targetPath, content: '# Handoff' } }), undefined)
  assert.equal(guard({ name: 'edit_file', arguments: { file_path: '../handoff_v1.md' } }), undefined)
  assert.equal(
    guard({
      name: 'apply_patch',
      arguments: { input: `*** Begin Patch\n*** Add File: ${targetPath}\n+# Handoff\n*** End Patch` },
    }),
    undefined,
  )
  assert.equal(
    guard({
      name: 'apply_patch',
      arguments: { patch: `*** Begin Patch\n*** Add File: ${targetPath}\n+# Handoff\n*** End Patch` },
    }),
    undefined,
  )
  // Sandbox escalation on file writes is denied even for targetPath.
  assert.match(
    guard({
      name: 'write',
      arguments: { file_path: targetPath, content: 'x', sandbox_permissions: 'danger-full-access' },
    }) ?? '',
    /Sandbox escalation is disabled/,
  )

  // Write/edit/patch to ANY other path is denied.
  assert.match(
    guard({ name: 'write', arguments: { file_path: join(workspaceDir, 'src/index.ts'), content: 'x' } }) ?? '',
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
      arguments: { input: `*** Begin Patch\n*** Delete File: ${targetPath}\n*** End Patch` },
    }) ?? '',
    /only write the handoff document/,
  )
  // Remote host write is denied even when path string matches.
  assert.match(
    guard({ name: 'write', arguments: { file_path: targetPath }, host: { id: 'remote-1' } }) ?? '',
    /not on a remote host/,
  )

  // Shell tools (`bash` and Windows `pwsh`) reject background jobs and sandbox escalations.
  assert.equal(guard({ name: 'pwsh', arguments: { command: 'git status' } }), undefined)
  assert.match(
    guard({ name: 'bash', arguments: { command: 'git status', background: true } }) ?? '',
    /Background shell jobs are disabled/,
  )
  assert.match(
    guard({ name: 'bash', arguments: { command: 'git status', sandbox_permissions: 'danger-full-access' } }) ?? '',
    /Sandbox escalation is disabled/,
  )

  // Always-denied tools (destructive FS, interactive, plan review, subagent, jobs kill, document writers, goal/todo/timeline mutation, eval).
  for (const name of [
    'ask_user',
    'ask_user_question',
    'question',
    'exit_plan_mode',
    'present',
    'subagent',
    'subagent_fork',
    'invoke_subagent',
    'wait_agent',
    'send_message',
    'interrupt_agent',
    'swarm',
    'job_kill',
    'change_exec_host',
    'document_render',
    'document_convert',
    'document_recalculate',
    'delete_file',
    'rm',
    'todo_write',
    'goal_update',
    'timeline_write',
    'eval',
    'python',
  ]) {
    const denial = guard({ name, arguments: {} })
    assert.ok(typeof denial === 'string' && denial.length > 0, `${name} must be denied`)
  }

  // Unknown tools fail closed unless clearly read-only without mutating verbs.
  assert.equal(guard({ name: 'inspect_metrics', arguments: {} }), undefined)
  assert.ok(guard({ name: 'deploy_service', arguments: {} }) !== undefined)
  assert.ok(guard({ name: 'read_and_write', arguments: {} }) !== undefined)
})

test('createCompactionToolGuard allows safe PTC root run_code while strictly guarding nested calls and blocking Node/host escapes', async () => {
  const dir = await makeTempDir('bc-ptc-guard-')
  const targetPath = join(dir, 'handoff_v1.md')
  const workspaceDir = join(dir, 'workspace')
  const guard = createCompactionToolGuard(targetPath, workspaceDir)
  const ptcParent = { token: Symbol('ptc-root'), host: undefined }

  // Safe root `run_code` calling SDK tools and mentioning Node APIs inside string/template/comment/regex literals.
  const safeProgram = [
    '// Comment mentioning import("node:fs") and process.kill(1)',
    'const re = /import\\("node:fs"\\)/g;',
    'const path = await import("node:path");',
    'const cwd = process.cwd();',
    'const meta = { process: "ok", fetch: false, require: false };',
    'const ignoredList = ["constructor", "__proto__"];',
    'const src = await tools.read({ file_path: path.join(cwd, "src/index.ts") });',
    `const body = ["# Handoff", \`Fixed import('node:fs/promises') & process.exit() in \${cwd}\`, src.content].join("\\n");`,
    `await tools.write({ file_path: ${JSON.stringify(targetPath)}, content: body });`,
    'inspect("saved");',
  ].join('\n')
  assert.equal(checkPtcProgramSafety(safeProgram, targetPath), undefined)
  assert.equal(
    guard({ name: 'run_code', arguments: { code: safeProgram, description: 'Read context and save handoff' } }),
    undefined,
  )

  // Nested `run_code` is denied, and `sandbox_permissions` escalation on root `run_code` is denied.
  assert.match(
    guard({ name: 'run_code', arguments: { code: 'inspect(1)' }, parent: ptcParent }) ?? '',
    /Nested "run_code" calls are not permitted/,
  )
  assert.match(
    guard({
      name: 'run_code',
      arguments: { code: 'inspect(1)', sandbox_permissions: 'danger-full-access', justification: 'write' },
    }) ?? '',
    /Sandbox escalation is disabled/,
  )

  // Direct Node/Deno/Bun/global/eval host-escape attempts inside `run_code` are all denied.
  const unsafePrograms = [
    `const fs = await import('node:fs/promises'); await fs.writeFile('a.txt', 'x')`,
    `import fs from 'fs'; fs.writeFileSync('a.txt', 'x')`,
    `const cp = await import('node:child_process'); cp.execSync('rm -rf .')`,
    `const mod = 'node:' + 'fs'; await import(mod)`,
    'const mod = `node:${"fs"}`; await import(mod)',
    'const x = `${await import("node:fs")}`',
    `const fs = require('node:fs')`,
    `const r = require; r('node:fs')`,
    `process.getBuiltinModule('node:fs').writeFileSync('a.txt', 'x')`,
    `process.kill(process.pid)`,
    `const p = process; p.exit(1)`,
    `globalThis.process.chdir('/tmp')`,
    `(() => {}).constructor('return process')()`,
    `(() => {})['constructor']('return process')()`,
    `const x = obj['__proto__']`,
    `const y = arr[0]['getBuiltinModule']`,
    `eval('1 + 1')`,
    `new Function('return 1')()`,
    `await fetch('https://example.com', { method: 'POST' })`,
    `console.log(import.meta.url)`,
  ]
  for (const code of unsafePrograms) {
    const denial = guard({ name: 'run_code', arguments: { code, description: 'unsafe' } })
    assert.ok(typeof denial === 'string' && denial.length > 0, `expected run_code denial for: ${code}`)
  }

  // Nested tool calls dispatched from inside `run_code` (`exec.parent !== undefined`) stay strictly guarded.
  assert.equal(guard({ name: 'read', arguments: { file_path: join(workspaceDir, 'src/a.ts') }, parent: ptcParent }), undefined)
  assert.equal(guard({ name: 'write', arguments: { file_path: targetPath, content: '# OK' }, parent: ptcParent }), undefined)
  assert.match(
    guard({ name: 'write', arguments: { file_path: join(workspaceDir, 'src/a.ts'), content: 'bad' }, parent: ptcParent }) ?? '',
    /only write the handoff document/,
  )
  assert.match(
    guard({ name: 'apply_patch', arguments: { input: `*** Begin Patch\n*** Update File: ${join(workspaceDir, 'src/a.ts')}\n*** End Patch` }, parent: ptcParent }) ?? '',
    /only write the handoff document/,
  )
  assert.equal(guard({ name: 'bash', arguments: { command: 'git status' }, parent: ptcParent }), undefined)
  assert.match(
    guard({ name: 'bash', arguments: { command: 'rm -rf src' }, parent: ptcParent }) ?? '',
    /read-only inspection commands/,
  )
  for (const deniedNested of ['ask_user_question', 'subagent', 'subagent_fork', 'todo_write', 'exit_plan_mode', 'job_kill']) {
    assert.ok(
      guard({ name: deniedNested, arguments: {}, parent: ptcParent }) !== undefined,
      `nested ${deniedNested} must be denied`,
    )
  }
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

test('runAgenticHandoff registers canonical writable root on sandboxPolicy and lifts read-only mode for the sidechat only', async () => {
  resetLiveRegistry()
  const dshHome = await makeTempDir('bc-dsh-sandbox-')
  const { session: parentSession } = createSampleSession('sess-sandbox-1', dshHome)
  const ctx = new Context()
  const parentAgent = { id: parentSession.id, ctx, session: parentSession, options: {} } as unknown as Agent

  const registeredRoots: Array<{ sessionId: string; dir: string }> = []
  let rootDisposeCalls = 0
  let childSessionRef: Session | undefined

  ctx.provide('sessionData', stubSessionDataService())
  ctx.provide('agents', {
    createFromData: async (data: SessionData, options: CreateAgentFromDataOptions) => {
      const childSession = ConcreteSession.fromData(data, { mode: 'create' })
      childSessionRef = childSession
      const childCtx = ctx.extend({})
      childCtx.provide('sandboxPolicy', {
        resolve: () => ({ mode: 'read-only' }),
        registerWritableRoot: (session: Session, directory: string) => {
          registeredRoots.push({ sessionId: session.id, dir: directory })
          return () => {
            rootDisposeCalls += 1
          }
        },
      })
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
          await writeFile(targetPath, '# Sandbox-allowed handoff', 'utf8')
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
      boundarySeq: SessionSeq(parentSession.seq - 1),
      target: { provider: 'p', model: 'm' },
      instruction: (path) => agenticHandoffInstruction(path),
      dshHome,
    })
    assert.ok(result !== null)
    assert.equal(result.body, '# Sandbox-allowed handoff')
    assert.equal(registeredRoots.length, 1)
    assert.equal(registeredRoots[0]!.sessionId, childSessionRef?.id)
    assert.equal(registeredRoots[0]!.dir, canonicalFilePath(result.path, dshHome).replace(/\/[^/]+$/, ''))
    assert.equal(rootDisposeCalls, 1, 'writable root disposer must be invoked exactly once on sidechat cleanup')
    // Child session received `sandbox/mode: workspace-write` without mutating the parent session.
    const childEvents: SessionEvent[] = []
    for (let s = 0; s < (childSessionRef?.seq ?? 0); s += 1) {
      const ev = childSessionRef!.eventAt(SessionSeq(s))
      if (ev !== undefined) childEvents.push(ev)
    }
    assert.ok(
      childEvents.some((ev) => (ev as { type: string; data?: { mode?: string } }).type === 'sandbox/mode' && (ev as { data?: { mode?: string } }).data?.mode === 'workspace-write'),
      'sidechat session should record workspace-write override when parent is read-only',
    )
    for (let s = 0; s < parentSession.seq; s += 1) {
      assert.notEqual((parentSession.eventAt(SessionSeq(s)) as { type?: string } | undefined)?.type, 'sandbox/mode')
    }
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
