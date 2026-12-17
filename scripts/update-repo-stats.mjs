#!/usr/bin/env node
/**
 * Repository showcase statistics.
 *
 * Reads public repository, release, traffic, and stargazer data from the GitHub
 * REST API, then regenerates compact SVG charts and Shields endpoint payloads
 * under assets/stats/. Traffic endpoints require an authenticated maintainer
 * token; when the token cannot read traffic (for example on a restricted fork),
 * the previous traffic snapshot is preserved instead of being zeroed.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, 'assets/stats')
const OWNER = 'su-jiner'
const REPO = 'dsh-yuyuan-m'
const API = 'https://api.github.com'

function token() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

const authToken = token()

async function request(path, { optional = false, headers = {} } = {}) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dsh-yuyuan-m-stats',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...headers,
    },
  })
  if (!response.ok) {
    if (optional) return null
    throw new Error(`GitHub API ${path} failed with HTTP ${response.status}`)
  }
  return response.json()
}

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, character => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  })[character])
}

function formatNumber(value) {
  const number = Number(value) || 0
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 10_000 ? 0 : 1)}k`
  return String(number)
}

function buildSparkline(values, { width = 500, height = 132, color = '#60A5FA' } = {}) {
  const points = values.length > 0 ? values : [0]
  const max = Math.max(...points, 1)
  const left = 12
  const top = 12
  const plotWidth = width - left * 2
  const plotHeight = height - top * 2
  const step = points.length > 1 ? plotWidth / (points.length - 1) : 0
  const coords = points.map((value, index) => ({
    x: left + (points.length > 1 ? index * step : plotWidth / 2),
    y: top + plotHeight - (Math.max(0, value) / max) * plotHeight,
  }))
  const line = coords.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ')
  const area = coords.length > 1
    ? `${line} L ${coords.at(-1).x.toFixed(1)} ${(top + plotHeight).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(top + plotHeight).toFixed(1)} Z`
    : ''
  const dots = coords.map(point => `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="3" fill="${color}"/>`).join('')
  const baseline = `<line x1="${left}" y1="${top + plotHeight}" x2="${left + plotWidth}" y2="${top + plotHeight}" stroke="#1E293B" stroke-width="1"/>`
  return { area, baseline, dots, line, coords, max }
}

function renderOverview(stats) {
  const width = 1200
  const height = 430
  const cards = [
    { label: 'STARS', value: formatNumber(stats.stars), hint: 'GitHub stargazers', accent: '#F59E0B' },
    { label: 'VIEWS', value: formatNumber(stats.traffic.views.count), hint: 'Last 14 days', accent: '#60A5FA' },
    { label: 'DOWNLOADS', value: formatNumber(stats.downloads.total), hint: 'Release assets', accent: '#22C55E' },
    { label: 'FORKS', value: formatNumber(stats.forks), hint: 'Community forks', accent: '#C084FC' },
  ]
  const views = stats.traffic.views.daily.map(item => item.count)
  const chart = buildSparkline(views, { width: 790, height: 96, color: '#60A5FA' })
  const spark = `
    ${chart.area ? `<path d="${chart.area}" fill="url(#area)"/>` : ''}
    ${chart.baseline}
    <path d="${chart.line}" fill="none" stroke="#60A5FA" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    ${chart.dots}`
  const cardMarkup = cards.map((card, index) => {
    const x = 48 + index * 278
    return `
      <g transform="translate(${x}, 126)">
        <rect width="254" height="108" rx="18" fill="#0F1A2F" stroke="#1E3A5F" stroke-width="1.5"/>
        <text x="20" y="30" fill="#94A3B8" font-size="11" font-weight="700" letter-spacing="1.6" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">${card.label}</text>
        <text x="20" y="72" fill="#F8FAFC" font-size="34" font-weight="750" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">${escapeXml(card.value)}</text>
        <circle cx="226" cy="32" r="5" fill="${card.accent}"/>
        <text x="20" y="94" fill="#64748B" font-size="11" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">${escapeXml(card.hint)}</text>
      </g>`
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Metasteer Host repository statistics">
  <defs>
    <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#3B82F6" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#3B82F6" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0B1220"/>
      <stop offset="1" stop-color="#111C34"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="24" fill="url(#bg)"/>
  <circle cx="1080" cy="36" r="180" fill="#2563EB" opacity="0.08"/>
  <circle cx="70" cy="410" r="160" fill="#22C55E" opacity="0.05"/>
  <text x="48" y="64" fill="#F8FAFC" font-size="26" font-weight="750" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">Metasteer Host · dsh-yuyuan-m</text>
  <text x="48" y="92" fill="#94A3B8" font-size="13" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">Repository overview · updated ${escapeXml(stats.updatedAt.slice(0, 10))} · release v${escapeXml(stats.version)}</text>
  ${cardMarkup}
  <g transform="translate(48, 264)">
    <rect width="1104" height="128" rx="18" fill="#0F1A2F" stroke="#1E3A5F" stroke-width="1.5" opacity="0.95"/>
    <text x="26" y="34" fill="#F8FAFC" font-size="14" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">Daily views · last 14 days</text>
    <text x="26" y="58" fill="#94A3B8" font-size="12" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">${escapeXml(stats.traffic.views.uniques)} unique visitors · peak ${escapeXml(chart.max)}/day</text>
    <g transform="translate(276, 14)">${spark}</g>
  </g>
  <text x="48" y="414" fill="#64748B" font-size="11" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">Live data: GitHub Releases, traffic API, and repository metadata</text>
</svg>
`
}

function renderStarHistory(stars) {
  const width = 1104
  const height = 220
  const sorted = [...stars].sort((a, b) => String(a.starred_at).localeCompare(String(b.starred_at)))
  const counts = sorted.length > 0 ? sorted.map((_, index) => index + 1) : [0]
  const chart = buildSparkline(counts, { width: 1024, height: 136, color: '#F59E0B' })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Metasteer Host star history">
  <defs>
    <linearGradient id="starBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0B1220"/>
      <stop offset="1" stop-color="#111C34"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="20" fill="url(#starBg)"/>
  <text x="40" y="42" fill="#F8FAFC" font-size="20" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">Star history</text>
  <text x="40" y="66" fill="#94A3B8" font-size="12" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif">${sorted.length > 0 ? `${sorted.length} GitHub stars · cumulative` : 'No stars yet — the first one starts the curve.'}</text>
  <g transform="translate(40, 60)">
    ${chart.baseline}
    <path d="${chart.line}" fill="none" stroke="#F59E0B" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    ${chart.dots}
  </g>
</svg>
`
}

async function main() {
  await mkdir(outDir, { recursive: true })
  let previous = null
  try {
    previous = JSON.parse(await readFile(resolve(outDir, 'repo-stats.json'), 'utf8'))
  } catch {
    previous = null
  }

  const repo = await request(`/repos/${OWNER}/${REPO}`)
  const releases = await request(`/repos/${OWNER}/${REPO}/releases`)
  const trafficViews = await request(`/repos/${OWNER}/${REPO}/traffic/views?per_page=14`, { optional: true })
  const trafficClones = await request(`/repos/${OWNER}/${REPO}/traffic/clones?per_page=14`, { optional: true })
  const stargazers = await request(`/repos/${OWNER}/${REPO}/stargazers?per_page=100`, {
    optional: true,
    headers: { Accept: 'application/vnd.github.star+json' },
  })

  const downloads = releases.flatMap(release => release.assets ?? [])
  const totalDownloads = downloads.reduce((sum, asset) => sum + Number(asset.download_count ?? 0), 0)
  const latestRelease = releases.find(release => !release.draft) ?? releases[0]
  const traffic = {
    views: trafficViews
      ? {
          count: Number(trafficViews.count ?? 0),
          uniques: Number(trafficViews.uniques ?? 0),
          daily: (trafficViews.views ?? []).map(item => ({ timestamp: item.timestamp, count: Number(item.count ?? 0), uniques: Number(item.uniques ?? 0) })),
        }
      : previous?.traffic?.views ?? { count: 0, uniques: 0, daily: [] },
    clones: trafficClones
      ? {
          count: Number(trafficClones.count ?? 0),
          uniques: Number(trafficClones.uniques ?? 0),
          daily: (trafficClones.clones ?? []).map(item => ({ timestamp: item.timestamp, count: Number(item.count ?? 0), uniques: Number(item.uniques ?? 0) })),
        }
      : previous?.traffic?.clones ?? { count: 0, uniques: 0, daily: [] },
  }

  const stats = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    repo: `${OWNER}/${REPO}`,
    version: String(latestRelease?.tag_name ?? '').replace(/^v/, '') || '0.0.1',
    stars: Number(repo.stargazers_count ?? 0),
    forks: Number(repo.forks_count ?? 0),
    watchers: Number(repo.subscribers_count ?? 0),
    openIssues: Number(repo.open_issues_count ?? 0),
    downloads: {
      total: totalDownloads,
      byRelease: releases.map(release => ({
        tag: release.tag_name,
        total: (release.assets ?? []).reduce((sum, asset) => sum + Number(asset.download_count ?? 0), 0),
        assets: (release.assets ?? []).map(asset => ({ name: asset.name, downloads: Number(asset.download_count ?? 0) })),
      })),
    },
    traffic,
  }

  await writeFile(resolve(outDir, 'repo-stats.json'), `${JSON.stringify(stats, null, 2)}\n`)
  await writeFile(resolve(outDir, 'overview.svg'), renderOverview(stats))
  await writeFile(resolve(outDir, 'star-history.svg'), renderStarHistory(Array.isArray(stargazers) ? stargazers : []))

  const badges = [
    ['badge-stars.json', 'stars', formatNumber(stats.stars), 'F59E0B'],
    ['badge-views.json', 'views', formatNumber(stats.traffic.views.count), '2563EB'],
    ['badge-downloads.json', 'downloads', formatNumber(stats.downloads.total), '22C55E'],
    ['badge-forks.json', 'forks', formatNumber(stats.forks), '8B5CF6'],
  ]
  for (const [file, label, message, color] of badges) {
    await writeFile(resolve(outDir, file), `${JSON.stringify({ schemaVersion: 1, label, message, color })}\n`)
  }

  console.log(`repo stats updated: stars=${stats.stars} views=${stats.traffic.views.count} downloads=${stats.downloads.total} forks=${stats.forks}`)
}

main().catch(error => {
  console.error(`update-repo-stats failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})