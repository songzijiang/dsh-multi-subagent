/**
 * 三个外部子代理 CLI 的安装检查与一键安装/升级。
 *
 * - 每天第一次查询时真正检查一次：本机是否安装（跑 --version）、官方源最新版本；
 *   结果落盘到 $DSH_HOME/multi-subagent-cli-check.json，当天后续查询直接复用。
 * - 安装/升级只接受固定引擎枚举与固定命令（官方安装脚本 / agy update / claude update /
 *   npm install -g @openai/codex@latest），不接受任何来自请求的命令、参数或 URL。
 * - 同一时间只允许一个安装/升级任务；任务状态只存在宿主内存里，客户端轮询查询。
 */

import { createHash } from 'node:crypto'
import { execFile as defaultExecFile } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

import { buildChildEnv, resolveClaudeCommand, resolveCodexCommand } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { collectSearchDirs, isExecutableFile, isRegularFile, pathOpsFor, safeRealpath } from './platform.mjs'
import { agyExecutable, messageOf, stateDir, suppressAgyUpdateCheck } from './settings.mjs'
import {
  applySystemProxyEnv,
  detectSystemProxy,
  downloadFileDirect,
  downloadFileViaProxy,
  fetchTextViaProxy,
  shouldBypassProxy,
} from './system-proxy.mjs'

export const CLI_ENGINE_IDS = ['antigravity', 'codex', 'claude']
/** 检查缓存结构版本：解析/探测逻辑变化时递增，旧缓存直接作废重查。 */
const CLI_CHECK_SCHEMA = 2
const CLI_NAMES = Object.freeze({
  antigravity: 'Antigravity CLI',
  codex: 'Codex CLI',
  claude: 'Claude Code CLI',
})

export const NPM_LATEST_URLS = Object.freeze({
  codex: 'https://registry.npmjs.org/@openai%2Fcodex/latest',
  claude: 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest',
})

/** agy 没有公开的版本查询 API：先读官方 CHANGELOG，失败再退回 CLI 自动更新端点的首页。 */
export const AGY_CHANGELOG_URL =
  'https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md'
export const AGY_UPDATER_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/'

/** 官方 manifest 的平台键（install.ps1 / install.sh 用同一套命名）。 */
export function antigravityPlatformKey(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : ''
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : ''
  return os !== '' && cpu !== '' ? `${os}_${cpu}` : ''
}

function hashFile(file, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm)
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

const AGY_INSTALL = Object.freeze({
  win32: {
    command: 'powershell.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://antigravity.google/cli/install.ps1 | iex'],
  },
  posix: { command: '/bin/sh', args: ['-c', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'] },
})

const CLAUDE_INSTALL = Object.freeze({
  win32: {
    command: 'powershell.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex'],
  },
  posix: { command: '/bin/sh', args: ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'] },
})

const CODEX_NPM_ARGS = Object.freeze(['install', '-g', '@openai/codex@latest'])

/** Claude Code 平台包后缀（@anthropic-ai/claude-code-<key>）。 */
export const CLAUDE_PLATFORM_KEYS = Object.freeze({
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
})

/**
 * 识别 npm 安装的 Claude Code 包装目录（node_modules/@anthropic-ai/claude-code）。
 * 只有 npm 包装（bin/claude.exe 存在）才走自定义流式下载；官方原生安装器仍交给 `claude update`。
 */
export function claudeNpmWrapper(resolved) {
  if (!resolved || typeof resolved.command !== 'string' || resolved.command === '') return null
  const candidates = [resolved.command]
  if (Array.isArray(resolved.args)) {
    for (const arg of resolved.args) {
      if (typeof arg === 'string' && arg !== '') candidates.push(arg)
    }
  }
  const real = safeRealpath(resolved.command)
  if (typeof real === 'string' && real !== '') candidates.push(real)
  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/')
    const match = normalized.match(
      /^(.*\/node_modules\/@anthropic-ai\/claude-code)\/(?:bin\/claude(?:\.exe)?|cli\.js|cli-wrapper\.cjs)$/i,
    )
    if (!match) continue
    const root = match[1]
    const binary = `${root}/bin/claude.exe`
    if (!isRegularFile(binary)) continue
    return { root, binary, packageJson: `${root}/package.json` }
  }
  return null
}

/** 插件管理的 Claude Code 原生安装位置（与官方 install 脚本的默认目录一致）。 */
export function claudeNativePath(home, platform = process.platform) {
  return join(home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude')
}

/**
 * 判断这次 Claude Code 自定义下载应把二进制写到哪：
 * - npm 包装安装：替换 node_modules/@anthropic-ai/claude-code/bin/claude.exe（并同步 package.json）；
 * - ~/.local/bin（或旧版 ~/.claude/local）原生安装：原地替换；
 * - 还没安装（allowFresh）：装到 ~/.local/bin。
 * 其它入口（Homebrew 等）返回 null，交回官方 `claude update`。
 */
export function claudeCustomTarget(resolved, { home, platform = process.platform, allowFresh = false } = {}) {
  const npm = claudeNpmWrapper(resolved)
  if (npm !== null) return { kind: 'npm', target: npm.binary, wrapper: npm }
  const native = claudeNativePath(home, platform)
  const legacy = join(home, '.claude', 'local', platform === 'win32' ? 'claude.exe' : 'claude')
  const normalize = (value) => String(value ?? '').replace(/\\/g, '/').toLowerCase()
  if (resolved === null || resolved === undefined) {
    return allowFresh ? { kind: 'native', target: native } : null
  }
  const candidates = [resolved.command, ...(Array.isArray(resolved.args) ? resolved.args : [])]
  const real = typeof resolved.command === 'string' ? safeRealpath(resolved.command) : ''
  if (typeof real === 'string' && real !== '') candidates.push(real)
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    const value = normalize(candidate)
    if (value === normalize(native)) return { kind: 'native', target: native }
    if (value === normalize(legacy)) return { kind: 'native', target: legacy }
  }
  return null
}

/** 本地日期 YYYY-MM-DD；「每天第一次」按宿主所在时区的自然日计算。 */
export function localDateKey(ms = Date.now()) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 从 `--version` 输出里取第一个语义化版本号，没有则返回 null。 */
export function parseVersion(text) {
  const match = String(text ?? '').match(/(?:^|[^\d])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)(?=$|[^\d])/m)
  return match ? match[1] : null
}

