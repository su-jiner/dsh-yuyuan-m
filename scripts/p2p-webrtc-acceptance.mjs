#!/usr/bin/env node
/**
 * Real WebRTC DataChannel acceptance for the Metasteer P2P control plane.
 *
 * Registers a throwaway account, completes the device-code flow, starts the
 * packaged MetasteerHostLink, creates a `webrtc` session and sends a real HTTP
 * frame over the negotiated DataChannel (no server relay).
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { RTCPeerConnection } from 'werift'
import { MetasteerHostLink } from '../lib/index.mjs'

const base = process.env.MST_E2E_BASE ?? 'http://127.0.0.1:8080'
const stamp = Date.now().toString(36)
const email = `p2p-webrtc-${stamp}@example.com`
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

function openSocket(url, headers) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

function waitForClientReady(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('client.ready timeout')), 5_000)
    socket.on('message', raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (message.type !== 'client.ready') return
      clearTimeout(timer)
      resolve(message)
    })
  })
}

const registration = await call('/api/v1/auth/register', {
  method: 'POST',
  body: { email, password, displayName: `P2P WebRTC ${stamp}` },
})
const instanceId = `p2p-webrtc-${stamp}-instance`
const started = await call('/api/v1/auth/device/start', {
  method: 'POST',
  body: {
    clientName: 'P2P WebRTC host',
    platform: 'macOS',
    version: '0.3.0-e2e',
    instanceId,
    hostName: 'P2P WebRTC Mac',
  },
})
await call('/api/v1/auth/device/approve', {
  method: 'POST', token: registration.accessToken, body: { userCode: started.userCode },
})
const device = await call('/api/v1/auth/device/token', { method: 'POST', body: { deviceCode: started.deviceCode } })
if (typeof device.hostToken !== 'string' || device.host?.id === undefined) throw new Error('device token missing host')

const link = new MetasteerHostLink({
  wsUrl: device.wsUrl,
  hostId: device.host.id,
  hostToken: device.hostToken,
  localOrigin: 'http://127.0.0.1:3080',
  mobileGateway: () => ({ origin: 'https://127.0.0.1:3443', caFile }),
})
link.start()
const onlineDeadline = Date.now() + 8_000
while (!link.stats().online && Date.now() < onlineDeadline) await new Promise(r => setTimeout(r, 100))
if (!link.stats().online) throw new Error('host link offline')

const created = await call(`/api/v1/p2p/hosts/${device.host.id}/sessions`, {
  method: 'POST',
  token: registration.accessToken,
  body: { deviceId: `webrtc-${stamp}`, clientNonce: `nonce-${stamp}`, transport: 'webrtc' },
})
const sessionId = created.session?.id
if (typeof sessionId !== 'string' || typeof created.clientToken !== 'string') throw new Error('session create failed')

const client = await openSocket(created.wsUrl, { authorization: `Bearer ${created.clientToken}` })
await waitForClientReady(client)

const pc = new RTCPeerConnection({ iceServers: [] })
const channels = []
let responsePromiseResolve
let responsePromiseReject
const responsePromise = new Promise((resolve, reject) => {
  responsePromiseResolve = resolve
  responsePromiseReject = reject
})
const timeout = setTimeout(() => responsePromiseReject(new Error('WebRTC HTTP frame timeout')), 25_000)

function attachChannel(channel, label) {
  channels.push({ channel, label })
  channel.onMessage.subscribe(message => {
    const text = typeof message === 'string' ? message : message.toString('utf8')
    let frame
    try { frame = JSON.parse(text) } catch { return }
    if (frame.type !== 'http.response') return
    responsePromiseResolve({ frame, label, state: pc.connectionState })
  })
  channel.onopen = () => { channel.send(JSON.stringify({
    type: 'http.request',
    id: `webrtc-${stamp}`,
    method: 'GET',
    path: '/mobile-access/health',
    headers: { accept: 'application/json' },
  })) }
}

attachChannel(pc.createDataChannel('metasteer', { ordered: true }), 'local')
pc.onDataChannel.subscribe(channel => attachChannel(channel, 'remote'))

pc.onIceCandidate.subscribe(candidate => {
  if (candidate === undefined) return
  client.send(JSON.stringify({ type: 'candidate', sessionId, candidate: candidate.toJSON() }))
})

client.on('message', async raw => {
  let message
  try { message = JSON.parse(raw.toString()) } catch { return }
  if (message.type === 'answer') {
    await pc.setRemoteDescription(message.sdp).catch(error => responsePromiseReject(error))
    return
  }
  if (message.type === 'candidate' && message.candidate !== undefined) {
    await pc.addIceCandidate(message.candidate).catch(() => undefined)
  }
})

const offer = await pc.createOffer()
await pc.setLocalDescription(offer)
client.send(JSON.stringify({ type: 'offer', sessionId, sdp: { type: 'offer', sdp: offer.sdp } }))

const result = await responsePromise
clearTimeout(timeout)
const body = Buffer.from(result.frame.bodyBase64 ?? '', 'base64').toString('utf8')
if (result.frame.status !== 200) throw new Error(`WebRTC frame status ${result.frame.status}: ${body.slice(0, 200)}`)
console.log(JSON.stringify({
  ok: true,
  email,
  hostId: device.host.id,
  sessionId,
  transport: 'webrtc',
  connectionState: result.state,
  channel: result.label,
  httpStatus: result.frame.status,
  body: body.trim(),
}, null, 2))

client.send(JSON.stringify({ type: 'bye' }))
client.close()
pc.close()
link.close()