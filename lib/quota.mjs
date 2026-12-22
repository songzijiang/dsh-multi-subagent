/**
 * 额度查询 —— 直接以本机登录身份跑 `agy -p "/quota" --output-format json`。
 *
 * agy 把额度分成两组，每组两个桶：
 *   Gemini Models        weekly / 5h   （Gemini 4 全系 + Orchestrator）
 *   Claude and GPT models weekly / 5h （Claude Opus / Sonnet）
 *
 * 状态分级（按剩余比例，越小越危险）：
 *   red     周额度 < 2%  或 5 小时额度 < 5%
 *   yellow  周额度 < 5%  或 5 小时额度 < 20%
 *   green   其余
 *   unknown 查询失败 / 数据缺失（不阻断运行，只显示灰点）
 *
 * 5 小时桶的 reset_time 常为 1970-01-01，表示当前没有消耗窗口（remaining_fraction = 1），
 * 不需要特殊处理，直接按比例比较即可。
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'

import { buildChildEnv } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { agyExecutable, messageOf, suppressAgyUpdateCheck } from './settings.mjs'

const CACHE_TTL_MS = 30_000
const QUERY_TIMEOUT_MS = 30_000
const MAX_BUFFER = 512 * 1024

/** 宿主侧注入的日志函数；失败原因写进 antigravity-subagent.log，便于排查宿主环境问题。 */
let logger = null

export function setQuotaLogger(fn) {
  logger = typeof fn === 'function' ? fn : null
}

export const RED_WEEKLY = 0.02
export const RED_FIVE_HOUR = 0.05
export const YELLOW_WEEKLY = 0.05
export const YELLOW_FIVE_HOUR = 0.2

/** 缓存最近一次成功结果；失败不覆盖旧值，避免网络抖动把已知额度抹掉。 */
let cache = null
/** 同一条查询在途时复用，避免打开面板和运行前检查并发起两个 agy 进程。 */
let inflight = null

/**
 * 模型 id → 额度分组。
 * claude-* 用 Claude 组；gemini-*、gemini-pro-orchestrator* 用 Gemini 组。
 * 'follow' 表示不传 --model，agy 用自身默认（Gemini），按 Gemini 组判断。
 */
export function quotaGroupOf(model) {
  const id = String(model ?? '').trim().toLowerCase()
  return id.startsWith('claude') ? 'claude' : 'gemini'
}

function bucketOf(raw, window) {
  const buckets = Array.isArray(raw?.buckets) ? raw.buckets : []
  return buckets.find((bucket) => bucket && bucket.window === window) ?? null
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null
  const remaining = Number(raw.remaining_fraction)
  return {
    remaining: Number.isFinite(remaining) ? Math.max(0, Math.min(1, remaining)) : null,
    resetAt: typeof raw.reset_time === 'string' ? raw.reset_time : '',
    description: typeof raw.description === 'string' ? raw.description : '',
  }
}

function normalizeGroup(raw) {
  return {
    name: typeof raw?.name === 'string' ? raw.name : '',
    weekly: normalizeBucket(bucketOf(raw, 'weekly')),
    fiveHour: normalizeBucket(bucketOf(raw, '5h')),
  }
}

/** 把 agy 的 JSON 输出规整成 { gemini, claude } 两组。 */
export function normalizeQuota(payload) {
  const groups = payload?.command?.data?.groups
  const list = Array.isArray(groups) ? groups : []
  const out = { gemini: null, claude: null }
  for (const raw of list) {
    const name = String(raw?.name ?? '').toLowerCase()
    if (name.includes('gemini')) out.gemini = normalizeGroup(raw)
    else if (name.includes('claude')) out.claude = normalizeGroup(raw)
  }
  return out
}

/** 剩余比例 → green / yellow / red；两组都没有数据时为 unknown。 */
export function quotaLevel(group) {
  if (!group) return 'unknown'
  const weekly = group.weekly?.remaining
  const fiveHour = group.fiveHour?.remaining
  if (typeof weekly !== 'number' && typeof fiveHour !== 'number') return 'unknown'
  if (
    (typeof weekly === 'number' && weekly < RED_WEEKLY) ||
    (typeof fiveHour === 'number' && fiveHour < RED_FIVE_HOUR)
  ) {
    return 'red'
  }
  if (
    (typeof weekly === 'number' && weekly < YELLOW_WEEKLY) ||
    (typeof fiveHour === 'number' && fiveHour < YELLOW_FIVE_HOUR)
  ) {
    return 'yellow'
  }
  return 'green'
}

