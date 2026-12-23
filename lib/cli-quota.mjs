/**
 * Codex / Claude 的额度查询。
 *
 * 当前 provider 指向 DeepSeek API 时显示该 DeepSeek 账户的余额；官方配置下：
 * - Codex：通过 app-server JSON-RPC 的 account/rateLimits/read 读取套餐窗口；
 * - Claude：读取 Claude Code 写入 ~/.claude.json 的 cachedUsageUtilization 缓存。
 *
 * 结果按引擎缓存 10 分钟；刷新失败保留上次成功值。额度只用于显示，不参与预检拦截。
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { claudeApiToken, deepseekOriginOf, isOfficialAnthropicBase, readClaudeSettingsEnv, readCodexProvider } from './cli-config.mjs'
import { buildChildEnv, resolveCodexCommand } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { spawnGroupOptions, terminateProcessTree } from './platform.mjs'

function pluginVersion() {
  try {
    const pkg = createRequire(import.meta.url)('../package.json')
    return typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const CLI_QUOTA_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 9000
const RPC_TIMEOUT_MS = 12_000

const quotaCache = new Map()
const quotaInflight = new Map()
let logger = null

export function setCliQuotaLogger(fn) {
  logger = typeof fn === 'function' ? fn : null
}

export function clearCliQuotaCache() {
  quotaCache.clear()
}

function redact(text) {
  return sanitize(String(text ?? ''))
}

function messageOf(error) {
  return redact(error?.message ?? error)
}

function clampPercent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(0, Math.min(100, number))
}

function toIsoTime(raw) {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : ''
  }
  const number = Number(raw)
  if (!Number.isFinite(number) || number <= 0) return ''
  const ms = number > 1e12 ? number : number * 1000
  const date = new Date(ms)
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}

function windowLabelOf(minutes, fallback = '额度') {
  const value = Number(minutes)
  if (!Number.isFinite(value) || value <= 0) return fallback
  if (value === 300) return '5h'
  if (value === 10080) return '周'
  if (value === 1440) return '日'
  if (value % 1440 === 0) return `${value / 1440}天`
  if (value % 60 === 0) return `${value / 60}h`
  return `${Math.round(value)}分钟`
}

function levelOfRemaining(remaining) {
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return 'green'
  if (remaining < 0.05) return 'red'
  if (remaining < 0.2) return 'yellow'
  return 'green'
}

const LEVEL_RANK = { unknown: 0, green: 1, yellow: 2, red: 3 }

function worstLevel(levels) {
  let worst = 'green'
  for (const level of levels) {
    if ((LEVEL_RANK[level] ?? 0) > (LEVEL_RANK[worst] ?? 0)) worst = level
  }
  return worst
}

function bucketFromUsed(id, label, usedPercent, resetAt, extra = {}) {
  const used = clampPercent(usedPercent)
  if (used === null) return null
  return {
    id,
    label,
    remaining: Math.round((1 - used / 100) * 10000) / 10000,
    usedPercent: used,
    resetAt: toIsoTime(resetAt),
    ...extra,
  }
}

/** 把 Codex app-server `account/rateLimits/read` 的 result 归一成 groups/buckets。 */
export function normalizeCodexRateLimits(result) {
  const empty = { ok: false, error: 'codex 未返回可显示的限流窗口' }
  if (!result || typeof result !== 'object') return empty
  const byId = result.rateLimitsByLimitId
  const snapshots = []
  if (byId && typeof byId === 'object' && Object.keys(byId).length > 0) {
    for (const [id, snapshot] of Object.entries(byId)) {
      if (snapshot && typeof snapshot === 'object') snapshots.push([id, snapshot])
    }
  }
  if (snapshots.length === 0 && result.rateLimits && typeof result.rateLimits === 'object') {
    snapshots.push(['codex', result.rateLimits])
  }
  const groups = []
  for (const [id, snapshot] of snapshots) {
    const buckets = []
    for (const [slot, fallback] of [['primary', '短期额度'], ['secondary', '周期额度']]) {
      const window = snapshot[slot]
      if (!window || typeof window !== 'object') continue
      const bucket = bucketFromUsed(
        `${id}:${slot}`,
        windowLabelOf(window.windowDurationMins, fallback),
        window.usedPercent,
        window.resetsAt,
        Number.isFinite(Number(window.windowDurationMins)) ? { windowMinutes: Number(window.windowDurationMins) } : {},
      )
      if (bucket !== null) buckets.push(bucket)
    }
    if (buckets.length === 0) continue
    let level = worstLevel(buckets.map((bucket) => levelOfRemaining(bucket.remaining)))
    if (snapshot.rateLimitReachedType) level = 'red'
    groups.push({
      id: String(id || snapshot.limitId || 'codex'),
      label: String(snapshot.limitName || (id === 'codex' ? 'Codex' : id || 'Codex')),
      level,
      buckets,
    })
  }
  if (groups.length === 0) return empty
  return { ok: true, mode: 'buckets', provider: 'OpenAI', level: worstLevel(groups.map((group) => group.level)), groups }
}

