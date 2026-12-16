import { readFileSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getSecretStore } from '../../../shared/secure-storage/secret-store'
import {
  OrcaCloudSessionStorageRefusedError,
  sealedStorageRefusal
} from './profile-cloud-session-sealing'
import { writeSecureJsonFile } from '../../../shared/secure-storage/secure-file'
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
  sessionReadErrorResult,
  type PersistedEncryptedSession,
  type PersistedPlaintextSession
} from './profile-cloud-session-codec'
import { observeActiveTeamSession } from '../cloud-auth/active-team-capabilities'
import type { OrcaCloudWakeToken } from './profile-cloud-session-exchange'
import { sameSessionIdentity } from './profile-cloud-session-identity'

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
  | {
      status: 'found'
      session: OrcaCloudSession
      persistence: OrcaCloudSessionPersistence
      diskUnverified?: true
      linkedIdentity?: OrcaCloudSessionIdentity | null
    }
  | { status: 'missing'; persistence: 'none' }
  | { status: 'decrypt-failed' | 'unreadable'; persistence: 'none'; error: string }

type SessionFileStamp = { mtimeMs: number; size: number; ino: number }
type CachedPersistedSession = {
  session: OrcaCloudSession
  persistence: Exclude<OrcaCloudSessionPersistence, 'none' | 'memory-only'>
  fileStamp: SessionFileStamp | null
}
type PendingRotation = {
  profileId: string
  userDataPath: string
  session: OrcaCloudSession
  spentRefreshToken?: string
  requireVerifiedDisk: boolean
}

const persistedSessions = new Map<string, CachedPersistedSession>()
const memoryOnlySessions = new Map<string, OrcaCloudSession>()
const unsavedRotations = new Map<string, PendingRotation>()
export const MAX_MEMORY_CLOUD_SESSIONS = 64

function rememberBounded<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  const oldest = map.size > MAX_MEMORY_CLOUD_SESSIONS ? map.keys().next().value : undefined
  if (oldest !== undefined && oldest !== key) {
    map.delete(oldest)
  }
}

const sameStamp = (a: SessionFileStamp | null, b: SessionFileStamp): boolean =>
  Boolean(a && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino)

export function orcaCloudSessionKey(profileId: string, userDataPath: string): string {
  return `${userDataPath}\0${profileId}`
}

export function getOrcaCloudSessionPath(profileId: string, userDataPath: string): string {
  return join(getOrcaProfileDirectory(profileId, userDataPath), 'account-session.json.enc')
}

function writeOrcaCloudSession(
  profileId: string,
  userDataPath: string,
  session: OrcaCloudSession,
  requireSealed = false
): OrcaCloudSessionPersistence {
  const cacheKey = orcaCloudSessionKey(profileId, userDataPath)
  const secrets = getSecretStore()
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
    memoryOnlySessions.delete(cacheKey)
    rememberBounded(persistedSessions, cacheKey, {
      session,
      persistence: 'encrypted',
      fileStamp: null
    })
    return 'encrypted'
  }
  if (allowsPlaintextOrcaCloudSession()) {
    writeSecureJsonFile(path, {
      version: 1,
      format: 'dev-plaintext-v1',
      savedAt: Date.now(),
      session
    } satisfies PersistedPlaintextSession)
    memoryOnlySessions.delete(cacheKey)
    rememberBounded(persistedSessions, cacheKey, {
      session,
      persistence: 'dev-plaintext',
      fileStamp: null
    })
    return 'dev-plaintext'
  }
  // Production refresh tokens must not fall back to plaintext; keep memory-only state separate.
  persistedSessions.delete(cacheKey)
  rememberBounded(memoryOnlySessions, cacheKey, session)
  return 'memory-only'
}

const fallbackRead = (
  session: OrcaCloudSession,
  persistence: OrcaCloudSessionPersistence
): OrcaCloudSessionReadResult => ({ status: 'found', session, persistence, diskUnverified: true })

