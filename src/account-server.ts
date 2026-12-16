// ==============================================================================
// Metasteer Host 插件 · 账号服务端解析与私有 CA
// ------------------------------------------------------------------------------
// 账号二维码只有指向“手机真的能打开”的地址才有意义：
//   - 打包内置的端点里既有回环地址，也有局域网/公网地址；
//   - 回环地址生成出来的二维码只有本机能打开，手机上必然失效；
//   - 自建服务端常用私有 CA，Node 的全局 fetch 无法按请求携带信任锚。
// 因此这里统一负责：端点排序与可达性探测、按请求携带 CA 的 HTTPS 客户端、
// 以及账号服务 CA 的导入/删除（只落在插件私有目录）。
// ==============================================================================
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { dirname, join } from 'node:path'

const PROBE_TIMEOUT_MS = 2_500
const PROBE_CACHE_MS = 15_000
const REQUEST_TIMEOUT_MS = 20_000
const CA_DIRECTORY = 'account-ca'

export interface AccountEndpoint {
  readonly url: string
  readonly host: string
  readonly loopback: boolean
  /** 手机在同一网络/公网能否打开该地址。 */
  readonly phoneReachable: boolean
}

export interface AccountEndpointProbe extends AccountEndpoint {
  readonly reachable: boolean
  readonly latencyMs?: number
  readonly tlsTrusted?: boolean
  readonly detail?: string
}

export interface AccountCaEntry {
  readonly id: string
  readonly label: string
  readonly fingerprint: string
  readonly createdAt: number
  readonly pem: string
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase()
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]' || value.endsWith('.localhost')
}

/** Split a candidate list into phone-reachable-first ordering, keeping TLS ahead of plaintext. */
export function orderAccountEndpoints(urls: readonly string[]): readonly AccountEndpoint[] {
  const seen = new Set<string>()
  const endpoints: AccountEndpoint[] = []
  for (const raw of urls) {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    const origin = parsed.origin
    if (seen.has(origin)) continue
    seen.add(origin)
    const loopback = isLoopbackHost(parsed.hostname)
    endpoints.push({ url: origin, host: parsed.hostname, loopback, phoneReachable: !loopback })
  }
  const rank = (endpoint: AccountEndpoint): number => {
    const https = endpoint.url.startsWith('https:') ? 0 : 1
    return (endpoint.phoneReachable ? 0 : 2) + https
  }
  return endpoints.sort((a, b) => rank(a) - rank(b))
}

export function accountCaDirectory(stateFile: string): string {
  return join(dirname(stateFile), 'tls', CA_DIRECTORY)
}

function caIdFor(pem: string): string {
  return createHash('sha256').update(pem).digest('hex').slice(0, 16)
}

/** Parse and validate one PEM certificate; returns the normalized PEM. */
function normalizeCaPem(input: string): { pem: string; fingerprint: string } {
  const trimmed = input.trim()
  if (trimmed === '' || !trimmed.includes('BEGIN CERTIFICATE')) throw new Error('account_ca_invalid')
  const pem = `${trimmed}\n`
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(pem)
  } catch {
    throw new Error('account_ca_invalid')
  }
  const fingerprint = certificate.fingerprint256.replaceAll(':', '').toLowerCase()
  return { pem, fingerprint }
}

export async function listAccountCa(stateFile: string): Promise<readonly AccountCaEntry[]> {
  const directory = accountCaDirectory(stateFile)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return []
  }
  const entries: AccountCaEntry[] = []
  for (const name of names.filter(value => value.endsWith('.json')).sort()) {
    try {
      const raw = JSON.parse(await readFile(join(directory, name), 'utf8')) as Partial<AccountCaEntry>
      if (typeof raw.pem !== 'string' || typeof raw.fingerprint !== 'string') continue
      entries.push({
        id: typeof raw.id === 'string' ? raw.id : name.slice(0, -5),
        label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : '自定义 CA',
        fingerprint: raw.fingerprint,
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
        pem: raw.pem,
      })
    } catch {
      // A damaged entry must not block the remaining trust anchors.
    }
  }
  return entries
}