function queryOnce() {
  return new Promise((resolve) => {
    suppressAgyUpdateCheck()
    execFile(
      agyExecutable(),
      ['-p', '/quota', '--output-format', 'json'],
      {
        timeout: QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_BUFFER,
        // 宿主进程的 cwd 可能是 asar 虚拟路径或只读安装目录，agy 在那种 cwd 下会起不来；
        // 统一放到用户目录，和交互式 agy 的运行环境一致，并剥离 ELECTRON_RUN_AS_NODE。
        cwd: homedir(),
        env: buildChildEnv(null, { NO_COLOR: '1' }),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = sanitize(String(stderr ?? '').trim().slice(0, 300))
          const message = detail === '' ? sanitize(messageOf(error)) : `${sanitize(messageOf(error))} | stderr: ${detail}`
          logger?.(`额度查询失败：${message}`)
          resolve({ ok: false, error: message })
          return
        }
        const text = String(stdout ?? '').trim()
        try {
          const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
          const groups = normalizeQuota(parsed)
          if (groups.gemini === null && groups.claude === null) {
            logger?.(`额度输出结构不符：${sanitize(text.slice(0, 240))}`)
            resolve({ ok: false, error: 'quota-output-empty' })
            return
          }
          resolve({ ok: true, groups })
        } catch (parseError) {
          logger?.(`额度输出解析失败：${sanitize(messageOf(parseError))} | stdout 前缀：${sanitize(text.slice(0, 240))}`)
          resolve({ ok: false, error: `解析额度输出失败：${sanitize(messageOf(parseError))}` })
        }
      },
    )
  })
}

/**
 * 读额度。
 *   cacheOnly=true → 只返回内存里的最近结果，没有就返回未检查，绝不起 agy；
 *   force=false 且缓存年龄 < maxAgeMs → 直接复用，不起 agy；
 *   force=true 绕过缓存，但仍在途的查询会复用；
 *   查询失败时若有旧结果，连带旧 groups 一起返回（stale=true），让调用方继续显示上次额度。
 * 返回 { ok, groups?, error?, checkedAt, stale?, cached?, cacheOnly?, notChecked? }。
 */
export function readQuota({ force = false, maxAgeMs = CACHE_TTL_MS, cacheOnly = false } = {}) {
  const now = Date.now()
  if (cacheOnly) {
    if (cache !== null) {
      return Promise.resolve({ ...cache.value, ok: true, checkedAt: cache.at, cached: true, stale: false })
    }
    return Promise.resolve({
      ok: false,
      groups: null,
      error: 'not-checked',
      checkedAt: 0,
      cached: false,
      stale: true,
      cacheOnly: true,
      notChecked: true,
    })
  }
  const age = cache !== null ? now - cache.at : Number.POSITIVE_INFINITY
  if (!force && cache !== null && age < maxAgeMs) {
    return Promise.resolve({ ...cache.value, checkedAt: cache.at, cached: true, stale: false })
  }
  if (inflight !== null) {
    return inflight.then((result) => ({
      ...result,
      checkedAt: result.ok ? (cache?.at ?? now) : (cache?.at ?? 0),
      cached: true,
    }))
  }
  inflight = queryOnce().then(
    (result) => {
      inflight = null
      if (result.ok) {
        cache = { at: Date.now(), value: result }
        return { ...result, checkedAt: cache.at, cached: false, stale: false }
      }
      return cachedFailure(result.error)
    },
    (error) => {
      inflight = null
      return cachedFailure(messageOf(error))
    },
  )
  return inflight
}

/** 查询失败时退回上一次成功结果；没有旧值时返回纯失败。 */
function cachedFailure(error) {
  if (cache !== null) {
    return { ...cache.value, ok: false, error, checkedAt: cache.at, cached: true, stale: true }
  }
  return { ok: false, error, checkedAt: 0, cached: false, stale: true }
}

/** 百分比文本，如 38%。 */
export function formatPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.floor(Math.max(0, value) * 100)}%` : '未知'
}

/** 一行摘要：周 38% · 5h 96%。 */
export function describeGroup(group) {
  if (!group) return '额度数据缺失'
  return `周 ${formatPercent(group.weekly?.remaining)} · 5h ${formatPercent(group.fiveHour?.remaining)}`
}

export const GROUP_LABEL = { gemini: 'Gemini', claude: 'Claude' }