/** Claude Code 本地缓存的 cachedUsageUtilization（含旧版 five_hour/seven_day 与新版 limits[]）。 */
export function normalizeClaudeCachedUsage(cached) {
  const empty = { ok: false, error: 'Claude 用量缓存为空或格式不兼容' }
  if (!cached || typeof cached !== 'object') return empty
  const util = cached.utilization && typeof cached.utilization === 'object' ? cached.utilization : cached
  const buckets = []
  if (Array.isArray(util.limits)) {
    util.limits.forEach((item, index) => {
      if (!item || typeof item !== 'object') return
      const kind = String(item.kind || '')
      let label = kind === 'session' ? '5h' : kind === 'weekly_all' ? '周' : kind === 'weekly_scoped' ? '模型周额度' : kind || '额度'
      const scopedName =
        typeof item.scope?.model?.display_name === 'string'
          ? item.scope.model.display_name
          : typeof item.scope?.surface?.display_name === 'string'
            ? item.scope.surface.display_name
            : ''
      if (kind === 'weekly_scoped' && scopedName.trim() !== '') label = `${scopedName} · 周`
      const bucket = bucketFromUsed(
        `limit:${index}`,
        label,
        item.percent ?? item.utilization ?? item.usedPercent,
        item.resets_at ?? item.resetsAt,
      )
      if (bucket !== null) buckets.push(bucket)
    })
  }
  if (buckets.length === 0) {
    for (const [key, label] of [['five_hour', '5h'], ['seven_day', '周']]) {
      const window = util[key]
      if (!window || typeof window !== 'object') continue
      const bucket = bucketFromUsed(key, label, window.utilization ?? window.usedPercent, window.resets_at ?? window.resetsAt)
      if (bucket !== null) buckets.push(bucket)
    }
  }
  if (buckets.length === 0) return empty
  const level = worstLevel(buckets.map((bucket) => levelOfRemaining(bucket.remaining)))
  const fetchedAtMs = Number(cached.fetchedAtMs ?? cached.fetched_at)
  return {
    ok: true,
    mode: 'buckets',
    provider: 'Anthropic',
    level,
    groups: [{ id: 'claude', label: 'Claude', level, buckets }],
    source: 'claude-cache',
    ...(Number.isFinite(fetchedAtMs) && fetchedAtMs > 0 ? { cachedAt: fetchedAtMs } : {}),
  }
}

/** Claude Code 会自动刷新 cachedUsageUtilization；超过这个年龄的缓存不再展示。 */
export const CLAUDE_USAGE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const CLAUDE_USAGE_FUTURE_SKEW_MS = 5 * 60 * 1000

/**
 * Claude Code 本地用量缓存是否还能可信显示。
 * 只在证据明确时报失效（缺失 / 时间异常 / 过期 / 换号 / 所有窗口已重置）；缺失的可选字段不参与判断。
 * @returns {null | 'missing' | 'missing-timestamp' | 'bad-timestamp' | 'expired' | 'account-changed' | 'empty' | 'windows-passed'}
 */
