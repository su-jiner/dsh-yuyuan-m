// 插件名、版本与仓库地址常量。

declare const __METASTEER_CTX_VERSION__: string | undefined
declare const __METASTEER_CTX_REPO__: string | undefined

export const PLUGIN_NAME = 'metasteer-context'
export const PLUGIN_VERSION: string =
  typeof __METASTEER_CTX_VERSION__ === 'string' ? __METASTEER_CTX_VERSION__ : '0.0.0-dev'
export const PLUGIN_REPO: string =
  typeof __METASTEER_CTX_REPO__ === 'string' ? __METASTEER_CTX_REPO__ : 'https://github.com/bowenliang123/metasteer-context'
export const PLUGIN_REPO_SHORT = PLUGIN_REPO.replace(/^https?:\/\/github\.com\//, '')
