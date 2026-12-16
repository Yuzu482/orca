import { readFileSync, rmSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { englishTranslate } from '../../../shared/i18n/english-translate'
import { getRuntimeDesktopSurface } from '../../runtime/construction/runtime-desktop-surface'
import { getSecretStore } from '../../../shared/secure-storage/secret-store'
import {
  OrcaCloudSessionStorageRefusedError,
  sealedStorageRefusal
} from './profile-cloud-session-sealing'
import { isUnreadableError, writeSecureJsonFile } from '../../../shared/secure-storage/secure-file'
import type {
  OrcaCloudCapabilities,
  OrcaCloudOrgSummary,
  OrcaCloudSessionPersistence
} from '../../../shared/orca-profiles/orca-profiles'
import { getOrcaProfileDirectory } from '../profile-storage-paths'
import { allowsPlaintextOrcaCloudSession } from '../cloud-auth/profile-cloud-auth-config'
import {
  decodeStoredOrcaCloudSession,
  sealedSessionFormat,
  type PersistedEncryptedSession,
  type PersistedPlaintextSession
} from './profile-cloud-session-codec'
import { observeActiveTeamSession } from '../cloud-auth/active-team-capabilities'
import type { OrcaCloudWakeToken } from './profile-cloud-session-exchange'

export type OrcaCloudSession = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  capabilities: OrcaCloudCapabilities
  organizations?: OrcaCloudOrgSummary[]
  /** Whose tokens these are, so a profile linked to someone else never uses them. Absent on older files. */
  identity?: OrcaCloudSessionIdentity
  /** The last refresh's wake token, kept so a launch can dial before the next refresh. */
  wakeToken?: OrcaCloudWakeToken
}

export type OrcaCloudSessionIdentity = { userId: string; cloudProfileId: string }

export type OrcaCloudSessionReadResult =
  | { status: 'found'; session: OrcaCloudSession; persistence: OrcaCloudSessionPersistence }
  | { status: 'missing'; persistence: 'none' }
  | { status: 'decrypt-failed'; persistence: 'none'; error: string }
  /** Unlike decrypt-failed, unreadable proves nothing and must not authorize replacement. */
  | { status: 'unreadable'; persistence: 'none'; error: string }

type SessionFileStamp = { mtimeMs: number; size: number; ino: number }

type CachedOrcaCloudSession = {
  session: OrcaCloudSession
  persistence: Exclude<OrcaCloudSessionPersistence, 'none'>
  fileStamp?: SessionFileStamp | null
  fileStampKnown?: boolean
}

function sameSessionFileStamp(a: SessionFileStamp | null, b: SessionFileStamp | null): boolean {
  return a === null
    ? b === null
    : b !== null && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino
}

function captureFileStampAsync(cacheKey: string, path: string, session: OrcaCloudSession): void {
  void stat(path).then(
    ({ mtimeMs, size, ino }) => {
      const entry = memorySessions.get(cacheKey)
      if (entry?.session === session) {
        entry.fileStamp = { mtimeMs, size, ino }
        entry.fileStampKnown = true
      }
    },
    () => {
      const entry = memorySessions.get(cacheKey)
      if (entry?.session === session) {
        entry.fileStamp = null
        entry.fileStampKnown = true
      }
    }
  )
}

const memorySessions = new Map<string, CachedOrcaCloudSession>()
export const MAX_MEMORY_CLOUD_SESSIONS = 64

function rememberMemorySession(key: string, session: CachedOrcaCloudSession): void {
  memorySessions.delete(key)
  memorySessions.set(key, session)
  while (memorySessions.size > MAX_MEMORY_CLOUD_SESSIONS) {
    const oldest = memorySessions.keys().next()
    if (oldest.done || oldest.value === key) {
      break
    }
    memorySessions.delete(oldest.value)
  }
}

export function orcaCloudSessionKey(profileId: string, userDataPath: string): string {
  return `${userDataPath}\0${profileId}`
}

export function getOrcaCloudSessionPath(profileId: string, userDataPath: string): string {
  return join(getOrcaProfileDirectory(profileId, userDataPath), 'account-session.json.enc')
}

// Disk may hold spent tokens: retry unsaved rotations on reads/quit until saved or superseded.
const unsavedRotations = new Map<
  string,
  { profileId: string; userDataPath: string; session: OrcaCloudSession }
>()

function writeOrcaCloudSession(
  profileId: string,
  userDataPath: string,
  session: OrcaCloudSession,
  requireSealed = false
): OrcaCloudSessionPersistence {
  const cacheKey = orcaCloudSessionKey(profileId, userDataPath)
  const secrets = getSecretStore()
  // Checked at write time: the store can change while a remote sign-in waits on the browser.
  const refusal = requireSealed ? sealedStorageRefusal(secrets) : null
  if (refusal) {
    throw new OrcaCloudSessionStorageRefusedError(refusal)
  }
  const path = getOrcaCloudSessionPath(profileId, userDataPath)
  if (secrets.isEncryptionAvailable()) {
    writeSecureJsonFile(path, {
      version: 1,
      format: sealedSessionFormat(secrets),
      savedAt: Date.now(),
      ciphertext: secrets.encryptString(JSON.stringify(session)).toString('base64')
    } satisfies PersistedEncryptedSession)
    rememberMemorySession(cacheKey, { session, persistence: 'encrypted' })
    captureFileStampAsync(cacheKey, path, session)
    return 'encrypted'
  }

  if (allowsPlaintextOrcaCloudSession()) {
    writeSecureJsonFile(path, {
      version: 1,
      format: 'dev-plaintext-v1',
      savedAt: Date.now(),
      session
    } satisfies PersistedPlaintextSession)
    rememberMemorySession(cacheKey, { session, persistence: 'dev-plaintext' })
    captureFileStampAsync(cacheKey, path, session)
    return 'dev-plaintext'
  }

  // Production refresh tokens must not fall back to plaintext; retain them in memory until restart.
  rememberMemorySession(cacheKey, { session, persistence: 'memory-only' })
  captureFileStampAsync(cacheKey, path, session)
  return 'memory-only'
}