export function claudeUsageCacheProblem(cachedUsage, { now = Date.now(), accountUuid = '' } = {}) {
  if (!cachedUsage || typeof cachedUsage !== 'object') return 'missing'
  const fetchedAtMs = Number(cachedUsage.fetchedAtMs ?? cachedUsage.fetched_at)
  if (!Number.isFinite(fetchedAtMs) || fetchedAtMs <= 0) return 'missing-timestamp'
  if (fetchedAtMs > now + CLAUDE_USAGE_FUTURE_SKEW_MS) return 'bad-timestamp'
  if (now - fetchedAtMs > CLAUDE_USAGE_CACHE_MAX_AGE_MS) return 'expired'
  if (
    typeof accountUuid === 'string' &&
    accountUuid !== '' &&
    typeof cachedUsage.accountUuid === 'string' &&
    cachedUsage.accountUuid !== '' &&
    cachedUsage.accountUuid !== accountUuid
  ) {
    return 'account-changed'
  }
  const normalized = normalizeClaudeCachedUsage(cachedUsage)
  if (!normalized.ok) return 'empty'
  const resetTimes = normalized.groups
    .flatMap((group) => group.buckets)
    .map((bucket) => (bucket.resetAt ? Date.parse(bucket.resetAt) : Number.NaN))
    .filter((time) => Number.isFinite(time))
  if (resetTimes.length > 0 && resetTimes.every((time) => time <= now)) return 'windows-passed'
  return null
}

export function normalizeDeepSeekBalance(payload) {
  const infos = Array.isArray(payload?.balance_infos) ? payload.balance_infos : []
  if (infos.length === 0) return { ok: false, error: 'DeepSeek 余额接口未返回 balance_infos' }
  const primary = infos.find((item) => item && item.currency === 'CNY') || infos[0]
  if (!primary || typeof primary !== 'object') return { ok: false, error: 'DeepSeek 余额数据格式异常' }
  const currency = typeof primary.currency === 'string' ? primary.currency : ''
  const total = Number(primary.total_balance)
  const totalNumber = Number.isFinite(total) ? total : null
  const available = payload?.is_available !== false
  const level =
    !available || totalNumber === null || totalNumber <= 0
      ? 'red'
      : totalNumber < (currency === 'USD' ? 2 : 10)
        ? 'yellow'
        : 'green'
  return {
    ok: true,
    mode: 'balance',
    provider: 'DeepSeek',
    level,
    available,
    currency,
    total: totalNumber,
    totalText: String(primary.total_balance ?? ''),
    granted: String(primary.granted_balance ?? ''),
    toppedUp: String(primary.topped_up_balance ?? ''),
    note: '当前引擎经 DeepSeek API 接入',
  }
}

async function fetchDeepSeekBalance(origin, token) {
  if (!token) return { ok: false, error: '未找到 DeepSeek API key' }
  try {
    const response = await fetch(`${origin}/user/balance`, {
      headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return { ok: false, error: `DeepSeek 余额接口 HTTP ${response.status}` }
    return normalizeDeepSeekBalance(await response.json())
  } catch (error) {
    return { ok: false, error: `DeepSeek 余额查询失败：${messageOf(error)}` }
  }
}

/**
 * 处理 app-server 的一条 JSON-RPC 响应；send / finish 由调用方注入，便于用桩测试。
 */
export function handleCodexQuotaRpcMessage(message, { send, finish }) {
  if (!message || typeof message !== 'object') return
  if (message.id === 1) {
    if (message.error) {
      finish({ ok: false, error: messageOf(message.error.message || 'initialize-failed') })
      return
    }
    if (message.result) {
      send({ jsonrpc: '2.0', method: 'initialized' })
      send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })
    }
    return
  }
  if (message.id === 2) {
    if (message.error) {
      finish({ ok: false, error: messageOf(message.error.message || 'rate-limits-failed') })
    } else {
      finish({ ok: true, result: message.result ?? null })
    }
  }
}

