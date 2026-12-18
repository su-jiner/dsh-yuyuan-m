#!/usr/bin/env node
// 插件命令行入口，处理内置服务提取、诊断和生命周期子命令。

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { preferredLanInterfaceNames, selectLanNetwork } from './managed-setup.js'
import { prepareManagedLanSetup, removeWindowsFirewall } from './lan-setup.js'
import { assertExtensionId } from './extensions.js'
import { restrictPrivateFile } from './private-file.js'
import {
  bundledServerPlatforms,
  bundledServerVersion,
  currentServerPlatform,
  defaultServerRuntimeDirectory,
  extractBundledServer,
  readBundledServerBinary,
} from './server-binary.js'
import { LEGACY_STATE_DIRECTORY } from './state-migration.js'
import { DEFAULT_LISTEN_PORT } from './config.js'

interface SetupOptions {
  readonly address?: string
  readonly port: number
  readonly dshPort: number
  readonly configureFirewall: boolean
}

function parseOptions(args: readonly string[]): SetupOptions {
  let address: string | undefined
  let port = DEFAULT_LISTEN_PORT
  let dshPort = 3080
  let configureFirewall = true
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]
    const value = args[index + 1]
    if (name === '--address' && value !== undefined) {
      address = value
      index += 1
      continue
    }
    if (name === '--port' && value !== undefined) {
      port = Number(value)
      index += 1
      continue
    }
    if (name === '--dsh-port' && value !== undefined) {
      dshPort = Number(value)
      index += 1
      continue
    }
    if (name === '--no-firewall') {
      configureFirewall = false
      continue
    }
    throw new Error(`unknown setup option: ${name ?? ''}`)
  }
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be from 1024 through 65535')
  if (!Number.isSafeInteger(dshPort) || dshPort < 1024 || dshPort > 65535) throw new Error('--dsh-port must be from 1024 through 65535')
  return { ...(address === undefined ? {} : { address }), port, dshPort, configureFirewall }
}

function dshHome(): string {
  return resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
}

async function setup(args: readonly string[]): Promise<void> {
  const options = parseOptions(args)
  const preferredInterfaces = options.address === undefined ? await preferredLanInterfaceNames() : []
  const network = selectLanNetwork(options.address, undefined, undefined, preferredInterfaces)
  const home = dshHome()
  const directory = join(home, 'yuyuan-host')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const customCss = join(directory, 'mobile.css')
  try {
    await readFile(customCss)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(customCss, [
      '/* Safe mobile overrides. dsh-yuyuan-m applies saved changes on the phone automatically. */',
      ':root {',
      '  --dsh-mobile-accent: #2563eb;',
      '  --dsh-mobile-font-scale: 1;',
      '  --dsh-mobile-radius: 14px;',
      '}',
      '',
    ].join('\n'), { mode: 0o600 })
  }

  const customScript = join(directory, 'mobile.js')
  try {
    await readFile(customScript)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(customScript, [
      '/* Mount mobile-only Web features here. Saved changes are applied automatically. */',
      'window.dshMobile.register(({ root }) => {',
      '  root.replaceChildren()',
      '  return () => root.replaceChildren()',
      '})',
      '',
    ].join('\n'), { mode: 0o600 })
  }

  const extensions = join(directory, 'extensions')
  await mkdir(extensions, { recursive: true, mode: 0o700 })
  await createExtensionScaffold(extensions, 'custom', '自定义移动扩展', false)

  if (options.configureFirewall && process.platform === 'win32') {
    console.log('Windows will request administrator approval for two LAN-only firewall rules.')
  }
  const result = await prepareManagedLanSetup({
    setupFile: join(directory, 'setup.json'),
    controlFile: join(directory, 'control.json'),
    network,
    listenPort: options.port,
    dshPort: options.dshPort,
    configureFirewall: options.configureFirewall,
  })

  console.log(`dsh-yuyuan-m follows ${network.name} and is currently configured for ${result.origin}`)
  console.log(`Install this CA certificate on Apple once: ${result.androidCertificate}`)
  console.log(`Ask DSH to customize the mobile Web UI and features in: ${customCss} and ${customScript}`)
  console.log(`Additional extensions live in: ${extensions}`)
  console.log('Start DSH with: dsh --profile web')
  console.log('Then open the Mobile card in the lower-left corner and create a pairing key.')
}

