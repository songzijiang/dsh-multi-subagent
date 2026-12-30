/**
 * 外部子代理出错诊断：采集、持久化与分类。
 *
 * 两条链路：
 *   1. shim（agy / codex / claude）失败时把结构化事实写进
 *      $DSH_HOME/multi-subagent-runtime/diag-<runTag>.json；宿主在运行失败时读取并删除。
 *   2. 宿主把错误文本 + 旁路事实归类成固定的 diagnosis 对象（code / category / action /
 *      summary / evidence / fixes / retryable），阻塞模式随工具结果返回给主 agent，
 *      后台模式经主会话通知送达，终态记录里也保留精简版供 UI 查询。
 *
 * 原则：
 *   - 分类在原始文本上做，evidence 只在输出前脱敏、折行、限长；
 *   - 只把 CLI 的错误输出当作证据，不采样模型回复正文，避免正文里的 "401" 之类误判；
 *   - 不知道就归 UNKNOWN_FAILURE，不编造原因；修复建议必须能直接执行。
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { engineTitle } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { isValidEngine, runtimeDirPath } from './settings.mjs'

export const DIAGNOSTIC_VERSION = 1
export const DIAGNOSTIC_FILE_PREFIX = 'diag-'
const RUN_TAG_RE = /^[a-z0-9]{6,16}$/
const MAX_EVIDENCE_CHARS = 360
const MAX_STDERR_CHARS = 1600
const MAX_ITEM_CHARS = 600
const MAX_ITEMS = 5

/** shim 可以自己确定的纯结构性错误码（不依赖文本猜测）。 */
export const SHIM_DIAGNOSTIC_CODES = new Set([
  'CLI_NOT_FOUND',
  'CLI_NOT_EXECUTABLE',
  'CLI_START_FAILED',
  'TIMEOUT_STALL',
  'PROTOCOL_ERROR',
  'CONVERSATION_NOT_RESUMABLE',
  'CONVERSATION_STORE_ERROR',
])

export const DIAGNOSTIC_CODES = new Set([
  ...SHIM_DIAGNOSTIC_CODES,
  'TIMEOUT_TOTAL',
  'AUTH_NOT_LOGGED_IN',
  'AUTH_API_KEY_INVALID',
  'QUOTA_EXHAUSTED',
  'RATE_LIMITED',
  'MODEL_UNAVAILABLE',
  'NETWORK_ERROR',
  'WORKDIR_INVALID',
  'PERMISSION_DENIED',
  'EMPTY_OUTPUT',
  'PROCESS_EXIT',
  'PREFLIGHT_BLOCKED',
  'PROVIDER_UNREGISTERED',
  'SUBAGENT_SERVICE_UNAVAILABLE',
  'INVALID_REQUEST',
  'CONVERSATION_NOT_FOUND',
  'CONVERSATION_NOT_RESUMABLE',
  'CONVERSATION_BUSY',
  'CONVERSATION_STORE_ERROR',
  'DISABLED',
  'UNKNOWN_FAILURE',
])

const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '')
}

function oneLine(text) {
  return stripAnsi(text).replace(/\s+/g, ' ').trim()
}

