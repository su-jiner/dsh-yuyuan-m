/**
 * Real host metrics exposed to paired mobile clients.
 *
 * The values come from the machine that runs DeepSeek Harness: operating
 * system counters for CPU/memory/load, the root filesystem for disk usage,
 * and the active default-route interface for network throughput. There is no
 * mobile-side sampling and no synthetic fallback: a counter that cannot be
 * read is reported as null instead of being guessed.
 */
import { execFile } from 'node:child_process'
import { readFile, statfs } from 'node:fs/promises'
import { networkInterfaces, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime, arch } from 'node:os'
import { basename } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const COMMAND_TIMEOUT_MS = 4_000
const COMMAND_MAX_BUFFER = 8 * 1024 * 1024

interface CpuTicks {
  readonly idle: number
  readonly total: number
}

interface RawNetworkCounters {
  readonly interfaceName: string
  readonly address: string | null
  readonly connected: boolean
  readonly rxBytes: number
  readonly txBytes: number
}

export interface HostDiskUsage {
  readonly mount: string
  readonly name: string
  readonly device: string
  readonly totalBytes: number
  readonly freeBytes: number
  readonly usedBytes: number
  readonly usageRatio: number
}

export interface HostMetricsSnapshot {
  readonly schemaVersion: 1
  readonly sampledAt: number
  readonly host: {
    readonly name: string
    readonly platform: string
    readonly release: string
    readonly arch: string
    readonly uptimeSec: number
    readonly cpuModel: string
    readonly cpuCount: number
    readonly load1: number
    readonly load5: number
    readonly load15: number
  }
  readonly cpu: {
    readonly usagePercent: number | null
    readonly coreCount: number
  }
  readonly memory: {
    readonly totalBytes: number
    /** Exact free pages reported by the OS; often tiny on macOS by design. */
    readonly freeBytes: number
    /** Memory the OS can hand out without swapping: free + inactive + speculative. */
    readonly availableBytes: number
    readonly usedBytes: number
    readonly usageRatio: number
  }
  readonly disk: {
    readonly mount: string
    readonly totalBytes: number
    readonly freeBytes: number
    readonly usedBytes: number
    readonly usageRatio: number
    /** 参与合计的真实磁盘数量；1 表示只有一块盘。 */
    readonly count: number
  } | null
  /** 每一块真实磁盘的独立读数；App 只用合计值展示，这里保留明细可核验。 */
  readonly disks: ReadonlyArray<HostDiskUsage>
  readonly network: {
    readonly connected: boolean
    readonly interfaceName: string
    readonly address: string | null
    readonly rxBytesPerSec: number | null
    readonly txBytesPerSec: number | null
    readonly rxTotalBytes: number
    readonly txTotalBytes: number
  } | null
}

function readCpuTicks(): CpuTicks {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    const times = cpu.times
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

function cpuUsage(previous: CpuTicks | null, current: CpuTicks): number | null {
  if (previous === null) return null
  const totalDelta = current.total - previous.total
  const idleDelta = current.idle - previous.idle
  if (totalDelta <= 0 || idleDelta < 0) return null
  return Math.max(0, Math.min(100, Number((100 * (1 - idleDelta / totalDelta)).toFixed(1))))
}

/**
 * macOS `os.freemem()` only counts completely free pages, so a healthy Mac
 * routinely reports ~100% used. `vm_stat` distinguishes inactive/speculative
 * pages that the kernel can reclaim immediately. Use that as "available" and
 * keep the raw free count for callers that need the exact OS value.
 */
async function darwinAvailableMemory(total: number): Promise<number | null> {
  if (platform() !== 'darwin') return null
  const result = await run('/usr/bin/vm_stat', [], {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: COMMAND_MAX_BUFFER,
  }).catch(() => undefined)
  if (result === undefined) return null
  const pageSize = Number(result.stdout.match(/page size of (\d+) bytes/u)?.[1] ?? 0)
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null
  const pages = (label: string): number | null => {
    const match = result.stdout.match(new RegExp(`Pages ${label}:\\s+(\\d+).`, 'u'))
    if (match?.[1] === undefined) return null
    const value = Number(match[1])
    return Number.isFinite(value) ? value : null
  }
  const free = pages('free')
  const inactive = pages('inactive')
  const speculative = pages('speculative')
  if (free === null || inactive === null || speculative === null) return null
  return Math.max(0, Math.min(total, (free + inactive + speculative) * pageSize))
}

async function linuxAvailableMemory(total: number): Promise<number | null> {
  if (platform() !== 'linux') return null
  const content = await readFile('/proc/meminfo', 'utf8').catch(() => '')
  const match = content.match(/^MemAvailable:\s+(\d+) kB$/mu)
  if (match?.[1] === undefined) return null
  const bytes = Number(match[1]) * 1024
  if (!Number.isFinite(bytes)) return null
  return Math.max(0, Math.min(total, bytes))
}

async function availableMemory(total: number, rawFree: number): Promise<number> {
  const measured = await darwinAvailableMemory(total) ?? await linuxAvailableMemory(total)
  if (measured === null) return Math.max(0, Math.min(total, rawFree))
  return measured
}

function interfaceAddress(name: string): string | null {
  const entries = networkInterfaces()[name]
  if (entries === undefined) return null
  const ipv4 = entries.find(entry => entry.family === 'IPv4' && entry.internal === false)
  return ipv4?.address ?? entries.find(entry => entry.internal === false)?.address ?? null
}

function firstUsableInterface(): string | null {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (entries?.some(entry => entry.internal === false && entry.family === 'IPv4') === true) return name
  }
  return null
}

