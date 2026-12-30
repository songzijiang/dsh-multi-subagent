/**
 * 持久化外部子代理运行详情归档，供右侧栏只读查看器按运行 / conversation_id 聚合展示。
 * 只存白名单字段并做脱敏与体积上限，不落上游 CLI 原始 sessionId。
 *
 * @module dsh-multi-subagent/run-archive
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { compactDiagnosis } from './diagnostics.mjs'
import { sanitize } from './live-log.mjs'

export const RUN_ARCHIVE_VERSION = 1
export const RUN_ARCHIVE_LIMIT = 300
export const RUN_EVENT_LINES_MAX = 200
export const RUN_EVENT_HEAD_LINES = 20
const PROMPT_MAX_CHARS = 8000
const REPLY_MAX_CHARS = 12000
const EVENT_LINE_MAX_CHARS = 600
const ENGINES = new Set(['antigravity', 'codex', 'claude'])
const MODES = new Set(['blocking', 'async'])
const STATUSES = new Set(['running', 'done', 'failed', 'canceled'])
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  const scanBudget = maxChars + 4096
  const limited = trimmed.length > scanBudget ? trimmed.slice(0, scanBudget) : trimmed
  const safe = sanitize(limited)
  return Array.from(safe.trim()).slice(0, maxChars).join('')
}

function cleanTime(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback
}

function cleanEvents(raw, sourceTruncated = false) {
  if (!Array.isArray(raw)) return { events: [], eventsTruncated: false }
  const lines = raw.filter((line) => typeof line === 'string' && line.trim() !== '').map((line) => cleanText(line, EVENT_LINE_MAX_CHARS))
  const eventsTruncated = sourceTruncated === true || lines.length > RUN_EVENT_LINES_MAX
  if (lines.length <= RUN_EVENT_LINES_MAX) return { events: lines, eventsTruncated }
  return {
    events: [
      ...lines.slice(0, RUN_EVENT_HEAD_LINES),
      ...lines.slice(-(RUN_EVENT_LINES_MAX - RUN_EVENT_HEAD_LINES)),
    ],
    eventsTruncated,
  }
}

function cleanEntry(raw, fallbackEnd) {
  if (!raw || typeof raw !== 'object') return undefined
  const id = cleanText(raw.id, 200)
  const sid = cleanText(raw.sid, 200)
  if (id === '' || sid === '') return undefined
  const status = STATUSES.has(raw.status) ? raw.status : 'failed'
  const engine = ENGINES.has(raw.engine) ? raw.engine : ''
  const mode = MODES.has(raw.mode) ? raw.mode : ''
  const conversationId =
    typeof raw.conversationId === 'string' && CONVERSATION_ID_RE.test(raw.conversationId) ? raw.conversationId : ''
  const permission = raw.permission === 'allow' || raw.permission === 'reject' ? raw.permission : ''
  const diagnosis = raw.diagnosis && typeof raw.diagnosis === 'object' ? compactDiagnosis(raw.diagnosis) : undefined
  const events = cleanEvents(raw.events, raw.eventsTruncated === true)
  return {
    id,
    sid,
    status,
    title: cleanText(raw.title, 200),
    name: cleanText(raw.name, 120),
    engine,
    mode,
    ...(conversationId !== '' ? { conversationId } : {}),
    permission,
    model: cleanText(raw.model, 200),
    effort: cleanText(raw.effort, 40),
    prompt: cleanText(raw.prompt, PROMPT_MAX_CHARS),
    reply: cleanText(raw.reply, REPLY_MAX_CHARS),
    startedAt: cleanTime(raw.startedAt, 0),
    endedAt: cleanTime(raw.endedAt, fallbackEnd),
    events: events.events,
    eventsTruncated: events.eventsTruncated,
    ...(diagnosis !== undefined ? { diagnosis } : {}),
  }
}

function cloneEntry(entry) {
  return {
    ...entry,
    events: [...entry.events],
    ...(entry.diagnosis !== undefined ? { diagnosis: JSON.parse(JSON.stringify(entry.diagnosis)) } : {}),
  }
}

/**
 * @param {object} options
 * @param {string | undefined} options.file 持久化文件；缺省时退化为纯内存归档
 * @param {{warn?: (message: string) => void} | undefined} [options.log]
 * @param {number} [options.limit]
 * @param {() => number} [options.now]
 */
