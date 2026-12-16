import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import {
  getSecretStore,
  setSecretStore,
  type SecretStore
} from '../../../shared/secure-storage/secret-store'
import { linkOrcaProfileToCloud } from '../cloud-auth/profile-cloud-index'
import { OrcaCloudRequestError } from '../cloud-auth/profile-cloud-client'
import { ensureActiveOrcaProfile } from '../profile-index-store'
import { publishSystemResume, publishSystemSuspend } from '../../power/system-power-lifecycle'
import { ConnectorPollClient } from '../../connector-cloud/connector-poll-client'
import { ConnectorPollBackoff } from '../../connector-cloud/connector-poll-control'
import { desktopConnectorTokenMint } from '../../connector-cloud/connector-token-mint'
import { ConnectorAccountTransport } from '../../connector-cloud/connector-transport'
import { ConnectorTurnEvents } from '../../connector-cloud/connector-turn-events'
import { ConnectorWakeChannel } from '../../connector-cloud/connector-wake-channel'
import {
  FAKE_BOT,
  fakeMachine,
  fakeSeam
} from '../../connector-cloud/fake-connector-seam.test-fixture'
import { readRelayAuthContext } from '../../runtime/mobile-cloud-relay/authentication/relay-auth-context'
import { RelayAuthCoordinator } from '../../runtime/mobile-cloud-relay/authentication/relay-auth-coordinator'
import { RelayHttpError } from '../../runtime/mobile-cloud-relay/director/relay-http-client'
import { UnverifiedCloudSessionReadError } from './profile-cloud-session-identity'
import {
  commitCloudSessionCapabilities,
  commitCloudSessionRelink,
  commitCloudSessionRotation,
  flushUnsavedCloudSessions,
  readCloudSession,
  signInCloudSession,
  takeCloudSessionTicket
} from './profile-cloud-session-owner'
import {
  readFreshOrcaCloudSession,
  runWithFreshOrcaCloudSession
} from './profile-cloud-session-refresh'
import {
  getOrcaCloudSessionPath,
  readOrcaCloudSession,
  saveOrcaCloudSession,
  type OrcaCloudSession
} from './profile-cloud-session-store'
import {
  LocalStatefulCloudServer,
  SLEEP_FIXTURE_USER
} from './local-stateful-cloud-server.test-fixture'

const EXPIRED_AT = 1_000
const FUTURE_EXPIRES_AT = 4_102_444_800_000

const CAPS = {
  flags: { 'relay.use': true, team_settings: true },
  teamPolicy: { orgIds: ['org_blocker_01'] },
  refreshedAt: 1_700_000_000_000
}

function makeSession(
  refreshToken: string,
  accessToken: string,
  expiresAt: number,
  identity = {
    userId: SLEEP_FIXTURE_USER.userId,
    cloudProfileId: SLEEP_FIXTURE_USER.cloudProfileId
  }
): OrcaCloudSession {
  return { accessToken, refreshToken, expiresAt, capabilities: CAPS, identity }
}

function writePeerPlaintextSession(sessionPath: string, session: OrcaCloudSession): void {
  const tmpPath = `${sessionPath}.peer-${Math.random().toString(16).slice(2)}`
  writeFileSync(
    tmpPath,
    JSON.stringify({ version: 1, format: 'dev-plaintext-v1', savedAt: 1_700_000_000_000, session }),
    { mode: 0o600 }
  )
  renameSync(tmpPath, sessionPath)
}

function seedProfile(userDataPath: string, expiresAt: number, refreshToken = 'rt_gen_1') {
  const active = ensureActiveOrcaProfile(userDataPath)
  signInCloudSession(active.profile.id, userDataPath, {
    accessToken: 'at_gen_1',
    refreshToken,
    expiresAt,
    cloud: SLEEP_FIXTURE_USER,
    organizations: [{ orgId: 'org_blocker_01', name: 'Blocker Test Org', role: 'member' }],
    capabilities: CAPS,
    wakeToken: { token: 'wake_blocker_1', expiresAt }
  })
  linkOrcaProfileToCloud(active.profile.id, SLEEP_FIXTURE_USER, userDataPath, CAPS)
  return ensureActiveOrcaProfile(userDataPath)
}

