// ==============================================================================
// Metasteer Host · 统一入口表（局域网与远程访问合并）
// ------------------------------------------------------------------------------
// 一台电脑只有一份配对、一份设备记录、一份会话。局域网、FRP、Cloudflared、
// CPolar、Tailscale、自建源站只是同一台 Host 的不同入口：
//   - 入口表把每条通道的对外地址汇总成一份清单，供信任策略、发现接口和手机端
//     自动切换共同使用；
//   - 只有真正 ready 的通道才会进入清单，避免手机连到一个还没起来的地址；
//   - 相同地址会自动去重（例如部署模式里 FRP 域名和 Caddy 域名一致）。
// ==============================================================================
import { parsePublicEntry } from './network.js'

/** Every transport that can expose this Host to a phone. */
export type HostEntryKind = 'lan' | 'frp' | 'cloudflared' | 'cpolar' | 'tailscale' | 'origin' | 'p2p'

/** Provider status as far as the entry table is concerned. */
export interface HostEntryProvider {
  readonly enabled: boolean
  readonly state: string
  readonly origin?: string
}

/** One reachable entry for this Host. */
export interface HostEntry {
  /** Canonical origin, e.g. `https://192.168.1.20:6666` or `https://phone.example.com`. */
  readonly origin: string
  readonly kind: HostEntryKind
  /** Providers report ready before they are listed; the LAN entry is always live. */
  readonly verified: boolean
}

/** Ordering used both for display and for the phone's own preference heuristics. */
const ENTRY_ORDER: readonly HostEntryKind[] = Object.freeze(['lan', 'frp', 'cloudflared', 'cpolar', 'origin', 'tailscale', 'p2p'])

function kindRank(kind: HostEntryKind): number {
  const rank = ENTRY_ORDER.indexOf(kind)
  return rank < 0 ? ENTRY_ORDER.length : rank
}

/**
 * Build the Host's entry list from the LAN origin and the live provider states.
 *
 * 只收 `ready` 的通道：`starting` / `connecting` 的地址此刻连不上，提前放进清单
 * 只会让手机在错误地址上超时重试，看起来就像远程入口坏了。
 * @param input - LAN origins and per-provider status objects.
 * @returns Deduplicated entries, LAN first, then a stable provider order.
 */
export function collectHostEntries(input: {
  readonly lan?: readonly string[]
  readonly providers?: Readonly<Record<string, HostEntryProvider | undefined>>
}): readonly HostEntry[] {
  const entries: HostEntry[] = []
  const seen = new Set<string>()
  const push = (value: string, kind: HostEntryKind, verified: boolean): void => {
    const entry = parsePublicEntry(value)
    if (entry === undefined || seen.has(entry.origin)) return
    seen.add(entry.origin)
    entries.push(Object.freeze({ origin: entry.origin, kind, verified }))
  }
  for (const origin of input.lan ?? []) push(origin, 'lan', true)
  const providers = input.providers ?? {}
  for (const kind of ENTRY_ORDER) {
    if (kind === 'lan' || kind === 'p2p') continue
    const provider = providers[kind]
    if (provider === undefined || provider.enabled !== true || provider.state !== 'ready') continue
    if (provider.origin === undefined) continue
    push(provider.origin, kind, true)
  }
  return Object.freeze(entries)
}

/** Origins only, in the order {@link collectHostEntries} produced them. */
export function hostEntryOrigins(entries: readonly HostEntry[]): readonly string[] {
  return Object.freeze(entries.map(entry => entry.origin))
}

/** Sort helper kept next to the table so callers never invent their own ranking. */
export function compareHostEntries(left: HostEntry, right: HostEntry): number {
  return kindRank(left.kind) - kindRank(right.kind) || left.origin.localeCompare(right.origin)
}