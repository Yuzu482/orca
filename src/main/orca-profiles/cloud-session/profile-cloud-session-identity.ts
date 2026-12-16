import type {
  OrcaCloudSession,
  OrcaCloudSessionIdentity,
  OrcaCloudSessionReadResult
} from './profile-cloud-session-store'

export class StaleCloudSessionMutationError extends Error {
  override message = 'stale_cloud_session_mutation'
}

export class UnverifiedCloudSessionReadError extends Error {
  override message = 'unverified_cloud_session_read'
}

/** Sessions stamped with another account's identity are never used for this profile's account. */
export function sessionBelongsToProfile(
  session: Pick<OrcaCloudSession, 'identity'>,
  cloud: { userId: string; cloudProfileId?: string } | undefined
): boolean {
  if (!session.identity || !cloud) {
    return true
  }
  return (
    session.identity.userId === cloud.userId &&
    (!cloud.cloudProfileId || session.identity.cloudProfileId === cloud.cloudProfileId)
  )
}

export function sameSessionIdentity(
  a?: OrcaCloudSessionIdentity,
  b?: OrcaCloudSessionIdentity
): boolean {
  return Boolean(a && b && a.userId === b.userId && a.cloudProfileId === b.cloudProfileId)
}

export function replacementMatchesAccount(
  session: Pick<OrcaCloudSession, 'identity'>,
  expected: OrcaCloudSessionIdentity,
  originStamped: boolean,
  currentLink: OrcaCloudSessionIdentity | null | undefined
): boolean {
  if (session.identity) {
    return sameSessionIdentity(session.identity, expected)
  }
  return originStamped
    ? false
    : currentLink === undefined || sameSessionIdentity(currentLink ?? undefined, expected)
}

export function verifyCloudSessionForRefresh(
  current: OrcaCloudSessionReadResult,
  expected: OrcaCloudSessionIdentity,
  origin: OrcaCloudSession
): { status: 'send' } | { status: 'rotated-elsewhere'; session: OrcaCloudSession } {
  if (current.status === 'unreadable' || (current.status === 'found' && current.diskUnverified)) {
    throw new UnverifiedCloudSessionReadError()
  }
  const matches =
    current.status === 'found' &&
    replacementMatchesAccount(
      current.session,
      expected,
      Boolean(origin.identity),
      current.linkedIdentity
    )
  if (!matches) {
    throw new StaleCloudSessionMutationError()
  }
  return current.session.refreshToken !== origin.refreshToken
    ? { status: 'rotated-elsewhere', session: current.session }
    : { status: 'send' }
}
