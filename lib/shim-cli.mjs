/**
 * Lightweight ACP server for the Codex / Claude Code CLIs.
 *
 * DSH 的 @deepseek-ai/dsh-subagent-acp 只做 initialize → session/new → session/prompt，
 * 我们在这里直接实现这三步，把本机 CLI 的 JSON 流翻译成 ACP session/update（DSH 只收集
 * agent_message_chunk 的文本）并写同一份 antigravity-live.log 供工具卡片查看。
 *
 * 用法：node shim-cli.mjs <codex|claude>
 * 设置来自 antigravity-subagent.json + 每次启动前写入的 antigravity-session-override.json。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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

import { askChildEnv, claudeAskArgs, codexAskArgs } from './ask-inject.mjs'
import { buildChildEnv, engineModelOf, engineEffortOf, resolveCommandFromOverride, resolveEngineCommand } from './engines.mjs'
import { createLiveLog, promptTextOf, sanitize } from './live-log.mjs'
import { spawnGroupOptions, terminateProcessTree } from './platform.mjs'
import {
  askConfigPath,
  isValidEngine,
  loadSettings,
  liveLogPath,
  readSessionOverride,
  settingsPath,
} from './settings.mjs'

const argvEngine = String(process.argv[2] ?? '').trim()
const globalSettings = loadSettings()
const override = readSessionOverride()
const engine = isValidEngine(argvEngine) ? argvEngine : override?.engine ?? globalSettings.engine ?? 'antigravity'
if (engine !== 'codex' && engine !== 'claude') {
  process.stderr.write('[antigravity-subagent] shim-cli 只支持 codex / claude 引擎\n')
  process.exit(2)
}

const settings = {
  ...globalSettings,
  ...(override === undefined ? {} : { enabled: override.enabled, permission: override.permission }),
}
if (settings.enabled !== true) {
  process.stderr.write(`[antigravity-subagent] 设置中已关闭，${engine} shim 不启动\n`)
  process.exit(2)
}

const model = override !== undefined ? override.model : engineModelOf(globalSettings, engine)
const effort = override !== undefined ? override.effort : engineEffortOf(globalSettings, engine)
const permission = settings.permission === 'allow' ? 'allow' : 'reject'

// 子代理问主 agent：本轮临时挂一个 MCP；令牌只在子进程 env（codex）或 0600 临时配置（claude）里，不进 argv。
const ask = override?.askUrl && override?.askToken && override?.askId
  ? { url: override.askUrl, token: override.askToken, configPath: askConfigPath(override.askId) }
  : undefined
/** 只给该 MCP 工具放行；Codex 的问答服务本身只读，不授予文件或命令权限。 */
function pushCodexAskArgs(argv) {
  if (ask === undefined) return
  argv.push(...codexAskArgs({ url: ask.url }))
}

