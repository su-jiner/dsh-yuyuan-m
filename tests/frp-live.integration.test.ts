import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FrpController } from '../src/frp.js'
import type { FrpConfigStore, FrpSettings } from '../src/frp-config.js'
import type { MobileAccessControlStore } from '../src/control.js'
import type { MobileAccessGateway } from '../src/gateway.js'

/**
 * Opt-in integration test against real frps/frpc binaries.
 *
 * Run with:
 *   FRPC_BIN=/path/to/frpc FRPS_BIN=/path/to/frps npx vitest run tests/frp-live.integration.test.ts
 *
 * It proves the readiness rule with a real tunnel: frps accepts the proxy and
 * the public-entry probe is unreachable from this host, which is the home-NAT
 * situation that used to end in `frp_start_timeout` and disable remote pairing.
 */
const FRPC = process.env.FRPC_BIN
const FRPS = process.env.FRPS_BIN
const enabled = FRPC !== undefined && FRPS !== undefined
const CONTROL_PORT = 17100
const ENTRY_PORT = 38181
const INSTANCE = 'b'.repeat(64)

const settings: FrpSettings = {
  version: 1,
  mode: 'attach',
  entryTls: 'self-signed',
  serverAddress: '127.0.0.1',
  serverPort: CONTROL_PORT,
  token: 'integration-token',
  publicOrigin: 'https://203.0.113.10',
  publicPort: ENTRY_PORT,
}

let directory = ''
let frps: ChildProcess | undefined

beforeAll(async () => {
  if (!enabled) return
  directory = await mkdtemp(join(tmpdir(), 'frp-live-'))
  const config = join(directory, 'frps.toml')
  await writeFile(config, [
    `bindPort = ${String(CONTROL_PORT)}`,
    'auth.method = "token"',
    'auth.token = "integration-token"',
    `allowPorts = [{ start = ${String(ENTRY_PORT)}, end = ${String(ENTRY_PORT)} }]`,
    '',
  ].join('\n'))
  frps = spawn(FRPS, ['-c', config], { stdio: 'ignore' })
  await new Promise(resolve => setTimeout(resolve, 800))
})

afterAll(async () => {
  frps?.kill('SIGTERM')
  if (directory !== '') await rm(directory, { recursive: true, force: true })
})

describe.skipIf(!enabled)('FRP live tunnel', () => {
  it('reports ready from a real frps registration while the local probe stays unreachable', async () => {
    const runtime = join(directory, 'frpc.toml')
    const config = {
      settings: () => settings,
      proxyName: 'dsh-live-test',
      runtimeConfigFile: runtime,
      writeRuntimeConfig: async (localPort: number) => {
        await writeFile(runtime, [
          'serverAddr = "127.0.0.1"',
          `serverPort = ${String(CONTROL_PORT)}`,
          'auth.method = "token"',
          'auth.token = "integration-token"',
          'transport.tls.enable = true',
          '',
          '[[proxies]]',
          'name = "dsh-live-test"',
          'type = "tcp"',
          'localIP = "127.0.0.1"',
          `localPort = ${String(localPort)}`,
          `remotePort = ${String(ENTRY_PORT)}`,
          '',
        ].join('\n'))
        return runtime
      },
    } as unknown as FrpConfigStore
    const store: MobileAccessControlStore = {
      load: async () => ({ version: 1, enabled: true }),
      save: async () => undefined,
    }
    const gateway = {
      config: { instanceId: INSTANCE },
      address: () => ({ port: 18081, origin: 'https://203.0.113.10:38181' }),
      close: async () => undefined,
    } as unknown as MobileAccessGateway
    await chmod(FRPC!, 0o755)
    const controller = new FrpController({
      store,
      executable: FRPC!,
      config,
      instanceId: INSTANCE,
      createGateway: async () => gateway,
      launchClient: (executable, file) => spawn(executable, ['-c', file], { stdio: ['pipe', 'pipe', 'pipe'] }) as never,
      probeVhostExposure: async () => false,
      probeDiscovery: async () => { throw new Error('getaddrinfo ENOTFOUND 203.0.113.10') },
      startTimeoutMs: 12_000,
      retryIntervalMs: 200,
      verifyIntervalMs: 60_000,
    })
    try {
      await controller.initialize()
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && controller.status().state !== 'ready') {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const status = controller.status()
      expect(status.state).toBe('ready')
      expect(status.verified).toBe(false)
      expect(controller.logs().some(line => line.includes('start proxy success'))).toBe(true)
    } finally {
      await controller.close()
    }
  }, 30_000)
})