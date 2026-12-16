import type {
  OrcaCloudCapabilities,
  OrcaCloudOrgSummary,
  OrcaProfileCloudSummary,
  OrcaProfileListState
} from '../../../shared/orca-profiles/orca-profiles'
import { linkOrcaProfileToCloud } from '../cloud-auth/profile-cloud-index'
import { loadOrCreateProfileIndex } from '../profile-index-store'
import type { OrcaCloudSessionExchangeResponse } from './profile-cloud-session-exchange'
import {
  clearOrcaCloudSession,
  flushUnsavedOrcaCloudSessions,
  orcaCloudSessionKey,
  readOrcaCloudSession,
  saveOrcaCloudSession,
  type OrcaCloudSession,
  type OrcaCloudSessionIdentity,
  type OrcaCloudSessionReadResult
} from './profile-cloud-session-store'
import { replacementMatchesAccount } from './profile-cloud-session-identity'

// All session reads/writes pass through this owner; callers request changes instead of replacing state.

type SessionOwnerState = {
  // Sign-in/out fences older in-flight changes.
  generation: number
  // Org changes invalidate old metadata replies, but their rotated tokens must still land.
  linkVersion: number
  issued: number
  committed: number
  // Ignore disk after sign-out even if deletion failed.
  signedOut: boolean
}

export type CloudSessionTicket = {
  sequence: number
  generation: number
  linkVersion: number
  identity?: OrcaCloudSessionIdentity
}

export type CloudSessionServerReply = {
  cloud?: OrcaProfileCloudSummary
  organizations?: OrcaCloudOrgSummary[]
  capabilities: OrcaCloudCapabilities
}

const owners = new Map<string, SessionOwnerState>()

function ownerOf(profileId: string, userDataPath: string): SessionOwnerState {
  const key = orcaCloudSessionKey(profileId, userDataPath)
  let owner = owners.get(key)
  if (!owner) {
    owner = { generation: 0, linkVersion: 0, issued: 0, committed: 0, signedOut: false }
    owners.set(key, owner)
  }
  return owner
}

function relink(
  owner: SessionOwnerState,
  profileId: string,
  userDataPath: string,
  cloud: OrcaProfileCloudSummary | undefined,
  capabilities: OrcaCloudCapabilities
): OrcaProfileListState {
  const prevOrg = cloud
    ? (loadOrCreateProfileIndex(userDataPath).profiles.find((p) => p.id === profileId)?.cloud
        ?.activeOrgId ?? '')
    : ''
  const orgChanged = Boolean(cloud && prevOrg !== (cloud.activeOrgId ?? ''))
  const list = linkOrcaProfileToCloud(profileId, cloud, userDataPath, capabilities)
  if (orgChanged) {
    owner.linkVersion++
  }
  return list
}

export function readCloudSession(
  profileId: string,
  userDataPath: string
): OrcaCloudSessionReadResult {
  if (ownerOf(profileId, userDataPath).signedOut) {
    return { status: 'missing', persistence: 'none' }
  }
  const result = readOrcaCloudSession(profileId, userDataPath)
  if (result.status !== 'found' || result.session.identity) {
    return result
  }
  const linked = loadOrCreateProfileIndex(userDataPath).profiles.find(
    (p) => p.id === profileId
  )?.cloud
  return {
    ...result,
    linkedIdentity: linked ? { userId: linked.userId, cloudProfileId: linked.cloudProfileId } : null
  }
}

export function takeCloudSessionTicket(
  profileId: string,
  userDataPath: string,
  identity?: OrcaCloudSessionIdentity
): CloudSessionTicket {
  const { issued, generation, linkVersion } = ownerOf(profileId, userDataPath)
  ownerOf(profileId, userDataPath).issued = issued + 1
  return { sequence: issued + 1, generation, linkVersion, ...(identity ? { identity } : {}) }
}

