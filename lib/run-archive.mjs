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
export const RUN_ARCHIVE_CHAR_BUDGET = 4_000_000
export const RUN_EVENT_LINES_MAX = 200
export const RUN_EVENT_HEAD_LINES = 20
const PROMPT_MAX_CHARS = 8000
const REPLY_MAX_CHARS = 12000
const EVENT_LINE_MAX_CHARS = 600
const HARD_SCAN_CHARS = 256 * 1024
const PER_SID_FLOOR = 20
const ENGINES = new Set(['antigravity', 'codex', 'claude'])
const MODES = new Set(['blocking', 'async'])
const STATUSES = new Set(['running', 'done', 'failed', 'canceled'])
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  // 先在足够大的硬上限内完整脱敏，再按目标长度截断；否则跨截断点的 PEM/密钥会漏出。
  const limited = trimmed.length > HARD_SCAN_CHARS ? trimmed.slice(0, HARD_SCAN_CHARS) : trimmed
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
    ...(raw.archiveOnly === true ? { archiveOnly: true } : {}),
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
  const weights = new Map()
  let totalWeight = 0
  const warn = (message) => {
    try {
      log?.warn?.(message)
    } catch {
      /* ignore */
    }
  }
  let corruptPending = false
  let writeBlocked = false

  const weightOf = (entry) =>
    400 +
    entry.prompt.length +
    entry.reply.length +
    entry.events.reduce((sum, line) => sum + line.length + 2, 0) +
    (entry.diagnosis === undefined ? 0 : JSON.stringify(entry.diagnosis).length)
  const insert = (entry) => {
    entries.set(entry.id, entry)
    const weight = weightOf(entry)
    weights.set(entry.id, weight)
    totalWeight += weight
  }
  const erase = (id) => {
    totalWeight -= weights.get(id) ?? 0
    weights.delete(id)
    entries.delete(id)
  }

  const trim = (protectId = '') => {
    while (entries.size > limit || totalWeight > RUN_ARCHIVE_CHAR_BUDGET) {
      const counts = new Map()
      for (const entry of entries.values()) counts.set(entry.sid, (counts.get(entry.sid) ?? 0) + 1)
      const floor = Math.min(PER_SID_FLOOR, limit)
      let oldestId
      let oldest = Infinity
      for (const [id, entry] of entries) {
        if (id === protectId) continue
        if ((counts.get(entry.sid) ?? 0) <= floor) continue
        if (entry.endedAt < oldest) {
          oldest = entry.endedAt
          oldestId = id
        }
      }
      if (oldestId === undefined) {
        for (const [id, entry] of entries) {
          if (id === protectId) continue
          if (entry.endedAt < oldest) {
            oldest = entry.endedAt
            oldestId = id
          }
        }
      }
      if (oldestId === undefined) break
      erase(oldestId)
    }
  }

  if (typeof file === 'string' && file !== '') {
    let rawText
    try {
      rawText = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        writeBlocked = true
        warn(`读取外部子代理运行归档失败，本次仅使用内存归档且不改写原文件：${error?.message ?? error}`)
      }
    }
    if (rawText !== undefined) {
      let parsed
      let parseError
      try {
        parsed = JSON.parse(rawText)
      } catch (error) {
        parseError = error
      }
      if (parseError !== undefined) {
        corruptPending = true
        warn(`外部子代理运行归档无法解析（保留原文件，后续写入前备份）：${parseError?.message ?? parseError}`)
      } else if (Number(parsed?.version) > RUN_ARCHIVE_VERSION) {
        // 版本必须先于结构校验：更高版本可能已把 runs 演进为其他顶层字段。
        writeBlocked = true
        warn(`外部子代理运行归档版本 ${parsed?.version} 高于当前支持版本，保留原文件且不改写`)
      } else if (!Array.isArray(parsed) && !Array.isArray(parsed?.runs)) {
        corruptPending = true
        warn('外部子代理运行归档结构无效（保留原文件，后续写入前备份）')
      } else {
        const list = Array.isArray(parsed) ? parsed : parsed.runs
        for (const raw of list) {
          const entry = cleanEntry(raw, 0)
          if (entry !== undefined && !entries.has(entry.id)) insert(entry)
        }
        trim()
      }
    }
  }

  const persist = () => {
    if (typeof file !== 'string' || file === '' || writeBlocked) return
    const json = JSON.stringify({ version: RUN_ARCHIVE_VERSION, runs: [...entries.values()] })
    try {
      mkdirSync(dirname(file), { recursive: true })
    } catch {
      /* 目录通常已存在；写文件时再报错 */
    }
    if (corruptPending) {
      const backup = `${file}.corrupt-${Date.now()}`
      try {
        renameSync(file, backup)
        corruptPending = false
        warn(`原运行归档无法解析，已备份到 ${backup}`)
      } catch (error) {
        // 备份失败必须放弃写入：否则损坏原文件会被无备份覆盖，违背保护承诺。
        warn(`无法备份损坏的运行归档，放弃本次写入以保留原文件：${error?.message ?? error}`)
        return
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
      // 不再直接覆盖原文件：保留上一份完整归档，宁可本次新记录只留在内存。
      warn(`原子写入外部子代理运行归档失败（保留原文件）：${error?.message ?? error}`)
      return
    }
    try {
      chmodSync(file, 0o600)
    } catch {
      /* Windows / 权限不允许时忽略 */
    }
  }

  return {
    /** 追加一条运行记录；同一 run id 首次写入后忽略后续（与 outcomes 的终局锁定一致）。 */
    record(raw) {
      const entry = cleanEntry(raw, now())
      if (entry === undefined || entries.has(entry.id)) return false
      insert(entry)
      trim()
      persist()
      return true
    },
    get(id, sid) {
      if (typeof id !== 'string' || id === '' || typeof sid !== 'string' || sid === '') return undefined
      const entry = entries.get(id)
      return entry !== undefined && entry.sid === sid ? cloneEntry(entry) : undefined
    },
    /** 已取消运行的结果迟到时，只补填一次空的部分回复；不改状态、权限或其他字段。 */
    fillReply(id, sid, rawReply) {
      if (typeof id !== 'string' || id === '' || typeof sid !== 'string' || sid === '') return false
      const entry = entries.get(id)
      if (entry === undefined || entry.sid !== sid || entry.status !== 'canceled' || entry.reply !== '') return false
      const reply = cleanText(rawReply, REPLY_MAX_CHARS)
      if (reply === '') return false
      entry.reply = reply
      const nextWeight = weightOf(entry)
      totalWeight += nextWeight - (weights.get(id) ?? 0)
      weights.set(id, nextWeight)
      trim(id)
      persist()
      return true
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
    /** 仅宿主 /runs 汇总使用；按 sid 聚合的查看器接口仍走 list({ sid })。 */
    listAll() {
      return [...entries.values()].map(cloneEntry).sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt)
    },
    /** 轻量元数据摘要（不含 prompt/reply/events），供 /runs 的 outcomes 合并使用。 */
    listSummaries(sid = '') {
      const out = []
      for (const entry of entries.values()) {
        if (typeof sid === 'string' && sid !== '' && entry.sid !== sid) continue
        const summary = {
          id: entry.id,
          sid: entry.sid,
          status: entry.status,
          title: entry.title,
          name: entry.name,
          engine: entry.engine,
          mode: entry.mode,
          endedAt: entry.endedAt,
          ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
        }
        if (entry.diagnosis !== undefined) summary.diagnosis = JSON.parse(JSON.stringify(entry.diagnosis))
        if (entry.archiveOnly === true) summary.archiveOnly = true
        out.push(summary)
      }
      return out
    },
    get size() {
      return entries.size
    },
  }
}