function number(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

async function defaultRouteInterface(): Promise<string | null> {
  if (platform() === 'darwin') {
    const route = await run('/sbin/route', ['-n', 'get', 'default'], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
    }).catch(() => undefined)
    const match = route?.stdout.match(/^\s*interface:\s*(\S+)/mu)
    if (match?.[1] !== undefined) return match[1]
    return null
  }
  if (platform() === 'linux') {
    const route = await readFile('/proc/net/route', 'utf8').catch(() => '')
    for (const line of route.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/u)
      if (fields.length >= 3 && fields[1] === '00000000') return fields[0] ?? null
    }
    return null
  }
  if (platform() === 'win32') {
    const route = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | Select-Object -First 1 -ExpandProperty InterfaceAlias",
    ], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER, windowsHide: true }).catch(() => undefined)
    return route?.stdout.trim() || null
  }
  return null
}

function parseDarwinNetstat(output: string, preferred: string): RawNetworkCounters | null {
  let fallback: RawNetworkCounters | null = null
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/u)
    if (fields.length < 11) continue
    const name = fields[0]
    if (name === undefined || name === 'Name') continue
    const rx = number(Number(fields[6]))
    const tx = number(Number(fields[9]))
    if (rx === null || tx === null) continue
    const entry: RawNetworkCounters = {
      interfaceName: name,
      address: interfaceAddress(name),
      connected: name === preferred,
      rxBytes: rx,
      txBytes: tx,
    }
    if (name === preferred) return entry
    if (fallback === null && name !== 'lo0' && name.startsWith('en')) fallback = entry
  }
  return fallback
}

async function readDarwinNetwork(): Promise<RawNetworkCounters | null> {
  const preferred = await defaultRouteInterface()
  if (preferred === null) return null
  const netstat = await run('/usr/sbin/netstat', ['-ibn'], {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: COMMAND_MAX_BUFFER,
  }).catch(() => undefined)
  if (netstat === undefined) return null
  return parseDarwinNetstat(netstat.stdout, preferred)
}

async function readLinuxNetwork(): Promise<RawNetworkCounters | null> {
  const preferred = await defaultRouteInterface()
  if (preferred === null) return null
  const content = await readFile('/proc/net/dev', 'utf8').catch(() => '')
  for (const line of content.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const name = line.slice(0, colon).trim()
    if (name !== preferred) continue
    const fields = line.slice(colon + 1).trim().split(/\s+/u)
    const rx = number(Number(fields[0]))
    const tx = number(Number(fields[8]))
    if (rx === null || tx === null) return null
    return {
      interfaceName: name,
      address: interfaceAddress(name),
      connected: true,
      rxBytes: rx,
      txBytes: tx,
    }
  }
  return null
}

async function readWindowsNetwork(): Promise<RawNetworkCounters | null> {
  const preferred = await defaultRouteInterface()
  if (preferred === null) return null
  const result = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Get-NetAdapterStatistics -Name '${preferred.replaceAll("'", "''")}' | Select-Object ReceivedBytes,SentBytes | ConvertTo-Json -Compress`,
  ], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER, windowsHide: true }).catch(() => undefined)
  if (result === undefined) return null
  try {
    const parsed = JSON.parse(result.stdout) as { ReceivedBytes?: unknown; SentBytes?: unknown }
    const rx = number(Number(parsed.ReceivedBytes))
    const tx = number(Number(parsed.SentBytes))
    if (rx === null || tx === null) return null
    return {
      interfaceName: preferred,
      address: interfaceAddress(preferred),
      connected: true,
      rxBytes: rx,
      txBytes: tx,
    }
  } catch {
    return null
  }
}

async function readNetwork(): Promise<RawNetworkCounters | null> {
  switch (platform()) {
    case 'darwin': return readDarwinNetwork()
    case 'linux': return readLinuxNetwork()
    case 'win32': return readWindowsNetwork()
    default: {
      const name = firstUsableInterface()
      if (name === null) return null
      return { interfaceName: name, address: interfaceAddress(name), connected: true, rxBytes: 0, txBytes: 0 }
    }
  }
}