async function createExtensionScaffold(root: string, id: string, name: string, refuseExisting = true): Promise<void> {
  assertExtensionId(id)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = join(root, id)
  try {
    await mkdir(directory, { recursive: false, mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' && !refuseExisting) return
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`extension directory already exists: ${id}`)
    throw error
  }
  const files: Readonly<Record<string, string>> = {
    'extension.json': `${JSON.stringify({ schemaVersion: 1, id, name, version: '0.1.0', description: '在手机端扩展 DSH' }, null, 2)}\n`,
    'host.mjs': `export default async function activate(api) {\n  api.action('hello', {\n    input: api.schema.object({ name: api.schema.string().max(80) }),\n    async run({ signal, deviceId }, input) {\n      void signal; void deviceId\n      return { message: \`Hello, \${input.name}\` }\n    },\n  })\n}\n`,
    'mobile.js': `window.dshMobile?.define?.({\n  apiVersion: 1,\n  id: '${id}',\n  activate(api) {\n    return api.ui.registerSurface({\n      id: '${id}-page', placement: 'page', label: ${JSON.stringify(name)},\n      mount(container) {\n        container.textContent = ${JSON.stringify(`这是 ${name} 的移动页面。`)}\n        return () => container.replaceChildren()\n      },\n    })\n  },\n})\n`,
    'mobile.css': `/* ${name.replaceAll('*/', '* /')} 的移动端样式。保存后通常会在几秒内刷新。 */\n`,
  }
  try {
    for (const [file, contents] of Object.entries(files)) await writeFile(join(directory, file), contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  console.log(`Created extension: ${directory}`)
}

async function extensionCommand(args: readonly string[]): Promise<void> {
  const [subcommand, id, ...rest] = args
  if (subcommand !== 'create' || id === undefined) throw new Error('usage: extension create <id> [--name <name>]')
  let name = id
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === '--name' && rest[index + 1] !== undefined) { name = rest[index + 1]!; index += 1; continue }
    throw new Error(`unknown extension option: ${rest[index] ?? ''}`)
  }
  if (name.length === 0 || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) throw new Error('--name is invalid')
  await createExtensionScaffold(join(dshHome(), 'yuyuan-host', 'extensions'), id, name)
}

interface ServerOptions {
  readonly platform: string
  readonly out?: string
  readonly config?: string
}

function serverPlatform(value: string | undefined): string {
  const platform = value ?? currentServerPlatform()
  if (!bundledServerPlatforms().includes(platform)) {
    throw new Error(`unsupported server platform: ${platform}; packaged: ${bundledServerPlatforms().join(', ')}`)
  }
  return platform
}

function parseServerOptions(args: readonly string[]): ServerOptions {
  let platform: string | undefined
  let out: string | undefined
  let config: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]
    const value = args[index + 1]
    if (name === '--platform' && value !== undefined) { platform = value; index += 1; continue }
    if (name === '--out' && value !== undefined) { out = value; index += 1; continue }
    if (name === '--config' && value !== undefined) { config = value; index += 1; continue }
    throw new Error(`unknown server option: ${name ?? ''}`)
  }
  return {
    platform: serverPlatform(platform),
    ...(out === undefined ? {} : { out }),
    ...(config === undefined ? {} : { config }),
  }
}

