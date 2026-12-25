import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HANDOFF_FILE_MODE,
  handoffPermissionPolicy,
  handoffSessionDirectory,
  prepareVersionedHandoffFile,
  readVerifiedHandoffFile,
  safeSessionComponent,
  writeHandoffFile,
} from '../src/handoff.ts'

test('handoffSessionDirectory resolves under $DSH_HOME/cache/better-compact/handoffs/<safeSessionId>', () => {
  const dir = handoffSessionDirectory('session-abc/../x', '/tmp/custom-dsh-home')
  assert.equal(dir, join('/tmp/custom-dsh-home', 'cache', 'better-compact', 'handoffs', 'session-abc_.._x'))
})

test('prepareVersionedHandoffFile creates session dir and increments handoff_v{n}.md monotonically', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-handoff-home-'))
  try {
    const v1 = await prepareVersionedHandoffFile({ sessionId: 'sess-1', dshHome })
    assert.equal(v1.version, 1)
    assert.equal(v1.directory, join(dshHome, 'cache', 'better-compact', 'handoffs', 'sess-1'))
    assert.equal(v1.path, join(v1.directory, 'handoff_v1.md'))
    const dirInfo = await stat(v1.directory)
    assert.equal(dirInfo.isDirectory(), true)

    // Still returns v1 if nothing was written yet.
    const v1Again = await prepareVersionedHandoffFile({ sessionId: 'sess-1', dshHome })
    assert.equal(v1Again.version, 1)

    await writeFile(v1.path, '# Handoff v1\n', 'utf8')
    await writeFile(join(v1.directory, 'notes.md'), 'ignore me', 'utf8')
    const v2 = await prepareVersionedHandoffFile({ sessionId: 'sess-1', dshHome })
    assert.equal(v2.version, 2)
    assert.equal(v2.path, join(v1.directory, 'handoff_v2.md'))

    // Jumps past gaps (e.g., manual deletion of intermediate versions).
    await writeFile(join(v1.directory, 'handoff_v7.md'), '# Handoff v7\n', 'utf8')
    const v8 = await prepareVersionedHandoffFile({ sessionId: 'sess-1', dshHome })
    assert.equal(v8.version, 8)
    assert.equal(v8.path, join(v1.directory, 'handoff_v8.md'))
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('readVerifiedHandoffFile returns null for missing/directory/empty files and exact UTF-8 body otherwise', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-handoff-read-'))
  try {
    assert.equal(await readVerifiedHandoffFile(join(root, 'missing.md')), null)
    assert.equal(await readVerifiedHandoffFile(root), null)

    const emptyPath = join(root, 'empty.md')
    await writeFile(emptyPath, '', 'utf8')
    assert.equal(await readVerifiedHandoffFile(emptyPath), null)

    const blankPath = join(root, 'blank.md')
    await writeFile(blankPath, '   \n\t\n  ', 'utf8')
    assert.equal(await readVerifiedHandoffFile(blankPath), null)

    const validPath = join(root, 'handoff_v1.md')
    const content = '# 交接摘要\n\n- 已完成核心契约\n'
    await writeFile(validPath, content, 'utf8')
    const verified = await readVerifiedHandoffFile(validPath)
    assert.deepEqual(verified, {
      body: content,
      bytes: Buffer.byteLength(content, 'utf8'),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writeHandoffFile writes an owner-only versioned file under $DSH_HOME without secret redaction', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-handoff-write-'))
  try {
    const written = await writeHandoffFile({
      sessionId: 'session-abc',
      dshHome,
      makeBody: (path) => `# Handoff\n\nactual path: ${path}\ntoken=sk-abcdefghijklmnopqrstuvwx\n`,
    })
    assert.equal(written.version, 1)
    assert.equal(written.path, join(dshHome, 'cache', 'better-compact', 'handoffs', 'session-abc', 'handoff_v1.md'))
    const info = await stat(written.path)
    assert.equal(info.isFile(), true)
    assert.equal(written.permissionPolicy, handoffPermissionPolicy())
    if (handoffPermissionPolicy() === 'posix-0600') {
      assert.equal(info.mode & 0o777, HANDOFF_FILE_MODE)
    }
    const readBack = await readFile(written.path, 'utf8')
    assert.equal(readBack, written.body)
    assert.ok(readBack.includes('sk-abcdefghijklmnopqrstuvwx'), 'must not redact secrets')
    assert.equal(written.bytes, Buffer.byteLength(written.body, 'utf8'))

    const second = await writeHandoffFile({
      sessionId: 'session-abc',
      dshHome,
      body: '# Second handoff\n',
    })
    assert.equal(second.version, 2)
    assert.equal(second.path, join(dshHome, 'cache', 'better-compact', 'handoffs', 'session-abc', 'handoff_v2.md'))
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('Windows has no POSIX mode proof; handoff works with synthetic stat modes', async () => {
  assert.equal(handoffPermissionPolicy('win32'), 'windows-owner-temp')
  assert.equal(handoffPermissionPolicy('linux'), 'posix-0600')
  assert.equal(handoffPermissionPolicy('darwin'), 'posix-0600')
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-handoff-win-'))
  try {
    const written = await writeHandoffFile({
      sessionId: 'windows-session',
      dshHome,
      body: '# Handoff\n\nwindows',
      platform: 'win32',
      statFile: async () => ({ isFile: () => true, mode: 0o100666 }),
    })
    assert.equal(written.permissionPolicy, 'windows-owner-temp')
    assert.equal(await readFile(written.path, 'utf8'), written.body)
    await assert.rejects(
      () =>
        writeHandoffFile({
          sessionId: 'posix-session',
          dshHome,
          body: '# Handoff\n\nposix',
          platform: 'linux',
          statFile: async () => ({ isFile: () => true, mode: 0o100666 }),
        }),
      /has mode 666; expected 600/,
    )
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('empty body and unsafe session components are handled predictably', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-handoff-edge-'))
  try {
    await assert.rejects(() => writeHandoffFile({ sessionId: 's', dshHome, body: '   ' }), /empty document/)
    assert.equal(safeSessionComponent('a/b c'), 'a_b_c')
    assert.equal(safeSessionComponent(''), 'session')
    assert.equal(safeSessionComponent('.'), 'session')
    assert.equal(safeSessionComponent('..'), 'session')
    assert.equal(safeSessionComponent('x'.repeat(200)).length, 80)

    // Ensure subdirectory creation works even if parent exists already.
    const pre = handoffSessionDirectory('..', dshHome)
    await mkdir(pre, { recursive: true })
    const prepared = await prepareVersionedHandoffFile({ sessionId: '..', dshHome })
    assert.equal(prepared.directory, join(dshHome, 'cache', 'better-compact', 'handoffs', 'session'))
    assert.equal(prepared.version, 1)
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})