export function sessionFromExchange(exchange: OrcaCloudSessionExchangeResponse): OrcaCloudSession {
  return {
    accessToken: exchange.accessToken,
    refreshToken: exchange.refreshToken,
    expiresAt: exchange.expiresAt,
    organizations: exchange.organizations,
    capabilities: exchange.capabilities,
    identity: { userId: exchange.cloud.userId, cloudProfileId: exchange.cloud.cloudProfileId },
    wakeToken: exchange.wakeToken
  }
}

/** `requireSealed` refuses memory-only and plaintext saves instead of falling back. */
export function signInCloudSession(
  profileId: string,
  userDataPath: string,
  exchange: OrcaCloudSessionExchangeResponse,
  options: { requireSealed?: boolean } = {}
): void {
  saveOrcaCloudSession(profileId, userDataPath, sessionFromExchange(exchange), options)
  invalidateCloudSessionChanges(profileId, userDataPath)
  ownerOf(profileId, userDataPath).signedOut = false
}

/** Puts back the session an unfinished account change replaced; with none, signs out. */
export function restoreCloudSession(
  profileId: string,
  userDataPath: string,
  previous: OrcaCloudSessionReadResult
): void {
  if (previous.status === 'found') {
    try {
      saveOrcaCloudSession(profileId, userDataPath, previous.session)
      invalidateCloudSessionChanges(profileId, userDataPath)
      ownerOf(profileId, userDataPath).signedOut = false
      return
    } catch {
      // The replacement's identity stamp keeps it from being used as the profile's account.
    }
  }
  signOutCloudSession(profileId, userDataPath)
}

export function invalidateCloudSessionChanges(profileId: string, userDataPath: string): void {
  const owner = ownerOf(profileId, userDataPath)
  owner.generation++
  owner.linkVersion++
}

export function signOutCloudSession(profileId: string, userDataPath: string): void {
  invalidateCloudSessionChanges(profileId, userDataPath)
  ownerOf(profileId, userDataPath).signedOut = true
  try {
    clearOrcaCloudSession(profileId, userDataPath)
  } catch {
    // `signedOut` already hides the file, so a revoked token is never read back.
  }
}

// Clear only the token that failed; losing refresh racers must not erase the winner’s session.
export function signOutRevokedCloudSession(
  profileId: string,
  userDataPath: string,
  failed: OrcaCloudSession
): boolean {
  const current = readCloudSession(profileId, userDataPath)
  if (
    current.status !== 'found' ||
    current.diskUnverified ||
    current.session.refreshToken !== failed.refreshToken
  ) {
    return false
  }
  try {
    linkOrcaProfileToCloud(profileId, undefined, userDataPath, undefined, {
      recordUnexpectedSignout: true
    })
  } catch {
    // Keep the in-memory lock and still clear the revoked token when the index is unwritable.
  }
  signOutCloudSession(profileId, userDataPath)
  return true
}

/** Save rotated tokens unless signed out/replaced; persist tokens before the best-effort link. */
export function commitCloudSessionRotation(
  profileId: string,
  userDataPath: string,
  ticket: CloudSessionTicket,
  spent: OrcaCloudSession,
  rotated: OrcaCloudSessionExchangeResponse
): OrcaCloudSession | null {
  const owner = ownerOf(profileId, userDataPath)
  const current = readCloudSession(profileId, userDataPath)
  if (owner.generation !== ticket.generation) {
    return null
  }
  const unverified =
    current.status === 'unreadable' ||
    current.status === 'decrypt-failed' ||
    (current.status === 'found' && current.diskUnverified === true)
  const base =
    current.status === 'found' && current.session.refreshToken === spent.refreshToken
      ? current.session
      : unverified
        ? spent
        : null
  if (!base) {
    return null
  }
  const { accessToken, refreshToken, expiresAt, wakeToken } = rotated
  const tokens = { accessToken, refreshToken, expiresAt, wakeToken }
  const linkUnmoved = owner.linkVersion === ticket.linkVersion && ticket.sequence > owner.committed
  const hasPolicyReply = rotated.capabilities !== spent.capabilities
  const capabilities = hasPolicyReply ? rotated.capabilities : base.capabilities
  const identity = base.identity ?? {
    userId: rotated.cloud.userId,
    cloudProfileId: rotated.cloud.cloudProfileId
  }
  const next = linkUnmoved
    ? { ...tokens, organizations: rotated.organizations, capabilities, identity }
    : { ...base, ...tokens }
  saveOrcaCloudSession(profileId, userDataPath, next, {
    spentOnFailure: !unverified,
    stageOnly: unverified,
    spentRefreshToken: spent.refreshToken
  })
  if (!unverified && linkUnmoved) {
    if (hasPolicyReply) {
      owner.committed = ticket.sequence
    }
    try {
      relink(owner, profileId, userDataPath, rotated.cloud, capabilities)
    } catch {
      // The tokens are saved; the link is retried by the next refresh or org change.
    }
  }
  return next
}