describe('PR #70736 Round 1 blocker regression proofs', () => {
  let server: LocalStatefulCloudServer
  let userDataPath: string
  let savedAllowPlaintext: string | undefined
  let savedApiUrl: string | undefined
  let savedClientId: string | undefined
  let savedSecretStore: SecretStore
  const cleanups: (() => void | Promise<void>)[] = []

  beforeEach(async () => {
    savedAllowPlaintext = process.env.ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION
    savedApiUrl = process.env.ORCA_CLOUD_API_URL
    savedClientId = process.env.ORCA_CLOUD_CLIENT_ID
    savedSecretStore = getSecretStore()
    process.env.ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION = '1'
    userDataPath = mkdtempSync(join(tmpdir(), 'orca-r1-blockers-'))
    server = new LocalStatefulCloudServer()
    await server.start()
    process.env.ORCA_CLOUD_API_URL = server.baseUrl
    process.env.ORCA_CLOUD_CLIENT_ID = 'orca-desktop'
    publishSystemResume()
  })

  afterEach(async () => {
    publishSystemResume()
    setSecretStore(savedSecretStore)
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
    await server.stop()
    rmSync(userDataPath, { recursive: true, force: true })
    if (savedAllowPlaintext === undefined) {
      delete process.env.ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION
    } else {
      process.env.ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION = savedAllowPlaintext
    }
    if (savedApiUrl === undefined) {
      delete process.env.ORCA_CLOUD_API_URL
    } else {
      process.env.ORCA_CLOUD_API_URL = savedApiUrl
    }
    if (savedClientId === undefined) {
      delete process.env.ORCA_CLOUD_CLIENT_ID
    } else {
      process.env.ORCA_CLOUD_CLIENT_ID = savedClientId
    }
    vi.useRealTimers()
  })

  // Blocker 1 (Codex 1 + Fable B2)
  it('never pins an older cached token to a peer replacement after save, preserves memory fallback on failed re-read, and isolates memory-only sessions', () => {
    const active = seedProfile(userDataPath, FUTURE_EXPIRES_AT)
    const profileId = active.profile.id
    const sessionPath = getOrcaCloudSessionPath(profileId, userDataPath)

    // Save T1, then synchronously simulate a peer replacing the file with T3 before any read.
    const t1 = makeSession('rt_t1', 'at_t1', FUTURE_EXPIRES_AT)
    const t3 = makeSession('rt_t3', 'at_t3', FUTURE_EXPIRES_AT)
    saveOrcaCloudSession(profileId, userDataPath, t1)
    writePeerPlaintextSession(sessionPath, t3)

    const afterPeerReplace = readOrcaCloudSession(profileId, userDataPath)
    expect(afterPeerReplace.status).toBe('found')
    if (afterPeerReplace.status === 'found') {
      expect(afterPeerReplace.session.refreshToken).toBe('rt_t3')
      expect(afterPeerReplace.diskUnverified).toBeUndefined()
    }

    // Fable B2: missing, corrupt/decrypt-failed, and unreadable re-reads keep serving the cached memory session.
    rmSync(sessionPath, { force: true })
    const whenMissing = readOrcaCloudSession(profileId, userDataPath)
    expect(whenMissing).toMatchObject({
      status: 'found',
      diskUnverified: true,
      session: { refreshToken: 'rt_t3' }
    })

    writeFileSync(sessionPath, 'not-valid-json', { mode: 0o600 })
    const whenCorrupt = readOrcaCloudSession(profileId, userDataPath)
    expect(whenCorrupt).toMatchObject({
      status: 'found',
      diskUnverified: true,
      session: { refreshToken: 'rt_t3' }
    })

    chmodSync(sessionPath, 0o000)
    cleanups.push(() => {
      try {
        chmodSync(sessionPath, 0o600)
      } catch {
        // already removed
      }
    })
    const whenUnreadable = readOrcaCloudSession(profileId, userDataPath)
    expect(whenUnreadable).toMatchObject({
      status: 'found',
      diskUnverified: true,
      session: { refreshToken: 'rt_t3' }
    })
    chmodSync(sessionPath, 0o600)

    // Memory-only sessions stay isolated from stale disk file removal/replacement.
    const memDir = mkdtempSync(join(tmpdir(), 'orca-r1-memonly-'))
    cleanups.push(() => rmSync(memDir, { recursive: true, force: true }))
    const memProfile = ensureActiveOrcaProfile(memDir).profile.id
    const memPath = getOrcaCloudSessionPath(memProfile, memDir)
    writePeerPlaintextSession(memPath, t1)
    delete process.env.ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION
    setSecretStore({
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
      describeProtectionGap: () => 'unavailable'
    })
    const memSession = makeSession('rt_mem_only', 'at_mem_only', FUTURE_EXPIRES_AT)
    expect(saveOrcaCloudSession(memProfile, memDir, memSession)).toBe('memory-only')
    rmSync(memPath, { force: true })
    expect(readOrcaCloudSession(memProfile, memDir)).toEqual({
      status: 'found',
      persistence: 'memory-only',
      session: memSession
    })
  })

  // Blocker 2 (Codex 2)
  // Exercises the real 10 s AMBIGUOUS_REFRESH_REPLAY_DELAY_MS guard window against a local HTTP server.
  it('distinguishes unreadable from missing, retains pending rotations keyed by spent parent without overwriting a peer, and refuses unverified refresh POSTs', async () => {
    const authConfig = server.authConfig()
    const active = seedProfile(userDataPath, EXPIRED_AT)
    const profileId = active.profile.id
    const sessionPath = getOrcaCloudSessionPath(profileId, userDataPath)

    // 1. Cold unreadable file returns unreadable (not missing) and throws retryable error (not signed_out).
    const coldDir = mkdtempSync(join(tmpdir(), 'orca-r1-cold-'))
    cleanups.push(() => rmSync(coldDir, { recursive: true, force: true }))
    const coldActive = ensureActiveOrcaProfile(coldDir)
    linkOrcaProfileToCloud(coldActive.profile.id, SLEEP_FIXTURE_USER, coldDir, CAPS)
    const coldPath = getOrcaCloudSessionPath(coldActive.profile.id, coldDir)
    writePeerPlaintextSession(coldPath, makeSession('rt_cold', 'at_cold', FUTURE_EXPIRES_AT))
    chmodSync(coldPath, 0o000)
    cleanups.push(() => {
      try {
        chmodSync(coldPath, 0o600)
      } catch {
        // already removed
      }
    })
    expect(readOrcaCloudSession(coldActive.profile.id, coldDir).status).toBe('unreadable')
    await expect(
      readFreshOrcaCloudSession(authConfig, ensureActiveOrcaProfile(coldDir), coldDir)
    ).rejects.toBeInstanceOf(UnverifiedCloudSessionReadError)
    await expect(readRelayAuthContext(authConfig, coldDir)).rejects.toBeInstanceOf(
      UnverifiedCloudSessionReadError
    )
    chmodSync(coldPath, 0o600)

    // 2. Transient unreadable dir (statSync EACCES) during commitCloudSessionRotation stages T2 keyed by T1.
    const t1 = readCloudSession(profileId, userDataPath)
    expect(t1.status).toBe('found')
    if (t1.status !== 'found') {
      return
    }
    const profileDir = dirname(sessionPath)
    const ticket = takeCloudSessionTicket(profileId, userDataPath, t1.session.identity)
    chmodSync(profileDir, 0o000)
    cleanups.push(() => {
      try {
        chmodSync(profileDir, 0o700)
      } catch {
        // already removed
      }
    })

    // Attempt 0 must NOT send spent T1 when disk is unverified.
    await expect(
      readFreshOrcaCloudSession(authConfig, active, userDataPath)
    ).rejects.toBeInstanceOf(UnverifiedCloudSessionReadError)
    expect(server.refreshLog).toHaveLength(0)

    const rotatedT2 = {
      accessToken: 'at_gen_2',
      refreshToken: 'rt_gen_2',
      expiresAt: FUTURE_EXPIRES_AT,
      cloud: SLEEP_FIXTURE_USER,
      organizations: [{ orgId: 'org_blocker_01', name: 'Blocker Test Org', role: 'member' }],
      capabilities: CAPS
    }
    const staged = commitCloudSessionRotation(
      profileId,
      userDataPath,
      ticket,
      t1.session,
      rotatedT2
    )
    expect(staged?.refreshToken).toBe('rt_gen_2')

    // Case A: peer already replaced file with T3 while unreadable; quit flush MUST NOT overwrite T3, and next read adopts T3.
    chmodSync(profileDir, 0o700)
    writePeerPlaintextSession(sessionPath, makeSession('rt_gen_3', 'at_gen_3', FUTURE_EXPIRES_AT))
    flushUnsavedCloudSessions()
    const adoptedPeer = readCloudSession(profileId, userDataPath)
    expect(adoptedPeer).toMatchObject({ status: 'found', session: { refreshToken: 'rt_gen_3' } })

    // Case B: disk recovers still holding T1; next read compares-and-saves staged T2.
    writePeerPlaintextSession(sessionPath, t1.session)
    const ticketB = takeCloudSessionTicket(profileId, userDataPath, t1.session.identity)
    chmodSync(profileDir, 0o000)
    expect(
      commitCloudSessionRotation(profileId, userDataPath, ticketB, t1.session, rotatedT2)
        ?.refreshToken
    ).toBe('rt_gen_2')
    chmodSync(profileDir, 0o700)
    const committedT2 = readCloudSession(profileId, userDataPath)
    expect(committedT2).toMatchObject({ status: 'found', session: { refreshToken: 'rt_gen_2' } })
    expect(committedT2.status === 'found' && committedT2.diskUnverified).toBeFalsy()

    // 3. 10 s ambiguous replay must NOT send spent parent when disk becomes unreadable during the delay.
    const replayDir = mkdtempSync(join(tmpdir(), 'orca-r1-replay-'))
    cleanups.push(() => rmSync(replayDir, { recursive: true, force: true }))
    const replayActive = seedProfile(replayDir, EXPIRED_AT, 'rt_gen_1')
    const replayProfileDir = dirname(getOrcaCloudSessionPath(replayActive.profile.id, replayDir))
    cleanups.push(() => {
      try {
        chmodSync(replayProfileDir, 0o700)
      } catch {
        // already removed
      }
    })
    server.dropNextRefreshAfter200 = true
    const replayPromise = readFreshOrcaCloudSession(authConfig, replayActive, replayDir)
    await vi.waitFor(() => expect(server.refreshLog).toHaveLength(1), { timeout: 2_000 })
    chmodSync(replayProfileDir, 0o000)
    await expect(replayPromise).rejects.toBeInstanceOf(UnverifiedCloudSessionReadError)
    expect(server.refreshLog).toHaveLength(1)
    chmodSync(replayProfileDir, 0o700)
  }, 15_000)

  // Blocker 3 (Codex 3)
  it('aborts mid-operation retries and metadata commits when another process replaces the profile with a different account or cloudProfileId', async () => {
    const authConfig = server.authConfig()
    const active = seedProfile(userDataPath, FUTURE_EXPIRES_AT)
    const profileId = active.profile.id
    const sessionPath = getOrcaCloudSessionPath(profileId, userDataPath)

    const otherUserSession = makeSession('rt_other_user', 'at_other_user', FUTURE_EXPIRES_AT, {
      userId: 'user_other_02',
      cloudProfileId: 'cprof_other_02'
    })
    const sameUserOtherProfile = makeSession(
      'rt_other_cprof',
      'at_other_cprof',
      FUTURE_EXPIRES_AT,
      {
        userId: SLEEP_FIXTURE_USER.userId,
        cloudProfileId: 'cprof_different_99'
      }
    )

    // 1. Mid-operation 401 while peer replaced with a different userId: must abort, never retry with Y's bearer.
    const seenBearers: string[] = []
    const resOtherUser = await runWithFreshOrcaCloudSession(
      authConfig,
      active,
      userDataPath,
      async (session) => {
        seenBearers.push(session.accessToken)
        writePeerPlaintextSession(sessionPath, otherUserSession)
        throw new OrcaCloudRequestError(401, 'invalid_token')
      }
    )
    expect(resOtherUser).toEqual({ status: 'reconnect-required' })
    expect(seenBearers).toEqual(['at_gen_1'])
    expect(server.refreshLog).toHaveLength(0)

    // 2. Same userId, different cloudProfileId: must also abort, never retry with the other cloud profile.
    seedProfile(userDataPath, FUTURE_EXPIRES_AT)
    const active2 = ensureActiveOrcaProfile(userDataPath)
    const seenBearers2: string[] = []
    const resOtherProfile = await runWithFreshOrcaCloudSession(
      authConfig,
      active2,
      userDataPath,
      async (session) => {
        seenBearers2.push(session.accessToken)
        writePeerPlaintextSession(sessionPath, sameUserOtherProfile)
        throw new OrcaCloudRequestError(401, 'invalid_token')
      }
    )
    expect(resOtherProfile).toEqual({ status: 'reconnect-required' })
    expect(seenBearers2).toEqual(['at_gen_1'])
    expect(server.refreshLog).toHaveLength(0)

    // 3. Stale capability / org-relink ticket from account X must NOT overwrite account Y's session.
    seedProfile(userDataPath, FUTURE_EXPIRES_AT)
    const ticketX = takeCloudSessionTicket(profileId, userDataPath, {
      userId: SLEEP_FIXTURE_USER.userId,
      cloudProfileId: SLEEP_FIXTURE_USER.cloudProfileId
    })
    writePeerPlaintextSession(sessionPath, otherUserSession)
    expect(
      commitCloudSessionCapabilities(profileId, userDataPath, ticketX, {
        cloud: SLEEP_FIXTURE_USER,
        capabilities: CAPS
      })
    ).toBeNull()
    expect(
      commitCloudSessionRelink(profileId, userDataPath, ticketX, {
        cloud: SLEEP_FIXTURE_USER,
        capabilities: CAPS
      })
    ).toBeNull()
    expect(readCloudSession(profileId, userDataPath)).toMatchObject({
      status: 'found',
      session: { refreshToken: 'rt_other_user' }
    })
  })

  // Blocker 4 (Codex 4)
  it('sends foreground connector hello for helloTaken and sayChanged while suspended without unblocking background polls', async () => {
    const authConfig = server.authConfig()
    seedProfile(userDataPath, EXPIRED_AT)
    publishSystemSuspend()

    const mint = desktopConnectorTokenMint(authConfig, userDataPath, SLEEP_FIXTURE_USER.userId)
    const transport = new ConnectorAccountTransport(server.baseUrl, mint)
    const seamFixture = fakeSeam()
    cleanups.push(() => seamFixture.disable())
    const events = new ConnectorTurnEvents(userDataPath, SLEEP_FIXTURE_USER.userId)
    const machine = fakeMachine(() => seamFixture)
    const pollClient = new ConnectorPollClient({
      transport,
      events,
      seam: seamFixture.seam,
      machine
    })
    cleanups.push(() => pollClient.stop())
    pollClient.start()

    const startedAt = performance.now()
    await pollClient.helloTaken()
    expect(performance.now() - startedAt).toBeLessThan(3_000)
    expect(server.connectorHelloCount).toBe(1)
    expect(server.connectorTokenCount).toBe(1)

    // ast-grep-ignore: test-no-real-time-wait -- confirms idle poll loop remains gated while suspended
    await new Promise((r) => setTimeout(r, 60))
    expect(server.connectorPollCount).toBe(0)

    machine.botList = [{ ...FAKE_BOT, id: 'bot_setup_0', name: 'Setup Bot 0' }]
    pollClient.sayChanged()
    await vi.waitFor(() => expect(server.connectorHelloCount).toBe(2), { timeout: 2_000 })
    expect(server.connectorPollCount).toBe(0)
  })

  // Blocker 5 (Codex 5)
  it('preserves server Retry-After floors across suspend and resume for relay, connector poll backoff, and connector wake channel', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 })

    // 1. RelayAuthCoordinator: 429 with Retry-After 60s before sleep must not fire early on resume.
    let relayAttempts = 0
    const coordinator = new RelayAuthCoordinator({
      readContext: async () => ({
        identity: { userId: 'u_floor', profileId: 'p_floor', organizationId: 'o_floor' },
        accessToken: 'at_floor',
        relayEntitled: true
      }),
      openBroker: async () => {
        relayAttempts++
        if (relayAttempts === 1) {
          throw new RelayHttpError('token-exchange', 429, 60_000)
        }
        return {
          endpoint: { cellUrl: 'https://cell.example.test' },
          isLive: () => true,
          closeNow: () => {}
        }
      },
      onStatus: () => {},
      random: () => 0.9
    })
    cleanups.push(() => coordinator.stop())
    coordinator.reconcile()
    await vi.advanceTimersByTimeAsync(1)
    expect(relayAttempts).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)
    publishSystemSuspend()
    await vi.advanceTimersByTimeAsync(2_000)
    publishSystemResume()
    await vi.advanceTimersByTimeAsync(50_000)
    expect(relayAttempts).toBe(1)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(relayAttempts).toBe(2)

    // 2. ConnectorPollBackoff: 429 with Retry-After 60s must not cut early on resume.
    const backoff = new ConnectorPollBackoff()
    const ac = new AbortController()
    cleanups.push(() => {
      ac.abort()
      backoff.stop()
    })
    backoff.attachResume(ac.signal, () => {})
    let backoffDone = false
    const waitPromise = backoff
      .wait(
        {
          ok: false,
          status: 429,
          error: 'rate_limited',
          reason: 'rate_limited',
          retryAfterMs: 60_000
        },
        () => 0.5,
        ac.signal
      )
      .then(() => {
        backoffDone = true
      })
    await vi.advanceTimersByTimeAsync(1_000)
    publishSystemSuspend()
    await vi.advanceTimersByTimeAsync(2_000)
    publishSystemResume()
    await vi.advanceTimersByTimeAsync(50_000)
    expect(backoffDone).toBe(false)
    await vi.advanceTimersByTimeAsync(8_000)
    await waitPromise
    expect(backoffDone).toBe(true)

    // 3. ConnectorWakeChannel: retryAfterMs 60s (including arrival during sleep) must not redial early on resume.
    let dials = 0
    const sockets: EventEmitter[] = []
    const channel = new ConnectorWakeChannel({
      token: async () => ({ token: 'wt_floor' }),
      random: () => 0.5,
      socketFactory: () => {
        dials++
        const emitter = new EventEmitter()
        const sock = Object.assign(emitter, {
          readyState: 1,
          close: () => emitter.emit('close', 1000),
          terminate: () => emitter.emit('close', 1006)
        })
        sockets.push(sock)
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub socket only emits upgrade/close events in test.
        return sock as unknown as WebSocket
      }
    })
    cleanups.push(() => channel.stop())
    channel.offer({ wakeUrl: 'wss://wake.example.test/v1' })
    await vi.advanceTimersByTimeAsync(1)
    expect(dials).toBe(1)
    publishSystemSuspend()
    sockets[0].emit(
      'unexpected-response',
      {},
      { statusCode: 429, headers: { 'retry-after': '60' } }
    )
    await vi.advanceTimersByTimeAsync(2_000)
    publishSystemResume()
    await vi.advanceTimersByTimeAsync(50_000)
    expect(dials).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(dials).toBe(2)
  })

  // Blocker 6 (Codex 6)
  it('preserves foreground pairing retry while suspended when a readiness waiter is active, while deferring unattended background retries', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 })
    publishSystemSuspend()

    let fgAttempts = 0
    const fgCoordinator = new RelayAuthCoordinator({
      readContext: async () => ({
        identity: { userId: 'u_pair', profileId: 'p_pair', organizationId: 'o_pair' },
        accessToken: 'at_pair',
        relayEntitled: true
      }),
      openBroker: async () => {
        fgAttempts++
        if (fgAttempts === 1) {
          throw new Error('ECONNRESET')
        }
        return {
          endpoint: { cellUrl: 'https://cell.example.test' },
          isLive: () => true,
          closeNow: () => {}
        }
      },
      onStatus: () => {},
      random: () => 0.2
    })
    cleanups.push(() => fgCoordinator.stop())

    fgCoordinator.reconcile()
    const waitPromise = fgCoordinator.waitForReadiness(5_000)
    await vi.advanceTimersByTimeAsync(2_000)
    const readiness = await waitPromise
    expect(readiness.ready).toBe(true)
    expect(fgAttempts).toBe(2)

    // Unattended background reconcile stays deferred while suspended.
    let bgAttempts = 0
    const bgCoordinator = new RelayAuthCoordinator({
      readContext: async () => {
        bgAttempts++
        return null
      },
      openBroker: () => new Promise(() => {}),
      onStatus: () => {}
    })
    cleanups.push(() => bgCoordinator.stop())
    bgCoordinator.reconcile(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(bgAttempts).toBe(0)
  })
})