export function saveOrcaCloudSession(
  profileId: string,
  userDataPath: string,
  session: OrcaCloudSession,
  options: { spentOnFailure?: boolean; requireSealed?: boolean } = {}
): OrcaCloudSessionPersistence {
  const key = orcaCloudSessionKey(profileId, userDataPath)
  try {
    const persistence = writeOrcaCloudSession(
      profileId,
      userDataPath,
      session,
      options.requireSealed
    )
    unsavedRotations.delete(key)
    observeActiveTeamSession(userDataPath, profileId, session)
    return persistence
  } catch (error) {
    if (!options.spentOnFailure) {
      throw error
    }
    // Losing rotated tokens would replay spent disk tokens and risk revoking the family.
    unsavedRotations.set(key, { profileId, userDataPath, session })
    observeActiveTeamSession(userDataPath, profileId, session)
    try {
      rmSync(getOrcaCloudSessionPath(profileId, userDataPath), { force: true })
    } catch {
      // A spent token left on disk costs one sign-in after restart, never a loop.
    }
    return 'memory-only'
  }
}

function retryUnsavedRotation(key: string): void {
  const unsaved = unsavedRotations.get(key)
  if (!unsaved) {
    return
  }
  try {
    writeOrcaCloudSession(unsaved.profileId, unsaved.userDataPath, unsaved.session)
    unsavedRotations.delete(key)
  } catch {
    // Retry unsaved rotation on the next read or quit flush.
  }
}

export function flushUnsavedOrcaCloudSessions(): void {
  for (const key of unsavedRotations.keys()) {
    retryUnsavedRotation(key)
  }
}

export function readOrcaCloudSession(
  profileId: string,
  userDataPath: string
): OrcaCloudSessionReadResult {
  const cacheKey = orcaCloudSessionKey(profileId, userDataPath)
  retryUnsavedRotation(cacheKey)
  const unsaved = unsavedRotations.get(cacheKey)
  if (unsaved) {
    return { status: 'found', session: unsaved.session, persistence: 'memory-only' }
  }
  const path = getOrcaCloudSessionPath(profileId, userDataPath)
  let diskStamp: SessionFileStamp | null = null
  try {
    const { mtimeMs, size, ino } = statSync(path)
    diskStamp = { mtimeMs, size, ino }
  } catch {
    diskStamp = null
  }
  const memorySession = memorySessions.get(cacheKey)
  if (memorySession) {
    if (memorySession.persistence === 'memory-only' && !memorySession.fileStampKnown) {
      memorySession.fileStamp = diskStamp
      memorySession.fileStampKnown = true
    }
    // Re-read when another process updated or removed account-session.json.enc on disk.
    const cacheFresh =
      memorySession.fileStampKnown === true &&
      (memorySession.persistence === 'memory-only' || diskStamp !== null) &&
      sameSessionFileStamp(memorySession.fileStamp ?? null, diskStamp)
    if (cacheFresh) {
      memorySessions.delete(cacheKey)
      memorySessions.set(cacheKey, memorySession)
      return {
        status: 'found',
        session: memorySession.session,
        persistence: memorySession.persistence
      }
    }
  }

  if (diskStamp === null) {
    memorySessions.delete(cacheKey)
    return { status: 'missing', persistence: 'none' }
  }

  try {
    // Capture stat before read so a concurrent replacement stays older than disk and re-reads next.
    const result = decodeStoredOrcaCloudSession(readFileSync(path, 'utf-8'))
    if (result.status === 'found' && result.persistence !== 'none') {
      rememberMemorySession(cacheKey, {
        session: result.session,
        persistence: result.persistence,
        fileStamp: diskStamp,
        fileStampKnown: true
      })
    }
    return result
  } catch (error) {
    const translate = getRuntimeDesktopSurface().translateNotification ?? englishTranslate
    if (isUnreadableError(error)) {
      return {
        status: 'unreadable',
        persistence: 'none',
        error: translate(
          'orcaProfiles.session.errors.readFailed',
          'Cannot read the saved Orca account session: the read failed.'
        )
      }
    }
    return {
      status: 'decrypt-failed',
      persistence: 'none',
      error: translate(
        'orcaProfiles.session.errors.decryptFailed',
        'Could not decrypt saved Orca account session.'
      )
    }
  }
}

export async function readStoredTeamPolicySession(
  profileId: string,
  userDataPath: string
): Promise<OrcaCloudSession | undefined> {
  try {
    const contents = await readFile(getOrcaCloudSessionPath(profileId, userDataPath), 'utf-8')
    const result = decodeStoredOrcaCloudSession(contents)
    return result.status === 'found' ? result.session : undefined
  } catch {
    return undefined
  }
}

export function clearOrcaCloudSession(profileId: string, userDataPath: string): void {
  const key = orcaCloudSessionKey(profileId, userDataPath)
  unsavedRotations.delete(key)
  memorySessions.delete(key)
  observeActiveTeamSession(userDataPath, profileId, undefined)
  rmSync(getOrcaCloudSessionPath(profileId, userDataPath), { force: true })
}
