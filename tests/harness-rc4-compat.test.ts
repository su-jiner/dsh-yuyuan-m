import { describe, expect, it } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installControlBridge } from '../src/control-bridge.js'

/**
 * DeepSeek Harness 0.3.0-rc.4 compatibility regression tests.
 *
 * rc.4 changes covered here:
 *  - `ui-cua` enabled by default on macOS/Windows: the native provider mounts
 *    `cua` / `cua_run_code` tools; the universal bridge must enumerate them
 *    without filtering or renaming.
 *  - `chat` preset keeps only `web_search` / `web_fetch`; the bridge must still
 *    mirror whatever the official tool registry exposes for the live agent.
 *  - Approval request wire shape (`ApprovalRequestEvent`) uses `callId` (not
 *    `toolCallId`), with `agent.session.id`, `toolName`, `reason`, `signal`.
 *  - Official rc.4 surfaces (agentTeams, jobs, schedule, deliverables,
 *    workflow, quotes, feedback, action cards, settings) are reached through
 *    the generic RPC/inspect/tools catalog, not a hardcoded allowlist.
 */

function makeRequest(method: string, path: string, body?: unknown, query = ''): any {
  return {
    method,
    pathname: path,
    query: new URLSearchParams(query),
    headers: {},
    body: body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body)),
    signal: new AbortController().signal,
    deviceId: 'device-1',
  }
}

