import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { compile as compileTailwind } from '@tailwindcss/node'
import { Scanner } from '@tailwindcss/oxide'
import { transform } from 'lightningcss'
import { defineConfig, type UserConfig } from 'tsdown'

const PLUGIN_ID = 'dsh-mobile-apple'

// --- CSS channels (adapted from dsh-context tsdown.config.ts) ---

const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const GLOBAL_CSS_VIRTUAL_PREFIX = '\0dsh-global-css:'
const INLINE_CSS_VIRTUAL_PREFIX = '\0dsh-inline-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'
const INLINE_CSS_QUERY = '?inline'
const TAILWIND_ENTRY = 'tailwind.css'

function styleInjectionModule(id: string, fileId: string, css: string, classMap?: Readonly<Record<string, string>>): string {
  const source = [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(`${id}/${basename(fileId)}`)};`,
    'if (typeof document !== \'undefined\' && document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\') === null) {',
    '  const tag = document.createElement(\'style\');',
    `  tag.dataset.plugin = ${JSON.stringify(id)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
  ]
  source.push(classMap === undefined ? 'export {};' : `export default ${JSON.stringify(classMap)};`)
  return source.join('\n')
}

function sourceAssetPath(source: string, importer: string): string {
  return resolvePath(dirname(importer), source)
}

interface WatchCapable { addWatchFile(file: string): void }

async function compileTailwindSheet(loader: WatchCapable, fileId: string, source: string): Promise<string> {
  const compiler = await compileTailwind(source, {
    base: dirname(fileId),
    onDependency: (file) => { loader.addWatchFile(file) },
  })
  const scanner = new Scanner({ sources: compiler.sources })
  const candidates = scanner.scan()
  for (const file of scanner.files) loader.addWatchFile(file)
  return compiler.build(candidates)
}

function cssChannels(id: string) {
  return [{
    name: 'dsh-css-global-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.css') || source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
      return GLOBAL_CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(this: WatchCapable, virtualId: string) {
      if (!virtualId.startsWith(GLOBAL_CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(GLOBAL_CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const raw = await readFile(fileId)
      const code = basename(fileId) === TAILWIND_ENTRY
        ? Buffer.from(await compileTailwindSheet(this, fileId, raw.toString()))
        : raw
      const { code: css } = transform({ filename: fileId, code, minify: true })
      return styleInjectionModule(id, fileId, css.toString())
    },
  }, {
    name: 'dsh-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(this: WatchCapable, virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId, code: source, cssModules: { pattern: '[hash]_[local]' }, minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exp] of Object.entries(cssExports ?? {})) classMap[local] = exp.name
      return styleInjectionModule(id, fileId, code.toString(), classMap)
    },
  }, {
    name: 'dsh-svg-raw',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.svg?raw')) return null
      const target = source.slice(0, -'?raw'.length)
      return importer === undefined ? target : resolvePath(dirname(importer), target) + '?raw'
    },
    load(id: string) {
      if (!id.endsWith('.svg?raw')) return null
      const markup = readFileSync(id.slice(0, -'?raw'.length), 'utf8').trim().replace(/>\s+</g, '><')
      return `export default ${JSON.stringify(markup)}`
    },
  }]
}

// --- Build config ---

/** Standalone IIFE: no module loader or DSH services may be required at this point. */
export const mobileCompatibilityBuild = {
  entry: { 'mobile-compat': 'src/mobile-compat.ts' },
  outDir: 'lib',
  format: ['iife'],
  platform: 'browser',
  target: 'chrome92',
  dts: false,
  sourcemap: true,
  clean: false,
  minify: true,
  deps: { alwaysBundle: ['core-js'], onlyBundle: ['core-js'] },
  outputOptions: { banner: '"use strict";', entryFileNames: 'mobile-compat.js' },
} satisfies UserConfig

const CLIENT_PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-api-remotes',
]

export default defineConfig([{
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: true,
  sourcemap: true,
  clean: true,
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-host-webserver',
    ],
  },
}, {
  entry: ['src/cli.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: false,
  sourcemap: true,
  clean: false,
  outputOptions: { entryFileNames: 'cli.js' },
}, {
  entry: ['src/extension-worker-runtime.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: { alwaysBundle: ['@deepseek-ai/schemastery'] },
  outputOptions: { entryFileNames: 'extension-worker-runtime.mjs' },
}, {
  entry: { client: 'src/client.ts' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2024',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: CLIENT_PLATFORM_MODULES,
    alwaysBundle: (specifier: string) => !CLIENT_PLATFORM_MODULES.includes(specifier) && !isBuiltin(specifier),
    onlyBundle: ['@opencode-ai/models', '@deepseek-ai/dsh-util-workspace-path', 'simple-icons', /^@noble\/hashes(?:\/|$)/u],
  },
  define: {
    'process.env': '{}',
    'process.env.NODE_ENV': JSON.stringify('production'),
    'import.meta.env.MODE': JSON.stringify('production'),
    'import.meta.env': JSON.stringify({ MODE: 'production' }),
    __METASTEER_CTX_VERSION__: JSON.stringify('0.90.0'),
    __METASTEER_CTX_REPO__: JSON.stringify('https://github.com/bowenliang123/metasteer-context'),
  },
  plugins: cssChannels(PLUGIN_ID),
  outputOptions: {
    entryFileNames: 'client.js',
    inlineDynamicImports: true,
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
}, {
  entry: { 'mobile-layout': 'src/mobile-layout.ts' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: { neverBundle: ['react'] },
  outputOptions: {
    entryFileNames: 'mobile-layout.js',
    banner: 'window.__ModuleLoader__.load({ id: "@deepseek-ai/dsh-client-ui-layout", factory: (require) => {',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
}, mobileCompatibilityBuild, {
  entry: {
    'metasteer-teams/index': 'src/integrations/metasteer-teams/index.ts',
    'metasteer-context/host/index': 'src/integrations/metasteer-context/host/index.ts',
  },
  outDir: 'lib/integrations',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-host-webserver',
      /^@deepseek-ai\//,
    ],
  },
}])
