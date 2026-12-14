import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { FrpController, frpcProxyRegistered } from '../src/frp.js'
import type { FrpConfigStore, FrpSettings } from '../src/frp-config.js'
import type { MobileAccessControlStore } from '../src/control.js'
import type { MobileAccessGateway } from '../src/gateway.js'

const INSTANCE = 'a'.repeat(64)

const settings: FrpSettings = {
  version: 1,
  mode: 'deploy',
  entryTls: 'public-ip-cert',
  serverAddress: 'frp.example.com',
  serverPort: 7000,
  token: 'test-token',
  publicOrigin: 'https://app.example.com',
  vhostHttpPort: 7080,
}

const directories: string[] = []

async function tempExecutable(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'frp-ready-'))
  directories.push(directory)
  const executable = join(directory, 'frpc')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  return executable
}

function fakeConfig(): FrpConfigStore {
  return {
    settings: () => settings,
    writeRuntimeConfig: async () => join(tmpdir(), 'frpc-unused.toml'),
    runtimeConfigFile: join(tmpdir(), 'frpc-unused.toml'),
    proxyName: 'test-proxy',
  } as unknown as FrpConfigStore
}

function fakeGateway(): MobileAccessGateway {
  return {
    config: { instanceId: INSTANCE },
    address: () => ({ port: 41234, origin: 'https://app.example.com' }),
    close: async () => undefined,
  } as unknown as MobileAccessGateway
}

type FakeChild = EventEmitter & {
  stdout: PassThrough
  stderr: PassThrough
  exitCode: number | null
} & Record<string, unknown>

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  return child
}

const store: MobileAccessControlStore = {
  load: async () => ({ version: 1, enabled: true }),
  save: async () => undefined,
}

async function controllerWith(
  child: EventEmitter,
  probe: () => Promise<boolean>,
  overrides: Record<string, unknown> = {},
): Promise<FrpController> {
  return new FrpController({
    store,
    executable: await tempExecutable(),
    config: fakeConfig(),
    instanceId: INSTANCE,
    createGateway: async () => fakeGateway(),
    verifyConfig: async () => undefined,
    launchClient: () => child as never,
    probeVhostExposure: async () => false,
    probeDiscovery: async () => probe(),
    startTimeoutMs: 5_000,
    retryIntervalMs: 10,
    verifyIntervalMs: 20,
    ...overrides,
  })
}

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('condition not reached')
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('FRP readiness', () => {
  it('recognises frpc proxy registration output', () => {
    expect(frpcProxyRegistered('2026/12/14 10:00:00 [I] [proxy/proxy_manager.go:174] start proxy success')).toBe(true)
    expect(frpcProxyRegistered('start proxy success: [dsh-mobile-abc]')).toBe(true)
    expect(frpcProxyRegistered('login to server success')).toBe(false)
  })

  it('becomes ready from frps registration even when the local public-entry probe fails', async () => {
    const child = fakeChild()
    let probeCalls = 0
    const controller = await controllerWith(child, async () => {
      probeCalls += 1
      throw new Error('getaddrinfo ENOTFOUND app.example.com')
    })
    try {
      await controller.initialize()
      await until(() => controller.status().state === 'connecting')
      // The tunnel registers on frps; the host's own probe keeps failing, which is
      // exactly the home-NAT case that used to block remote pairing entirely.
      child.stdout.write('start proxy success\n')
      await until(() => controller.status().state === 'ready')
      expect(controller.status().verified).toBe(false)
      expect(probeCalls).toBeGreaterThan(0)
    } finally {
      await controller.close()
    }
  })

  it('upgrades verified once the public entry answers after a registration-based ready', async () => {
    const child = fakeChild()
    let reachable = false
    const controller = await controllerWith(child, async () => reachable)
    try {
      await controller.initialize()
      await until(() => controller.status().state === 'connecting')
      child.stdout.write('start proxy success\n')
      await until(() => controller.status().state === 'ready')
      expect(controller.status().verified).toBe(false)
      reachable = true
      await until(() => controller.status().verified === true)
    } finally {
      await controller.close()
    }
  })

  it('retries by itself after a transient start failure instead of staying in error', async () => {
    let launches = 0
    const controller = await controllerWith(fakeChild(), async () => false, {
      startTimeoutMs: 60,
      launchClient: () => {
        launches += 1
        return fakeChild() as never
      },
    })
    try {
      await controller.initialize()
      await until(() => controller.status().state === 'error')
      expect(controller.status().errorCode).toBe('frp_start_timeout')
      expect(launches).toBe(1)
      // First backoff step is 2 s; the retry must not need a user action.
      await until(() => launches >= 2, 5_000)
    } finally {
      await controller.close()
    }
  })

  it('fails the generation on a definitive discovery identity mismatch', async () => {
    const child = fakeChild()
    const controller = await controllerWith(child, async () => {
      throw new Error('frp_discovery_mismatch')
    })
    try {
      await controller.initialize()
      await until(() => controller.status().state === 'error')
      expect(controller.status().errorCode).toBe('frp_discovery_mismatch')
    } finally {
      await controller.close()
    }
  })
})