export function saveOrcaCloudSession(
  profileId: string,
  userDataPath: string,
  session: OrcaCloudSession,
  options: {
    spentOnFailure?: boolean
    requireSealed?: boolean
    spentRefreshToken?: string
    stageOnly?: boolean
  } = {}
): OrcaCloudSessionPersistence {
  const key = orcaCloudSessionKey(profileId, userDataPath)
  const stage = (requireVerifiedDisk: boolean): OrcaCloudSessionPersistence => {
    const spentRefreshToken = options.spentRefreshToken
    unsavedRotations.set(key, {
      profileId,
      userDataPath,
      session,
      spentRefreshToken,
      requireVerifiedDisk
    })
    observeActiveTeamSession(userDataPath, profileId, session)
    return 'memory-only'
  }
  if (options.stageOnly) {
    return stage(true)
  }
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
    try {
      rmSync(getOrcaCloudSessionPath(profileId, userDataPath), { force: true })
    } catch {
      // A spent token left on disk costs one sign-in after restart, never a loop.
    }
    return stage(false)
  }
}

function retryUnsavedRotation(key: string): void {
  const unsaved = unsavedRotations.get(key)
  if (!unsaved || unsaved.requireVerifiedDisk) {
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
  const memoryOnly = memoryOnlySessions.get(cacheKey)
  if (memoryOnly) {
    rememberBounded(memoryOnlySessions, cacheKey, memoryOnly)
    return { status: 'found', session: memoryOnly, persistence: 'memory-only' }
  }

  const path = getOrcaCloudSessionPath(profileId, userDataPath)
  let diskStamp: SessionFileStamp | null = null
  let diskResult: OrcaCloudSessionReadResult | null = null
  try {
    const { mtimeMs, size, ino } = statSync(path)
    diskStamp = { mtimeMs, size, ino }
  } catch (error) {
    diskResult =
      error instanceof Error && 'code' in error && error.code === 'ENOENT'
        ? { status: 'missing', persistence: 'none' }
        : sessionReadErrorResult(error)
  }

  const unsaved = unsavedRotations.get(cacheKey)
  const cached = persistedSessions.get(cacheKey)
  if (!unsaved && cached && diskStamp && sameStamp(cached.fileStamp, diskStamp)) {
    rememberBounded(persistedSessions, cacheKey, cached)
    return { status: 'found', session: cached.session, persistence: cached.persistence }
  }

  if (diskResult === null) {
    try {
      diskResult = decodeStoredOrcaCloudSession(readFileSync(path, 'utf-8'))
    } catch (error) {
      diskResult = sessionReadErrorResult(error)
    }
  }

  if (unsaved) {
    const peerRotated =
      diskResult.status === 'found' &&
      unsaved.spentRefreshToken &&
      diskResult.session.refreshToken !== unsaved.spentRefreshToken
    if (peerRotated) {
      unsavedRotations.delete(cacheKey)
    } else if (diskResult.status === 'found' || diskResult.status === 'missing') {
      try {
        const p = writeOrcaCloudSession(unsaved.profileId, unsaved.userDataPath, unsaved.session)
        unsavedRotations.delete(cacheKey)
        return { status: 'found', session: unsaved.session, persistence: p }
      } catch {
        return fallbackRead(unsaved.session, 'memory-only')
      }
    } else {
      return fallbackRead(unsaved.session, 'memory-only')
    }
  }

  if (diskResult.status === 'found' && diskResult.persistence !== 'none' && diskStamp) {
    const sameAccount =
      !cached ||
      sameSessionIdentity(cached.session.identity, diskResult.session.identity) ||
      (!cached.session.identity && !diskResult.session.identity)
    if (sameAccount && diskResult.persistence !== 'memory-only') {
      const { session, persistence } = diskResult
      rememberBounded(persistedSessions, cacheKey, { session, persistence, fileStamp: diskStamp })
    }
    return diskResult
  }

  return cached ? fallbackRead(cached.session, cached.persistence) : diskResult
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
  persistedSessions.delete(key)
  memoryOnlySessions.delete(key)
  observeActiveTeamSession(userDataPath, profileId, undefined)
  rmSync(getOrcaCloudSessionPath(profileId, userDataPath), { force: true })
}
