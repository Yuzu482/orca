import { createInterface } from 'node:readline'
import { setSecretStore } from '../../../shared/secure-storage/secret-store'
import { getOrcaCloudAuthConfig } from '../cloud-auth/profile-cloud-auth-config'
import { ensureActiveOrcaProfile } from '../profile-index-store'
import { readCloudSession } from './profile-cloud-session-owner'
import {
  forceRefreshOrcaCloudSession,
  readFreshOrcaCloudSession
} from './profile-cloud-session-refresh'

const SEAL_PREFIX = 'vitest-sealed:'
setSecretStore({
  isEncryptionAvailable: () => true,
  encryptString: (plainText) => Buffer.from(`${SEAL_PREFIX}${plainText}`),
  decryptString: (cipher) => {
    const text = cipher.toString()
    if (!text.startsWith(SEAL_PREFIX)) {
      throw new Error('worker secret store: ciphertext mismatch')
    }
    return text.slice(SEAL_PREFIX.length)
  },
  describeProtectionGap: () => null
})

const userDataPath = process.env.ORCA_TEST_USER_DATA_PATH
if (!userDataPath) {
  throw new Error('ORCA_TEST_USER_DATA_PATH is required')
}

const configState = getOrcaCloudAuthConfig()
if (!configState.configured) {
  throw new Error(configState.setupMessage)
}
const authConfig = configState.config

function send(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  void (async () => {
    try {
      const raw: unknown = JSON.parse(line)
      if (!raw || typeof raw !== 'object' || !('id' in raw) || !('cmd' in raw)) {
        throw new Error('invalid_worker_message')
      }
      const id = typeof raw.id === 'number' ? raw.id : -1
      const cmd = typeof raw.cmd === 'string' ? raw.cmd : ''
      const active = ensureActiveOrcaProfile(userDataPath)
      if (cmd === 'read') {
        const read = readCloudSession(active.profile.id, userDataPath)
        send({
          id,
          ok: true,
          status: read.status,
          refreshToken: read.status === 'found' ? read.session.refreshToken : null,
          accessToken: read.status === 'found' ? read.session.accessToken : null,
          expiresAt: read.status === 'found' ? read.session.expiresAt : null
        })
        return
      }
      if (cmd === 'refresh') {
        const fresh = await readFreshOrcaCloudSession(authConfig, active, userDataPath)
        send({
          id,
          ok: true,
          status: fresh.status,
          refreshToken: fresh.status === 'found' ? fresh.session.refreshToken : null,
          accessToken: fresh.status === 'found' ? fresh.session.accessToken : null
        })
        return
      }
      if (cmd === 'force-refresh') {
        const current = readCloudSession(active.profile.id, userDataPath)
        if (current.status !== 'found') {
          send({ id, ok: true, status: current.status, refreshToken: null })
          return
        }
        const forced = await forceRefreshOrcaCloudSession(
          authConfig,
          active,
          userDataPath,
          current.session
        )
        send({
          id,
          ok: true,
          status: forced.status,
          refreshToken: forced.status === 'found' ? forced.session.refreshToken : null,
          accessToken: forced.status === 'found' ? forced.session.accessToken : null
        })
        return
      }
      if (cmd === 'exit') {
        send({ id, ok: true })
        process.exit(0)
      }
      send({ id, ok: false, error: `unknown_cmd:${cmd}` })
    } catch (error) {
      send({
        id: -1,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  })()
})

rl.on('close', () => {
  process.exit(0)
})

send({ ready: true })
