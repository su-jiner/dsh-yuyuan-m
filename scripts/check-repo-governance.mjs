#!/usr/bin/env node
/**
 * 仓库治理自检：验证双语文件成对、GitHub/GitX 模板语言优先顺序、协作文档与流水线引用一致。
 * 只依赖 Node 标准库，macOS / Windows / Linux 行为一致；适合在本地与 CI 中重复运行。
 */
import { access, readFile } from 'node:fs/promises'
import { dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const DOC_PAIRS = [
  ['README.md', 'README.zh-CN.md'],
  ['CONTRIBUTING.md', 'CONTRIBUTING.zh-CN.md'],
  ['SECURITY.md', 'SECURITY.zh-CN.md'],
  ['SUPPORT.md', 'SUPPORT.zh-CN.md'],
  ['CODE_OF_CONDUCT.md', 'CODE_OF_CONDUCT.zh-CN.md'],
  ['CHANGELOG.md', 'CHANGELOG.zh-CN.md'],
  ['RELEASE.md', 'RELEASE.zh-CN.md'],
  ['docs/governance/BRANCHING.md', 'docs/governance/BRANCHING.zh-CN.md'],
  ['docs/governance/I18N.md', 'docs/governance/I18N.zh-CN.md'],
]

const REQUIRED_FILES = [
  ...DOC_PAIRS.flat(),
  '.github/CODEOWNERS',
  '.github/pull_request_template.md',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.github/ISSUE_TEMPLATE/device_adaptation.yml',
  '.github/ISSUE_TEMPLATE/documentation.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
  '.github/dependabot.yml',
  '.gitlab/CODEOWNERS',
  '.gitlab/merge_request_templates/Default.md',
  '.gitlab/issue_templates/Default.md',
  '.gitlab/issue_templates/Bug.md',
  '.gitlab/issue_templates/Device.md',
  '.gitlab/issue_templates/Documentation.md',
  '.gitlab/issue_templates/Feature.md',
  '.gitlab-ci.yml',
]

const failures = []
const notes = []

function fail(message) {
  failures.push(message)
}

async function exists(relativePath) {
  try {
    await access(resolve(root, relativePath))
    return true
  } catch {
    return false
  }
}

async function read(relativePath) {
  return readFile(resolve(root, relativePath), 'utf8')
}

async function checkRequiredFiles() {
  for (const file of REQUIRED_FILES) {
    if (!(await exists(file))) {
      fail(`缺少治理文件：${file}`)
    }
  }
}

async function checkDocPairs() {
  for (const [enFile, zhFile] of DOC_PAIRS) {
    const enExists = await exists(enFile)
    const zhExists = await exists(zhFile)
    if (!enExists || !zhExists) continue

    const en = await read(enFile)
    const zh = await read(zhFile)
    if (en.trim().length < 80) fail(`${enFile} 内容过短，无法作为成对文档`)
    if (zh.trim().length < 80) fail(`${zhFile} 内容过短，无法作为成对文档`)

    const zhBase = zhFile.split('/').pop()
    const enBase = enFile.split('/').pop()
    if (!en.includes(zhBase)) fail(`${enFile} 顶部缺少指向 ${zhFile} 的语言切换链接`)
    if (!zh.includes(enBase)) fail(`${zhFile} 顶部缺少指向 ${enFile} 的语言切换链接`)

    for (const [file, content] of [[enFile, en], [zhFile, zh]]) {
      if (!content.endsWith('\n')) fail(`${file} 末尾缺少换行`)
      if (/^(?:<<<<<<< |>>>>>>> )/m.test(content)) fail(`${file} 存在未解决的合并冲突标记`)
    }
  }

  const enReadme = await read('README.md')
  const sections = enReadme.split(/^## /m).slice(1).map((s) => s.split('\n')[0])
  if (sections.length < 5) fail('README.md 章节过少，请确认英文 README 内容完整')
  if (!enReadme.includes('简体中文') || !enReadme.includes('English')) {
    fail('README.md 顶部必须同时提供简体中文与 English 切换')
  }
  if (!/Metasteer Host|dsh-yuyuan-m/i.test(enReadme.slice(0, 2500))) {
    fail('README.md 英文优先检查失败：开头未识别到英文项目名')
  }
  notes.push(`双语成对文档：${DOC_PAIRS.length} 组`)
}

async function checkGitHubTemplates() {
  const issueDir = '.github/ISSUE_TEMPLATE'
  const requiredLabels = {
    'bug_report.yml': ['bug', 'needs-triage'],
    'device_adaptation.yml': ['device', 'needs-triage'],
    'documentation.yml': ['documentation', 'needs-triage'],
    'feature_request.yml': ['enhancement', 'needs-triage'],
  }

  for (const [file, labels] of Object.entries(requiredLabels)) {
    const path = `${issueDir}/${file}`
    if (!(await exists(path))) continue
    const content = await read(path)
    if (!/^name:\s+.+$/m.test(content)) fail(`${path} 缺少英文 name 字段`)
    if (!/^description:\s+.+$/m.test(content)) fail(`${path} 缺少英文 description 字段`)
    for (const label of labels) {
      if (!new RegExp(`(?:-\\s+|\\[\\s*"?)?${label}\\b`).test(content)) {
        fail(`${path} 缺少预期英文标签 ${label}`)
      }
    }
    if (!/^body:\s*$/m.test(content)) fail(`${path} 缺少表单 body`)
  }

  const configPath = `${issueDir}/config.yml`
  if (await exists(configPath)) {
    const config = await read(configPath)
    if (!/^blank_issues_enabled:\s*false\s*$/m.test(config)) {
      fail(`${configPath} 应禁用空白 issue`)
    }
    if (!config.includes('security/advisories/new')) {
      fail(`${configPath} 缺少安全漏洞私下报告入口`)
    }
  }

  const prPath = '.github/pull_request_template.md'
  if (await exists(prPath)) {
    const pr = await read(prPath)
    for (const token of ['Summary', 'Verification', 'Compatibility and security', 'Documentation and i18n']) {
      if (!pr.includes(token)) fail(`${prPath} 缺少英文检查项：${token}`)
    }
    if (!pr.endsWith('\n')) fail(`${prPath} 末尾缺少换行`)
  }

  const codeowners = '.github/CODEOWNERS'
  if (await exists(codeowners)) {
    const content = await read(codeowners)
    if (!/@su-jiner/.test(content)) fail(`${codeowners} 缺少维护者 @su-jiner`)
  }
  notes.push('GitHub 模板：英文优先检查完成')
}

async function checkGitLabTemplates() {
  const expected = {
    '.gitlab/issue_templates/Default.md': ['待分诊'],
    '.gitlab/issue_templates/Bug.md': ['缺陷', '待分诊'],
    '.gitlab/issue_templates/Device.md': ['设备适配', '待分诊'],
    '.gitlab/issue_templates/Documentation.md': ['文档', '待分诊'],
    '.gitlab/issue_templates/Feature.md': ['功能', '待分诊'],
  }
  for (const [file, labels] of Object.entries(expected)) {
    if (!(await exists(file))) continue
    const content = await read(file)
    for (const label of labels) {
      if (!content.includes(label)) fail(`${file} 缺少预期中文标签 ${label}`)
    }
    if (!content.endsWith('\n')) fail(`${file} 末尾缺少换行`)
  }

  const mrPath = '.gitlab/merge_request_templates/Default.md'
  if (await exists(mrPath)) {
    const mr = await read(mrPath)
    for (const token of ['变更内容', '验证结果', '兼容与安全', '文档与国际化']) {
      if (!mr.includes(token)) fail(`${mrPath} 缺少中文检查项：${token}`)
    }
    if (!mr.endsWith('\n')) fail(`${mrPath} 末尾缺少换行`)
  }

  const codeowners = '.gitlab/CODEOWNERS'
  if (await exists(codeowners)) {
    const content = await read(codeowners)
    if (!/@Sujiner|@su-jiner/.test(content)) fail(`${codeowners} 缺少维护者账号`)
  }
  notes.push('GitX 模板：中文优先检查完成')
}

async function checkWorkflowReferences() {
  const pkg = JSON.parse(await read('package.json'))
  const scripts = pkg.scripts ?? {}
  const workflowFiles = [
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    '.gitlab-ci.yml',
  ]

  for (const file of workflowFiles) {
    if (!(await exists(file))) continue
    const content = await read(file)
    if (!content.endsWith('\n')) fail(`${file} 末尾缺少换行`)

    const scriptRefs = content.matchAll(/\bnode\s+(?:\.\/)?(scripts\/[A-Za-z0-9._/-]+\.m?js)\b/g)
    for (const match of scriptRefs) {
      const scriptPath = match[1]
      if (!(await exists(scriptPath))) fail(`${file} 引用了不存在的脚本：${scriptPath}`)
    }

    const npmRunRefs = content.matchAll(/\bnpm run\s+([A-Za-z0-9:_-]+)/g)
    for (const match of npmRunRefs) {
      const name = match[1]
      if (!(name in scripts)) fail(`${file} 引用了 package.json 中不存在的脚本：${name}`)
    }

    for (const required of ['check-repo-governance.mjs']) {
      if (!content.includes(required)) fail(`${file} 缺少治理检查：${required}`)
    }
  }

  const ci = await read('.github/workflows/ci.yml')
  for (const token of ['repo-governance', 'typecheck-test', 'build-package', 'npm run typecheck', 'npm test', 'npm run build', 'check:version']) {
    if (!ci.includes(token)) fail(`.github/workflows/ci.yml 缺少门禁：${token}`)
  }

  const release = await read('.github/workflows/release.yml')
  for (const token of ['tags:', 'v*', 'npm test', 'npm run build', 'build-release.sh', 'SHA256SUMS', 'gh release create']) {
    if (!release.includes(token)) fail(`.github/workflows/release.yml 缺少发布步骤：${token}`)
  }

  const gitlab = await read('.gitlab-ci.yml')
  for (const token of ['stages:', 'check', 'test', 'build', 'release', 'scripts/check-repo-governance.mjs', 'npm run typecheck', 'npm test', 'npm run build', 'npm run check:version', 'build-release.sh']) {
    if (!gitlab.includes(token)) fail(`.gitlab-ci.yml 缺少门禁：${token}`)
  }

  notes.push('流水线脚本引用与门禁检查完成')
}

async function checkMarkdownLinks() {
  const files = [
    'docs/governance/BRANCHING.md',
    'docs/governance/BRANCHING.zh-CN.md',
    'docs/governance/I18N.md',
    'docs/governance/I18N.zh-CN.md',
    'CONTRIBUTING.md',
    'CONTRIBUTING.zh-CN.md',
    'SECURITY.md',
    'SECURITY.zh-CN.md',
    'SUPPORT.md',
    'SUPPORT.zh-CN.md',
    'CODE_OF_CONDUCT.md',
    'CODE_OF_CONDUCT.zh-CN.md',
  ]
  for (const file of files) {
    if (!(await exists(file))) continue
    const content = (await read(file)).replace(/```[\s\S]*?```/g, '')
    const links = content.matchAll(/\]\(([^)\s]+)\)/g)
    for (const match of links) {
      const target = match[1]
      if (/^(?:https?:|mailto:|#)/.test(target)) continue
      const clean = target.split('#')[0]
      if (!clean) continue
      const resolved = resolve(root, dirname(file), clean)
      const rel = relative(root, resolved)
      if (rel.startsWith('..')) continue
      if (!(await exists(rel))) {
        fail(`${file} 链接目标不存在：${target}`)
      }
    }
  }
  notes.push('治理与协作文档相对链接检查完成')
}

async function main() {
  await checkRequiredFiles()
  if (failures.length === 0) {
    await checkDocPairs()
    await checkGitHubTemplates()
    await checkGitLabTemplates()
    await checkWorkflowReferences()
    await checkMarkdownLinks()
  }

  if (failures.length > 0) {
    console.error('仓库治理检查失败：')
    for (const message of failures) console.error(`  - ${message}`)
    process.exitCode = 1
    return
  }

  for (const note of notes) console.log(`✓ ${note}`)
  console.log('✓ 仓库治理与双语国际化检查全部通过')
}

main().catch((error) => {
  console.error(`仓库治理检查异常：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
