import { describe, expect, it } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installControlBridge } from '../src/control-bridge.js'

function makeRequest(method: string, path: string, body?: unknown, query = ''): any {
  const search = new URLSearchParams(query)
  return {
    method,
    pathname: path,
    query: search,
    headers: {},
    body: body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body)),
    signal: new AbortController().signal,
    deviceId: 'device-1',
  }
}

describe('Harness universal control bridge', () => {
  it('exposes live catalog, tools and authenticated RPC dispatch', async () => {
    let definition: any
    const invoked: any[] = []
    const executed: any[] = []
    const services: Record<string, any> = {
      cordisInspect: {
        list: () => [{ id: 'Service', platform: 'host' }],
        query: async (_platform: string, provider: string, method: string) => {
          if (provider === 'Runtime') return { version: '0.3.0-rc.4' }
          if (provider === 'Service') return { mode: 'catalog', services: [{ key: 'tools', methods: [{ signature: 'list()' }] }] }
          if (provider === 'Event') return { mode: 'catalog', events: [{ name: 'tools/change' }] }
          if (provider === 'Config') return { entries: [], total: 0 }
          return { method }
        },
      },
      tools: {
        getAll: () => [{ name: 'demo_tool', description: 'demo', parameters: { type: 'object' } }],
        execute: async (input: any) => {
          executed.push(input)
          return {
            results: [{ callId: input.calls[0].id, result: { isError: false, value: { ok: true }, content: [] } }],
            additionalContexts: [],
            concluded: false,
          }
        },
      },
      typert: {
        local: {
          list: () => [{
            id: 'demo#list', service: 'demo', namespace: 'demo', method: 'list',
            invocation: { kind: 'direct' }, parameters: [{ name: 'limit', wire: 'limit', source: 'json', codec: {} }],
          }, {
            id: 'agentTeams#setEnabled', service: 'agentTeams', namespace: 'agentTeams', method: 'setEnabled',
            invocation: { kind: 'direct' }, parameters: [
              { name: 'agentId', wire: 'agentId', source: 'json', codec: {} },
              { name: 'enabled', wire: 'enabled', source: 'json', codec: {} },
            ],
          }],
        },
      },
      connection: {
        createPeer: () => ({ dispose: async () => undefined }),
      },
      typertGateway: {
        invoke: async (request: any) => {
          invoked.push(request)
          return { items: [{ id: 's1' }] }
        },
      },
      agents: { list: () => [], get: () => undefined },
      reflect: { props: { tools: {}, agents: {} } },
      workspaceRegistry: { list: () => [{ title: 'w', path: '/tmp/w', sessionIds: [] }] },
    }
    const planCalls: any[] = []
    const haltCalls: any[] = []
    const ctx: any = {
      on: () => () => undefined,
      get: (key: string) => services[key],
      __metasteerTeamsActivity: () => [{ teamId: 't1' }],
      __metasteerTeamsArchivedActivity: () => [{ teamId: 't2' }],
      __metasteerTeamsPlan: async (payload: any) => { planCalls.push(payload); return { status: 200, body: { ok: true } } },
      __metasteerTeamsHalt: async (payload: any) => { haltCalls.push(payload); return { status: 200, body: { ok: true } } },
    }
    const stateDirectory = await mkdtemp(join(tmpdir(), 'metasteer-harness-'))
    installControlBridge(ctx, stateDirectory, {
      registerExtension: (value: any) => {
        definition = value
        return () => undefined
      },
    } as any)
    const route = (method: string, path: string) => {
      const found = definition.routes.find((item: any) => item.method === method && item.path === path)
      if (found === undefined) throw new Error(`route missing: ${method} ${path}`)
      return found.handle
    }

    const catalog = JSON.parse((await route('GET', 'harness/catalog')(makeRequest('GET', 'harness/catalog'))).body)
    expect(catalog.ok).toBe(true)
    expect(catalog.runtime).toEqual({ version: '0.3.0-rc.4' })
    expect(catalog.counts.rpcEndpoints).toBe(2)
    expect(catalog.counts.tools).toBe(1)

    const rpc = JSON.parse((await route('GET', 'harness/rpc')(makeRequest('GET', 'harness/rpc', undefined, 'namespace=demo'))).body)
    expect(rpc.endpoints[0].endpoint).toBe('demo/list')

    const invoke = JSON.parse((await route('POST', 'harness/rpc/invoke')(makeRequest('POST', 'harness/rpc/invoke', {
      endpoint: 'demo/list', args: { limit: 5 },
    }))).body)
    expect(invoke.ok).toBe(true)
    expect(invoke.result).toEqual({ items: [{ id: 's1' }] })
    expect(invoked[0]).toMatchObject({ namespace: 'demo', method: 'list', args: { limit: 5 } })

    // Harness 0.3 built-in Agent Teams: the universal bridge forwards the new
    // `agentTeams/setEnabled` RPC with object args and no wrapper field.
    const teamInvoke = JSON.parse((await route('POST', 'harness/rpc/invoke')(makeRequest('POST', 'harness/rpc/invoke', {
      endpoint: 'agentTeams/setEnabled', args: { agentId: 'session-1', enabled: true },
    }))).body)
    expect(teamInvoke.ok).toBe(true)
    expect(invoked[1]).toMatchObject({
      namespace: 'agentTeams', method: 'setEnabled', args: { agentId: 'session-1', enabled: true },
    })

    const run = JSON.parse((await route('POST', 'harness/tools/execute')(makeRequest('POST', 'harness/tools/execute', {
      name: 'demo_tool', args: { x: 1 }, callId: 'c1',
    }))).body)
    expect(run.ok).toBe(true)
    expect(run.isError).toBe(false)
    expect(executed[0].calls[0]).toMatchObject({ type: 'tool-call', id: 'c1', name: 'demo_tool', arguments: '{"x":1}' })

    const teams = JSON.parse((await route('GET', 'teams/state')(makeRequest('GET', 'teams/state'))).body)
    expect(teams.ok).toBe(true)
    expect(teams.teams).toEqual([{ teamId: 't1' }])
    const archived = JSON.parse((await route('GET', 'teams/state')(makeRequest('GET', 'teams/state', undefined, 'archived=1'))).body)
    expect(archived.teams).toEqual([{ teamId: 't2' }])

    const plan = JSON.parse((await route('POST', 'teams/plan')(makeRequest('POST', 'teams/plan', {
      sessionId: 's1', teamId: 't1', action: 'approve',
    }))).body)
    expect(plan.ok).toBe(true)
    expect(planCalls[0]).toMatchObject({ sessionId: 's1', teamId: 't1', action: 'approve' })

    const halt = JSON.parse((await route('POST', 'teams/halt')(makeRequest('POST', 'teams/halt', {
      sessionId: 's1', teamId: 't1',
    }))).body)
    expect(halt.ok).toBe(true)
    expect(haltCalls[0]).toMatchObject({ sessionId: 's1', teamId: 't1' })
  })
})