/**
 * 三个外部子代理 CLI 的安装检查与一键安装/升级。
 *
 * - 每天第一次查询时真正检查一次：本机是否安装（跑 --version）、官方源最新版本；
 *   结果落盘到 $DSH_HOME/multi-subagent-cli-check.json，当天后续查询直接复用。
 * - 安装/升级只接受固定引擎枚举与固定命令（官方安装脚本 / agy update / claude update /
 *   npm install -g @openai/codex@latest），不接受任何来自请求的命令、参数或 URL。
 * - 同一时间只允许一个安装/升级任务；任务状态只存在宿主内存里，客户端轮询查询。
 */

import { execFile as defaultExecFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { buildChildEnv, resolveClaudeCommand, resolveCodexCommand } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { collectSearchDirs, isExecutableFile, isRegularFile, pathOpsFor } from './platform.mjs'
import { agyExecutable, messageOf, stateDir, suppressAgyUpdateCheck } from './settings.mjs'
import {
  applySystemProxyEnv,
  detectSystemProxy,
  fetchTextViaProxy,
  shouldBypassProxy,
} from './system-proxy.mjs'

export const CLI_ENGINE_IDS = ['antigravity', 'codex', 'claude']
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
 */
export function createCliManager(options = {}) {
  const platform = options.platform ?? process.platform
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

  let cache = readCache()
  let inflightCheck = null
  let job = null
  let jobSeq = 0
  let generation = 0

  function readCache() {
    if (typeof stateFile !== 'string' || stateFile === '') return null
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return null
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
      return await fetchTextViaProxy(url, proxy, {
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
    try {
      if (engine === 'antigravity') {
        const changelog = await fetchText(AGY_CHANGELOG_URL)
        const match = changelog.match(/^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m)
        if (match) return { latest: match[1], error: null }
        const html = await fetchText(AGY_UPDATER_URL)
        const fallback = html.match(/Stable Version:\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
        if (fallback) return { latest: fallback[1], error: null }
        return { latest: null, error: '无法解析最新版本' }
      }
      const data = JSON.parse(await fetchText(NPM_LATEST_URLS[engine]))
      const version = typeof data?.version === 'string' ? data.version.trim() : ''
      if (/^\d+\.\d+\.\d+/.test(version)) return { latest: version, error: null }
      return { latest: null, error: '无法解析最新版本' }
    } catch (error) {
      log?.warn?.(`检查 ${CLI_NAMES[engine]} 最新版本失败：${shortError(error)}`)
      return { latest: null, error: '查询最新版本失败' }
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
    }
  }

  /**
   * 当天已检查过就直接返回缓存；否则真正检查一次。
   * 并发调用共享同一次检查；检查失败时保留旧缓存，让界面能显示上次结果。
   */
  async function status({ force = false, cacheOnly = false } = {}) {
    const today = localDateKey(now())
    if (!force && cache !== null && cache.date === today) return snapshot()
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

  /** 启动安装/升级任务；只接受引擎与动作枚举，命令由宿主按平台固定构造。 */
  function startJob(engine, action) {
    if (!CLI_ENGINE_IDS.includes(engine) || (action !== 'install' && action !== 'upgrade')) {
      return { ok: false, error: 'invalid-request' }
    }
    if (job !== null && job.state === 'running') return { ok: false, error: 'busy' }
    let plan
    try {
      plan = buildPlan(engine, action)
    } catch (error) {
      return { ok: false, error: 'unavailable', message: shortError(error) }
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
    const baseEnv = buildChildEnv(plan, { NO_COLOR: '1', FORCE_COLOR: '0' })
    const jobEnv = applySystemProxyEnv(baseEnv, systemProxy())
    // agy 更新会边下边写同目录的 .new，轮询文件大小即可给出下载进度（无需改 agy）。
    let stagingWatcher = null
    if (engine === 'antigravity' && action === 'upgrade' && typeof plan.command === 'string') {
      let stagingFile = ''
      try {
        stagingFile = join(dirname(plan.command), '.new')
      } catch {
        stagingFile = ''
      }
      if (stagingFile !== '') {
        const sample = () => {
          try {
            const size = statSync(stagingFile).size
            if (Number.isFinite(size) && size > 0 && size !== current.downloadedBytes) {
              current.downloadedBytes = size
              if (current.phase === 'start') current.phase = 'download'
              current.updatedAt = now()
            }
          } catch {
            /* .new 尚未创建或已改名 */
          }
        }
        stagingWatcher = setInterval(sample, 400)
        if (typeof stagingWatcher.unref === 'function') stagingWatcher.unref()
      }
    }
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
        result = await runFile(execFileImpl, plan.command, plan.args, {
          env: jobEnv,
          timeout: jobTimeoutMs,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        }, { onStdout: onOutput, onStderr: onOutput })
      } catch (error) {
        result = { code: -1, error, stdout: '', stderr: '' }
      } finally {
        if (stagingWatcher !== null) clearInterval(stagingWatcher)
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
    })()
    return { ok: true, job: { ...current } }
  }

  return {
    status,
    startJob,
    job: () => (job !== null ? { ...job } : null),
  }
}