export function createRunArchive({ file, log, limit = RUN_ARCHIVE_LIMIT, now = () => Date.now() } = {}) {
  const entries = new Map()
  const warn = (message) => {
    try {
      log?.warn?.(message)
    } catch {
      /* ignore */
    }
  }
  let corruptPending = false

  const trim = () => {
    while (entries.size > limit) {
      let oldestId
      let oldest = Infinity
      for (const [id, entry] of entries) {
        if (entry.endedAt < oldest) {
          oldest = entry.endedAt
          oldestId = id
        }
      }
      if (oldestId === undefined) break
      entries.delete(oldestId)
    }
  }

  if (typeof file === 'string' && file !== '') {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(parsed) && !Array.isArray(parsed?.runs)) throw new Error('invalid archive shape')
      if (Number(parsed?.version) > RUN_ARCHIVE_VERSION) throw new Error('unsupported archive version')
      const list = Array.isArray(parsed) ? parsed : parsed.runs
      for (const raw of list) {
        const entry = cleanEntry(raw, 0)
        if (entry !== undefined && !entries.has(entry.id)) entries.set(entry.id, entry)
      }
      trim()
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        corruptPending = true
        warn(`读取外部子代理运行归档失败（保留原文件，后续写入前备份）：${error?.message ?? error}`)
      }
    }
  }

  const persist = () => {
    if (typeof file !== 'string' || file === '') return
    const json = JSON.stringify({ version: RUN_ARCHIVE_VERSION, runs: [...entries.values()] })
    try {
      mkdirSync(dirname(file), { recursive: true })
    } catch {
      /* 目录通常已存在；写文件时再报错 */
    }
    try {
      if (corruptPending) {
        const backup = `${file}.corrupt-${Date.now()}`
        try {
          renameSync(file, backup)
          corruptPending = false
          warn(`原运行归档无法解析，已备份到 ${backup}`)
        } catch {
          /* 原文件无法移动时继续尝试写入，避免阻断运行 */
        }
      }
      const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        writeFileSync(temp, json, { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, file)
      } catch (error) {
        try {
          rmSync(temp, { force: true })
        } catch {
          /* ignore */
        }
        throw error
      }
      try {
        chmodSync(file, 0o600)
      } catch {
        /* Windows / 权限不允许时忽略 */
      }
      return
    } catch (error) {
      warn(`原子写入外部子代理运行归档失败，尝试直接覆盖：${error?.message ?? error}`)
    }
    try {
      writeFileSync(file, json, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      warn(`保存外部子代理运行归档失败：${error?.message ?? error}`)
    }
  }

  return {
    /** 追加一条运行记录；同一 run id 首次写入后忽略后续（与 outcomes 的终局锁定一致）。 */
    record(raw) {
      const entry = cleanEntry(raw, now())
      if (entry === undefined || entries.has(entry.id)) return false
      entries.set(entry.id, entry)
      trim()
      persist()
      return true
    },
    get(id, sid) {
      if (typeof id !== 'string' || id === '' || typeof sid !== 'string' || sid === '') return undefined
      const entry = entries.get(id)
      return entry !== undefined && entry.sid === sid ? cloneEntry(entry) : undefined
    },
    /** 只读列表；必须提供 sid，避免跨会话泄露。按开始时间升序返回。 */
    list({ sid, conversationId } = {}) {
      if (typeof sid !== 'string' || sid === '') return []
      const out = []
      for (const entry of entries.values()) {
        if (entry.sid !== sid) continue
        if (typeof conversationId === 'string' && conversationId !== '' && entry.conversationId !== conversationId) continue
        out.push(cloneEntry(entry))
      }
      out.sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt)
      return out
    },
    get size() {
      return entries.size
    },
  }
}
