/**
 * Codex / Claude 的模型目录（带内存缓存）。
 *
 * - Codex：`codex debug models` 输出当前生效的模型目录；包含 effort 列表。
 * - Claude：settings.json 的模型值与 DeepSeek /models 合并；没有数据时回退到内置模型别名。
 *
 * 这里只读取配置与公开的模型列表接口，不发起推理请求。
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'

import { claudeApiToken, deepseekOriginOf, readClaudeSettingsEnv } from './cli-config.mjs'
import { buildChildEnv, resolveCodexCommand } from './engines.mjs'
import { sanitize } from './live-log.mjs'

export const MODEL_CACHE_TTL_MS = 5 * 60 * 1000
const FETCH_TIMEOUT_MS = 9000
const EXEC_TIMEOUT_MS = 15_000
const MAX_BUFFER = 4 * 1024 * 1024

const modelCache = new Map()
const modelInflight = new Map()
let logger = null

export function setModelLogger(fn) {
  logger = typeof fn === 'function' ? fn : null
}

export function clearModelCache() {
  modelCache.clear()
}

function redact(text) {
  return sanitize(String(text ?? ''))
}

function messageOf(error) {
  return redact(error?.message ?? error)
}

/** 把 `codex debug models` 的原始 JSON 规整成前端配置；可见性过滤与 priority 排序。 */
export function normalizeCodexDebugModels(payload) {
  const list = Array.isArray(payload?.models) ? payload.models : Array.isArray(payload) ? payload : []
  const seen = new Set()
  const normalized = []
  list.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    if (item.visibility === 'hide' || item.hidden === true) return
    const id = typeof item.slug === 'string' ? item.slug : typeof item.id === 'string' ? item.id : ''
    if (id === '' || seen.has(id)) return
    seen.add(id)
    const rawEfforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
      : Array.isArray(item.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts
        : []
    const efforts = []
    for (const effortEntry of rawEfforts) {
      const value =
        typeof effortEntry === 'string'
          ? effortEntry
          : effortEntry && typeof effortEntry === 'object'
            ? effortEntry.effort || effortEntry.reasoningEffort
            : ''
      if (typeof value === 'string' && value !== '' && !efforts.includes(value)) efforts.push(value)
    }
    normalized.push({
      model: {
        id,
        label: String(item.display_name || item.displayName || id),
        ...(typeof item.description === 'string' && item.description !== '' ? { description: item.description } : {}),
        efforts,
        defaultEffort: String(item.default_reasoning_level || item.defaultReasoningEffort || ''),
      },
      index,
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : Number.MAX_SAFE_INTEGER,
    })
  })
  // priority 越小越靠前；没有 priority 的保持原顺序。
  return normalized
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.model)
}

function queryCodexModels() {
  return new Promise((resolve) => {
    const resolved = resolveCodexCommand()
    if (!resolved) {
      resolve({ ok: false, error: '未找到本机 codex CLI' })
      return
    }
    execFile(
      resolved.command,
      [...resolved.args, 'debug', 'models'],
      {
        cwd: homedir(),
        env: buildChildEnv(resolved, { NO_COLOR: '1' }),
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: redact(messageOf(error) || String(stderr || '').trim()) })
          return
        }
        try {
          const models = normalizeCodexDebugModels(JSON.parse(String(stdout)))
          if (models.length === 0) resolve({ ok: false, error: 'codex 模型目录为空' })
          else resolve({ ok: true, models, source: 'codex-cli' })
        } catch (parseError) {
          resolve({ ok: false, error: `解析 codex 模型目录失败：${messageOf(parseError)}` })
        }
      },
    )
  })
}

const CLAUDE_MODEL_ENV_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
]