// ── 脱敏诊断日志（acpLog 开关，路径与 agy 共用） ─────────────────────────────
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
    appendFileSync(logTarget, `${new Date().toISOString()} [${engine}] ${label} ${clean.slice(0, 1200)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 日志失败不影响协议 */
  }
}

const live = createLiveLog({
  path: liveLogPath(),
  enabled: settings.liveLog !== false,
  runTag: typeof override?.runTag === 'string' ? override.runTag : '',
})
const startedAt = Date.now()
let lastActivity = Date.now()

// ── 会话粘滞：按 DSH 会话 id + engine 分开记，避免两个引擎串会话 ───────────────
const SESSION_KEY_BASE = typeof override?.sid === 'string' && override.sid !== '' ? override.sid : 'default'
const SESSION_KEY = `${SESSION_KEY_BASE}::${engine}`
const resumeAllowed = override?.resume !== false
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

function forgetSessionId() {
  try {
    const all = readSessions()
    if (all[SESSION_KEY] === undefined) return
    delete all[SESSION_KEY]
    const target = sessionStatePath()
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(all), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, target)
  } catch {
    /* ignore */
  }
}

// ── 极简 JSON-RPC over NDJSON ────────────────────────────────────────────────
const ACP_SESSION_ID = randomUUID()
const MAX_PROTOCOL_BUFFER = 32 * 1024 * 1024
let promptState = null
let activeChild = null
let stallTimer = null

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    /* stdout closed */
  }
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function sendText(state, text) {
  if (promptState !== state || state.finished || typeof text !== 'string' || text === '') return
  state.sentText = true
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: ACP_SESSION_ID,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  })
}

function finishPrompt(state, stopReason) {
  if (!state || state.finished) return
  state.finished = true
  respond(state.id, { stopReason })
  trace('prompt-finished', { stopReason })
  if (promptState === state) promptState = null
}

let shuttingDown = false
/**
 * 已发起、尚未结束的进程组终止任务。
 * cancelActive 会先把 activeChild 置空再异步回收；若此时紧接着收到 stdin end / SIGTERM，
 * shutdown 不能因为 activeChild 为空就立刻 process.exit，否则 TERM → SIGKILL 的升级会被丢掉。
 */
const terminating = new Map()

function killTree(child, { sync = false, onDone } = {}) {
  const task = terminateProcessTree(child, {
    sync,
    graceMs: 1200,
    hardTimeoutMs: 500,
    onDone,
  })
  if (sync) return task
  terminating.set(child, task)
  const forget = () => {
    if (terminating.get(child) === task) terminating.delete(child)
  }
  task.then(forget, forget)
  return task
}

function cancelActive({ onDone } = {}) {
  const state = promptState
  if (state !== null) finishPrompt(state, 'cancelled')
  if (activeChild !== null) {
    const child = activeChild
    activeChild = null
    void killTree(child)
  }
  const pending = [...terminating.values()]
  if (pending.length === 0) {
    onDone?.()
  } else {
    void Promise.allSettled(pending).then(() => onDone?.())
  }
  return Promise.resolve()
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  // DSH disposeGraceMs 默认 3000ms：等子进程组 TERM → 1200ms 升级 SIGKILL 完成后退出（最迟 ~1.7s）。
  void cancelActive({ onDone: () => process.exit(exitCode) })
}

function summarizeInput(input) {
  if (input === null || input === undefined) return ''
  try {
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    return text.length > 300 ? `${text.slice(0, 300)}…` : text
  } catch {
    return ''
  }
}

function recordUsage(used) {
  const number = Number(used)
  if (Number.isFinite(number) && number > 0) live.event('用量', `${Math.round(number)} / 0`)
}

// ── Claude Code stream-json ─────────────────────────────────────────────────
function handleClaudeEvent(state, attempt, event) {
  if (event === null || typeof event !== 'object') return
  trace('claude-event', event)

  if (event.type === 'system' && event.subtype === 'init') {
    if (typeof event.session_id === 'string') saveSessionId(event.session_id)
    return
  }
  if (event.type === 'stream_event') {
    const streamed = event.event
    if (
      streamed &&
      streamed.type === 'content_block_delta' &&
      streamed.delta &&
      streamed.delta.type === 'text_delta' &&
      typeof streamed.delta.text === 'string'
    ) {
      attempt.streamedText = true
      sendText(state, streamed.delta.text)
    }
    return
  }
  if (event.type === 'assistant') {
    const content = event.message && Array.isArray(event.message.content) ? event.message.content : []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'thinking' && typeof block.thinking === 'string') live.event('思考', block.thinking)
      else if (block.type === 'tool_use') {
        const name = typeof block.name === 'string' && block.name !== '' ? block.name : 'tool'
        const arg = summarizeInput(block.input)
        live.event('工具', arg === '' ? name : `${name}: ${arg}`)
        if (typeof block.id === 'string') attempt.tools.set(block.id, name)
      } else if (block.type === 'text' && typeof block.text === 'string' && !attempt.streamedText) {
        // 某些版本不吐 stream_event：退回整条 assistant 文本，但避免与增量重复。
        sendText(state, block.text)
      }
    }
    return
  }
  if (event.type === 'user') {
    const content = event.message && Array.isArray(event.message.content) ? event.message.content : []
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'tool_result') continue
      const name = attempt.tools.get(block.tool_use_id) || 'tool'
      live.event('状态', `${name} → ${block.is_error === true ? 'failed' : 'completed'}`)
    }
    return
  }
  if (event.type === 'result') {
    if (typeof event.session_id === 'string') saveSessionId(event.session_id)
    const usage = event.usage
    if (usage && typeof usage === 'object') {
      const total =
        (Number(usage.input_tokens) || 0) +
        (Number(usage.output_tokens) || 0) +
        (Number(usage.cache_read_input_tokens) || 0) +
        (Number(usage.cache_creation_input_tokens) || 0)
      recordUsage(total)
    }
    const success = event.subtype === 'success' && event.is_error !== true
    if (success) {
      if (!state.sentText && typeof event.result === 'string' && event.result.trim() !== '') {
        sendText(state, event.result)
      }
      attempt.terminal = { ok: true }
    } else {
      const reason =
        typeof event.result === 'string' && event.result.trim() !== ''
          ? event.result
          : event.subtype || 'Claude Code 运行失败'
      live.event('错误', reason)
      attempt.terminal = { ok: false }
    }
  }
}

// ── Codex `exec --json` ─────────────────────────────────────────────────────
function codexItemName(item) {
  const type = typeof item?.type === 'string' ? item.type : 'tool'
  if (type === 'command_execution') return 'command'
  if (type === 'file_change') return 'file_change'
  if (type === 'mcp_tool_call') return typeof item?.tool === 'string' && item.tool !== '' ? item.tool : 'mcp_tool'
  if (type === 'web_search') return 'web_search'
  if (type === 'collab_tool_call') return 'collab_tool_call'
  return type
}

function codexItemBrief(item) {
  if (!item || typeof item !== 'object') return ''
  if (typeof item.command === 'string') return summarizeInput(item.command)
  if (typeof item.query === 'string') return summarizeInput(item.query)
  if (Array.isArray(item.changes)) return summarizeInput(item.changes.map((change) => change?.path).filter(Boolean))
  if (item.arguments !== undefined) return summarizeInput(item.arguments)
  return ''
}

function handleCodexEvent(state, attempt, event) {
  if (event === null || typeof event !== 'object') return
  trace('codex-event', event)
  const type = typeof event.type === 'string' ? event.type : ''

  if (type === 'thread.started') {
    if (typeof event.thread_id === 'string') saveSessionId(event.thread_id)
    return
  }
  if (type === 'turn.completed') {
    const usage = event.usage
    if (usage && typeof usage === 'object') {
      const total =
        Number.isFinite(usage.total_tokens)
          ? usage.total_tokens
          : (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0)
      recordUsage(total)
    }
    attempt.terminal = { ok: true }
    return
  }
  if (type === 'turn.failed') {
    const message =
      typeof event.error?.message === 'string' ? event.error.message : typeof event.message === 'string' ? event.message : 'Codex 运行失败'
    live.event('错误', message)
    attempt.terminal = { ok: false }
    return
  }
  if (type === 'error') {
    const message = typeof event.message === 'string' ? event.message : 'Codex 运行错误'
    live.event('警告', message)
    return
  }
  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = event.item
    if (!item || typeof item !== 'object') return
    const id = typeof item.id === 'string' ? item.id : ''
    const itemType = typeof item.type === 'string' ? item.type : ''
    if (itemType === 'error') {
      if (type === 'item.completed') {
        const message = typeof item.message === 'string' ? item.message : 'Codex 运行错误'
        live.event('错误', message)
      }
      return
    }
    if (itemType === 'agent_message') {
      if (type === 'item.completed' && typeof item.text === 'string') sendText(state, item.text)
      return
    }
    if (itemType === 'reasoning') {
      if (type === 'item.completed' && typeof item.text === 'string') live.event('思考', item.text)
      return
    }
    if (itemType === 'todo_list') {
      if (type === 'item.completed') {
        const first = Array.isArray(item.items) ? item.items.find((entry) => typeof entry?.text === 'string') : null
        if (first) live.event('计划', first.text)
      }
      return
    }
    if (type === 'item.started' && !attempt.tools.has(id)) {
      attempt.tools.set(id, codexItemName(item))
      const brief = codexItemBrief(item)
      live.event('工具', brief === '' ? codexItemName(item) : `${codexItemName(item)}: ${brief}`)
      return
    }
    if (type === 'item.completed') {
      const name = attempt.tools.get(id) || codexItemName(item)
      if (!attempt.tools.has(id)) {
        const brief = codexItemBrief(item)
        live.event('工具', brief === '' ? name : `${name}: ${brief}`)
        attempt.tools.set(id, name)
      }
      const status = typeof item.status === 'string' && item.status !== '' ? item.status : 'completed'
      live.event('状态', `${name} → ${status}`)
    }
  }
}

// ── 启动一次 CLI 运行 ───────────────────────────────────────────────────────
function buildArgs(resumeId) {
  if (engine === 'codex') {
    const argv = ['exec']
    if (resumeId) {
      argv.push('resume')
      argv.push('--json', '--skip-git-repo-check')
      if (permission === 'allow') argv.push('--dangerously-bypass-approvals-and-sandbox')
      else argv.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"')
      if (model !== 'follow') argv.push('-m', model)
      if (effort !== 'follow') argv.push('-c', `model_reasoning_effort="${effort}"`)
      pushCodexAskArgs(argv)
      argv.push(resumeId, '-')
    } else {
      argv.push('--json', '--skip-git-repo-check')
      if (permission === 'allow') argv.push('--dangerously-bypass-approvals-and-sandbox')
      else argv.push('-s', 'read-only', '-c', 'approval_policy="never"')
      if (model !== 'follow') argv.push('-m', model)
      if (effort !== 'follow') argv.push('-c', `model_reasoning_effort="${effort}"`)
      pushCodexAskArgs(argv)
      argv.push('-')
    }
    return argv
  }

  const argv = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'none']
  if (permission === 'allow') argv.push('--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions')
  else argv.push('--permission-mode', 'dontAsk')
  if (model !== 'follow') argv.push('--model', model)
  if (effort !== 'follow') argv.push('--effort', effort)
  if (ask !== undefined) {
    argv.push(...claudeAskArgs({ configPath: ask.configPath, permission }))
  }
  if (resumeId) argv.push('--resume', resumeId)
  return argv
}

function spawnAttempt(state, resumeId, isRetry) {
  if (state.finished || shuttingDown) return
  const hostOverridePath = engine === 'codex' ? override?.codexPath : override?.claudePath
  const resolved = resolveCommandFromOverride(engine, hostOverridePath) ?? resolveEngineCommand(engine)
  if (resolved === null) {
    if (state.text !== '') live.event('任务', state.text)
    live.event('错误', `找不到本机 ${engine} CLI`)
    live.event('退出', '未启动')
    finishPrompt(state, 'refusal')
    return
  }
  const argv = buildArgs(resumeId)
  trace('spawn', { command: resolved.command, argvPrefix: resolved.args, argv })
  let child
  try {
    const extraEnv = {}
    if (ask !== undefined) {
      Object.assign(extraEnv, askChildEnv(engine, ask.token))
    }
    child = spawn(resolved.command, [...resolved.args, ...argv], {
      cwd: process.cwd(),
      env: buildChildEnv(resolved, extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spawnGroupOptions(),
    })
  } catch (error) {
    if (state.text !== '') live.event('任务', state.text)
    live.event('错误', `无法启动 ${engine}：${error?.message ?? error}`)
    live.event('退出', '启动失败')
    finishPrompt(state, 'refusal')
    return
  }
  activeChild = child
  lastActivity = Date.now()
  live.event('启动', `${engine} pid=${child.pid ?? '?'} model=${model} effort=${effort} permission=${permission}${resumeId ? ' resume' : ''}`)
  if (resumeId) live.event('续接', `沿用上次 ${engine} 会话 ${resumeId.slice(0, 8)}…`)
  if (state.text !== '') live.event('任务', state.text)

  const attempt = { tools: new Map(), streamedText: false, terminal: null, stderrTail: '' }
  state.attempt = attempt
  let outbound = ''
  let closeSeen = false
  const handleLine = (rawLine) => {
    const line = rawLine.trim()
    if (line === '') return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (engine === 'claude') handleClaudeEvent(state, attempt, event)
    else handleCodexEvent(state, attempt, event)
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    lastActivity = Date.now()
    outbound += chunk
    for (;;) {
      const nl = outbound.indexOf('\n')
      if (nl < 0) break
      const line = outbound.slice(0, nl)
      outbound = outbound.slice(nl + 1)
      handleLine(line)
    }
    if (outbound.length > MAX_PROTOCOL_BUFFER) {
      live.event('警告', `${engine} 的单行输出超过安全上限，已终止本次运行`)
      finishPrompt(promptState, 'refusal')
      if (activeChild !== null) {
        const current = activeChild
        activeChild = null
        void killTree(current)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    lastActivity = Date.now()
    attempt.stderrTail = `${attempt.stderrTail}${chunk}`.slice(-2000)
  })
  child.stdin.on('error', () => {
    /* 子进程提前退出时忽略 EPIPE */
  })
  try {
    child.stdin.end(state.text)
  } catch {
    /* ignore */
  }

  const onClose = (code, signal) => {
    if (closeSeen) return
    closeSeen = true
    // close 在 stdio 都排空之后触发；先把最后一行没有换行符的 JSON 处理掉。
    if (outbound.trim() !== '') {
      const rest = outbound
      outbound = ''
      handleLine(rest)
    }
    if (activeChild === child) activeChild = null
    const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
    live.event('退出', `code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''} 用时 ${seconds}s`)
    if (state.finished) return
    const terminal = attempt.terminal
    const failed = code !== 0 || (terminal !== null && terminal.ok === false)
    if (failed && resumeId && !state.sentText && !isRetry) {
      live.event('警告', `${engine} 续接失败，改为新开会话`)
      const tail = attempt.stderrTail.trim()
      if (tail !== '') live.event('错误', tail.slice(-500))
      forgetSessionId()
      spawnAttempt(state, null, true)
      return
    }
    if (failed) {
      const tail = attempt.stderrTail.trim()
      if (tail !== '') live.event('错误', tail.slice(-500))
      finishPrompt(state, 'refusal')
    } else {
      finishPrompt(state, 'end_turn')
    }
  }
  child.on('error', (error) => {
    live.event('错误', `无法启动 ${engine}：${error?.message ?? error}`)
    if (!state.finished) finishPrompt(state, 'refusal')
  })
  child.on('close', onClose)
}

function startPrompt(request) {
  if (promptState !== null) {
    respondError(request.id, -32600, 'another prompt is already running')
    return
  }
  const text = promptTextOf(request.params?.prompt)
  const state = { id: request.id, text, finished: false, sentText: false, attempt: null }
  promptState = state
  let resumeId = null
  if (resumeAllowed) {
    const saved = readSessions()[SESSION_KEY]
    if (saved !== null && typeof saved === 'object' && typeof saved.sessionId === 'string' && saved.sessionId !== '') {
      resumeId = saved.sessionId
    }
  }
  spawnAttempt(state, resumeId, false)
}

function handleMessage(message) {
  if (message === null || typeof message !== 'object') return
  if (message.method === 'initialize' && message.id !== undefined) {
    const version = typeof message.params?.protocolVersion === 'number' ? message.params.protocolVersion : 1
    respond(message.id, {
      protocolVersion: version,
      agentCapabilities: { loadSession: false },
      authMethods: [],
    })
    return
  }
  if (message.method === 'session/new' && message.id !== undefined) {
    respond(message.id, { sessionId: ACP_SESSION_ID })
    return
  }
  if (message.method === 'session/prompt' && message.id !== undefined) {
    startPrompt(message)
    return
  }
  if (message.method === 'session/cancel') {
    cancelActive()
    return
  }
  if (message.method === 'session/load' && message.id !== undefined) {
    respond(message.id, { sessionId: ACP_SESSION_ID })
    return
  }
  if (message.id !== undefined) respondError(message.id, -32601, `Method not found: ${String(message.method ?? '')}`)
  else trace('ignored-notification', message)
}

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
    trace('upstream', line)
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    try {
      handleMessage(message)
    } catch (error) {
      trace('handler-error', String(error?.message ?? error))
    }
  }
  if (inbound.length > MAX_PROTOCOL_BUFFER) {
    process.stderr.write(`[antigravity-subagent] 上游单条消息超过 ${MAX_PROTOCOL_BUFFER / 1024 / 1024}MB 上限\n`)
    shutdown(5)
  }
})

process.on('exit', () => {
  if (activeChild !== null) void killTree(activeChild, { sync: true })
  for (const child of terminating.keys()) void killTree(child, { sync: true })
})
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

process.stdin.on('end', () => shutdown(0))

const STALL_MS = 8 * 60 * 1000
stallTimer = setInterval(() => {
  if (Date.now() - lastActivity <= STALL_MS) return
  live.event('警告', `${engine} 超过 ${Math.round(STALL_MS / 60000)} 分钟无输出，按卡死终止`)
  const state = promptState
  if (state !== null) finishPrompt(state, 'refusal')
  if (activeChild !== null) {
    const child = activeChild
    activeChild = null
    void killTree(child)
  }
}, 30_000)
if (typeof stallTimer.unref === 'function') stallTimer.unref()

// 启动时若输入已经被关闭（EOF 很快），仍能走到上面 stdin end 清理逻辑。