// Move the org link before requesting so in-flight refreshes cannot restore the old org.
export function beginCloudSessionRelink(
  profileId: string,
  userDataPath: string,
  identity?: OrcaCloudSessionIdentity
): CloudSessionTicket {
  ownerOf(profileId, userDataPath).linkVersion++
  return takeCloudSessionTicket(profileId, userDataPath, identity)
}

function commitServerReply(
  profileId: string,
  userDataPath: string,
  ticket: CloudSessionTicket,
  reply: CloudSessionServerReply,
  acceptsSameOrg: boolean
): OrcaProfileListState | null {
  const owner = ownerOf(profileId, userDataPath)
  const current = readCloudSession(profileId, userDataPath)
  const sameOrg =
    acceptsSameOrg &&
    reply.cloud &&
    (loadOrCreateProfileIndex(userDataPath).profiles.find((p) => p.id === profileId)?.cloud
      ?.activeOrgId ?? '') === (reply.cloud.activeOrgId ?? '')
  const linkMoved = owner.linkVersion !== ticket.linkVersion && !sameOrg
  if (
    owner.generation !== ticket.generation ||
    current.status !== 'found' ||
    current.diskUnverified ||
    linkMoved ||
    ticket.sequence <= owner.committed
  ) {
    return null
  }
  const mismatch =
    (ticket.identity &&
      !replacementMatchesAccount(
        current.session,
        ticket.identity,
        false,
        current.linkedIdentity
      )) ||
    (reply.cloud &&
      !replacementMatchesAccount(current.session, reply.cloud, false, current.linkedIdentity))
  if (mismatch) {
    return null
  }
  const identity =
    current.session.identity ??
    (reply.cloud && { userId: reply.cloud.userId, cloudProfileId: reply.cloud.cloudProfileId })
  saveOrcaCloudSession(profileId, userDataPath, {
    ...current.session,
    identity,
    organizations: reply.organizations ?? current.session.organizations,
    capabilities: reply.capabilities
  })
  owner.committed = ticket.sequence
  return relink(owner, profileId, userDataPath, reply.cloud, reply.capabilities)
}

/** Leave tokens untouched; an already-selected org still counts as committed. */
export const commitCloudSessionRelink = (
  profileId: string,
  userDataPath: string,
  ticket: CloudSessionTicket,
  reply: CloudSessionServerReply
): OrcaProfileListState | null => commitServerReply(profileId, userDataPath, ticket, reply, true)

/** Refuse capability replies if the org link moved after the ticket. */
export const commitCloudSessionCapabilities = (
  profileId: string,
  userDataPath: string,
  ticket: CloudSessionTicket,
  reply: CloudSessionServerReply
): OrcaProfileListState | null => commitServerReply(profileId, userDataPath, ticket, reply, false)

export function flushUnsavedCloudSessions(): void {
  flushUnsavedOrcaCloudSessions()
}
