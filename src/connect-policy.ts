// ==============================================================================
// Metasteer Host 插件 · 连接策略（局域网优先 / 自动重连）
// ------------------------------------------------------------------------------
// 策略保存在插件私有目录，随控制面板一起持久化：
//   - preferLan：同一网络下优先使用局域网入口，地址展示与配对提示都按此排序；
//   - autoReconnect：远程通道异常退出后自动重试，而不是停在“需处理”等用户点按。
// 这两个开关必须真的驱动行为，否则界面上的勾选只是装饰。
// ==============================================================================
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface ConnectPolicy {
  readonly version: 1
  readonly preferLan: boolean
  readonly autoReconnect: boolean
  readonly updatedAt: number
}

export const defaultConnectPolicy: ConnectPolicy = Object.freeze({
  version: 1,
  preferLan: true,
  autoReconnect: true,
  updatedAt: 0,
})

export function connectPolicyFile(stateDirectory: string): string {
  return join(stateDirectory, 'connect-policy.json')
}

export async function readConnectPolicy(stateDirectory: string): Promise<ConnectPolicy> {
  try {
    const raw = JSON.parse(await readFile(connectPolicyFile(stateDirectory), 'utf8')) as Partial<ConnectPolicy>
    return {
      version: 1,
      preferLan: typeof raw.preferLan === 'boolean' ? raw.preferLan : defaultConnectPolicy.preferLan,
      autoReconnect: typeof raw.autoReconnect === 'boolean' ? raw.autoReconnect : defaultConnectPolicy.autoReconnect,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    }
  } catch {
    return defaultConnectPolicy
  }
}

export async function writeConnectPolicy(
  stateDirectory: string,
  patch: { readonly preferLan?: boolean; readonly autoReconnect?: boolean },
): Promise<ConnectPolicy> {
  const current = await readConnectPolicy(stateDirectory)
  const next: ConnectPolicy = {
    version: 1,
    preferLan: patch.preferLan ?? current.preferLan,
    autoReconnect: patch.autoReconnect ?? current.autoReconnect,
    updatedAt: Date.now(),
  }
  const file = connectPolicyFile(stateDirectory)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(next), { mode: 0o600 })
  return next
}