/** 伪文件系统 / 容器设备：不是用户理解的“磁盘”，参与合计会严重虚高。 */
const PSEUDO_FILESYSTEM = /^(devfs|map|autofs|tmpfs|devtmpfs|udev|proc|sysfs|cgroup|cgroup2|shm|ramfs|squashfs|nsfs|none|overlay|unknown)$/u
/** 系统内部卷：与根卷共享同一 APFS 容器，重复计入会把容量翻倍；模拟器镜像是 App 的运行时，不算用户的盘。 */
const INTERNAL_MOUNT_PREFIXES = [
  '/System/Volumes/',
  '/private/var/vm',
  '/private/var/run/com.apple.security.cryptexd/',
  '/Library/Developer/CoreSimulator/',
  '/usr/libexec/',
]
/** 与根卷同容量的系统恢复卷：不是独立磁盘，计入会把容量翻倍。 */
const INTERNAL_MOUNTS = new Set(['/Volumes/Recovery', '/Volumes/Preboot', '/Volumes/Update', '/Volumes/VM', '/Volumes/xarts', '/Volumes/iSCPreboot', '/Volumes/Hardware'])

function shouldSkipMount(mount: string): boolean {
  if (mount.length === 0) return true
  // .timemachine、.fseventsd 这类隐藏挂载点不是用户磁盘
  if (mount.split('/').some(part => part.startsWith('.'))) return true
  if (INTERNAL_MOUNTS.has(mount)) return true
  return INTERNAL_MOUNT_PREFIXES.some(prefix => mount.startsWith(prefix))
}

function diskDisplayName(mount: string): string {
  if (platform() === 'win32') {
    const letter = mount.slice(0, 2).toUpperCase()
    return `${letter} 盘`
  }
  if (mount === '/') return '系统盘'
  return basename(mount) || mount
}

/** 真实挂载表：Windows 枚举盘符，macOS / Linux 用 `df` 读本地挂载点。 */
async function localMounts(): Promise<Array<{ device: string; mount: string }>> {
  if (platform() === 'win32') {
    const rows: Array<{ device: string; mount: string }> = []
    for (let i = 0; i < 26; i += 1) {
      const mount = `${String.fromCharCode(65 + i)}:\\`
      try {
        const info = await statfs(mount)
        if (Number(info.blocks) > 0) rows.push({ device: mount, mount })
      } catch {}
    }
    return rows
  }
  const result = await run('df', ['-kP', '-l'], {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: COMMAND_MAX_BUFFER,
  }).catch(() => undefined)
  if (result === undefined) return []
  const rows: Array<{ device: string; mount: string }> = []
  for (const line of result.stdout.split('\n').slice(1)) {
    // POSIX 格式：设备 1024块 已用 可用 容量% 挂载点（挂载点可能带空格）
    const match = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/u)
    if (match === null) continue
    rows.push({ device: match[1] ?? '', mount: (match[6] ?? '').trim() })
  }
  return rows
}

/**
 * 读取这块电脑上的每一块真实磁盘。
 * 之前只 statfs('/')，外接硬盘 / 数据盘 / Windows 的 D: 盘全部看不见，
 * 手机端就只显示一块盘。现在枚举全部本地挂载点、逐块真实 statfs，
 * 并把结果原样交给 App；读不到的盘直接跳过，不猜、不补。
 */
async function readDisks(): Promise<HostDiskUsage[]> {
  let mounts: Array<{ device: string; mount: string }> = []
  try {
    mounts = await localMounts()
  } catch {
    mounts = []
  }
  if (mounts.length === 0) mounts = [{ device: 'root', mount: platform() === 'win32' ? 'C:\\' : '/' }]
  // 根卷排最前，保证“系统盘”在明细里稳定可见
  mounts.sort((a, b) => (a.mount === '/' || a.mount === 'C:\\' ? -1 : b.mount === '/' || b.mount === 'C:\\' ? 1 : a.mount.localeCompare(b.mount)))
  const disks: HostDiskUsage[] = []
  const seenDevices = new Set<string>()
  // 同一 APFS 容器会以多个挂载点出现（/ 与 /Volumes/Recovery 容量完全一致），
  // 用「总量 + 可用量」指纹去重，避免把同一块盘加两遍。
  const seenCapacity = new Set<string>()
  for (const item of mounts) {
    if (shouldSkipMount(item.mount)) continue
    const bareDevice = item.device.replace(/^\/dev\//u, '')
    if (PSEUDO_FILESYSTEM.test(bareDevice)) continue
    // 同一个设备被 bind mount 到多处时只算一次，避免容量重复相加
    if (seenDevices.has(item.device)) continue
    try {
      const info = await statfs(item.mount)
      const blockSize = Number(info.bsize)
      const total = Number(info.blocks) * blockSize
      const free = Number(info.bavail) * blockSize
      const used = Math.max(0, Number(info.blocks - info.bfree) * blockSize)
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) continue
      const capacityKey = `${Math.round(total / 1_000_000)}:${Math.round(free / 1_000_000)}`
      if (seenCapacity.has(capacityKey)) continue
      seenCapacity.add(capacityKey)
      seenDevices.add(item.device)
      disks.push({
        mount: item.mount,
        name: diskDisplayName(item.mount),
        device: item.device,
        totalBytes: total,
        freeBytes: Math.max(0, free),
        usedBytes: used,
        usageRatio: Math.max(0, Math.min(1, used / total)),
      })
    } catch {
      // 单块盘读不到（权限/已卸载）不影响其它盘，直接跳过这一块
      continue
    }
  }
  return disks
}

