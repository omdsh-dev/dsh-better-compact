/**
 * Versioned handoff files under `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`.
 *
 * Agentic compaction writes its handoff document directly to the prepared path
 * (enforced by the sidechat tool guard); callers then read and verify it with
 * {@link readVerifiedHandoffFile}. The `$DSH_HOME` resolution convention matches
 * `src/font.ts` (`@deepseek-ai/dsh-home-paths`).
 */

import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshCachePath } from '@deepseek-ai/dsh-home-paths'

/** File mode: owner read/write only (POSIX). */
export const HANDOFF_FILE_MODE = 0o600
/** Directory mode: owner access only (POSIX). */
export const HANDOFF_DIR_MODE = 0o700

/** Pattern matching versioned handoff files inside a session directory. */
const HANDOFF_VERSION_RE = /^handoff_v(\d+)\.md$/

/** The permission proof that applies to a written handoff file. */
export type HandoffPermissionPolicy = 'posix-0600' | 'windows-owner-temp'

/**
 * Permission proof used for the handoff file.
 *
 * POSIX systems expose the requested `0600` mode through `stat().mode`.
 * Windows has no POSIX mode bits, so the POSIX mode assertion is skipped there.
 *
 * @param platform - Node `process.platform` value.
 * @returns the proof policy that applies.
 */
export function handoffPermissionPolicy(platform: NodeJS.Platform = process.platform): HandoffPermissionPolicy {
  return platform === 'win32' ? 'windows-owner-temp' : 'posix-0600'
}

/**
 * Sanitize a session id into a path-safe, still-recognizable directory component.
 * Never returns `""`, `"."`, or `".."`.
 *
 * @param sessionId - raw session id.
 * @returns path-safe directory component.
 */
export function safeSessionComponent(sessionId?: string | null): string {
  const text = String(sessionId ?? 'session').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  if (text.length === 0 || text === '.' || text === '..') return 'session'
  return text
}

/**
 * Resolve the per-session handoff directory:
 * `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>`.
 *
 * @param sessionId - owning session id.
 * @param dshHome - explicit DSH home override (tests); omitted uses `DSH_HOME` / `~/.dsh`.
 * @returns absolute directory path.
 */
export function handoffSessionDirectory(sessionId?: string | null, dshHome?: string): string {
  const safeSession = safeSessionComponent(sessionId)
  return dshHome === undefined
    ? dshCachePath('better-compact', 'handoffs', safeSession)
    : dshCachePath({ dshHome }, 'better-compact', 'handoffs', safeSession)
}

/** Inputs for {@link prepareVersionedHandoffFile}. */
export interface PrepareVersionedHandoffFileInput {
  /** Owning session identity. */
  readonly sessionId?: string | null
  /** Explicit DSH home override (tests); omitted uses `DSH_HOME` / `~/.dsh`. */
  readonly dshHome?: string
}

/** Prepared per-session handoff target (`handoff_v{n}.md`). */
export interface PreparedVersionedHandoffFile {
  readonly directory: string
  readonly path: string
  readonly version: number
}

/**
 * Ensure `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>` exists and
 * allocate the next monotonically increasing `handoff_v{n}.md` path (starting at 1).
 *
 * @param input - session id and optional `dshHome` override.
 * @returns target directory, exact file path, and allocated version number.
 */
export async function prepareVersionedHandoffFile(
  input: PrepareVersionedHandoffFileInput = {},
): Promise<PreparedVersionedHandoffFile> {
  const directory = handoffSessionDirectory(input.sessionId, input.dshHome)
  await mkdir(directory, { recursive: true, mode: HANDOFF_DIR_MODE })
  const entries = await readdir(directory)
  let maxVersion = 0
  for (const name of entries) {
    const match = HANDOFF_VERSION_RE.exec(name)
    if (match === null) continue
    const parsed = Number.parseInt(match[1]!, 10)
    if (Number.isSafeInteger(parsed) && parsed > maxVersion) {
      maxVersion = parsed
    }
  }
  const version = maxVersion + 1
  return {
    directory,
    path: join(directory, `handoff_v${version}.md`),
    version,
  }
}

