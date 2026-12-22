/**
 * ACP 分帧转码中转（shim）。
 *
 * 上游（@deepseek-ai/dsh-subagent-acp）用 NDJSON 分帧；agy acp 只对 Content-Length
 * 分帧有响应。这里两侧各用各的帧格式，逐条转发 JSON-RPC 消息，并做三件 provider
 * 静态配置做不到的事：
 *
 *   1. 按设置文件注入 `--model`（'follow' 时不传；值必须匹配 [A-Za-z0-9._-]）
 *   2. 拦截 agy 发来的 `session/request_permission`，按设置的 permission 直接应答
 *   3. 按 DSH 会话 id 做会话粘滞：拦截 `session/new` 并先用 `session/load` 续接上次
 *      agy 对话（`fresh=true` 时跳过），同时丢弃 load 重放的历史 `session/update`
 *
 * 诊断日志（antigravity-acp.log）默认关闭，仅在设置 `acpLog: true` 或环境变量
 * `ANTIGRAVITY_ACP_LOG=1` 时启用，且写盘前复用 live-log.mjs 的脱敏规则。
 *
 * 不碰认证：不调用 authenticate、不读不写凭据、不改 agy 文件。会话建立是否成功完全
 * 取决于 agy 自身的静默登录，失败就让它失败，由上层交回主会话处理。
 */

import { spawn } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import {
  buildAskMcpServer,
  isAskMcpPermission as isAskPermission,
  withAskMcpServers as injectAskMcpServers,
} from './ask-inject.mjs'
import { buildChildEnv } from './engines.mjs'
import { createLiveLog, promptTextOf, sanitize } from './live-log.mjs'
import { isExecutableFile, spawnGroupOptions, terminateProcessTree } from './platform.mjs'
import { SAFE_MODEL_RE, agyExecutable, liveLogPath, loadSettings, readSessionOverride, settingsPath, suppressAgyUpdateCheck } from './settings.mjs'

function frame(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return `Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n\r\n${text}`
}

const globalSettings = loadSettings()
const override = readSessionOverride()
const agyPath = () => {
  // 宿主进程里有完整 PATH；shim 子进程可能拿到不同的环境，优先用宿主解析出的绝对路径。
  const fromHost =
    typeof override?.agyPath === 'string' && override.agyPath !== '' && isExecutableFile(override.agyPath)
      ? override.agyPath
      : ''
  return fromHost !== '' ? fromHost : agyExecutable()
}
const settings = {
  ...globalSettings,
  ...(override === undefined
    ? {}
    : { enabled: override.enabled, permission: override.permission, model: override.model }),
}

// ── 诊断日志：默认关闭；开启后脱敏再落盘，排障用 ──────────────────────────────
const LOG_MAX_BYTES = 2 * 1024 * 1024
const envAcpLog = String(process.env.ANTIGRAVITY_ACP_LOG ?? '').trim().toLowerCase()
const acpLogEnabled = settings.acpLog === true || envAcpLog === '1' || envAcpLog === 'true'
let logTarget
if (acpLogEnabled) {
  try {
    logTarget = join(dirname(settingsPath()), 'antigravity-acp.log')
  } catch {
    logTarget = undefined
  }
}

