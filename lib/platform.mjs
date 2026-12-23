/**
 * 跨平台路径、可执行性校验与 POSIX 进程组终止辅助（宿主与 shim 运行时共用）。
 *
 * 刻意零外部依赖，仅用 Node.js 内置模块，便于随 RUNTIME_FILES 一起展开到
 * $DSH_HOME/multi-subagent-runtime/。
 */

import { spawnSync as defaultSpawnSync } from 'node:child_process'
import {
  accessSync,
  constants as fsConstants,
  readdirSync as defaultReaddirSync,
  realpathSync as defaultRealpathSync,
  statSync as defaultStatSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 去掉 PATH / 环境变量里可能随附的成对引号。 */
export function unquotePath(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' || first === "'") && first === last) return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** 按目标平台返回对应的 path 操作集，确保在任意宿主 OS 上可测试 win32/darwin/linux 路径。 */
export function pathOpsFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * 非 Windows 常见 CLI 安装目录（按优先级排在 PATH 之后）。
 * GUI 宿主启动时 PATH 往往精简，靠这些回退目录覆盖 Homebrew、用户 bin、npm/pnpm/volta/asdf/mise。
 */
export function posixFallbackDirs(
  platform = process.platform,
  home = homedir(),
  { readdirSync = defaultReaddirSync } = {},
) {
  if (platform === 'win32') return []
  const p = pathOpsFor(platform)
  const safeHome = typeof home === 'string' && home.trim() !== '' ? home.trim() : ''
  const homeDir = (parts) => (safeHome === '' ? '' : p.join(safeHome, ...parts))
  const raw =
    platform === 'darwin'
      ? [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          homeDir(['.local', 'bin']),
          homeDir(['.npm-global', 'bin']),
          homeDir(['Library', 'pnpm']),
          homeDir(['.bun', 'bin']),
          homeDir(['.volta', 'bin']),
          homeDir(['.asdf', 'shims']),
          homeDir(['.mise', 'shims']),
        ]
      : [
          homeDir(['.local', 'bin']),
          homeDir(['.npm-global', 'bin']),
          homeDir(['.local', 'share', 'pnpm']),
          homeDir(['.bun', 'bin']),
          homeDir(['.volta', 'bin']),
          '/usr/local/bin',
        ]
  // nvm / fnm 的 node 版本目录同样可能装着 npm 全局 CLI；从 Finder 启动的 GUI 进程看不到
  // shell 初始化里设置的 PATH，只能按已知布局扫描。按版本号从新到旧，避免命中过旧版本。
  const versioned = []
  const scan = (root, suffix) => {
    if (safeHome === '') return
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return
    }
    const versions = entries
      .filter((entry) => entry.isDirectory() || (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort((a, b) => compareVersionLike(b, a))
    for (const name of versions) versioned.push(p.join(root, name, ...suffix))
  }
  scan(homeDir(['.nvm', 'versions', 'node']), ['bin'])
  scan(homeDir(['.fnm', 'node-versions']), ['installation', 'bin'])
  scan(homeDir(['.local', 'share', 'fnm', 'node-versions']), ['installation', 'bin'])
  if (platform === 'darwin') {
    scan(homeDir(['Library', 'Application Support', 'fnm', 'node-versions']), ['installation', 'bin'])
  }
  return [...raw.filter((dir) => dir !== ''), ...versioned]
}

/** 仅用于给形如 v22.3.0 的目录名排序；无法解析的按字符串比较。 */
function compareVersionLike(a, b) {
  const parse = (name) => {
    const text = String(name).replace(/^v/i, '')
    const [core, ...rest] = text.split('-')
    // 同版本号的预发布目录（v22.0.0-rc.1）数值上小于正式版；调用侧降序排列，正式版优先。
    const isRelease = rest.length === 0 ? 1 : 0
    const parts = core.split('.').map((part) => Number.parseInt(part, 10))
    return [...parts.map((n) => (Number.isFinite(n) ? n : 0)), isRelease]
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = Number.isFinite(left[i]) ? left[i] : -1
    const y = Number.isFinite(right[i]) ? right[i] : -1
    if (x !== y) return x - y
  }
  return String(a).localeCompare(String(b))
}

/**
 * 收集可执行文件搜索目录：先 PATH（兼容 PATH/Path 大小写），非 Windows 再追加常见回退目录并去重。
 */
export function collectSearchDirs({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  separator,
  extraFallbackDirs = [],
  readdirSync,
} = {}) {
  const p = pathOpsFor(platform)
  const sep = typeof separator === 'string' && separator !== '' ? separator : p.delimiter
  const rawPath = String(env?.PATH ?? env?.Path ?? '')
  const fromPath = rawPath.split(sep).map((dir) => unquotePath(dir)).filter((dir) => dir !== '')
  const fallbacks =
    platform === 'win32'
      ? []
      : [...posixFallbackDirs(platform, home, readdirSync === undefined ? {} : { readdirSync }), ...extraFallbackDirs]
  const out = []
  const seen = new Set()
  for (const dir of [...fromPath, ...fallbacks]) {
    const cleaned = unquotePath(dir)
    if (cleaned === '') continue
    const key = platform === 'win32' ? cleaned.toLowerCase() : cleaned
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out
}

/** 判断路径是否为存在的普通文件（跟随 symlink；排除同名目录）。 */
export function isRegularFile(candidate, { statSync = defaultStatSync } = {}) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * 判断路径是否为可执行的普通文件。
 * POSIX 要求同时具备普通文件类型与执行位（X_OK），避免误命中同名目录或不可执行文本文件；
 * Windows 保持普通文件检查（.exe/.cmd 等无 POSIX X_OK 语义）。
 */
export function isExecutableFile(
  candidate,
  { platform = process.platform, statSync = defaultStatSync, access = accessSync } = {},
) {
  if (!isRegularFile(candidate, { statSync })) return false
  if (platform === 'win32') return true
  try {
    access(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 安全解析 symlink 到真实路径；目标不支持或失败时回退原路径。 */
export function safeRealpath(candidate, { realpathSync = defaultRealpathSync } = {}) {
  try {
    const resolved = realpathSync(candidate)
    return typeof resolved === 'string' && resolved !== '' ? resolved : candidate
  } catch {
    return candidate
  }
}

/**
 * 子进程 spawn 的跨平台进程组选项。
 * POSIX 开启 detached 让子 CLI 成为独立进程组组长（pgid === pid），终止时可整组回收不留孤儿。
 */
export function spawnGroupOptions(platform = process.platform) {
  return platform === 'win32' ? { windowsHide: true } : { windowsHide: true, detached: true }
}

function isProcessAlive(pid, killFn) {
  try {
    killFn(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 向子进程及其派生进程组发送信号（POSIX 优先 -pid 整组发信号，失败再回退单进程）。
 * 返回是否仍有进程组存活（false 表示 ESRCH，进程组已空）。
 */
export function signalProcessTree(child, signal, { platform = process.platform, kill = process.kill } = {}) {
  const pid = child?.pid
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  if (platform === 'win32') {
    try {
      child.kill(signal)
    } catch {
      /* ignore */
    }
    return false
  }
  let groupAlive = false
  try {
    kill(-pid, signal)
    groupAlive = true
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      groupAlive = true
    }
    try {
      child.kill(signal)
    } catch {
      /* ignore */
    }
  }
  return groupAlive
}

/**
 * 终止子进程树（跨平台）：
 * - Windows：taskkill /PID <pid> /T /F + child.kill()
 * - POSIX：
 *   - sync=true（用于 process.on('exit')）：直接向 -pid 发 SIGKILL，不依赖定时器
 *   - sync=false：向 -pid 发 SIGTERM，等待进程组退出；超过 graceMs（默认 1200ms）升级 SIGKILL，
 *     最迟再等 hardTimeoutMs（默认 500ms）确保在 DSH 3000ms disposeGraceMs 内完成退出。
 */
export function terminateProcessTree(
  child,
  {
    platform = process.platform,
    sync = false,
    graceMs = 1200,
    hardTimeoutMs = 500,
    onDone,
    kill = process.kill,
    spawnSync = defaultSpawnSync,
  } = {},
) {
  const pid = child?.pid
  if (!child || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    onDone?.()
    return Promise.resolve()
  }

  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch {
      /* ignore */
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    onDone?.()
    return Promise.resolve()
  }

  if (sync) {
    signalProcessTree(child, 'SIGKILL', { platform, kill })
    onDone?.()
    return Promise.resolve()
  }

  return new Promise((resolve) => {
    let settled = false
    let graceTimer = null
    let hardTimer = null
    let pollTimer = null

    const finish = () => {
      if (settled) return
      settled = true
      if (graceTimer !== null) clearTimeout(graceTimer)
      if (hardTimer !== null) clearTimeout(hardTimer)
      if (pollTimer !== null) clearInterval(pollTimer)
      if (typeof child.off === 'function') child.off('exit', checkDone)
      else if (typeof child.removeListener === 'function') child.removeListener('exit', checkDone)
      onDone?.()
      resolve()
    }

    const groupGone = () => !isProcessAlive(-pid, kill) && (child.exitCode !== null || child.signalCode !== null || !isProcessAlive(pid, kill))

    const checkDone = () => {
      if (groupGone()) finish()
    }

    const sent = signalProcessTree(child, 'SIGTERM', { platform, kill })
    if (!sent && groupGone()) {
      finish()
      return
    }

    if (typeof child.on === 'function') child.on('exit', checkDone)
    pollTimer = setInterval(checkDone, 50)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()

    graceTimer = setTimeout(() => {
      if (settled) return
      signalProcessTree(child, 'SIGKILL', { platform, kill })
      if (groupGone()) {
        finish()
        return
      }
      hardTimer = setTimeout(finish, Math.max(50, hardTimeoutMs))
    }, Math.max(50, graceMs))
  })
}