export function queryCodexRateLimitsViaAppServer() {
  return new Promise((resolve) => {
    const resolved = resolveCodexCommand()
    if (!resolved) {
      resolve({ ok: false, error: '未找到本机 codex CLI' })
      return
    }
    let child = null
    let finished = false
    let stdoutBuffer = ''
    let stderr = ''
    let timer = null
    const finish = (result) => {
      if (finished) return
      finished = true
      if (timer !== null) clearTimeout(timer)
      try {
        child?.stdin?.end()
      } catch {
        /* ignore */
      }
      try {
        if (child !== null) void terminateProcessTree(child, { graceMs: 300, hardTimeoutMs: 200 })
      } catch {
        /* ignore */
      }
      resolve(result)
    }
    try {
      child = spawn(resolved.command, [...resolved.args, 'app-server', '--stdio'], {
        cwd: homedir(),
        env: buildChildEnv(resolved, { NO_COLOR: '1' }),
        stdio: ['pipe', 'pipe', 'pipe'],
        ...spawnGroupOptions(),
      })
    } catch (error) {
      resolve({ ok: false, error: messageOf(error) })
      return
    }
    timer = setTimeout(() => finish({ ok: false, error: 'Codex 限流查询超时' }), RPC_TIMEOUT_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    const send = (value) => {
      try {
        child.stdin.write(JSON.stringify(value) + '\n')
      } catch {
        /* finish 会由 close/error 触发 */
      }
    }
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk
      if (stdoutBuffer.length > 1024 * 1024) {
        finish({ ok: false, error: 'codex app-server 输出超过 1MB 上限' })
        return
      }
      for (;;) {
        const index = stdoutBuffer.indexOf('\n')
        if (index < 0) break
        const line = stdoutBuffer.slice(0, index).trim()
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        handleCodexQuotaRpcMessage(message, { send, finish })
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.on('error', (error) => finish({ ok: false, error: messageOf(error) }))
    child.on('close', (code) => {
      if (finished) return
      finish({ ok: false, error: `codex app-server 退出（code=${code}）${stderr ? `：${redact(stderr.trim()).slice(-200)}` : ''}` })
    })
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'dsh-multi-subagent', title: 'DSH multi-subagent', version: pluginVersion() } },
    })
  })
}

function unavailable(provider, note) {
  return { ok: true, mode: 'unavailable', provider, level: 'unknown', note }
}

/** OpenAI 官方域名（baseUrl 为空表示 Codex 默认官方端点）。 */
export function isOfficialOpenAiBase(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return true
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'openai.com' || host.endsWith('.openai.com') || host === 'chatgpt.com' || host.endsWith('.chatgpt.com')
  } catch {
    return false
  }
}

/** 当前 Codex 配置的额度来源：DeepSeek API 余额 / OpenAI 官方额度 / 不提供额度查询的第三方。 */
export function codexQuotaSource(config) {
  const baseUrl = typeof config?.baseUrl === 'string' ? config.baseUrl : ''
  if (deepseekOriginOf(baseUrl) !== '') return 'deepseek'
  if (baseUrl.trim() !== '' && !isOfficialOpenAiBase(baseUrl) && config?.requiresOpenaiAuth !== true) return 'third-party'
  return 'official'
}

/** Claude 本地缓存缺失或失效时的提示。 */
function claudeCacheNote(problem) {
  if (problem === 'account-changed') return '检测到 Claude 账号变更，请在 Claude Code 中执行 /usage 刷新用量缓存'
  if (problem === 'expired') return 'Claude 本地用量缓存已过期，请在 Claude Code 中执行 /usage 更新'
  if (problem === 'windows-passed') return 'Claude 本地用量缓存对应的额度窗口已重置，请在 Claude Code 中执行 /usage 更新'
  if (problem === 'bad-timestamp') return 'Claude 本地用量缓存时间异常，请在 Claude Code 中执行 /usage 更新'
  return '未检测到 Claude 官方套餐用量缓存；订阅账号可在 Claude Code 中执行 /usage 后刷新（API Key 按量计费，不显示订阅窗口）'
}