function trace(label, payload) {
  if (!acpLogEnabled || logTarget === undefined) return
  try {
    mkdirSync(dirname(logTarget), { recursive: true })
    try {
      if (statSync(logTarget).size > LOG_MAX_BYTES) truncateSync(logTarget, 0)
    } catch {
      /* 文件还不存在 */
    }
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
    const clean = sanitize(raw)
    appendFileSync(logTarget, `${new Date().toISOString()} ${label} ${clean.slice(0, 1200)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 日志失败不影响协议 */
  }
}

trace('settings', {
  enabled: settings.enabled,
  permission: settings.permission,
  model: settings.model,
  sessionOverride: override !== undefined,
})
if (settings.enabled !== true) {
  process.stderr.write('[antigravity-subagent] 设置中已关闭，shim 不启动 agy\n')
  process.exit(2)
}

// 实时进度日志：旁路观察 agy 的 session/update，写失败就静默停写，不影响转发。
const live = createLiveLog({
  path: liveLogPath(),
  enabled: settings.liveLog !== false,
  runTag: typeof override?.runTag === 'string' ? override.runTag : '',
})
const startedAt = Date.now()

// ── 子代理问主 agent：只在本轮 ACP 会话里临时挂一个本地 HTTP MCP ─────────────
// 令牌只在本次启动的 override 文件里出现（host 写入，读完即删），不进 agy 命令行。
const askMcp = override?.askUrl && override?.askToken
  ? buildAskMcpServer({ url: override.askUrl, token: override.askToken })
  : null

function withAskMcpServers(params) {
  return askMcp === null ? params : injectAskMcpServers(params, askMcp)
}

const argv = []
if (settings.model !== 'follow') {
  if (SAFE_MODEL_RE.test(settings.model)) {
    argv.push('--model', settings.model)
  } else {
    trace('invalid-model', { model: settings.model })
    live.event('警告', `忽略非法模型名：${settings.model}`)
  }
}
argv.push('acp')

// ── 会话粘滞：下一次调用接着上一轮对话，便于与 agy 继续讨论 ──────────────────
//
// 官方 provider 每次激活都 initialize → session/new → prompt，拿不到也用不上旧的
// sessionId；而 agy 自己声明了 loadSession。所以这里拦下上游的 session/new，先按
// 会话 id 尝试 session/load 恢复上次会话，成功就把 load 的结果当作 new 的响应，
// 上游后续的 prompt 自然落在旧会话里。失败（没有记录或 agy 拒绝）就原样转发 new。
//
// 键取会话级覆盖文件里的 sid：同一次交谈里多次委派才共享上下文，跨会话不串。
const SESSION_KEY = typeof override?.sid === 'string' && override.sid !== '' ? override.sid : 'default'
const sessionStatePath = () => join(dirname(settingsPath()), 'antigravity-sessions.json')

function readSessions() {
  try {
    const raw = JSON.parse(readFileSync(sessionStatePath(), 'utf8'))
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

function saveSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  try {
    const all = readSessions()
    all[SESSION_KEY] = { sessionId, at: Date.now() }
    const target = sessionStatePath()
    mkdirSync(dirname(target), { recursive: true })
    // 原子写：多会话并发时各自写临时文件再 rename，避免互相覆盖出半截 JSON。
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(all), { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temp, target)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* ignore */
      }
      throw error
    }
  } catch {
    /* 记录失败不影响本次对话 */
  }
}

let internalSeq = 900000
let pendingLoad = null
// load 之后 agy 会把历史消息当 session/update 重放一遍；上游 provider 会把它们
// 折进本轮输出（症状：回答变成「PING-OKPING-OK」）。所以从 load 响应到上游发出
// 本轮 session/prompt 之间的 update 一律丢弃，不进上游、也不进实时日志。
let suppressHistory = false

trace('spawn', { agy: agyPath(), argv, cwd: process.cwd() })
// 先压掉 agy 的更新检查，避免它 fork 的更新子进程在 Windows 上弹出 Windows Terminal。
suppressAgyUpdateCheck()
const child = spawn(agyPath(), argv, {
  cwd: process.cwd(),
  stdio: ['pipe', 'pipe', 'inherit'],
  // 剥离 ELECTRON_RUN_AS_NODE，避免通过 Electron-as-Node 启动 shim 时把该标志透传给 agy 及其子进程。
  env: buildChildEnv(null),
  ...spawnGroupOptions(),
})

live.event('启动', `agy pid=${child.pid ?? '?'} model=${settings.model} permission=${settings.permission}`)

// 无活动看门狗：agy 干活时 ACP 报文持续流出，连续 STALL_MS 没有任何报文才判定卡死。
let lastActivity = Date.now()
const STALL_MS = 8 * 60 * 1000
let shuttingDown = false

child.on('error', (error) => {
  trace('agy-error', String(error?.message ?? error))
  live.event('错误', `无法启动 agy：${error?.message ?? error}`)
  process.stderr.write(`[antigravity-subagent] 无法启动 agy：${error?.message ?? error}\n`)
  process.exit(3)
})

child.on('exit', (code, signal) => {
  trace('agy-exit', { code, signal })
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
  live.event('退出', `code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''} 用时 ${seconds}s`)
  // 主动停机中由 shutdown 等待整个进程组清干净后统一退出，避免提前退出留下孙进程。
  if (shuttingDown) return
  process.exit(typeof code === 'number' ? code : signal ? 1 : 0)
})

// DSH 关闭 / 卸载时 provider 会结束 shim；这里保证 agy 及其派生子进程组跟着退出，不留孤儿。
function killChildSync() {
  void terminateProcessTree(child, { sync: true })
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  // DSH disposeGraceMs 默认 3000ms：POSIX 给 1200ms TERM 宽限后升级 SIGKILL，最迟 ~1.7s 内退出。
  void terminateProcessTree(child, {
    graceMs: 1200,
    hardTimeoutMs: 500,
    onDone: () => process.exit(exitCode),
  })
}

const MAX_PROTOCOL_BUFFER = 32 * 1024 * 1024
function abortProtocol(message) {
  try {
    live.event('警告', `协议数据超出安全上限：${message}`)
    process.stderr.write(`[antigravity-subagent] ${message}\n`)
  } catch {
    /* ignore */
  }
  shutdown(5)
}

process.on('exit', killChildSync)
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

const stallTimer = setInterval(() => {
  if (Date.now() - lastActivity > STALL_MS) {
    trace('stall-timeout', { idleMs: Date.now() - lastActivity })
    live.event('警告', `agy 超过 ${Math.round(STALL_MS / 60000)} 分钟无任何 ACP 报文，按卡死终止`)
    process.stderr.write('[antigravity-subagent] agy 长时间无输出，按卡死终止\n')
    shutdown(4)
  }
}, 30_000)
if (typeof stallTimer.unref === 'function') stallTimer.unref()

// ── 上游 → agy：NDJSON 收，Content-Length 发 ────────────────────────────────
let inbound = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  inbound += chunk
  for (;;) {
    const nl = inbound.indexOf('\n')
    if (nl < 0) break
    const line = inbound.slice(0, nl).trim()
    inbound = inbound.slice(nl + 1)
    if (line === '') continue
    trace('up->agy', line)
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue // 非法行直接丢弃，协议由上游保证
    }
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      (parsed.method === 'session/new' || parsed.method === 'session/load')
    ) {
      parsed.params = withAskMcpServers(parsed.params)
    }
    // 先试恢复上次会话；成功就不再把 new 发下去。
    if (parsed !== null && typeof parsed === 'object' && parsed.method === 'session/prompt') {
      // 本轮 prompt 开始，历史重放结束；在转发给 agy 前把任务正文记到实时过程日志（位于 [启动] 之后）。
      suppressHistory = false
      const taskText = promptTextOf(parsed.params?.prompt)
      if (taskText !== '') live.event('任务', taskText)
    }
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.method === 'session/new' &&
      parsed.id !== undefined &&
      pendingLoad === null
    ) {
      const saved = readSessions()[SESSION_KEY]
      const resumable =
        override?.resume !== false &&
        saved !== null &&
        typeof saved === 'object' &&
        typeof saved.sessionId === 'string' &&
        saved.sessionId !== ''
      if (resumable) {
        internalSeq += 1
        pendingLoad = { upstreamId: parsed.id, internalId: internalSeq, params: parsed.params }
        try {
          child.stdin.write(
            frame({
              jsonrpc: '2.0',
              id: internalSeq,
              method: 'session/load',
              params: { ...(parsed.params ?? {}), sessionId: saved.sessionId },
            }),
          )
          continue
        } catch {
          pendingLoad = null
        }
      }
    }
    try {
      child.stdin.write(frame(parsed))
    } catch {
      /* 子进程已退出时丢弃这一条 */
    }
  }
  if (inbound.length > MAX_PROTOCOL_BUFFER) abortProtocol(`上游单条 NDJSON 超过 ${MAX_PROTOCOL_BUFFER / 1024 / 1024}MB`)
})
process.stdin.on('end', () => {
  try {
    child.stdin.end()
  } catch {
    /* ignore */
  }
  // 给 agy 一点 flush 时间；之后走进程组回收，保证在 DSH 的 disposeEofGraceMs (6000ms) 内干净退出。
  const timer = setTimeout(() => {
    shutdown(0)
  }, 1000)
  if (typeof timer.unref === 'function') timer.unref()
})

// ── agy → 上游：Content-Length 收，NDJSON 发 ────────────────────────────────
let outbound = Buffer.alloc(0)
child.stdout.on('data', (chunk) => {
  lastActivity = Date.now()
  outbound = Buffer.concat([outbound, chunk])
  drain()
})

function drain() {
  for (;;) {
    const head = outbound.indexOf('\r\n\r\n')
    if (head < 0) {
      if (outbound.length > MAX_PROTOCOL_BUFFER) abortProtocol(`agy 的 ACP 帧头超过 ${MAX_PROTOCOL_BUFFER / 1024 / 1024}MB`)
      return
    }
    const header = outbound.subarray(0, head).toString('ascii')
    const match = /content-length:\s*(\d+)/i.exec(header)
    if (match === null) {
      outbound = outbound.subarray(head + 4)
      continue
    }
    const length = Number(match[1])
    if (!Number.isFinite(length) || length < 0 || length > MAX_PROTOCOL_BUFFER) {
      abortProtocol(`agy 的 Content-Length 非法或超过 ${MAX_PROTOCOL_BUFFER / 1024 / 1024}MB`)
    }
    const start = head + 4
    if (outbound.length < start + length) return
    const body = outbound.subarray(start, start + length).toString('utf8')
    outbound = outbound.subarray(start + length)
    dispatch(body)
  }
}

function dispatch(body) {
  let message
  try {
    message = JSON.parse(body)
  } catch {
    return
  }

  // session/load 的响应：成功就当上游 session/new 的结果回给 provider；失败回退真正的 new。
  if (pendingLoad !== null && message && message.id === pendingLoad.internalId) {
    const result = message.result
    const loaded =
      result !== null && typeof result === 'object' && typeof result.sessionId === 'string' ? result.sessionId : ''
    if (loaded !== '') {
      saveSessionId(loaded)
      suppressHistory = true
      live.event('续接', `沿用上次会话 ${loaded.slice(0, 8)}…`)
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: pendingLoad.upstreamId, result })}\n`)
    } else {
      trace('load-fallback', JSON.stringify(message.error ?? null).slice(0, 200))
      try {
        child.stdin.write(
          frame({ jsonrpc: '2.0', id: pendingLoad.upstreamId, method: 'session/new', params: pendingLoad.params ?? {} }),
        )
      } catch {
        /* ignore */
      }
    }
    pendingLoad = null
    return
  }

  // load 期间与 load 之后的历史重放：丢弃，别让上游折进本轮输出。
  if ((suppressHistory || pendingLoad !== null) && message && message.method === 'session/update') {
    trace('history-dropped', body.slice(0, 160))
    return
  }

  // 首次建立的会话也记下来，供下一次续接。
  if (message && message.result !== null && typeof message.result === 'object' && typeof message.result.sessionId === 'string') {
    saveSessionId(message.result.sessionId)
  }

  // 权限请求由 shim 就地应答，不再转给 provider —— 否则就是它的静态 permission 说了算。
  if (message && message.method === 'session/request_permission' && message.id !== undefined) {
    const options = Array.isArray(message.params?.options) ? message.params.options : []
    const askPermission = askMcp !== null && isAskPermission(message.params)
    const picked =
      settings.permission === 'allow' || askPermission
        ? options.find((option) => option?.kind === 'allow_once' || option?.kind === 'allow_always')
        : undefined
    trace('permission', {
      policy: settings.permission,
      askMcp: askPermission,
      kinds: options.map((option) => option?.kind),
      decision: picked === undefined ? 'cancelled' : 'selected',
    })
    const result =
      picked === undefined
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: picked.optionId } }
    live.permission({
      // agy 的 toolCall.title 是整条命令全文，名字优先取 name；live-log 里再截断。
      tool: message.params?.toolCall?.name ?? message.params?.toolCall?.title,
      policy: settings.permission,
      decision: picked === undefined ? 'cancelled' : 'selected',
    })
    try {
      child.stdin.write(frame({ jsonrpc: '2.0', id: message.id, result }))
    } catch {
      /* ignore */
    }
    return
  }

  live.update(message)
  trace('agy->up', body)
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