function aggregateDisk(disks: HostDiskUsage[]): HostMetricsSnapshot['disk'] {
  if (disks.length === 0) return null
  let total = 0
  let free = 0
  let used = 0
  for (const disk of disks) {
    total += disk.totalBytes
    free += disk.freeBytes
    used += disk.usedBytes
  }
  if (!Number.isFinite(total) || total <= 0) return null
  return {
    mount: disks.length === 1 ? disks[0]?.mount ?? '/' : 'all',
    totalBytes: total,
    freeBytes: free,
    usedBytes: used,
    usageRatio: Math.max(0, Math.min(1, used / total)),
    count: disks.length,
  }
}

export class HostMetricsSampler {
  private previousCpu: CpuTicks | null = null
  private previousNetwork: RawNetworkCounters | null = null
  private previousNetworkAt = 0
  private inflight: Promise<HostMetricsSnapshot> | null = null

  /**
   * Serialize overlapping polls: several paired clients (and multiple cards)
   * may ask at the same second. Sharing one in-flight snapshot keeps CPU/network
   * deltas coherent instead of racing over the previous counters.
   */
  sample(): Promise<HostMetricsSnapshot> {
    if (this.inflight !== null) return this.inflight
    const task = this.sampleOnce()
    this.inflight = task
    void task.finally(() => {
      if (this.inflight === task) this.inflight = null
    }).catch(() => undefined)
    return task
  }

  private async sampleOnce(): Promise<HostMetricsSnapshot> {
    const sampledAt = Date.now()
    const currentCpu = readCpuTicks()
    const usagePercent = cpuUsage(this.previousCpu, currentCpu)
    this.previousCpu = currentCpu

    const [disks, network] = await Promise.all([readDisks(), readNetwork()])
    const disk = aggregateDisk(disks)
    let rxBytesPerSec: number | null = null
    let txBytesPerSec: number | null = null
    if (network !== null && this.previousNetwork !== null && this.previousNetwork.interfaceName === network.interfaceName) {
      const elapsed = (sampledAt - this.previousNetworkAt) / 1000
      if (elapsed > 0) {
        const rxDelta = network.rxBytes - this.previousNetwork.rxBytes
        const txDelta = network.txBytes - this.previousNetwork.txBytes
        rxBytesPerSec = Math.max(0, rxDelta) / elapsed
        txBytesPerSec = Math.max(0, txDelta) / elapsed
      }
    }
    this.previousNetwork = network
    this.previousNetworkAt = sampledAt

    const memoryTotal = totalmem()
    const memoryFree = freemem()
    const memoryAvailable = await availableMemory(memoryTotal, memoryFree)
    const memoryUsed = Math.max(0, memoryTotal - memoryAvailable)
    const memoryRatio = memoryTotal > 0 ? memoryUsed / memoryTotal : 0
    const loads = loadavg()
    const cpuList = cpus()

    return {
      schemaVersion: 1,
      sampledAt,
      host: {
        name: hostname(),
        platform: platform(),
        release: release(),
        arch: arch(),
        uptimeSec: uptime(),
        cpuModel: cpuList[0]?.model ?? 'unknown',
        cpuCount: cpuList.length,
        load1: loads[0] ?? 0,
        load5: loads[1] ?? 0,
        load15: loads[2] ?? 0,
      },
      cpu: {
        usagePercent,
        coreCount: cpuList.length,
      },
      memory: {
        totalBytes: memoryTotal,
        freeBytes: memoryFree,
        availableBytes: memoryAvailable,
        usedBytes: memoryUsed,
        usageRatio: Math.max(0, Math.min(1, memoryRatio)),
      },
      disk,
      disks,
      network: network === null
        ? null
        : {
          connected: network.connected,
          interfaceName: network.interfaceName,
          address: network.address,
          rxBytesPerSec,
          txBytesPerSec,
          rxTotalBytes: network.rxBytes,
          txTotalBytes: network.txBytes,
        },
    }
  }
}