/** 把 Claude settings 的模型值与 DeepSeek /models 的条目合并去重。 */
export function mergeClaudeModels(env = {}, apiModels = [], opts = {}) {
  const seen = new Set()
  const out = []
  const add = (id, label, extra = {}) => {
    const value = typeof id === 'string' ? id.trim() : ''
    if (value === '' || seen.has(value)) return
    seen.add(value)
    out.push({ id: value, label: label || value, ...extra })
  }
  for (const key of CLAUDE_MODEL_ENV_KEYS) {
    const value = typeof env[key] === 'string' ? env[key].trim() : ''
    if (value !== '') add(value, value)
  }
  for (const item of Array.isArray(apiModels) ? apiModels : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.trim() === '') continue
    add(item.id, item.name || item.label || item.id)
  }
  if (out.length === 0 && opts.fallbackAliases !== false) {
    for (const alias of ['sonnet', 'opus', 'haiku']) add(alias, alias)
  }
  return out
}

async function queryDeepSeekModels(origin, token) {
  if (!token) return { ok: false, error: '未找到 DeepSeek API key' }
  try {
    const response = await fetch(`${origin}/models`, {
      headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return { ok: false, error: `DeepSeek 模型列表 HTTP ${response.status}` }
    const payload = await response.json()
    const list = Array.isArray(payload?.data)
      ? payload.data
          .filter((item) => item && typeof item.id === 'string')
          .map((item) => ({ id: item.id, name: typeof item.name === 'string' ? item.name : item.id }))
      : []
    return { ok: list.length > 0, models: list, ...(list.length === 0 ? { error: 'DeepSeek 模型列表为空' } : {}) }
  } catch (error) {
    return { ok: false, error: `DeepSeek 模型列表请求失败：${messageOf(error)}` }
  }
}

async function queryClaudeModels() {
  const env = readClaudeSettingsEnv()
  const baseUrl = env.ANTHROPIC_BASE_URL || ''
  const origin = deepseekOriginOf(baseUrl)
  let apiModels = []
  let source = 'claude-settings'
  let error = ''
  if (origin !== '') {
    const listed = await queryDeepSeekModels(origin, claudeApiToken(env))
    if (listed.ok) {
      apiModels = listed.models
      source = 'deepseek-api'
    } else {
      error = listed.error || ''
    }
  }
  const models = mergeClaudeModels(env, apiModels, { fallbackAliases: origin === '' })
  if (models.length === 0) return { ok: false, error: error || 'Claude 没有可显示的模型' }
  return { ok: true, models, source, ...(error ? { note: error } : {}) }
}

/**
 * 读取某引擎的模型列表。返回的 `models` 在失败但有旧缓存时仍然保留旧列表。
 * cacheOnly=true 时只读内存缓存，绝不发起 CLI/网络。
 */
export async function readEngineModels(engine, { force = false, maxAgeMs = MODEL_CACHE_TTL_MS, cacheOnly = false } = {}) {
  if (engine !== 'codex' && engine !== 'claude') {
    return { engine, models: [], source: '', checkedAt: 0, error: 'unsupported-engine' }
  }
  const cached = modelCache.get(engine)
  const now = Date.now()
  if (cacheOnly) {
    return cached
      ? { ...cached.value, engine, checkedAt: cached.at, cached: true }
      : { engine, models: [], source: '', checkedAt: 0, cached: false, notChecked: true }
  }
  if (!force && cached && now - cached.at < maxAgeMs) {
    return { ...cached.value, engine, checkedAt: cached.at, cached: true }
  }
  if (modelInflight.has(engine)) return modelInflight.get(engine)
  const task = (async () => {
    const result = engine === 'codex' ? await queryCodexModels() : await queryClaudeModels()
    const at = Date.now()
    if (result.ok) {
      const value = { engine, models: result.models, source: result.source, ...(result.note ? { note: result.note } : {}) }
      modelCache.set(engine, { at, value })
      return { ...value, checkedAt: at, cached: false }
    }
    if (cached) {
      logger?.(`${engine} 模型列表刷新失败，保留旧值：${result.error}`)
      return { ...cached.value, engine, checkedAt: cached.at, cached: true, stale: true, error: result.error }
    }
      logger?.(`${engine} 模型列表读取失败：${result.error}`)
    return { engine, models: [], source: '', checkedAt: at, cached: false, stale: true, error: result.error }
  })()
  modelInflight.set(engine, task)
  try {
    return await task
  } finally {
    modelInflight.delete(engine)
  }
}