describe('Harness rc.4 universal bridge compatibility', () => {
  it('enumerates cua, chat-preset and community tools generically without filtering', async () => {
    let definition: any
    const officialTools = [
      { name: 'cua', description: 'native computer control', parameters: { type: 'object' } },
      { name: 'cua_run_code', description: 'run code through cua', parameters: { type: 'object' } },
      { name: 'web_search', description: 'web search', parameters: { type: 'object' } },
      { name: 'web_fetch', description: 'web fetch', parameters: { type: 'object' } },
      { name: 'community_tool', description: 'community plugin tool', parameters: { type: 'object' } },
    ]
    const services: Record<string, any> = {
      cordisInspect: {
        list: () => [],
        query: async () => ({ ok: true }),
      },
      tools: {
        getAll: () => officialTools,
        execute: async () => ({ results: [], additionalContexts: [], concluded: false }),
      },
      typert: { local: { list: () => [] } },
      connection: { createPeer: () => ({ dispose: async () => undefined }) },
      typertGateway: { invoke: async () => ({}) },
      agents: { list: () => [], get: () => undefined },
      reflect: { props: { tools: {} } },
      workspaceRegistry: { list: () => [] },
    }
    const ctx: any = {
      on: () => () => undefined,
      get: (key: string) => services[key],
    }
    const stateDirectory = await mkdtemp(join(tmpdir(), 'metasteer-rc4-'))
    installControlBridge(ctx, stateDirectory, {
      registerExtension: (value: any) => { definition = value; return () => undefined },
    } as any)

    const route = (method: string, path: string) => {
      const found = definition.routes.find((item: any) => item.method === method && item.path === path)
      if (found === undefined) throw new Error(`route missing: ${method} ${path}`)
      return found.handle
    }

    const tools = JSON.parse((await route('GET', 'harness/tools')(makeRequest('GET', 'harness/tools'))).body)
    expect(tools.ok).toBe(true)
    expect(tools.count).toBe(officialTools.length)
    expect(tools.tools.map((tool: any) => tool.name)).toEqual([
      'cua', 'cua_run_code', 'web_search', 'web_fetch', 'community_tool',
    ])
  })

  it('exposes official rc.4 RPC namespaces through the generic registry with no fixed allowlist', async () => {
    let definition: any
    const officialDescriptors = [
      { namespace: 'agentTeams', method: 'setEnabled', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'jobs', method: 'list', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'schedule', method: 'list', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'deliverables', method: 'list', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'workflow', method: 'run', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'quotes', method: 'list', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'feedback', method: 'submit', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'actionCards', method: 'render', invocation: { kind: 'direct' }, parameters: [] },
      { namespace: 'settings', method: 'describe', invocation: { kind: 'direct' }, parameters: [] },
    ]
    const services: Record<string, any> = {
      cordisInspect: { list: () => [], query: async () => ({ ok: true }) },
      tools: { getAll: () => [], execute: async () => ({ results: [] }) },
      typert: { local: { list: () => officialDescriptors } },
      connection: { createPeer: () => ({ dispose: async () => undefined }) },
      typertGateway: { invoke: async () => ({}) },
      agents: { list: () => [], get: () => undefined },
      reflect: { props: {} },
      workspaceRegistry: { list: () => [] },
    }
    const ctx: any = {
      on: () => () => undefined,
      get: (key: string) => services[key],
    }
    const stateDirectory = await mkdtemp(join(tmpdir(), 'metasteer-rc4-'))
    installControlBridge(ctx, stateDirectory, {
      registerExtension: (value: any) => { definition = value; return () => undefined },
    } as any)

    const route = (method: string, path: string) => {
      const found = definition.routes.find((item: any) => item.method === method && item.path === path)
      if (found === undefined) throw new Error(`route missing: ${method} ${path}`)
      return found.handle
    }

    const rpc = JSON.parse((await route('GET', 'harness/rpc')(makeRequest('GET', 'harness/rpc'))).body)
    expect(rpc.ok).toBe(true)
    expect(rpc.count).toBe(officialDescriptors.length)
    expect(rpc.endpoints.map((item: any) => item.endpoint)).toEqual(officialDescriptors.map(d => `${d.namespace}/${d.method}`))

    // Every official rc.4 surface must remain reachable by direct RPC invoke.
    for (const descriptor of officialDescriptors) {
      const invoke = JSON.parse((await route('POST', 'harness/rpc/invoke')(makeRequest('POST', 'harness/rpc/invoke', {
        endpoint: `${descriptor.namespace}/${descriptor.method}`, args: {},
      }))).body)
      expect(invoke.ok).toBe(true)
    }
  })

  it('maps the rc.4 approval request `callId` field and settles with an official outcome', async () => {
    let definition: any
    let approvalListener: ((request: any) => Promise<string>) | undefined
    const services: Record<string, any> = {
      cordisInspect: { list: () => [], query: async () => ({ ok: true }) },
      tools: { getAll: () => [], execute: async () => ({ results: [] }) },
      typert: { local: { list: () => [] } },
      connection: { createPeer: () => ({ dispose: async () => undefined }) },
      typertGateway: { invoke: async () => ({}) },
      agents: { list: () => [], get: () => undefined },
      reflect: { props: {} },
      workspaceRegistry: { list: () => [] },
    }
    const ctx: any = {
      on: (event: string, listener: any) => {
        if (event === 'approval/request') approvalListener = listener
        return () => undefined
      },
      get: (key: string) => services[key],
    }
    const stateDirectory = await mkdtemp(join(tmpdir(), 'metasteer-rc4-'))
    installControlBridge(ctx, stateDirectory, {
      registerExtension: (value: any) => { definition = value; return () => undefined },
    } as any)
    expect(approvalListener).toBeTypeOf('function')

    const route = (method: string, path: string) => {
      const found = definition.routes.find((item: any) => item.method === method && item.path === path)
      if (found === undefined) throw new Error(`route missing: ${method} ${path}`)
      return found.handle
    }

    // rc.4 ApprovalRequestEvent: agent.session.id, toolName, reason, callId, signal.
    const pending = approvalListener!({
      agent: { session: { id: 'session-rc4-1' } },
      toolName: 'cua',
      reason: 'open a system window',
      displayReason: '需要控制窗口以完成桌面任务',
      approveLabel: '允许操作窗口',
      rejectLabel: '拒绝操作',
      callId: 'call-approval-1',
      signal: new AbortController().signal,
    })

    const list = JSON.parse((await route('GET', 'approvals')(makeRequest('GET', 'approvals'))).body)
    expect(list.approvals).toHaveLength(1)
    const approval = list.approvals[0]
    expect(approval.sessionId).toBe('session-rc4-1')
    expect(approval.toolName).toBe('cua')
    expect(approval.reason).toBe('open a system window')
    expect(approval.toolCallId).toBe('call-approval-1')
    expect(approval.displayReason).toBe('需要控制窗口以完成桌面任务')
    expect(approval.approveLabel).toBe('允许操作窗口')
    expect(approval.rejectLabel).toBe('拒绝操作')
    expect(typeof approval.expiresAt).toBe('number')
    expect(approval.remainingMs).toBeGreaterThan(0)

    const decide = JSON.parse((await route('POST', 'approvals/decide')(makeRequest('POST', 'approvals/decide', {
      id: approval.id, outcome: 'allowed-once',
    }))).body)
    expect(decide.ok).toBe(true)
    expect(await pending).toBe('allowed-once')
  })

  it('exposes every generic Harness capability route in the catalog', async () => {
    let definition: any
    const services: Record<string, any> = {
      cordisInspect: {
        list: () => [{ id: 'Service', platform: 'host' }],
        query: async () => ({ ok: true }),
      },
      tools: { getAll: () => [], execute: async () => ({ results: [] }) },
      typert: { local: { list: () => [] } },
      connection: { createPeer: () => ({ dispose: async () => undefined }) },
      typertGateway: { invoke: async () => ({}) },
      agents: { list: () => [], get: () => undefined },
      reflect: { props: {} },
      workspaceRegistry: { list: () => [] },
    }
    const ctx: any = {
      on: () => () => undefined,
      get: (key: string) => services[key],
    }
    const stateDirectory = await mkdtemp(join(tmpdir(), 'metasteer-rc4-'))
    installControlBridge(ctx, stateDirectory, {
      registerExtension: (value: any) => { definition = value; return () => undefined },
    } as any)

    const route = (method: string, path: string) => {
      const found = definition.routes.find((item: any) => item.method === method && item.path === path)
      if (found === undefined) throw new Error(`route missing: ${method} ${path}`)
      return found.handle
    }

    const catalog = JSON.parse((await route('GET', 'harness/catalog')(makeRequest('GET', 'harness/catalog'))).body)
    const capabilities = catalog.capabilities
    for (const key of ['catalog', 'services', 'events', 'configs', 'providers', 'inspect', 'rpc', 'rpcInvoke', 'tools', 'toolsExecute', 'snapshot', 'streamRpc', 'settingsWrite', 'plugins', 'jobs', 'schedule', 'deliverables', 'workflow', 'quotes', 'feedback', 'actionCards', 'subagents', 'agentPresets', 'autoReview', 'cua', 'readAloud', 'terminal', 'workspaceFiles', 'skills', 'connectors', 'sessionSearch', 'fileUploads']) {
      expect(capabilities).toHaveProperty(key)
    }

    // Each generic surface answers a paired request without a fixed service list.
    for (const path of ['harness/services', 'harness/events', 'harness/configs', 'harness/providers']) {
      const reply = JSON.parse((await route('GET', path)(makeRequest('GET', path))).body)
      expect(reply.ok).toBe(true)
    }
    for (const [method, path] of [['POST', 'harness/inspect'], ['GET', 'harness/snapshot']] as const) {
      const reply = JSON.parse((await route(method, path)(makeRequest(method, path, method === 'POST' ? { provider: 'Service', method: 'listService' } : undefined))).body)
      expect(reply.ok).toBe(true)
    }
  })
})