function clipChars(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

function cleanEvidence(text, max = MAX_EVIDENCE_CHARS) {
  const raw = stripAnsi(String(text ?? '')).slice(0, 256 * 1024)
  return clipChars(oneLine(sanitize(raw)), max)
}

function cleanStoredText(text, max = MAX_ITEM_CHARS) {
  if (typeof text !== 'string') return ''
  return clipChars(sanitize(stripAnsi(text).replace(/\r\n?/g, '\n')).trim(), max)
}

// ── 旁路诊断文件 ─────────────────────────────────────────────────────────────

export function diagnosticFilePath(runTag, { dir = runtimeDirPath() } = {}) {
  if (typeof runTag !== 'string' || !RUN_TAG_RE.test(runTag)) return ''
  return join(dir, `${DIAGNOSTIC_FILE_PREFIX}${runTag}.json`)
}

/**
 * 写入/覆盖一次运行的诊断事实。失败不抛（诊断是旁路，不能影响协议转发）。
 * @param {string} runTag
 * @param {object} payload
 * @param {{ dir?: string }} [options]
 */
export function writeRunDiagnostic(runTag, payload, { dir = runtimeDirPath() } = {}) {
  const target = diagnosticFilePath(runTag, { dir })
  if (target === '') return false
  const source = payload && typeof payload === 'object' ? payload : {}
  const errors = []
  for (const item of Array.isArray(source.errors) ? source.errors : []) {
    if (typeof item === 'string' && item.trim() !== '' && errors.length < MAX_ITEMS) {
      errors.push(cleanStoredText(item, MAX_ITEM_CHARS))
    }
  }
  const error = cleanStoredText(typeof source.error === 'string' ? source.error : '', MAX_ITEM_CHARS)
  if (error !== '' && !errors.includes(error) && errors.length < MAX_ITEMS) errors.push(error)
  const value = {
    version: DIAGNOSTIC_VERSION,
    engine: isValidEngine(source.engine) ? source.engine : '',
    phase: typeof source.phase === 'string' ? clipChars(source.phase, 40) : '',
    code: typeof source.code === 'string' && SHIM_DIAGNOSTIC_CODES.has(source.code) ? source.code : '',
    error,
    errors,
    stderrTail: cleanStoredText(typeof source.stderrTail === 'string' ? source.stderrTail : '', MAX_STDERR_CHARS),
    exitCode: Number.isInteger(source.exitCode) ? source.exitCode : null,
    signal: typeof source.signal === 'string' ? clipChars(source.signal, 40) : null,
    stopReason: typeof source.stopReason === 'string' ? clipChars(source.stopReason, 60) : '',
    at: Date.now(),
  }
  try {
    mkdirSync(dir, { recursive: true })
    const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, target)
    } catch (writeError) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* ignore */
      }
      throw writeError
    }
    try {
      chmodSync(target, 0o600)
    } catch {
      /* Windows / 权限不允许时忽略 */
    }
    return true
  } catch {
    return false
  }
}

/**
 * 读取一次运行的诊断事实；默认读完即删。
 * 字段逐项校验并截断，文件损坏或不存在时返回 undefined。
 */
