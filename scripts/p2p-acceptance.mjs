#!/usr/bin/env node
/**
 * Real server + Host plugin P2P acceptance.
 *
 * Creates a throwaway account, completes the device-code flow, brings up the
 * packaged MetasteerHostLink against the local control plane, opens a P2P
 * session as a client and round-trips an HTTP frame through the server relay.
 *
 * Run from the plugin repository: node scripts/p2p-acceptance.mjs
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { MetasteerHostLink } from '../lib/index.mjs'

const base = process.env.MST_E2E_BASE ?? 'http://127.0.0.1:8080'
const stamp = Date.now().toString(36)
const email = `p2p-${stamp}@example.com`
const password = `E2e-${stamp}-pass`
const caFile = process.env.MST_E2E_GATEWAY_CA ?? join(homedir(), '.dsh/yuyuan-host/tls/ca.pem')

async function call(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = text }
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 400)}`)
  return payload?.data ?? payload
}

function waitMessage(socket, predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${label}`)) }, timeoutMs)
    const onMessage = raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (!predicate(message)) return
      cleanup()
      resolve(message)
    }
    const onClose = () => { cleanup(); reject(new Error(`socket closed while waiting for ${label}`)) }
    const onError = error => { cleanup(); reject(error) }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('message', onMessage)
      socket.off('close', onClose)
      socket.off('error', onError)
    }
    socket.on('message', onMessage)
    socket.on('close', onClose)
    socket.on('error', onError)
  })
}

function openSocket(url, headers) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

const results = []
function record(name, detail) {
  results.push({ name, detail })
  console.log(`PASS ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const registration = await call('/api/v1/auth/register', {
  method: 'POST',
  body: { email, password, displayName: `P2P ${stamp}` },
})
if (typeof registration.accessToken !== 'string') throw new Error('registration did not return an access token')
record('账号注册', email)

const instanceId = `p2p-accept-${stamp}-instance`
const started = await call('/api/v1/auth/device/start', {
  method: 'POST',
  body: {
    clientName: 'P2P acceptance host',
    platform: 'macOS',
    version: '0.3.0-e2e',
    instanceId,
    hostName: 'P2P acceptance Mac',
  },
})
if (typeof started.qrPayload !== 'string' || typeof started.deviceCode !== 'string') throw new Error('device/start did not return a QR + device code')
record('设备码 + 二维码', new URL(started.qrPayload).searchParams.get('code') ?? '')

await call('/api/v1/auth/device/approve', {
  method: 'POST',
  token: registration.accessToken,
  body: { userCode: started.userCode },
})
record('手机侧审批', started.userCode)

const device = await call('/api/v1/auth/device/token', {
  method: 'POST',
  body: { deviceCode: started.deviceCode },
})
if (typeof device.hostToken !== 'string' || typeof device.wsUrl !== 'string' || device.host?.id === undefined) {
  throw new Error(`device/token missing P2P host envelope: ${JSON.stringify(device).slice(0, 300)}`)
}
record('换发用户令牌 + Host 注册', `${device.host.id} @ ${device.wsUrl}`)

const link = new MetasteerHostLink({
  wsUrl: device.wsUrl,
  hostId: device.host.id,
  hostToken: device.hostToken,
  ...(Array.isArray(device.iceServers) ? { iceServers: device.iceServers } : {}),
  localOrigin: 'http://127.0.0.1:3080',
  mobileGateway: () => ({ origin: 'https://127.0.0.1:3443', caFile }),
})
link.start()
const deadline = Date.now() + 8_000
while (!link.stats().online && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
if (!link.stats().online) throw new Error('Host WebSocket did not report online')
record('Host 信令在线', JSON.stringify(link.stats()))

const onlineHosts = await call('/api/v1/p2p/hosts', { token: registration.accessToken })
const target = (onlineHosts.hosts ?? onlineHosts ?? []).find?.(host => host.id === device.host.id)
if (target === undefined) throw new Error('host list did not contain the registered host')
record('Host 列表可见', `${target.name ?? target.id} online=${String(target.online)}`)

const created = await call(`/api/v1/p2p/hosts/${device.host.id}/sessions`, {
  method: 'POST',
  token: registration.accessToken,
  body: { deviceId: `e2e-${stamp}`, clientNonce: `nonce-${stamp}`, transport: 'relay' },
})
const sessionId = created.session?.id ?? created.session?.ID
if (typeof created.clientToken !== 'string' || typeof sessionId !== 'string') throw new Error('P2P session create failed')
record('P2P 会话创建', sessionId)

const client = await openSocket(created.wsUrl, { authorization: `Bearer ${created.clientToken}` })
await waitMessage(client, message => message.type === 'client.ready', 5_000, 'client.ready')
record('客户端信令就绪', 'client.ready')

const requestId = `req-${stamp}`
const frame = {
  type: 'http.request',
  id: requestId,
  method: 'GET',
  path: '/mobile-access/health',
  headers: { accept: 'application/json' },
}
client.send(JSON.stringify({ type: 'relay', data: Buffer.from(JSON.stringify(frame)).toString('base64') }))
const relayed = await waitMessage(client, message => {
  if (message.type !== 'relay' || typeof message.data !== 'string') return false
  try {
    const inner = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8'))
    return inner.type === 'http.response' && inner.id === requestId
  } catch { return false }
}, 10_000, 'relay http.response')
const response = JSON.parse(Buffer.from(relayed.data, 'base64').toString('utf8'))
const body = Buffer.from(response.bodyBase64 ?? '', 'base64').toString('utf8')
if (response.status !== 200) throw new Error(`relay response status ${response.status}: ${body.slice(0, 200)}`)
record('P2P relay HTTP 往返', `${response.status} ${body.slice(0, 120)}`)

client.send(JSON.stringify({ type: 'bye' }))
client.close()
link.close()
console.log(JSON.stringify({ ok: true, email, instanceId, hostId: device.host.id, sessionId, checks: results }, null, 2))