function claudeLocalClock(ms) {
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function claudeAccountUuidOf(parsed) {
  const value = parsed?.oauthAccount?.accountUuid ?? parsed?.account?.accountUuid
  return typeof value === 'string' ? value : ''
}

async function queryCodexQuota() {
  const config = readCodexProvider()
  const source = codexQuotaSource(config)
  if (source === 'deepseek') {
    const result = await fetchDeepSeekBalance(deepseekOriginOf(config.baseUrl), config.token)
    return result
  }
  if (source === 'third-party') {
    return unavailable(String(config.name || ''), '当前 Codex 接入的第三方服务不提供额度查询')
  }
  const rpc = await queryCodexRateLimitsViaAppServer()
  if (!rpc.ok) {
    const reason = String(rpc.error || '')
    if (/authentication required|not logged|not authenticated|unauthorized|login required|api key/i.test(reason)) {
      return unavailable('OpenAI', '当前 Codex 未使用 ChatGPT 订阅账号登录（或通过 API Key 接入），无法读取官方套餐额度')
    }
    return { ok: false, error: reason || 'Codex 官方额度查询失败' }
  }
  const normalized = normalizeCodexRateLimits(rpc.result)
  if (!normalized.ok) return unavailable('OpenAI', 'Codex 未返回可显示的套餐额度')
  return { ...normalized, note: '来自 Codex 官方套餐额度' }
}

async function queryClaudeQuota() {
  const env = readClaudeSettingsEnv()
  const baseUrl = env.ANTHROPIC_BASE_URL || ''
  const origin = deepseekOriginOf(baseUrl)
  if (origin !== '') {
    return fetchDeepSeekBalance(origin, claudeApiToken(env))
  }
  if (!isOfficialAnthropicBase(baseUrl)) {
    return unavailable('', '当前 Claude 接入的第三方网关不提供额度查询')
  }
  let problem = 'missing'
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'))
    const cached = parsed?.cachedUsageUtilization
    problem = claudeUsageCacheProblem(cached, { now: Date.now(), accountUuid: claudeAccountUuidOf(parsed) })
    if (problem === null) {
      const normalized = normalizeClaudeCachedUsage(cached)
      if (normalized.ok) {
        const clock = claudeLocalClock(Number(normalized.cachedAt))
        return {
          ...normalized,
          note: clock === '' ? '来自 Claude Code 本地用量缓存' : `来自 Claude Code 本地用量缓存（${clock} 写入）`,
        }
      }
    }
  } catch {
    /* 没有 ~/.claude.json 或没有缓存 */
  }
  return unavailable('Anthropic', claudeCacheNote(problem))
}

export async function readEngineQuota(engine, { force = false, maxAgeMs = CLI_QUOTA_TTL_MS, cacheOnly = false } = {}) {
  if (engine !== 'codex' && engine !== 'claude') {
    return { engine, ok: false, mode: 'unavailable', level: 'unknown', error: 'unsupported-engine', checkedAt: 0 }
  }
  const cached = quotaCache.get(engine)
  const now = Date.now()
  if (cacheOnly) {
    return cached
      ? { ...cached.value, engine, ok: true, checkedAt: cached.at, cached: true, notChecked: false }
      : { engine, ok: true, mode: 'unknown', level: 'unknown', checkedAt: 0, cached: false, notChecked: true }
  }
  if (!force && cached && now - cached.at < maxAgeMs) {
    return { ...cached.value, engine, ok: true, checkedAt: cached.at, cached: true, notChecked: false }
  }
  if (quotaInflight.has(engine)) return quotaInflight.get(engine)
  const task = (async () => {
    const result = engine === 'codex' ? await queryCodexQuota() : await queryClaudeQuota()
    const at = Date.now()
    if (result.ok) {
      const value = { ...result, engine }
      quotaCache.set(engine, { at, value })
      return { ...value, engine, checkedAt: at, cached: false, notChecked: false }
    }
    if (cached) {
      logger?.(`${engine} 额度刷新失败，保留旧值：${result.error}`)
      return { ...cached.value, engine, ok: false, checkedAt: cached.at, cached: true, stale: true, error: result.error }
    }
    logger?.(`${engine} 额度读取失败：${result.error}`)
    return { engine, ok: false, mode: 'unavailable', level: 'unknown', checkedAt: at, cached: false, stale: true, error: result.error }
  })()
  quotaInflight.set(engine, task)
  try {
    return await task
  } finally {
    quotaInflight.delete(engine)
  }
}