async function serverCommand(args: readonly string[]): Promise<void> {
  const [subcommand = 'list', ...rest] = args
  if (subcommand === 'list') {
    const current = currentServerPlatform()
    console.log(`server payload ${bundledServerVersion()} (${bundledServerPlatforms().length} platform(s))`)
    for (const platform of bundledServerPlatforms()) {
      console.log(`  ${platform}${platform === current ? '  ← this Host' : ''}`)
    }
    return
  }
  if (subcommand === 'verify') {
    const options = parseServerOptions(rest)
    const binary = await readBundledServerBinary(options.platform)
    console.log(`verified ${options.platform}: ${binary.byteLength} bytes, SHA-256 OK`)
    return
  }
  if (subcommand === 'extract') {
    const options = parseServerOptions(rest)
    const target = options.out === undefined
      ? resolve(`metasteer-api-${options.platform}`)
      : resolve(options.out)
    const result = await extractBundledServer(options.platform, target)
    console.log(`extracted ${result.platform} ${result.version}: ${result.path}`)
    console.log(`size ${result.size}, sha256 ${result.sha256}`)
    return
  }
  if (subcommand === 'run') {
    const options = parseServerOptions(rest)
    if (options.config === undefined) throw new Error('server run requires --config <metasteer.config.json>')
    const config = resolve(options.config)
    const info = await stat(config).catch(() => undefined)
    if (info === undefined || !info.isFile()) throw new Error(`config file not found: ${config}`)
    const runtime = defaultServerRuntimeDirectory(dshHome())
    const result = await extractBundledServer(options.platform, join(runtime, `metasteer-api-${options.platform}`))
    console.log(`starting embedded Metasteer server ${result.version} (${result.platform})`)
    console.log(`config: ${config}`)
    const child = spawn(result.path, [], {
      cwd: resolve(config, '..'),
      env: { ...process.env, CONFIG_FILE: config },
      stdio: 'inherit',
    })
    let stopping = false
    const stop = (signal: NodeJS.Signals): void => {
      if (stopping) return
      stopping = true
      child.kill(signal)
    }
    const onSigint = (): void => stop('SIGINT')
    const onSigterm = (): void => stop('SIGTERM')
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    const code = await new Promise<number>((resolveCode, reject) => {
      child.once('error', reject)
      child.once('close', (exitCode, signal) => {
        if (signal !== null && exitCode === null) resolveCode(0)
        else resolveCode(exitCode ?? 1)
      })
    })
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    if (code !== 0) process.exitCode = code
    return
  }
  throw new Error(`unknown server command: ${subcommand}`)
}

async function purge(args: readonly string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== '--yes') throw new Error('purge requires --yes')
  const home = dshHome()
  // Remove the pre-0.1 directory as well: leaving it behind would make the next
  // launch migrate revoked devices and certificates straight back in.
  await rm(join(home, LEGACY_STATE_DIRECTORY), { recursive: true, force: true })
  await rm(join(home, 'yuyuan-host'), { recursive: true, force: true })
  await removeWindowsFirewall()
  console.log('Removed dsh-yuyuan-m certificates, devices, preferences, and custom Web files.')
}

function help(): void {
  console.log([
    `dsh-yuyuan-m setup [--address 192.168.x.x] [--port ${DEFAULT_LISTEN_PORT}] [--dsh-port 3080] [--no-firewall]`,
    'dsh-yuyuan-m extension create <id> [--name <name>]',
    'dsh-yuyuan-m server list',
    'dsh-yuyuan-m server verify [--platform linux-amd64]',
    'dsh-yuyuan-m server extract [--platform linux-amd64] [--out ./metasteer-api]',
    'dsh-yuyuan-m server run --platform linux-amd64 --config /path/data/metasteer.config.json',
    'dsh-yuyuan-m purge --yes',
    '',
    'Run through the DSH profile:',
    '  dsh plugin --profile web exec dsh-yuyuan-m setup',
  ].join('\n'))
}

async function main(): Promise<void> {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (command === 'setup') {
    if (args.includes('--help') || args.includes('-h')) {
      help()
      return
    }
    await setup(args)
  } else if (command === 'extension') await extensionCommand(args)
  else if (command === 'server') await serverCommand(args)
  else if (command === 'purge') await purge(args)
  else if (command === 'help' || command === '--help' || command === '-h') help()
  else throw new Error(`unknown command: ${command}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