export function readRunDiagnostic(runTag, { dir = runtimeDirPath(), consume = true } = {}) {
  const target = diagnosticFilePath(runTag, { dir })
  if (target === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'))
  } catch {
    parsed = undefined
  } finally {
    if (consume === true) {
      try {
        rmSync(target, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return {
    version: Number.isInteger(parsed.version) ? parsed.version : 0,
    engine: isValidEngine(parsed.engine) ? parsed.engine : '',
    phase: typeof parsed.phase === 'string' ? clipChars(parsed.phase, 40) : '',
    code: typeof parsed.code === 'string' && SHIM_DIAGNOSTIC_CODES.has(parsed.code) ? parsed.code : '',
    error: cleanStoredText(typeof parsed.error === 'string' ? parsed.error : '', MAX_ITEM_CHARS),
    errors: (Array.isArray(parsed.errors) ? parsed.errors : [])
      .filter((item) => typeof item === 'string' && item.trim() !== '')
      .slice(0, MAX_ITEMS)
      .map((item) => cleanStoredText(item, MAX_ITEM_CHARS)),
    stderrTail: cleanStoredText(typeof parsed.stderrTail === 'string' ? parsed.stderrTail : '', MAX_STDERR_CHARS),
    exitCode: Number.isInteger(parsed.exitCode) ? parsed.exitCode : null,
    signal: typeof parsed.signal === 'string' ? clipChars(parsed.signal, 40) : null,
    stopReason: typeof parsed.stopReason === 'string' ? clipChars(parsed.stopReason, 60) : '',
    at: Number.isFinite(parsed.at) ? parsed.at : 0,
  }
}

export function clearRunDiagnostic(runTag, { dir = runtimeDirPath() } = {}) {
  const target = diagnosticFilePath(runTag, { dir })
  if (target === '') return
  try {
    rmSync(target, { force: true })
  } catch {
    /* ignore */
  }
}

/** 清理超过 maxAgeMs 的残留诊断文件（只动本插件生成的 diag-*.json）。 */
export function cleanupRunDiagnostics({ dir = runtimeDirPath(), maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(DIAGNOSTIC_FILE_PREFIX) || !name.endsWith('.json')) continue
      const target = join(dir, name)
      try {
        if (now - statSync(target).mtimeMs > maxAgeMs) {
          rmSync(target, { force: true })
          removed += 1
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录不存在或不可读 */
  }
  return removed
}

// ── 修复建议 ─────────────────────────────────────────────────────────────────

/** 新环境变量名（旧 ANTIGRAVITY_* 仍兼容，仅在新名未设置时生效）。 */
export function engineEnvName(engine) {
  if (engine === 'codex') return 'MULTI_SUBAGENT_CODEX'
  if (engine === 'claude') return 'MULTI_SUBAGENT_CLAUDE'
  return 'MULTI_SUBAGENT_AGY'
}

function legacyEnvName(engine) {
  if (engine === 'codex') return 'ANTIGRAVITY_CODEX'
  if (engine === 'claude') return 'ANTIGRAVITY_CLAUDE'
  return 'ANTIGRAVITY_AGY'
}

export function cliFixHint(engine, platform = process.platform) {
  const env = engineEnvName(engine)
  const legacy = legacyEnvName(engine)
  if (engine === 'codex') {
    return `安装 OpenAI Codex CLI 并加入 PATH，或设置环境变量 ${env}（兼容旧名 ${legacy}）指向可执行文件路径。`
  }
  if (engine === 'claude') {
    return `安装 Claude Code CLI 并加入 PATH，或设置环境变量 ${env}（兼容旧名 ${legacy}）指向可执行文件路径。`
  }
  if (platform === 'win32') {
    return `安装 Antigravity CLI（agy）并加入 PATH，或设置环境变量 ${env}（兼容旧名 ${legacy}）指向 agy.exe 绝对路径（默认还会查 %LOCALAPPDATA%\\agy\\bin\\agy.exe 与 ~/.gemini/bin/agy.exe）。`
  }
  return `安装 Antigravity CLI（agy）并加入 PATH，或设置环境变量 ${env}（兼容旧名 ${legacy}）指向 agy 绝对路径（默认还会查 ~/.gemini/bin/agy、/opt/homebrew/bin/agy、/usr/local/bin/agy、~/.local/bin/agy 等目录）。`
}

function loginFixes(engine) {
  if (engine === 'codex') {
    return [
      '在终端运行 `codex login` 完成登录后重试。',
      '若改用 API Key：确认启动 DSH 的环境里 `OPENAI_API_KEY` 有效，或检查 `~/.codex` 下的登录配置。',
      '也可以先在设置面板切换到其他可用引擎。',
    ]
  }
  if (engine === 'claude') {
    return [
      '在终端运行 `claude` 后执行 `/login`（首次使用先登录），再重试。',
      '若改用 API Key：确认启动 DSH 的环境里 `ANTHROPIC_API_KEY` 有效。',
      '也可以先在设置面板切换到其他可用引擎。',
    ]
  }
  return [
    '在终端运行 `agy login` 完成登录后重试。',
    '确认网络或代理可用，并先在终端单独运行 `agy` 验证能正常进入。',
    '也可以先在设置面板切换到其他可用引擎。',
  ]
}

function apiKeyFixes(engine) {
  if (engine === 'codex') {
    return [
      '检查启动 DSH 环境里的 `OPENAI_API_KEY` 是否正确、是否过期或被吊销。',
      '或改用 ChatGPT 订阅账号：在终端运行 `codex login` 后重试。',
      '也可以先在设置面板切换到其他可用引擎。',
    ]
  }
  if (engine === 'claude') {
    return [
      '检查启动 DSH 环境里的 `ANTHROPIC_API_KEY`（或 `ANTHROPIC_AUTH_TOKEN`）是否正确、是否过期。',
      '或改用订阅账号：在终端运行 `claude` 后执行 `/login`，再重试。',
      '也可以先在设置面板切换到其他可用引擎。',
    ]
  }
  return [
    '在终端重新运行 `agy login` 刷新登录凭据。',
    '检查是否设置了失效的 API Key / 代理环境变量后重试。',
  ]
}

// ── 失败模式识别（对原始文本分类） ───────────────────────────────────────────

const RE_CLI_MISSING =
  /ENOENT|找不到本机[^\n]*CLI|未找到可执行文件|未找到[^\n]*CLI|CLI[^\n]*(?:不存在|未安装|未找到)|not recognized as an internal or external command|spawn[^\n]*(?:ENOENT|not found)|command not found/i
const RE_CLI_NOT_EXEC = /EACCES|EPERM|not executable|Permission denied.*(?:agy|codex|claude|spawn)|(?:agy|codex|claude)[^\n]*Permission denied/i
const RE_API_KEY =
  /invalid\s+(?:api[\s_-]?key|key)\b|incorrect\s+api\s+key|api[\s_-]?key\s+(?:is\s+)?(?:invalid|not valid|missing|not found)|invalid\s+x-api-key|invalid_api_key|API key not valid|api key.*(?:无效|错误|缺失)|API Key.*(?:无效|错误)/i
const RE_NOT_LOGGED =
  /not\s+logged\s+in|login\s+required|please\s+(?:log|sign)\s*in|please\s+run\s+[`'"]?\/login|\/login\b|(?:run|execute)\s+[`'"]?(?:codex|claude|agy)\s+login|(?:codex|claude|agy)\s+login|\bunauthenticated\b|\bunauthorized\b|authentication[\s_-]+(?:required|failed|error)|authentication_error|oauth[^\n]*(?:expired|invalid|revoked|failed)|未登录|请先登录|登录已过期|需要登录|请(?:先)?(?:运行|执行)[^\n]*(?:login|登录)/i
const RE_QUOTA =
  /insufficient[_\s-]?quota|exceeded\s+(?:your\s+)?(?:current\s+)?quota|quota\s+(?:exceeded|exhausted)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits|purchase\s+(?:more\s+)?credits|billing|余额不足|额度(?:不足|已用尽|用尽|耗尽|不够)/i
const RE_RATE =
  /\b429\b|rate[\s_-]?limit|too many requests|overloaded|\b529\b|try again later|server is busy|capacity exceeded|速率限制|请求过于频繁/i
const RE_MODEL =
  /model_not_found|(?:invalid|unknown|unsupported|no such)\s+model|model[^\n]{0,60}(?:not found|does not exist|not available|not supported|unavailable|invalid|unknown)|模型[^\n]{0,16}(?:不存在|不可用|不支持|无效)/i
const RE_NETWORK =
  /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|fetch failed|socket hang up|network (?:error|is unreachable)|getaddrinfo|proxyconnect|proxy error|self[- ]signed certificate|certificate[^\n]*(?:expired|invalid|verify)|unable to connect|connection (?:refused|reset|timed out)|connect timeout|\bTLS\b|SSL error/i
const RE_PERMISSION =
  /EACCES|EPERM|permission denied|access denied|operation not permitted|权限不足|权限被拒绝|无权限/i
const RE_CWD =
  /(?:cwd|working directory|workdir|工作目录)[^\n]{0,40}(?:not exist|does not exist|ENOENT|not found|invalid|不存在|无效)|chdir[^\n]*ENOENT|ENOENT[^\n]*chdir/i
const RE_TIMEOUT = /timed?\s*out|timeout|超时|长时间无输出/i
const RE_PROTOCOL =
  /protocol|content-length|ndjson|json-rpc|invalid frame|framer|协议|超出安全上限|超过[^\n]*上限/i

function classifyByText(rawText, { stopReason = '', hasText = true, phase = '', exitCode = null } = {}) {
  const text = String(rawText ?? '')
  if (stopReason === 'completed' && hasText === false) return 'EMPTY_OUTPUT'
  const startupLike = phase === 'startup' || /spawn|无法启动|exit|退出/i.test(text)
  if (RE_CLI_MISSING.test(text) && (startupLike || /找不到本机|未找到可执行文件|CLI[^\n]*(?:不存在|未安装|未找到)|not recognized as an internal/i.test(text))) {
    return 'CLI_NOT_FOUND'
  }
  if (RE_CLI_NOT_EXEC.test(text) && (startupLike || /spawn|agy|codex|claude/i.test(text))) return 'CLI_NOT_EXECUTABLE'
  if (RE_CWD.test(text)) return 'WORKDIR_INVALID'
  if (RE_CLI_MISSING.test(text)) return 'CLI_NOT_FOUND'
  // 网络错误先于 TIMEOUT：connect ETIMEDOUT / connect timeout 属于网络失败，不是总时长超时。
  if (RE_NETWORK.test(text)) return 'NETWORK_ERROR'
  if (RE_TIMEOUT.test(text)) return 'TIMEOUT_TOTAL'
  if (RE_API_KEY.test(text)) return 'AUTH_API_KEY_INVALID'
  if (RE_NOT_LOGGED.test(text)) return 'AUTH_NOT_LOGGED_IN'
  if (RE_QUOTA.test(text)) return 'QUOTA_EXHAUSTED'
  if (RE_RATE.test(text)) return 'RATE_LIMITED'
  if (RE_MODEL.test(text)) return 'MODEL_UNAVAILABLE'
  if (RE_PERMISSION.test(text)) return 'PERMISSION_DENIED'
  // 协议错误放在业务错误之后：避免 JSON-RPC error: not logged in / TLS protocol error 被误判。
  if (RE_PROTOCOL.test(text)) return 'PROTOCOL_ERROR'
  if (Number.isInteger(exitCode) && exitCode !== 0) return 'PROCESS_EXIT'
  return 'UNKNOWN_FAILURE'
}

function messageOfError(value, depth = 0) {
  if (value === undefined || value === null) return ''
  try {
    if (value instanceof Error) {
      const head = String(value.message ?? '')
      if (depth >= 3 || value.cause === undefined || value.cause === null) return head
      const tail = messageOfError(value.cause, depth + 1)
      return tail === '' || head.includes(tail) ? head : `${head}\n${tail}`
    }
    if (typeof value === 'string') return value
    if (typeof value.message === 'string') {
      const head = value.message
      if (depth >= 3 || value.cause === undefined || value.cause === null) return head
      const tail = messageOfError(value.cause, depth + 1)
      return tail === '' || head.includes(tail) ? head : `${head}\n${tail}`
    }
    return String(value)
  } catch {
    return ''
  }
}

/**
 * 把一次失败的事实归类成给主 agent 的 diagnosis。
 *
 * @param {{
 *   engine?: string,
 *   permission?: 'allow' | 'reject',
 *   error?: unknown,
 *   diagnostic?: string,
 *   message?: string,
 *   stopReason?: string,
 *   hasText?: boolean,
 *   exitCode?: number | null,
 *   signal?: string | null,
 *   phase?: string,
 *   code?: string,
 *   rawDiag?: object,
 *   summary?: string,
 *   fixes?: string[],
 * }} input
 */
export function diagnoseFailure(input = {}) {
  const engine = isValidEngine(input.engine) ? input.engine : 'antigravity'
  const label = engineTitle(engine)
  const raw = input.rawDiag && typeof input.rawDiag === 'object' ? input.rawDiag : {}
  const permission = input.permission === 'reject' ? 'reject' : 'allow'
  const stopReason = String(input.stopReason ?? raw.stopReason ?? '')
  let exitCode = Number.isInteger(input.exitCode)
    ? input.exitCode
    : Number.isInteger(raw.exitCode)
      ? raw.exitCode
      : null
  const signal = typeof input.signal === 'string' ? input.signal : typeof raw.signal === 'string' ? raw.signal : null
  const phase = String(input.phase ?? raw.phase ?? '')

  const pieces = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') pieces.push(value.trim())
  }
  push(messageOfError(input.error))
  push(input.message)
  push(input.diagnostic)
  push(raw.error)
  for (const item of Array.isArray(raw.errors) ? raw.errors : []) push(item)
  push(raw.stderrTail)
  const text = pieces.join('\n')
  if (exitCode === null) {
    const matched = /\bexit code:\s*(-?\d+)/i.exec(text)
    if (matched !== null) {
      const parsed = Number(matched[1])
      if (Number.isInteger(parsed)) exitCode = parsed
    }
  }

  let code = ''
  if (typeof input.code === 'string' && DIAGNOSTIC_CODES.has(input.code)) code = input.code
  else if (typeof raw.code === 'string' && SHIM_DIAGNOSTIC_CODES.has(raw.code)) code = raw.code
  else code = classifyByText(text, { stopReason, hasText: input.hasText, phase, exitCode })

  const evidenceSource =
    raw.error ||
    (Array.isArray(raw.errors) ? raw.errors.find((item) => typeof item === 'string' && item.trim() !== '') : '') ||
    messageOfError(input.error) ||
    raw.stderrTail ||
    input.message ||
    input.diagnostic ||
    (Array.isArray(raw.errors) ? raw.errors.join(' | ') : '')
  const evidence = cleanEvidence(evidenceSource)

  const def = DEFINITIONS[code] ?? DEFINITIONS.UNKNOWN_FAILURE
  let summary = typeof input.summary === 'string' && input.summary.trim() !== ''
    ? clipChars(input.summary.trim(), 400)
    : def.summary(label, { engine, permission, exitCode, signal, stopReason, evidence })
  let fixes = Array.isArray(input.fixes) && input.fixes.length > 0
    ? input.fixes.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 6)
    : def.fixes({ engine, permission, exitCode, signal, stopReason })
  if (fixes.length === 0) fixes = DEFINITIONS.UNKNOWN_FAILURE.fixes({ engine, permission, exitCode, signal, stopReason })

  const diagnosis = {
    code,
    category: def.category,
    action: def.action,
    retryable: def.retryable === true,
    summary: stripAnsi(summary),
    fixes: [...new Set(fixes)],
    engine,
  }
  if (evidence !== '') diagnosis.evidence = evidence
  return diagnosis
}

/**
 * 纯文本展示（给主 agent 的 summary / 后台通知共用）。
 * 不含诊断码前缀以外的内部细节；evidence 已脱敏限长。
 */
export function formatDiagnosisBlock(diagnosis) {
  if (!diagnosis || typeof diagnosis !== 'object') return ''
  const lines = []
  lines.push(`诊断：${diagnosis.code} · ${diagnosis.summary}`)
  if (typeof diagnosis.evidence === 'string' && diagnosis.evidence !== '') {
    lines.push(`证据：${diagnosis.evidence}`)
  }
  const fixes = Array.isArray(diagnosis.fixes) ? diagnosis.fixes : []
  if (fixes.length > 0) {
    lines.push('建议：')
    fixes.forEach((fix, index) => lines.push(`${index + 1}. ${fix}`))
  }
  lines.push(
    diagnosis.retryable === true
      ? '这是可重试错误：按建议处理后可以再调用；直接原样重试大概率仍失败。'
      : '这是需要先处理的错误：在修复前不要原样重试同一个引擎。',
  )
  return lines.join('\n')
}

/** 精简版，写进终态记录（outcomes.json）与 tool presentationMeta。 */
export function compactDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== 'object') return undefined
  const out = {
    code: String(diagnosis.code ?? 'UNKNOWN_FAILURE').slice(0, 60),
    category: String(diagnosis.category ?? 'unknown').slice(0, 40),
    action: String(diagnosis.action ?? 'inspect').slice(0, 40),
    retryable: diagnosis.retryable === true,
    summary: clipChars(String(diagnosis.summary ?? ''), 240),
    fixes: (Array.isArray(diagnosis.fixes) ? diagnosis.fixes : [])
      .filter((item) => typeof item === 'string' && item !== '')
      .slice(0, 4)
      .map((item) => clipChars(item, 240)),
  }
  if (typeof diagnosis.evidence === 'string' && diagnosis.evidence !== '') out.evidence = clipChars(diagnosis.evidence, 240)
  if (typeof diagnosis.engine === 'string' && isValidEngine(diagnosis.engine)) out.engine = diagnosis.engine
  return out
}

const DEFINITIONS = {
  AUTH_NOT_LOGGED_IN: {
    category: 'auth',
    action: 'login',
    retryable: false,
    summary: (label) => `${label} CLI 未登录，无法发起请求。`,
    fixes: ({ engine }) => loginFixes(engine),
  },
  AUTH_API_KEY_INVALID: {
    category: 'auth',
    action: 'fix-credentials',
    retryable: false,
    summary: (label) => `${label} CLI 认证失败：API Key 或登录凭据无效。`,
    fixes: ({ engine }) => apiKeyFixes(engine),
  },
  QUOTA_EXHAUSTED: {
    category: 'quota',
    action: 'wait-or-switch-engine',
    retryable: false,
    summary: (label) => `${label} 账号额度不足。`,
    fixes: () => [
      '等待额度窗口重置或为对应账号充值后重试。',
      '在设置面板切换模型组或其他引擎。',
    ],
  },
  RATE_LIMITED: {
    category: 'rate-limit',
    action: 'wait',
    retryable: true,
    summary: (label) => `${label} 当前被限流。`,
    fixes: () => ['等待几十秒到几分钟后重试。', '切换模型或引擎以避开当前限流。'],
  },
  MODEL_UNAVAILABLE: {
    category: 'model',
    action: 'change-model',
    retryable: false,
    summary: (label) => `${label} 当前选择的模型不可用。`,
    fixes: () => [
      '在设置面板把模型改回「跟随引擎默认」，或选择模型列表里的有效模型。',
      '刷新模型列表后重试。',
    ],
  },
  CLI_NOT_FOUND: {
    category: 'environment',
    action: 'install-cli',
    retryable: false,
    summary: (label) => `未找到可用的 ${label} CLI，或无法启动。`,
    fixes: ({ engine }) => [cliFixHint(engine), '修好后先完全重启 DSH 让入口解析刷新。'],
  },
  CLI_NOT_EXECUTABLE: {
    category: 'environment',
    action: 'fix-cli-permission',
    retryable: false,
    summary: (label) => `${label} CLI 存在但无法执行（权限或路径无效）。`,
    fixes: ({ engine }) => [
      '确认 CLI 文件有可执行权限（chmod +x）或重新安装。',
      cliFixHint(engine),
    ],
  },
  CLI_START_FAILED: {
    category: 'environment',
    action: 'fix-cli',
    retryable: false,
    summary: (label) => `${label} CLI 启动失败。`,
    fixes: ({ engine }) => [cliFixHint(engine), '在终端直接运行对应 CLI 确认能否启动。'],
  },
  WORKDIR_INVALID: {
    category: 'environment',
    action: 'fix-cwd',
    retryable: false,
    summary: () => '子代理工作目录无效或不存在。',
    fixes: () => ['确认 cwd 指向存在且可访问的目录；不确定时留空继承当前会话目录。'],
  },
  NETWORK_ERROR: {
    category: 'network',
    action: 'check-network',
    retryable: true,
    summary: (label) => `${label} CLI 网络或代理连接失败。`,
    fixes: () => [
      '检查网络连接和代理环境变量（HTTP_PROXY / HTTPS_PROXY / NO_PROXY）后重试。',
      '在终端单独运行对应 CLI，确认它能正常访问服务。',
    ],
  },
  PERMISSION_DENIED: {
    category: 'permission',
    action: 'check-permissions',
    retryable: false,
    summary: () => 'CLI 或子代理执行时被系统权限拒绝。',
    fixes: () => [
      '确认当前用户对工作目录、CLI 配置目录有读写权限。',
      '在设置面板检查权限档（仅审阅 / 文件操作）与系统沙箱设置。',
    ],
  },
  TIMEOUT_STALL: {
    category: 'timeout',
    action: 'retry-or-check-network',
    retryable: true,
    summary: (label) => `${label} 子代理长时间没有任何输出，按卡死终止。`,
    fixes: () => [
      '检查网络或代理是否通畅，稍后重试。',
      '先在终端手动运行一次对应 CLI，确认没有卡在登录或更新提示。',
    ],
  },
  TIMEOUT_TOTAL: {
    category: 'timeout',
    action: 'retry-or-split-task',
    retryable: true,
    summary: () => '子代理运行超过总时限（60 分钟）已终止。',
    fixes: () => [
      '把任务拆小或缩短范围后重试。',
      '用 ext_subagent_status 查看卡住的位置，必要时终止后台任务。',
    ],
  },
  PROTOCOL_ERROR: {
    category: 'protocol',
    action: 'upgrade-cli',
    retryable: false,
    summary: (label) => `${label} CLI 的协议输出异常或超出安全上限。`,
    fixes: () => [
      '确认 CLI 版本受支持，升级 CLI 后重试。',
      '在面板打开 ACP 诊断日志（acpLog）后复现，查看原始报文。',
    ],
  },
  EMPTY_OUTPUT: {
    category: 'empty-output',
    action: 'check-permission-and-logs',
    retryable: true,
    summary: () => '子代理结束但没有返回任何文字输出。',
    fixes: ({ permission }) =>
      permission === 'reject'
        ? [
            '当前权限为「仅审阅」，写文件/执行命令会被拒绝；需要时在面板切到「文件操作」后重试。',
            '查看实时日志，确认子代理是否因工具被拒而提前结束。',
          ]
        : [
            '查看实时日志，确认子代理是否因工具失败或误解任务而提前结束。',
            '把任务描述写得更具体，或在设置面板提高权限档后重试。',
          ],
  },
  PROCESS_EXIT: {
    category: 'process',
    action: 'inspect-cli',
    retryable: false,
    summary: (label, { exitCode, signal }) =>
      signal
        ? `${label} CLI 被信号 ${signal} 终止。`
        : `${label} CLI 异常退出（退出码 ${exitCode ?? '未知'}）。`,
    fixes: () => [
      '在终端直接运行对应 CLI，确认它能正常工作。',
      '查看实时日志与 ACP 诊断日志；若其中提示登录、配额或网络问题，按提示处理后重试。',
    ],
  },
  PREFLIGHT_BLOCKED: {
    category: 'environment',
    action: 'fix-environment',
    retryable: false,
    summary: () => '首次环境自检未通过，子代理未启动。',
    fixes: () => ['按环境自检列出的失败项修复后重试。'],
  },
  PROVIDER_UNREGISTERED: {
    category: 'plugin',
    action: 'reinstall-plugin',
    retryable: false,
    summary: () => '对应的 ACP 后端未注册，插件组件缺失或被禁用。',
    fixes: () => [
      '确认 @deepseek-ai/dsh-subagent-acp 随本插件安装且版本兼容。',
      '在插件页启用对应的 ACP 后端组件，并在安装或升级后完全重启 DSH。',
    ],
  },
  SUBAGENT_SERVICE_UNAVAILABLE: {
    category: 'plugin',
    action: 'restart-dsh',
    retryable: false,
    summary: () => 'DSH 的 subagent 服务不可用，无法启动外部子代理。',
    fixes: () => ['确认 DSH 版本受支持并完全重启 DSH 后重试。'],
  },
  INVALID_REQUEST: {
    category: 'request',
    action: 'fix-arguments',
    retryable: false,
    summary: () => '调用参数无效或不完整。',
    fixes: () => ['按工具说明补全 prompt、title 等必填参数后重试。'],
  },
  CONVERSATION_NOT_FOUND: {
    category: 'request',
    action: 'choose-conversation',
    retryable: false,
    summary: () => '指定的外部子代理会话不存在，或不属于当前 DSH 会话与引擎。',
    fixes: () => [
      '用 ext_subagent_conversations 查看当前会话与当前引擎可用的 conversation_id 后再调用。',
      '要开新会话请只传 fresh=true（不要同时传 conversation_id）。',
    ],
  },
  CONVERSATION_NOT_RESUMABLE: {
    category: 'request',
    action: 'choose-conversation',
    retryable: false,
    summary: () => '指定的外部子代理会话还没有可续接的上游会话，或续接失败。',
    fixes: () => [
      '按显式续接规则不会静默新建或退回最新会话；请确认该 conversation_id 之前已成功启动过。',
      '用 ext_subagent_conversations 选择其他可续接会话，或改传 fresh=true 新建。',
    ],
  },
  CONVERSATION_BUSY: {
    category: 'request',
    action: 'wait-or-new',
    retryable: true,
    summary: () => '指定的外部子代理会话正在被另一个任务使用，已拒绝并发续接。',
    fixes: () => [
      '等该会话当前任务结束后重试（可用 ext_subagent_status 查看本会话运行）。',
      '需要同时跑多个任务时，对独立任务传 fresh=true 新建各自会话。',
    ],
  },
  CONVERSATION_STORE_ERROR: {
    category: 'environment',
    action: 'check-state-dir',
    retryable: true,
    summary: () => '读写外部子代理会话注册表失败。',
    fixes: () => [
      '确认 $DSH_HOME/multi-subagent-sessions 可写且磁盘空间充足后重试。',
      '若另一个 DSH 进程长时间占用锁，等待片刻或重启后重试。',
    ],
  },
  DISABLED: {
    category: 'state',
    action: 'enable-plugin',
    retryable: false,
    summary: () => '外部子代理在当前会话未开启。',
    fixes: () => ['如需委派，请在输入框左侧的子代理面板开启开关；否则由主会话直接完成任务。'],
  },
  UNKNOWN_FAILURE: {
    category: 'unknown',
    action: 'inspect-logs',
    retryable: false,
    summary: (label) => `${label} 子代理运行失败，原因未识别。`,
    fixes: () => [
      '查看实时日志以及 $DSH_HOME/multi-subagent.log，确认 CLI 的完整报错。',
      '在终端单独运行对应 CLI，确认它能正常响应。',
    ],
  },
}

export { classifyByText }