export async function importAccountCa(stateFile: string, input: string, label?: string): Promise<AccountCaEntry> {
  const { pem, fingerprint } = normalizeCaPem(input)
  const id = caIdFor(pem)
  const directory = accountCaDirectory(stateFile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const entry: AccountCaEntry = {
    id,
    label: (label ?? '').trim().slice(0, 60) || '自定义 CA',
    fingerprint,
    createdAt: Date.now(),
    pem,
  }
  await writeFile(join(directory, `${id}.json`), JSON.stringify(entry), { mode: 0o600 })
  return entry
}

export async function removeAccountCa(stateFile: string, id: string): Promise<boolean> {
  if (!/^[a-f0-9]{8,64}$/.test(id)) return false
  try {
    await rm(join(accountCaDirectory(stateFile), `${id}.json`))
    return true
  } catch {
    return false
  }
}

export async function accountCaPemBundle(stateFile: string): Promise<readonly string[]> {
  const entries = await listAccountCa(stateFile)
  return entries.map(entry => entry.pem)
}

/** HTTPS agent carrying every imported CA; undefined when the store is empty. */
export async function accountHttpsAgent(stateFile: string): Promise<HttpsAgent | undefined> {
  const bundle = await accountCaPemBundle(stateFile)
  if (bundle.length === 0) return undefined
  return new HttpsAgent({ ca: [...bundle], keepAlive: true, maxSockets: 8 })
}

export interface AccountRequestInit {
  readonly method?: string
  readonly body?: string
  readonly headers?: Record<string, string>
}

export interface AccountRequestResult {
  readonly status: number
  readonly text: string
}

/** One JSON/HTTP round trip that honors the imported CA bundle and a hard timeout. */
export async function accountRequest(
  stateFile: string,
  url: string,
  init: AccountRequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<AccountRequestResult> {
  const target = new URL(url)
  const agent = target.protocol === 'https:' ? await accountHttpsAgent(stateFile) : undefined
  const body = init.body ?? ''
  const options: RequestOptions = {
    method: init.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(body === '' ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
      ...(init.headers ?? {}),
    },
    timeout: timeoutMs,
    ...(agent === undefined ? {} : { agent }),
  }
  return await new Promise<AccountRequestResult>((resolve, reject) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send(target, options, response => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 1024 * 1024) {
          request.destroy(new Error('account_response_too_large'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
      })
      response.on('error', reject)
    })
    request.on('timeout', () => request.destroy(Object.assign(new Error('account_timeout'), { code: 'ETIMEDOUT' })))
    request.on('error', reject)
    if (body !== '') request.write(body)
    request.end()
  })
}

export function isTlsTrustError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? String((error as { code?: unknown }).code ?? '') : ''
  return code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
    || code === 'SELF_SIGNED_CERT_IN_CHAIN'
    || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    || code === 'UNABLE_TO_GET_ISSUER_CERT'
    || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
    || code === 'CERT_HAS_EXPIRED'
    || code === 'ERR_TLS_CERT_ALTNAME_INVALID'
    || code === 'CERT_UNTRUSTED'
}

export function accountNetworkErrorCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? String((error as { code?: unknown }).code ?? '') : ''
  return code === '' ? 'network_error' : code
}

interface ProbeCacheEntry {
  readonly expiresAt: number
  readonly probes: readonly AccountEndpointProbe[]
}

const probeCache = new Map<string, ProbeCacheEntry>()

/** Probe one endpoint; any HTTP answer counts as reachable, TLS failures are distinguished. */
async function probeEndpoint(stateFile: string, endpoint: AccountEndpoint): Promise<AccountEndpointProbe> {
  const started = Date.now()
  try {
    const result = await accountRequest(stateFile, `${endpoint.url}/healthz`, { method: 'GET' }, PROBE_TIMEOUT_MS)
    return { ...endpoint, reachable: true, latencyMs: Math.max(1, Date.now() - started), tlsTrusted: true, detail: `HTTP ${result.status}` }
  } catch (error) {
    return {
      ...endpoint,
      reachable: false,
      tlsTrusted: !isTlsTrustError(error),
      detail: isTlsTrustError(error) ? 'tls_untrusted' : accountNetworkErrorCode(error),
    }
  }
}

export async function probeAccountEndpoints(
  stateFile: string,
  urls: readonly string[],
  options: { readonly force?: boolean } = {},
): Promise<readonly AccountEndpointProbe[]> {
  const endpoints = orderAccountEndpoints(urls)
  const cacheKey = `${stateFile}:${endpoints.map(endpoint => endpoint.url).join('|')}`
  const cached = probeCache.get(cacheKey)
  if (options.force !== true && cached !== undefined && cached.expiresAt > Date.now()) return cached.probes
  const probes = await Promise.all(endpoints.map(endpoint => probeEndpoint(stateFile, endpoint)))
  probeCache.set(cacheKey, { expiresAt: Date.now() + PROBE_CACHE_MS, probes })
  return probes
}

export function clearAccountProbeCache(): void {
  probeCache.clear()
}