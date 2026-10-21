import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  configuredRemoteProvider,
  JsonRemoteProviderStore,
  prepareDisabledRemoteProviders,
  REMOTE_PROVIDERS,
  parseRemoteProviderState,
  RemoteProviderCoordinator,
  settleRemoteResources,
  terminateRemoteProcess,
  type RemoteProviderController,
  type RemoteProviderStatus,
} from '../src/remote.js'
import type { MobileAccessControlState } from '../src/control.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

class FakeRemoteController implements RemoteProviderController {
  enabled = false
  readonly changes: boolean[] = []

  async initialize(): Promise<void> {}
  gateway(): undefined { return undefined }
  status(): RemoteProviderStatus { return { enabled: this.enabled, state: this.enabled ? 'ready' : 'off' } }
  async setEnabled(enabled: boolean): Promise<RemoteProviderStatus> {
    this.changes.push(enabled)
    this.enabled = enabled
    return this.status()
  }
  async reconnect(): Promise<RemoteProviderStatus> { return this.setEnabled(true) }
  async reset(): Promise<RemoteProviderStatus> { return this.setEnabled(false) }
  async close(): Promise<void> {}
}

describe('remote provider selection', () => {
  it('prepares no inactive providers when the single frp provider is selected', async () => {
    const disabled: MobileAccessControlState = Object.freeze({ version: 1, enabled: false })
    const stores = {
      tailscale: { disableIfPresent: vi.fn(async () => disabled) },
      cpolar: { disableIfPresent: vi.fn(async () => disabled) },
      cloudflared: { disableIfPresent: vi.fn(async () => disabled) },
      frp: { disableIfPresent: vi.fn(async () => disabled) },
      origin: { disableIfPresent: vi.fn(async () => disabled) },
    }
    const prepared = await prepareDisabledRemoteProviders('frp', stores)
    expect(prepared.size).toBe(0)
    expect(stores.frp.disableIfPresent).not.toHaveBeenCalled()
    expect(stores.tailscale.disableIfPresent).not.toHaveBeenCalled()
    expect(stores.cpolar.disableIfPresent).not.toHaveBeenCalled()
    expect(stores.cloudflared.disableIfPresent).not.toHaveBeenCalled()
    expect(stores.origin.disableIfPresent).not.toHaveBeenCalled()
  })

  it('keeps the single frp provider enabled through serialized mutations', async () => {
    const controllers = {
      tailscale: new FakeRemoteController(),
      cpolar: new FakeRemoteController(),
      cloudflared: new FakeRemoteController(),
      frp: new FakeRemoteController(),
      origin: new FakeRemoteController(),
    }
    const saved: string[] = []
    const coordinator = new RemoteProviderCoordinator('frp', controllers, {
      save: async state => { saved.push(state.provider) },
    })
    await coordinator.mutate(async controller => controller.setEnabled(true))
    expect(coordinator.selected).toBe('frp')
    expect(controllers.frp.enabled).toBe(true)
    // Selecting the only provider is a no-op and never saves twice.
    await coordinator.select('frp')
    expect(saved).toEqual([])
    expect(controllers.frp.enabled).toBe(true)
  })

  it('propagates a mutation failure and keeps the single provider state', async () => {
    const controllers = {
      tailscale: new FakeRemoteController(),
      cpolar: new FakeRemoteController(),
      cloudflared: new FakeRemoteController(),
      frp: new FakeRemoteController(),
      origin: new FakeRemoteController(),
    }
    const coordinator = new RemoteProviderCoordinator('frp', controllers, { save: async () => {} })
    await expect(coordinator.mutate(async () => { throw new Error('operation failed') })).rejects.toThrow('operation failed')
    expect(controllers.frp.enabled).toBe(false)
  })

  it('keeps configuration and activation in one queue item for the single provider', async () => {
    const controllers = { tailscale: new FakeRemoteController(), cpolar: new FakeRemoteController(), cloudflared: new FakeRemoteController(), frp: new FakeRemoteController(), origin: new FakeRemoteController() }
    const coordinator = new RemoteProviderCoordinator('frp', controllers, { save: async () => {} })
    let release: (() => void) | undefined
    let enter: (() => void) | undefined
    const ready = new Promise<void>(resolve => { enter = resolve })
    const barrier = new Promise<void>(resolve => { release = resolve })
    const configuring = coordinator.mutateSelected('frp', async controller => {
      enter?.(); await barrier
      return controller.setEnabled(true)
    })
    await ready
    release?.()
    await configuring
    expect(controllers.frp.enabled).toBe(true)
  })

  it('waits for process close after escalating from TERM to KILL', async () => {
    vi.useFakeTimers()
    const process = new EventEmitter() as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      kill: ReturnType<typeof vi.fn>
    }
    process.exitCode = null
    process.signalCode = null
    process.kill = vi.fn(() => true)
    let completed = false
    const stopping = terminateRemoteProcess(process as unknown as ChildProcess, 100, 100)
      .then(() => { completed = true })

    await vi.advanceTimersByTimeAsync(100)
    expect(process.kill).toHaveBeenNthCalledWith(1, 'SIGTERM')
    expect(process.kill).toHaveBeenNthCalledWith(2, 'SIGKILL')
    expect(completed).toBe(false)
    process.emit('close', null, null)
    await stopping
    expect(completed).toBe(true)
  })

  it('drains the accepted mutation while rejecting queued and new work before provider cleanup', async () => {
    const controllers = { tailscale: new FakeRemoteController(), cpolar: new FakeRemoteController(), cloudflared: new FakeRemoteController(), frp: new FakeRemoteController(), origin: new FakeRemoteController() }
    const save = vi.fn(async () => {})
    const coordinator = new RemoteProviderCoordinator('origin', controllers, { save })
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const barrier = new Promise<void>(resolve => { release = resolve })
    const accepted = coordinator.mutate(async controller => {
      enter()
      await barrier
      return controller.setEnabled(true)
    })
    await entered
    const queued = vi.fn(async () => undefined)
    const queueResult = coordinator.mutate(queued).catch((error: unknown) => error)
    let completed = false
    const closing = coordinator.close()
    void closing.then(() => { completed = true })
    expect(coordinator.close()).toBe(closing)
    await expect(coordinator.select('cpolar')).rejects.toThrow('remote_provider_closed')
    await expect(coordinator.mutateSelected('origin', queued)).rejects.toThrow('remote_provider_closed')
    expect(completed).toBe(false)
    release()
    expect((await accepted).enabled).toBe(true)
    expect(await queueResult).toMatchObject({ message: 'remote_provider_closed' })
    await closing
    expect(completed).toBe(true)
    expect(queued).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(controllers.origin.enabled).toBe(true)
  })

  it('does not wait again after a process has already exited by signal', async () => {
    const process = new EventEmitter() as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      kill: ReturnType<typeof vi.fn>
    }
    process.exitCode = null
    process.signalCode = 'SIGTERM'
    process.kill = vi.fn(() => true)

    await terminateRemoteProcess(process as unknown as ChildProcess)

    expect(process.kill).not.toHaveBeenCalled()
  })

  it('settles every provider resource before aggregating cleanup failures', async () => {
    const completed: string[] = []
    let failure: unknown
    try {
      await settleRemoteResources([
        async () => { completed.push('process'); throw new Error('process failed') },
        async () => { completed.push('gateway') },
        async () => { completed.push('config'); throw new Error('config failed') },
      ])
    } catch (error) { failure = error }
    expect(completed).toEqual(['process', 'gateway', 'config'])
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
  })
})