/** 语义化版本比较：a > b 返回正数，相等返回 0，a < b 返回负数。 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const text = String(value ?? '').trim().replace(/^v/i, '')
    const [core, ...rest] = text.split('-')
    return {
      numbers: core.split('.').map((part) => {
        const number = Number.parseInt(part, 10)
        return Number.isFinite(number) ? number : 0
      }),
      prerelease: rest.join('-'),
    }
  }
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < Math.max(left.numbers.length, right.numbers.length); index += 1) {
    const x = left.numbers[index] ?? 0
    const y = right.numbers[index] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === '') return 1
  if (right.prerelease === '') return -1
  return left.prerelease.localeCompare(right.prerelease)
}

function clip(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/** 把错误/日志压成一行并脱敏，避免把整段 npm 输出或凭据塞进界面。 */
function shortError(error, limit = 240) {
  const text = clip(messageOf(error), 8000)
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '') ?? ''
  return clip(sanitize(line), limit)
}

function lastOutputLine(text, limit = 160) {
  const parts = String(text ?? '')
    .split(/[\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
  if (parts.length === 0) return ''
  return clip(sanitize(parts[parts.length - 1]), limit)
}

/** 给底层带自身超时的请求再加一层兜底：即使 abort 没有让 fetch 及时 reject，也不让检查一直挂着。 */
function withDeadline(promise, ms, label = 'request') {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

function runFile(execFileImpl, command, args, options, handlers = {}) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const child = execFileImpl(command, args, options, (error, stdout, stderr) => {
        done({
          code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
          error: error ?? null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      })
      if (child !== null && child !== undefined && typeof child === 'object') {
        if (child.stdout && typeof child.stdout.on === 'function') {
          child.stdout.on('data', (chunk) => {
            try {
              handlers.onStdout?.(String(chunk))
            } catch {
              /* 进度回调失败不影响任务 */
            }
          })
        }
        if (child.stderr && typeof child.stderr.on === 'function') {
          child.stderr.on('data', (chunk) => {
            try {
              handlers.onStderr?.(String(chunk))
            } catch {
              /* 进度回调失败不影响任务 */
            }
          })
        }
      }
    } catch (error) {
      done({ code: -1, error, stdout: '', stderr: '' })
    }
  })
}

function defaultStateFile() {
  try {
    return join(stateDir(), 'multi-subagent-cli-check.json')
  } catch {
    return ''
  }
}

function defaultResolveEntry(engine) {
  if (engine === 'antigravity') {
    const resolved = agyExecutable({ fresh: true })
    if (typeof resolved !== 'string' || resolved === '' || !isExecutableFile(resolved)) return null
    return { command: resolved, args: [] }
  }
  if (engine === 'codex') return resolveCodexCommand()
  if (engine === 'claude') return resolveClaudeCommand()
  return null
}

/**
 * 定位 npm：优先用真实 node 可执行文件 + 同级的 npm-cli.js（不依赖 shell / PATH 里的 node）；
 * 找不到再退回 PATH 里的 npm shim。Windows 的 npm.cmd 经 cmd.exe /c 调用（参数全部固定）。
 */
export function resolveNpmPlan(platform = process.platform) {
  const ops = pathOpsFor(platform)
  const isWindows = platform === 'win32'
  const env = process.env
  const dirs = collectSearchDirs({ env, platform })
  const nodeName = isWindows ? 'node.exe' : 'node'
  const seen = new Set()
  const candidates = []
  const addNode = (file) => {
    if (typeof file !== 'string' || file === '') return
    const key = isWindows ? file.toLowerCase() : file
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(file)
  }
  const dshNode = env.DSH_NODE_EXECUTABLE
  if (typeof dshNode === 'string' && dshNode.trim() !== '') addNode(dshNode.trim())
  addNode(process.execPath)
  for (const dir of dirs) addNode(ops.join(dir, nodeName))
  if (isWindows) {
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    addNode(ops.join(programFiles, 'nodejs', 'node.exe'))
    if (typeof env['ProgramFiles(x86)'] === 'string' && env['ProgramFiles(x86)'] !== '') {
      addNode(ops.join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe'))
    }
  }
  for (const nodeFile of candidates) {
    if (!isRegularFile(nodeFile)) continue
    const binDir = ops.dirname(nodeFile)
    const npmRoots = [ops.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    // POSIX 的 node 安装前缀布局：<prefix>/bin/node 与 <prefix>/lib/node_modules/npm/bin/npm-cli.js
    if (!isWindows) npmRoots.push(ops.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    for (const cli of npmRoots) {
      if (!isRegularFile(cli)) continue
      return {
        command: nodeFile,
        args: [cli, ...CODEX_NPM_ARGS],
        display: 'npm install -g @openai/codex@latest',
      }
    }
  }
  const shimNames = isWindows ? ['npm.cmd'] : ['npm']
  for (const dir of dirs) {
    for (const name of shimNames) {
      const shim = ops.join(dir, name)
      const exists = isWindows ? isRegularFile(shim) : isExecutableFile(shim, { platform })
      if (!exists) continue
      if (isWindows) {
        const commandLine = `"${shim}" ${CODEX_NPM_ARGS.join(' ')}`
        return {
          command: env.ComSpec || 'cmd.exe',
          args: ['/d', '/s', '/c', `"${commandLine}"`],
          display: 'npm install -g @openai/codex@latest',
        }
      }
      return { command: shim, args: [...CODEX_NPM_ARGS], display: 'npm install -g @openai/codex@latest' }
    }
  }
  return null
}

function normalizeStoredEngine(item) {
  if (item === null || typeof item !== 'object' || !CLI_ENGINE_IDS.includes(item.id)) return null
  const statuses = ['installed', 'broken', 'missing', 'unknown']
  const status = statuses.includes(item.status) ? item.status : 'unknown'
  const action =
    item.action === 'install' || item.action === 'upgrade'
      ? item.action
      : status === 'missing' || status === 'broken'
        ? 'install'
        : null
  return {
    id: item.id,
    title: CLI_NAMES[item.id],
    status,
    version: typeof item.version === 'string' && item.version !== '' ? item.version : null,
    latest: typeof item.latest === 'string' && item.latest !== '' ? item.latest : null,
    upgradeAvailable: typeof item.upgradeAvailable === 'boolean' ? item.upgradeAvailable : null,
    action,
    error: typeof item.error === 'string' && item.error !== '' ? clip(item.error, 300) : null,
    latestError: typeof item.latestError === 'string' && item.latestError !== '' ? clip(item.latestError, 200) : null,
  }
}

/**
 * @param {object} [options]
 * @param {object} [options.log]              { info?, warn? }
 * @param {string} [options.stateFile]        检查结果缓存文件
 * @param {() => number} [options.now]
 * @param {NodeJS.Platform} [options.platform]
 * @param {Function} [options.execFile]       child_process.execFile 兼容签名，测试时注入
 * @param {Function} [options.fetch]          fetch 兼容签名，测试时注入
 * @param {Function} [options.resolveEntry]   测试时注入：engine → { command, args } | null
 * @param {Function} [options.resolveNpm]     测试时注入：platform → { command, args, display } | null
 * @param {Function} [options.detectProxy]    测试时注入：() → { http?, https?, noProxy? } | null
 * @param {Function} [options.proxyFetchText] 测试时注入：经代理取文本 (url, proxy, options) => Promise<string>
 * @param {string} [options.arch]             测试时注入：process.arch
 * @param {string} [options.home]             测试时注入：用户主目录
 * @param {Function} [options.downloadFile]   测试时注入：(url, destPath, meta) => Promise
 */
export function createCliManager(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const home = options.home ?? homedir()
  const now = options.now ?? (() => Date.now())
  const execFileImpl = options.execFile ?? defaultExecFile
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args))
  const log = options.log
  const probeTimeoutMs = options.probeTimeoutMs ?? 8_000
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 12_000
  // agy 更新会下载约 300MB 的新二进制，代理较慢时 10 分钟会被杀在下载末尾并留下 .new，
  // 之后 agy 会一直报 update already in progress。
  const jobTimeoutMs = options.jobTimeoutMs ?? 30 * 60 * 1000
  const stateFile = options.stateFile ?? defaultStateFile()
  const resolveEntry = options.resolveEntry ?? defaultResolveEntry
  const resolveNpm = options.resolveNpm ?? (() => resolveNpmPlan(platform))
  const suppressUpdate = options.suppressUpdate ?? suppressAgyUpdateCheck
  const detectProxy =
    options.detectProxy ??
    (() => {
      try {
        return detectSystemProxy()
      } catch {
        return null
      }
    })
  const downloadFileImpl = options.downloadFile ?? downloadToFile
  const proxyFetchText = options.proxyFetchText ?? fetchTextViaProxy

  /**
   * 大文件下载优先直连（实测比慢代理快十几倍），直连不通再回退系统代理/宿主 fetch。
   * 两个路径都不受 agy update 自带的 10 分钟下载超时限制，并且都会回报进度。
   */
  async function downloadToFile(url, destPath, meta = {}) {
    const proxy = meta.proxy ?? null
    const timeoutMs = meta.timeoutMs ?? jobTimeoutMs
    const onProgress = meta.onProgress
    const headers = meta.headers ?? {}
    const directTimeoutMs = meta.directTimeoutMs ?? 15_000
    let directError = null
    try {
      return await downloadFileDirect(url, destPath, { timeoutMs: directTimeoutMs, onProgress, headers })
    } catch (error) {
      directError = error
      try {
        rmSync(destPath, { force: true })
      } catch {
        /* ignore */
      }
    }
    const hasProxy = proxy !== null && proxy !== undefined
    log?.warn?.(`CLI 直连下载失败（${shortError(directError)}），改用${hasProxy ? '系统代理' : '宿主 fetch'}重试`)
    onProgress?.({ downloadedBytes: 0, totalBytes: null })
    if (hasProxy) {
      return await downloadFileViaProxy(url, proxy, destPath, { timeoutMs, onProgress, headers })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let file = null
    try {
      const response = await fetchImpl(url, { signal: controller.signal, headers })
      if (!response || response.ok !== true) throw new Error(`HTTP ${response?.status ?? 'unknown'}`)
      const lengthHeader = response.headers?.get?.('content-length')
      const totalBytes =
        typeof lengthHeader === 'string' && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
      if (!response.body) throw new Error('empty response body')
      file = createWriteStream(destPath, { flags: 'w', mode: 0o755 })
      let downloadedBytes = 0
      for await (const chunk of response.body) {
        downloadedBytes += chunk?.length ?? 0
        if (!file.write(chunk)) await once(file, 'drain')
        onProgress?.({ downloadedBytes, totalBytes })
      }
      await new Promise((resolve, reject) => file.end((error) => (error ? reject(error) : resolve())))
      return { downloadedBytes, totalBytes }
    } catch (error) {
      try {
        file?.destroy()
      } catch {
        /* ignore */
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  let cache = readCache()
  let inflightCheck = null
  let job = null
  const queuedJobs = []
  let jobSeq = 0
  let generation = 0

  function readCache() {
    if (typeof stateFile !== 'string' || stateFile === '') return null
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return null
      if (parsed.schema !== CLI_CHECK_SCHEMA) return null
      if (typeof parsed.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) return null
      if (!Array.isArray(parsed.engines)) return null
      const engines = {}
      for (const item of parsed.engines) {
        const normalized = normalizeStoredEngine(item)
        if (normalized !== null) engines[normalized.id] = normalized
      }
      if (CLI_ENGINE_IDS.some((id) => engines[id] === undefined)) return null
      return {
        date: parsed.date,
        checkedAt: Number.isFinite(parsed.checkedAt) ? parsed.checkedAt : 0,
        engines,
      }
    } catch {
      return null
    }
  }

  function persist() {
    if (cache === null || typeof stateFile !== 'string' || stateFile === '') return
    const temp = `${stateFile}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(stateFile), { recursive: true })
      const payload = {
        schema: CLI_CHECK_SCHEMA,
        date: cache.date,
        checkedAt: cache.checkedAt,
        engines: CLI_ENGINE_IDS.map((id) => cache.engines[id]),
      }
      writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, stateFile)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* ignore */
      }
      log?.warn?.(`保存 CLI 检查结果失败：${shortError(error)}`)
    }
  }

  async function fetchText(url) {
    const proxy = systemProxy()
    if (proxy !== null && !shouldBypassProxy(url, proxy.noProxy ?? [])) {
      return await proxyFetchText(url, proxy, {
        timeoutMs: fetchTimeoutMs,
        headers: { accept: 'application/json, text/plain, */*' },
      })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs)
    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: 'application/json, text/plain, */*' },
      })
      if (!response || response.ok !== true) throw new Error(`HTTP ${response?.status ?? 'unknown'}`)
      return await response.text()
    } finally {
      clearTimeout(timer)
    }
  }

  /** 每次启动任务/查询版本时重新读取，用户切换系统代理后无需重启宿主。 */
  function systemProxy() {
    try {
      const proxy = detectProxy()
      return proxy === null || proxy === undefined ? null : proxy
    } catch {
      return null
    }
  }

  async function latestFor(engine) {
    const deadlineMs = fetchTimeoutMs + 1000
    if (engine === 'antigravity') {
      const failures = []
      try {
        const changelog = await withDeadline(fetchText(AGY_CHANGELOG_URL), deadlineMs, 'CHANGELOG')
        const match = changelog.match(/^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m)
        if (match) return { latest: match[1], error: null }
        failures.push('CHANGELOG 无版本号')
      } catch (error) {
        failures.push(`CHANGELOG ${shortError(error)}`)
      }
      // GitHub 直连经常不稳；CHANGELOG 取不到时继续试官方更新端点，别让一次请求失败直接放弃。
      try {
        const html = await withDeadline(fetchText(AGY_UPDATER_URL), deadlineMs, '更新端点')
        const fallback = html.match(/Stable Version:\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
        if (fallback) return { latest: fallback[1], error: null }
        failures.push('更新端点无版本号')
      } catch (error) {
        failures.push(`更新端点 ${shortError(error)}`)
      }
      log?.warn?.(`检查 ${CLI_NAMES[engine]} 最新版本失败：${failures.join('；')}`)
      return { latest: null, error: clip(`查询最新版本失败：${failures.join('；')}`, 200) }
    }
    try {
      const data = JSON.parse(await withDeadline(fetchText(NPM_LATEST_URLS[engine]), deadlineMs, 'npm registry'))
      const version = typeof data?.version === 'string' ? data.version.trim() : ''
      if (/^\d+\.\d+\.\d+/.test(version)) return { latest: version, error: null }
      return { latest: null, error: '无法解析最新版本' }
    } catch (error) {
      log?.warn?.(`检查 ${CLI_NAMES[engine]} 最新版本失败：${shortError(error)}`)
      return { latest: null, error: clip(`查询最新版本失败：${shortError(error)}`, 200) }
    }
  }

  async function probe(engine) {
    let resolved
    try {
      resolved = resolveEntry(engine)
    } catch (error) {
      return { status: 'broken', version: null, error: shortError(error) }
    }
    if (!resolved || typeof resolved.command !== 'string' || resolved.command === '') {
      return { status: 'missing', version: null, error: null }
    }
    if (engine === 'antigravity') {
      try {
        // agy 自己会 fork 更新检查子进程；探测版本前压住它，避免 Windows 上弹终端窗。
        suppressUpdate()
      } catch {
        /* ignore */
      }
    }
    const run = await runFile(execFileImpl, resolved.command, [...(resolved.args ?? []), '--version'], {
      env: buildChildEnv(resolved, { NO_COLOR: '1' }),
      timeout: probeTimeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    })
    if (run.code !== 0) {
      const detail = run.stderr || run.stdout || messageOf(run.error) || `退出码 ${run.code}`
      return { status: 'broken', version: null, error: shortError(detail) }
    }
    const version = parseVersion(`${run.stdout}\n${run.stderr}`)
    if (version === null) return { status: 'broken', version: null, error: '无法解析版本号' }
    return { status: 'installed', version, error: null }
  }

  async function checkEngine(engine) {
    try {
      const [probeResult, latestResult] = await Promise.all([probe(engine), latestFor(engine)])
      const { latest, error: latestError } = latestResult
      let upgradeAvailable = null
      if (probeResult.status === 'installed' && probeResult.version !== null && latest !== null) {
        upgradeAvailable = compareVersions(latest, probeResult.version) > 0
      }
      let action = null
      if (probeResult.status === 'missing' || probeResult.status === 'broken') action = 'install'
      else if (upgradeAvailable === true) action = 'upgrade'
      return {
        id: engine,
        title: CLI_NAMES[engine],
        status: probeResult.status,
        version: probeResult.version,
        latest,
        upgradeAvailable,
        action,
        error: probeResult.error ?? null,
        latestError,
      }
    } catch (error) {
      return {
        id: engine,
        title: CLI_NAMES[engine],
        status: 'unknown',
        version: null,
        latest: null,
        upgradeAvailable: null,
        action: null,
        error: shortError(error),
        latestError: null,
      }
    }
  }

  async function checkAll() {
    const list = await Promise.all(CLI_ENGINE_IDS.map((engine) => checkEngine(engine)))
    const engines = {}
    for (const item of list) engines[item.id] = item
    return engines
  }

  function snapshot() {
    const stored = cache !== null ? cache.engines : {}
    return {
      date: cache !== null ? cache.date : null,
      checkedAt: cache !== null ? cache.checkedAt : 0,
      stale: cache !== null && cache.date !== localDateKey(now()),
      engines: CLI_ENGINE_IDS.map(
        (id) =>
          stored[id] ?? {
            id,
            title: CLI_NAMES[id],
            status: 'unknown',
            version: null,
            latest: null,
            upgradeAvailable: null,
            action: null,
            error: null,
            latestError: null,
          },
      ),
      job: job !== null ? { ...job } : null,
      queue: queuedJobs.map((item) => ({ ...item })),
    }
  }

  /**
   * 当天已检查过就直接返回缓存；否则真正检查一次。
   * 并发调用共享同一次检查；检查失败时保留旧缓存，让界面能显示上次结果。
   */
  async function status({ force = false, cacheOnly = false } = {}) {
    const today = localDateKey(now())
    const cacheUsableToday =
      cache !== null &&
      cache.date === today &&
      // 版本查询失败（网络抖动 / 代理临时不可用）不占用当天的缓存，下次打开面板允许重试。
      CLI_ENGINE_IDS.every((id) => !cache.engines[id] || !cache.engines[id].latestError)
    if (!force && cacheUsableToday) return snapshot()
    if (cacheOnly) return snapshot()
    if (inflightCheck === null) {
      const before = generation
      inflightCheck = (async () => {
        try {
          const engines = await checkAll()
          // 三个引擎全是 unknown 说明检查本身出了系统性问题（不是某个 CLI 缺失/损坏），
          // 不写当天缓存，下次打开面板时再试一次。
          if (CLI_ENGINE_IDS.every((id) => engines[id]?.status === 'unknown')) {
            log?.warn?.('CLI 检查全部失败，本次不写入当天缓存')
            return
          }
          // 检查期间如果有安装任务完成并写过更新结果，则不覆盖它。
          if (generation !== before && cache !== null && cache.date === today) return
          cache = { date: localDateKey(now()), checkedAt: now(), engines }
          generation += 1
          persist()
        } catch (error) {
          log?.warn?.(`CLI 检查失败：${shortError(error)}`)
        }
      })().finally(() => {
        inflightCheck = null
      })
    }
    await inflightCheck
    return snapshot()
  }

  function buildPlan(engine, action) {
    if (engine === 'antigravity') {
      if (action === 'upgrade') {
        const resolved = resolveEntry('antigravity')
        if (!resolved) throw new Error('未找到 agy 可执行文件，无法升级')
        return { command: resolved.command, args: [...(resolved.args ?? []), 'update'], display: 'agy update' }
      }
      const install = platform === 'win32' ? AGY_INSTALL.win32 : AGY_INSTALL.posix
      return { command: install.command, args: [...install.args], display: 'Antigravity CLI 安装脚本' }
    }
    if (engine === 'claude') {
      if (action === 'upgrade') {
        const resolved = resolveEntry('claude')
        if (!resolved) throw new Error('未找到 claude 可执行文件，无法升级')
        return { command: resolved.command, args: [...(resolved.args ?? []), 'update'], display: 'claude update' }
      }
      const install = platform === 'win32' ? CLAUDE_INSTALL.win32 : CLAUDE_INSTALL.posix
      return { command: install.command, args: [...install.args], display: 'Claude Code 安装脚本' }
    }
    if (engine === 'codex') {
      const npm = resolveNpm()
      if (!npm || typeof npm.command !== 'string' || npm.command === '') {
        throw new Error('未找到 npm。请先安装 Node.js（含 npm），再点一次安装。')
      }
      return npm
    }
    throw new Error('unknown-engine')
  }

  /**
   * Antigravity CLI 升级：agy update 自带约 10 分钟下载超时，走慢代理下载 300MB+ 必被掐断。
   * 这里复用官方 manifest 与 SHA-512 校验，自行流式下载并原子替换，同时给出百分比进度。
   */
  async function runAntigravityUpgrade(current) {
    let staging = ''
    try {
      const resolved = resolveEntry('antigravity')
      if (!resolved || typeof resolved.command !== 'string' || resolved.command === '') {
        throw new Error('未找到 agy 可执行文件，无法升级')
      }
      const target = resolved.command
      const platformKey = antigravityPlatformKey(platform, arch)
      if (platformKey === '') {
        throw new Error(`当前平台不支持 Antigravity CLI 自动更新：${platform}/${arch}`)
      }
      const manifestUrl = `${AGY_UPDATER_URL}manifests/${platformKey}.json`
      current.detail = '获取更新清单…'
      current.updatedAt = now()
      const manifestText = await fetchText(manifestUrl)
      let manifest
      try {
        manifest = JSON.parse(manifestText)
      } catch {
        throw new Error('更新清单格式无效')
      }
      const version = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      const url = typeof manifest?.url === 'string' ? manifest.url.trim() : ''
      const expectedHash = typeof manifest?.sha512 === 'string' ? manifest.sha512.trim().toLowerCase() : ''
      if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('更新清单缺少版本号')
      if (!/^[0-9a-f]{128}$/.test(expectedHash)) throw new Error('更新清单缺少 SHA-512')
      let downloadUrl
      try {
        downloadUrl = new URL(url)
      } catch {
        throw new Error('更新清单下载地址无效')
      }
      if (
        downloadUrl.protocol !== 'https:' ||
        downloadUrl.hostname !== 'storage.googleapis.com' ||
        !downloadUrl.pathname.startsWith('/antigravity-public/antigravity-cli/')
      ) {
        throw new Error('更新清单下载地址不受信任')
      }
      const currentProbe = await probe('antigravity')
      if (
        currentProbe.status === 'installed' &&
        currentProbe.version !== null &&
        compareVersions(version, currentProbe.version) <= 0
      ) {
        current.state = 'done'
        current.phase = 'done'
        current.detail = `已是最新版本 ${currentProbe.version}`
        return
      }
      const stagingPath = `${target}.dsh-update-${process.pid}-${Date.now()}.tmp`
      staging = stagingPath
      current.phase = 'download'
      current.detail = `开始下载 ${version}…`
      current.updatedAt = now()
      const downloadStartedAt = now()
      await downloadFileImpl(downloadUrl.href, stagingPath, {
        proxy: systemProxy(),
        timeoutMs: jobTimeoutMs,
        headers: { accept: 'application/octet-stream' },
        onProgress: (progress) => {
          const downloaded =
            Number.isFinite(progress?.downloadedBytes) && progress.downloadedBytes > 0 ? progress.downloadedBytes : 0
          const total = Number.isFinite(progress?.totalBytes) && progress.totalBytes > 0 ? progress.totalBytes : null
          current.phase = 'download'
          current.downloadedBytes = downloaded
          current.totalBytes = total
          current.percent = total !== null ? Math.min(100, (downloaded / total) * 100) : null
          const elapsed = Math.max(0.001, (now() - downloadStartedAt) / 1000)
          const speed = downloaded / 1048576 / elapsed
          current.detail = `下载 ${version}：${(downloaded / 1048576).toFixed(1)} MB${
            total !== null ? ` / ${(total / 1048576).toFixed(1)} MB` : ''
          } · ${speed.toFixed(2)} MB/s`
          current.updatedAt = now()
        },
      })
      if (current.totalBytes !== null) {
        current.downloadedBytes = current.totalBytes
        current.percent = 100
      }
      current.phase = 'verify'
      current.detail = '校验 SHA-512…'
      current.updatedAt = now()
      const actualHash = await hashFile(stagingPath, 'sha512')
      if (actualHash !== expectedHash) throw new Error('下载文件 SHA-512 校验失败')
      current.detail = '替换 agy 可执行文件…'
      current.updatedAt = now()
      const backup = `${target}.bak`
      try {
        rmSync(backup, { force: true })
      } catch {
        /* ignore */
      }
      try {
        renameSync(target, backup)
      } catch (error) {
        throw new Error(`替换 agy 失败（可能正在被占用）：${shortError(error)}`)
      }
      try {
        if (platform !== 'win32') chmodSync(stagingPath, 0o755)
        renameSync(stagingPath, target)
        staging = ''
      } catch (error) {
        try {
          renameSync(backup, target)
        } catch {
          /* ignore */
        }
        throw new Error(`写入新 agy 失败：${shortError(error)}`)
      }
      const verifyRun = await runFile(
        execFileImpl,
        target,
        [...(resolved.args ?? []), '--version'],
        {
          env: buildChildEnv(resolved, { NO_COLOR: '1' }),
          timeout: probeTimeoutMs,
          windowsHide: true,
          maxBuffer: 256 * 1024,
        },
      )
      if (verifyRun.code !== 0) {
        const failedPath = `${target}.failed-${Date.now()}`
        try {
          renameSync(target, failedPath)
        } catch {
          /* ignore */
        }
        let restored = false
        try {
          renameSync(backup, target)
          restored = true
        } catch {
          /* ignore */
        }
        try {
          rmSync(failedPath, { force: true })
        } catch {
          /* ignore */
        }
        throw new Error(
          `新版本 agy 无法运行${restored ? '，已恢复旧版本' : ''}：${shortError(
            verifyRun.stderr || verifyRun.stdout || messageOf(verifyRun.error) || `退出码 ${verifyRun.code}`,
          )}`,
        )
      }
      try {
        rmSync(backup, { force: true })
      } catch {
        /* ignore */
      }
      current.detail = '刷新 CLI 状态…'
      current.updatedAt = now()
      try {
        const engines = await checkAll()
        cache = { date: localDateKey(now()), checkedAt: now(), engines }
        generation += 1
        persist()
      } catch (error) {
        log?.warn?.(`升级后刷新 CLI 状态失败：${shortError(error)}`)
      }
      current.state = 'done'
      current.phase = 'done'
      current.detail = `已${current.action === 'install' ? '安装' : '升级'}到 ${version}`
    } catch (error) {
      current.state = 'failed'
      current.phase = 'failed'
      current.error = shortError(error, 300)
    } finally {
      if (staging !== '') {
        try {
          rmSync(staging, { force: true })
        } catch {
          /* ignore */
        }
      }
      current.endedAt = now()
      current.updatedAt = now()
      log?.info?.(`CLI upgrade antigravity ${current.state}${current.error ? `：${current.error}` : ''}`)
    }
  }

  /**
   * Claude Code 安装/升级：官方 `claude update` 只是转调 `npm install -g`，不输出百分比。
   * 这里直接按 npm registry 的官方平台包流式下载（Content-Length 算百分比）、SHA-512 校验、
   * 解压出新二进制并原子替换目标；任何一步失败都保留旧版本。
   * - npm 安装：替换 node_modules/@anthropic-ai/claude-code/bin/claude.exe 并同步 package.json；
   * - 原生安装（~/.local/bin 或旧版 ~/.claude/local）：原地替换；
   * - 全新安装：装到 ~/.local/bin/claude(.exe)。
   * 其它方式的安装（Homebrew 等）不在自定义下载范围内，仍走官方脚本 / `claude update`。
   */
  async function runClaudeDownload(current) {
    let stagingDir = ''
    try {
      const resolved = resolveEntry('claude')
      const custom = claudeCustomTarget(resolved, {
        home,
        platform,
        allowFresh: current.action === 'install',
      })
      if (custom === null) throw new Error('当前 Claude Code 安装方式不支持自动下载')
      const platformKey = CLAUDE_PLATFORM_KEYS[`${platform}-${arch}`]
      if (platformKey === undefined) {
        throw new Error(`当前平台不支持 Claude Code 自动下载：${platform}/${arch}`)
      }
      current.detail = '获取更新清单…'
      current.updatedAt = now()
      let latestMeta
      try {
        latestMeta = JSON.parse(await fetchText(NPM_LATEST_URLS.claude))
      } catch (error) {
        throw new Error(`获取更新清单失败：${shortError(error)}`)
      }
      const version = typeof latestMeta?.version === 'string' ? latestMeta.version.trim() : ''
      if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('更新清单缺少版本号')
      const currentProbe = await probe('claude')
      if (
        currentProbe.status === 'installed' &&
        currentProbe.version !== null &&
        compareVersions(version, currentProbe.version) <= 0
      ) {
        current.state = 'done'
        current.phase = 'done'
        current.detail = `已是最新版本 ${currentProbe.version}`
        return
      }
      const platformName = `@anthropic-ai/claude-code-${platformKey}`
      let platformMeta
      try {
        platformMeta = JSON.parse(
          await fetchText(
            `https://registry.npmjs.org/${encodeURIComponent(platformName)}/${encodeURIComponent(version)}`,
          ),
        )
      } catch (error) {
        throw new Error(`获取平台包信息失败：${shortError(error)}`)
      }
      const tarballRaw = typeof platformMeta?.dist?.tarball === 'string' ? platformMeta.dist.tarball : ''
      let tarballUrl
      try {
        tarballUrl = new URL(tarballRaw)
      } catch {
        throw new Error('更新包下载地址无效')
      }
      if (
        tarballUrl.protocol !== 'https:' ||
        tarballUrl.hostname !== 'registry.npmjs.org' ||
        !tarballUrl.pathname.startsWith(`/${platformName}/-/`)
      ) {
        throw new Error('更新包下载地址不受信任')
      }
      const integrity = typeof platformMeta?.dist?.integrity === 'string' ? platformMeta.dist.integrity.trim() : ''
      const shasum =
        typeof platformMeta?.dist?.shasum === 'string' ? platformMeta.dist.shasum.trim().toLowerCase() : ''
      const hasSha512 = /^sha512-[A-Za-z0-9+/=]+$/.test(integrity)
      if (!hasSha512 && !/^[0-9a-f]{40}$/.test(shasum)) throw new Error('更新包缺少校验值')

      const binaryDir = dirname(custom.target)
      mkdirSync(binaryDir, { recursive: true })
      stagingDir = join(binaryDir, `.dsh-claude-update-${process.pid}-${Date.now()}`)
      mkdirSync(stagingDir, { recursive: true })
      const tgzPath = join(stagingDir, 'platform.tgz')
      current.phase = 'download'
      current.detail = `开始下载 ${version}…`
      current.updatedAt = now()
      const downloadStartedAt = now()
      await downloadFileImpl(tarballUrl.href, tgzPath, {
        proxy: systemProxy(),
        timeoutMs: jobTimeoutMs,
        headers: { accept: 'application/octet-stream' },
        onProgress: (progress) => {
          const downloaded =
            Number.isFinite(progress?.downloadedBytes) && progress.downloadedBytes > 0 ? progress.downloadedBytes : 0
          const total = Number.isFinite(progress?.totalBytes) && progress.totalBytes > 0 ? progress.totalBytes : null
          current.phase = 'download'
          current.downloadedBytes = downloaded
          current.totalBytes = total
          current.percent = total !== null ? Math.min(100, (downloaded / total) * 100) : null
          const elapsed = Math.max(0.001, (now() - downloadStartedAt) / 1000)
          const speed = downloaded / 1048576 / elapsed
          current.detail = `下载 ${version}：${(downloaded / 1048576).toFixed(1)} MB${
            total !== null ? ` / ${(total / 1048576).toFixed(1)} MB` : ''
          } · ${speed.toFixed(2)} MB/s`
          current.updatedAt = now()
        },
      })
      if (current.totalBytes !== null) {
        current.downloadedBytes = current.totalBytes
        current.percent = 100
      }
      current.phase = 'verify'
      current.detail = '校验安装包 SHA-512…'
      current.updatedAt = now()
      if (hasSha512) {
        const expectedHex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex')
        const actualHex = await hashFile(tgzPath, 'sha512')
        if (actualHex !== expectedHex) throw new Error('下载文件 SHA-512 校验失败')
      } else {
        const actualSha1 = await hashFile(tgzPath, 'sha1')
        if (actualSha1 !== shasum) throw new Error('下载文件 SHA-1 校验失败')
      }
      current.detail = '解压 Claude Code…'
      current.updatedAt = now()
      const platformBinaryName = platform === 'win32' ? 'claude.exe' : 'claude'
      const extract = await runFile(
        execFileImpl,
        'tar',
        ['-xzf', tgzPath, '-C', stagingDir, `package/${platformBinaryName}`],
        {
          env: buildChildEnv({ command: 'tar' }, { NO_COLOR: '1' }),
          timeout: 10 * 60 * 1000,
          windowsHide: true,
          maxBuffer: 256 * 1024,
        },
      )
      if (extract.code !== 0) {
        throw new Error(
          `解压安装包失败：${shortError(
            extract.stderr || extract.stdout || messageOf(extract.error) || `退出码 ${extract.code}`,
          )}`,
        )
      }
      const stagedBinary = join(stagingDir, 'package', platformBinaryName)
      if (!isRegularFile(stagedBinary)) throw new Error('安装包中缺少 Claude Code 可执行文件')
      if (platform !== 'win32') chmodSync(stagedBinary, 0o755)

      // 顺带把 npm 包装的 package.json 更新到同一版本，避免以后 npm / claude update 看到旧元数据。
      let newPackageJson = null
      const wrapperTarballRaw = typeof latestMeta?.dist?.tarball === 'string' ? latestMeta.dist.tarball : ''
      let wrapperTarballUrl = null
      try {
        const parsed = new URL(wrapperTarballRaw)
        if (
          parsed.protocol === 'https:' &&
          parsed.hostname === 'registry.npmjs.org' &&
          parsed.pathname.startsWith('/@anthropic-ai/claude-code/-/')
        ) {
          wrapperTarballUrl = parsed
        }
      } catch {
        /* 包装包元数据更新失败不影响二进制升级 */
      }
      if (custom.kind === 'npm' && wrapperTarballUrl !== null) {
        try {
          const wrapperTgz = join(stagingDir, 'wrapper.tgz')
          await downloadFileImpl(wrapperTarballUrl.href, wrapperTgz, {
            proxy: systemProxy(),
            timeoutMs: jobTimeoutMs,
            headers: { accept: 'application/octet-stream' },
          })
          const extractWrapper = await runFile(
            execFileImpl,
            'tar',
            ['-xzf', wrapperTgz, '-C', stagingDir, 'package/package.json'],
            {
              env: buildChildEnv({ command: 'tar' }, { NO_COLOR: '1' }),
              timeout: probeTimeoutMs,
              windowsHide: true,
              maxBuffer: 256 * 1024,
            },
          )
          if (extractWrapper.code === 0) {
            const candidate = readFileSync(join(stagingDir, 'package', 'package.json'), 'utf8')
            const parsed = JSON.parse(candidate)
            if (parsed?.name === '@anthropic-ai/claude-code' && parsed?.version === version) {
              newPackageJson = candidate
            }
          }
        } catch (error) {
          log?.warn?.(`更新 Claude Code 包装包元数据失败（忽略）：${shortError(error)}`)
        }
      }

      current.detail = '校验新版本可运行…'
      current.updatedAt = now()
      const probeRun = await runFile(execFileImpl, stagedBinary, ['--version'], {
        env: buildChildEnv({ command: stagedBinary }, { NO_COLOR: '1' }),
        timeout: probeTimeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      })
      if (probeRun.code !== 0) {
        throw new Error(
          `新版本 Claude Code 无法运行：${shortError(
            probeRun.stderr || probeRun.stdout || messageOf(probeRun.error) || `退出码 ${probeRun.code}`,
          )}`,
        )
      }
      const stagedVersion = parseVersion(`${probeRun.stdout}\n${probeRun.stderr}`)
      if (stagedVersion === null) throw new Error('新版本 Claude Code 无法解析版本号')
      if (currentProbe.version !== null && compareVersions(stagedVersion, currentProbe.version) <= 0) {
        throw new Error(`新版本号异常：${stagedVersion}`)
      }

      const targetBinary = custom.target
      const backup = `${targetBinary}.bak`
      const hadTarget = isRegularFile(targetBinary)
      current.detail = '写入 Claude Code 可执行文件…'
      current.updatedAt = now()
      try {
        rmSync(backup, { force: true })
      } catch {
        /* ignore */
      }
      if (hadTarget) {
        try {
          renameSync(targetBinary, backup)
        } catch (error) {
          throw new Error(`替换 Claude Code 失败（可能正在运行）：${shortError(error)}`)
        }
      }
      try {
        renameSync(stagedBinary, targetBinary)
      } catch (error) {
        if (hadTarget) {
          try {
            renameSync(backup, targetBinary)
          } catch {
            /* ignore */
          }
        }
        throw new Error(`写入新 Claude Code 失败：${shortError(error)}`)
      }
      if (custom.kind === 'npm' && newPackageJson !== null) {
        const tempJson = `${custom.wrapper.packageJson}.${process.pid}.tmp`
        try {
          writeFileSync(tempJson, newPackageJson, { encoding: 'utf8' })
          renameSync(tempJson, custom.wrapper.packageJson)
        } catch (error) {
          try {
            rmSync(tempJson, { force: true })
          } catch {
            /* ignore */
          }
          log?.warn?.(`更新 Claude Code package.json 失败（忽略）：${shortError(error)}`)
        }
      }
      const verifyRun = await runFile(execFileImpl, targetBinary, ['--version'], {
        env: buildChildEnv({ command: targetBinary }, { NO_COLOR: '1' }),
        timeout: probeTimeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      })
      if (verifyRun.code !== 0) {
        let restored = false
        try {
          rmSync(targetBinary, { force: true })
          if (hadTarget) {
            renameSync(backup, targetBinary)
            restored = true
          }
        } catch {
          /* ignore */
        }
        throw new Error(
          `新版本 Claude Code 无法运行${restored ? '，已恢复旧版本' : ''}：${shortError(
            verifyRun.stderr || verifyRun.stdout || messageOf(verifyRun.error) || `退出码 ${verifyRun.code}`,
          )}`,
        )
      }
      try {
        rmSync(backup, { force: true })
      } catch {
        /* ignore */
      }
      current.detail = '刷新 CLI 状态…'
      current.updatedAt = now()
      try {
        const engines = await checkAll()
        cache = { date: localDateKey(now()), checkedAt: now(), engines }
        generation += 1
        persist()
      } catch (error) {
        log?.warn?.(`升级后刷新 CLI 状态失败：${shortError(error)}`)
      }
      current.state = 'done'
      current.phase = 'done'
      current.detail = `已升级到 ${version}`
    } catch (error) {
      current.state = 'failed'
      current.phase = 'failed'
      current.error = shortError(error, 300)
    } finally {
      if (stagingDir !== '') {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      current.endedAt = now()
      current.updatedAt = now()
      log?.info?.(`CLI ${current.action} claude ${current.state}${current.error ? `：${current.error}` : ''}`)
    }
  }

  /** 当前任务结束后自动启动下一个排队任务。 */
  function drainQueue() {
    if (job !== null && job.state === 'running') return
    const next = queuedJobs.shift()
    if (next === undefined) return
    startJob(next.engine, next.action)
  }

  /** 启动安装/升级任务；只接受引擎与动作枚举，命令由宿主按平台固定构造。 */
  function startJob(engine, action) {
    if (!CLI_ENGINE_IDS.includes(engine) || (action !== 'install' && action !== 'upgrade')) {
      return { ok: false, error: 'invalid-request' }
    }
    if (job !== null && job.state === 'running') {
      // 同一个引擎同一时间只能有一个任务；其它引擎排队，等当前任务结束后自动开始。
      if (job.engine === engine || queuedJobs.some((item) => item.engine === engine)) {
        return { ok: false, error: 'busy' }
      }
      queuedJobs.push({ engine, action })
      return { ok: true, queued: true, job: { ...job } }
    }
    const usesCustomAntigravityUpgrade = engine === 'antigravity' && action === 'upgrade'
    let usesCustomClaude = false
    if (engine === 'claude') {
      try {
        const custom = claudeCustomTarget(resolveEntry('claude'), {
          home,
          platform,
          allowFresh: action === 'install',
        })
        usesCustomClaude = custom !== null && CLAUDE_PLATFORM_KEYS[`${platform}-${arch}`] !== undefined
      } catch {
        usesCustomClaude = false
      }
    }
    const usesCustomUpgrade = usesCustomAntigravityUpgrade || usesCustomClaude
    let plan = null
    if (!usesCustomUpgrade) {
      try {
        plan = buildPlan(engine, action)
      } catch (error) {
        return { ok: false, error: 'unavailable', message: shortError(error) }
      }
    }
    const current = {
      id: `cli-${++jobSeq}`,
      engine,
      action,
      state: 'running',
      phase: 'start',
      startedAt: now(),
      updatedAt: now(),
      endedAt: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      detail: '',
      error: null,
      output: '',
    }
    job = current
    if (plan === null) {
      const run = usesCustomAntigravityUpgrade ? runAntigravityUpgrade(current) : runClaudeDownload(current)
      void run.finally(() => {
        try {
          drainQueue()
        } catch (error) {
          log?.warn?.(`启动下一个 CLI 任务失败：${shortError(error)}`)
        }
      })
      return { ok: true, job: { ...current } }
    }
    const baseEnv = buildChildEnv(plan, { NO_COLOR: '1', FORCE_COLOR: '0' })
    const jobEnv = applySystemProxyEnv(baseEnv, systemProxy())
    let outputTail = ''
    const onOutput = (text) => {
      outputTail = `${outputTail}${text}`.slice(-8000)
      const line = lastOutputLine(text)
      if (line !== '') current.detail = line
      current.output = clip(sanitize(outputTail.trim()), 2000)
      current.updatedAt = now()
    }
    void (async () => {
      let result
      try {
        result = await runFile(
          execFileImpl,
          plan.command,
          plan.args,
          {
            env: jobEnv,
            timeout: jobTimeoutMs,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          },
          { onStdout: onOutput, onStderr: onOutput },
        )
      } catch (error) {
        result = { code: -1, error, stdout: '', stderr: '' }
      }
      current.output = clip(sanitize(`${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()), 2000)
      if (result.code === 0) {
        current.phase = 'verify'
        current.updatedAt = now()
        try {
          const engines = await checkAll()
          cache = { date: localDateKey(now()), checkedAt: now(), engines }
          generation += 1
          persist()
        } catch (error) {
          log?.warn?.(`安装后刷新 CLI 状态失败：${shortError(error)}`)
        }
        current.state = 'done'
        current.phase = 'done'
      } else {
        current.state = 'failed'
        current.phase = 'failed'
        current.error = shortError(
          result.stderr || result.stdout || messageOf(result.error) || `退出码 ${result.code}`,
          300,
        )
      }
      current.endedAt = now()
      current.updatedAt = now()
      log?.info?.(`CLI ${action} ${engine} ${current.state}${current.error ? `：${current.error}` : ''}`)
      try {
        drainQueue()
      } catch (error) {
        log?.warn?.(`启动下一个 CLI 任务失败：${shortError(error)}`)
      }
    })()
    return { ok: true, job: { ...current } }
  }

  return {
    status,
    startJob,
    job: () => (job !== null ? { ...job } : null),
  }
}