/** Verified contents read back from a handoff file on disk. */
export interface VerifiedHandoffFileContent {
  readonly body: string
  readonly bytes: number
}

/**
 * Read a handoff file and verify it exists as a regular file with non-empty
 * UTF-8 content. Returns `null` if the file is missing, unreadable, not a
 * regular file, or empty / whitespace-only.
 *
 * @param path - absolute path of the handoff file.
 * @returns exact UTF-8 body and byte length, or `null`.
 */
export async function readVerifiedHandoffFile(path: string): Promise<VerifiedHandoffFileContent | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    const body = await readFile(path, 'utf8')
    if (body.trim().length === 0) return null
    return {
      body,
      bytes: Buffer.byteLength(body, 'utf8'),
    }
  } catch {
    return null
  }
}

/** The read-only stat facts a permission check needs. */
export interface HandoffStatFacts {
  isFile(): boolean
  mode: number
}

/**
 * Stat seam used by the permission proof: the real `node:fs/promises` stat, or a
 * test double exposing the same read-only facts.
 */
export type HandoffStatFile = typeof stat | ((path: string) => Promise<HandoffStatFacts>)

/** Inputs for {@link writeHandoffFile}. */
export interface WriteHandoffFileInput extends PrepareVersionedHandoffFileInput {
  /** Complete Markdown document (written verbatim without secret redaction). */
  readonly body?: string
  /** Body factory receiving the real target path (wins over `body`). */
  readonly makeBody?: (path: string) => string
  /** Platform override for tests (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Stat seam for tests. */
  readonly statFile?: HandoffStatFile
}

/** Verified facts about a written handoff file. */
export interface VerifiedHandoffFile extends PreparedVersionedHandoffFile {
  readonly bytes: number
  readonly body: string
  readonly permissionPolicy: HandoffPermissionPolicy
}

/**
 * Write one versioned handoff Markdown document directly to
 * `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`,
 * verify permissions and read-back content, and return verified facts.
 *
 * @param input - write inputs.
 * @returns verified file facts.
 * @throws {Error} when the directory, write, permission, or read-back check fails.
 */
export async function writeHandoffFile(input: WriteHandoffFileInput): Promise<VerifiedHandoffFile> {
  const prepared = await prepareVersionedHandoffFile(input)
  const platform = input.platform ?? process.platform
  const permissionPolicy = handoffPermissionPolicy(platform)
  const statFile = input.statFile ?? stat
  const body = typeof input.makeBody === 'function' ? input.makeBody(prepared.path) : input.body
  if (typeof body !== 'string' || body.trim().length === 0) {
    throw new Error('handoff: refusing to write an empty document')
  }
  try {
    await writeFile(prepared.path, body, { encoding: 'utf8', mode: HANDOFF_FILE_MODE, flag: 'wx' })
    await chmod(prepared.path, HANDOFF_FILE_MODE)
    const info = await statFile(prepared.path)
    if (!info.isFile()) throw new Error(`handoff file ${prepared.path} is not a regular file`)
    if (permissionPolicy === 'posix-0600' && (info.mode & 0o777) !== HANDOFF_FILE_MODE) {
      throw new Error(
        `handoff file ${prepared.path} has mode ${(info.mode & 0o777).toString(8)}; expected 600 (owner-only)`,
      )
    }
    const readBack = await readFile(prepared.path, 'utf8')
    if (readBack !== body) {
      throw new Error(`handoff file ${prepared.path} did not read back identically; refusing to install the checkpoint`)
    }
    return {
      ...prepared,
      bytes: Buffer.byteLength(body, 'utf8'),
      body,
      permissionPolicy,
    }
  } catch (error) {
    throw new Error(
      `handoff: could not write and verify ${prepared.path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}
