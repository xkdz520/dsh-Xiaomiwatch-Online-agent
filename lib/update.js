/**
 * One-click self-update for dsh-xiaomiwatch-online-agent.
 *
 * Checks the latest GitHub Release, downloads the .tgz asset, verifies its
 * SHA-256 digest when GitHub provides one, then installs through the
 * official `dsh plugin --profile web add <tgz>` channel. Nothing here runs
 * automatically: both entry points are invoked only from the settings page
 * after the user clicks.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const REPO = 'xkdz520/dsh-Xiaomiwatch-Online-agent'
const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO}/releases/latest`
const MAX_TGZ_BYTES = 50 * 1024 * 1024
const CHECK_TIMEOUT_MS = 15_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const INSTALL_TIMEOUT_MS = 180_000

function updateError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** Compare two semver-ish strings ("v0.2.5" / "0.2.5"). Returns -1, 0 or 1. */
export function compareVersions(a, b) {
  const parse = value => String(value ?? '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map(part => {
      const n = Number.parseInt(part, 10)
      return Number.isFinite(n) ? n : 0
    })
  const left = parse(a)
  const right = parse(b)
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ask GitHub for the latest release and compare it with the running version.
 * Returns { current, latest, hasUpdate, assetName, downloadUrl, sha256, htmlUrl }.
 */
export async function checkForUpdate(currentVersion) {
  let response
  try {
    response = await fetchWithTimeout(LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `dsh-xiaomiwatch-online-agent/${currentVersion}`,
      },
    }, CHECK_TIMEOUT_MS)
  } catch (error) {
    throw updateError('update_check_failed', `检查更新失败：无法连接 GitHub（${error?.message ?? error}）`)
  }
  if (!response.ok) {
    throw updateError('update_check_failed', `检查更新失败：GitHub 返回 HTTP ${response.status}`)
  }
  const release = await response.json().catch(() => null)
  const latest = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^v/i, '') : ''
  if (!latest) {
    throw updateError('update_check_failed', '检查更新失败：GitHub Release 数据不完整')
  }
  const assets = Array.isArray(release.assets) ? release.assets : []
  const asset = assets.find(item => typeof item?.name === 'string' && item.name.endsWith('.tgz')) ?? null
  const digest = typeof asset?.digest === 'string' && asset.digest.startsWith('sha256:')
    ? asset.digest.slice('sha256:'.length).toLowerCase()
    : null
  return {
    current: currentVersion,
    latest,
    hasUpdate: compareVersions(latest, currentVersion) > 0,
    assetName: asset?.name ?? null,
    downloadUrl: typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : null,
    sha256: digest,
    htmlUrl: typeof release.html_url === 'string' ? release.html_url : `https://github.com/${REPO}/releases`,
  }
}

function runInstallCommand(tgzPath) {
  return new Promise((resolve, reject) => {
    const args = ['plugin', '--profile', 'web', 'add', tgzPath]
    // On Windows the dsh CLI is usually a .cmd shim, which needs a shell.
    const child = process.platform === 'win32'
      ? spawn('dsh.cmd', args, { shell: true, windowsHide: true })
      : spawn('dsh', args, { windowsHide: true })
    let output = ''
    const collect = chunk => {
      output += chunk.toString()
      if (output.length > 64 * 1024) output = output.slice(-64 * 1024)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const timer = setTimeout(() => {
      child.kill()
      reject(updateError('install_timeout', `安装超时（${INSTALL_TIMEOUT_MS / 1000} 秒）。输出尾部：\n${output.slice(-2000)}`))
    }, INSTALL_TIMEOUT_MS)
    child.on('error', error => {
      clearTimeout(timer)
      reject(updateError('install_failed', `无法运行 dsh 命令：${error?.message ?? error}。请确认 DSH 已安装且 dsh 在 PATH 里，或手动执行：dsh plugin --profile web add github:${REPO}`))
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(output.slice(-2000))
      else reject(updateError('install_failed', `dsh plugin add 失败（退出码 ${code}）。输出尾部：\n${output.slice(-2000)}`))
    })
  })
}

/**
 * Download the latest release tgz, verify it, and install it through the
 * official plugin channel. The running plugin keeps the old code until DSH
 * restarts. Returns { updated, from, to, output }.
 */
export async function applyUpdate(currentVersion) {
  const info = await checkForUpdate(currentVersion)
  if (!info.hasUpdate) {
    return { updated: false, from: currentVersion, to: info.latest, output: '' }
  }
  if (!info.downloadUrl || !info.assetName) {
    throw updateError('no_asset', `新版 v${info.latest} 没有附带 .tgz 安装包，请到 ${info.htmlUrl} 手动下载安装。`)
  }
  let response
  try {
    response = await fetchWithTimeout(info.downloadUrl, {
      headers: { 'User-Agent': `dsh-xiaomiwatch-online-agent/${currentVersion}` },
      redirect: 'follow',
    }, DOWNLOAD_TIMEOUT_MS)
  } catch (error) {
    throw updateError('download_failed', `下载更新包失败：${error?.message ?? error}`)
  }
  if (!response.ok) {
    throw updateError('download_failed', `下载更新包失败：HTTP ${response.status}`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length === 0 || buffer.length > MAX_TGZ_BYTES) {
    throw updateError('download_failed', `更新包大小异常（${buffer.length} 字节），已中止。`)
  }
  if (info.sha256) {
    const actual = createHash('sha256').update(buffer).digest('hex')
    if (actual !== info.sha256) {
      throw updateError('checksum_mismatch', '更新包 SHA-256 校验不通过，已中止安装。请稍后重试或手动下载。')
    }
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-watch-update-'))
  const tgzPath = path.join(dir, info.assetName)
  try {
    await writeFile(tgzPath, buffer)
    const output = await runInstallCommand(tgzPath)
    return { updated: true, from: currentVersion, to: info.latest, output }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
