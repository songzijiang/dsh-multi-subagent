/**
 * 外部子代理运行终态历史：按 run id 记录 done / failed / canceled。
 *
 * 右侧「子智能体」分栏的原生数据里，external 条目的状态永远是 inactive；
 * 客户端用自己的 /runs 数据覆盖图标，所以终态必须在 run 从 active 表移除后继续可查，
 * 并跨 DSH 重启保留。这里只存白名单字段，不写 promptHead 或原始输出。
 *
 * @module dsh-multi-subagent/outcomes
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { compactDiagnosis } from './diagnostics.mjs'
import { sanitize } from './live-log.mjs'

export const OUTCOME_STATUSES = new Set(['done', 'failed', 'canceled'])
export const OUTCOMES_LIMIT = 300

const ENGINES = new Set(['antigravity', 'codex', 'claude'])
const MODES = new Set(['blocking', 'async'])

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return ''
  return Array.from(sanitize(value.trim())).slice(0, maxChars).join('')
}

function cleanEntry(raw, fallbackTime) {
  if (!raw || typeof raw !== 'object') return undefined
  const id = cleanText(raw.id, 200)
  if (id === '' || !OUTCOME_STATUSES.has(raw.status)) return undefined
  const endedAt = Number.isFinite(raw.endedAt) ? Math.max(0, Math.trunc(raw.endedAt)) : fallbackTime
  const diagnosis = raw.diagnosis && typeof raw.diagnosis === 'object' ? compactDiagnosis(raw.diagnosis) : undefined
  return {
    id,
    sid: cleanText(raw.sid, 200),
    status: raw.status,
    title: cleanText(raw.title, 120),
    name: cleanText(raw.name, 80),
    engine: ENGINES.has(raw.engine) ? raw.engine : '',
    mode: MODES.has(raw.mode) ? raw.mode : '',
    ...(typeof raw.conversationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw.conversationId)
      ? { conversationId: raw.conversationId }
      : {}),
    endedAt,
    ...(diagnosis !== undefined ? { diagnosis } : {}),
  }
}

/**
 * @param {object} options
 * @param {string | undefined} options.file 持久化文件；缺省时退化为纯内存表
 * @param {{warn?: (message: string) => void} | undefined} [options.log]
 * @param {number} [options.limit]
 * @param {() => number} [options.now]
 */
export function createOutcomeStore({ file, log, limit = OUTCOMES_LIMIT, now = () => Date.now() } = {}) {
  const entries = new Map()
  let corruptPending = false
  let writeBlocked = false
  const warn = (message) => {
    try {
      log?.warn?.(message)
    } catch {
      /* ignore */
    }
  }

  const trim = () => {
    while (entries.size > limit) {
      // 优先淘汰条目最多的会话，避免单个会话刷屏把其他会话的最近摘要全部挤掉。
      const counts = new Map()
      for (const entry of entries.values()) counts.set(entry.sid, (counts.get(entry.sid) ?? 0) + 1)
      const floor = Math.min(20, limit)
      let oldestId
      let oldest = Infinity
      for (const [id, entry] of entries) {
        if ((counts.get(entry.sid) ?? 0) <= floor) continue
        if (entry.endedAt < oldest) {
          oldest = entry.endedAt
          oldestId = id
        }
      }
      if (oldestId === undefined) {
        for (const [id, entry] of entries) {
          if (entry.endedAt < oldest) {
            oldest = entry.endedAt
            oldestId = id
          }
        }
      }
      if (oldestId === undefined) break
      entries.delete(oldestId)
    }
  }

  if (typeof file === 'string' && file !== '') {
    let rawText
    try {
      rawText = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        writeBlocked = true
        warn(`读取子代理运行结果记录失败，本次仅使用内存记录且不改写原文件：${error?.message ?? error}`)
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
        warn(`子代理运行结果记录无法解析（保留原文件，后续写入前备份）：${parseError?.message ?? parseError}`)
      } else if (Number(parsed?.version) > 1) {
        writeBlocked = true
        warn(`子代理运行结果记录版本 ${parsed?.version} 高于当前支持版本，保留原文件且不改写`)
      } else if (!Array.isArray(parsed) && !Array.isArray(parsed?.outcomes)) {
        corruptPending = true
        warn('子代理运行结果记录结构无效（保留原文件，后续写入前备份）')
      } else {
        const list = Array.isArray(parsed) ? parsed : parsed.outcomes
        for (const raw of list) {
          const entry = cleanEntry(raw, 0)
          if (entry !== undefined && !entries.has(entry.id)) entries.set(entry.id, entry)
        }
        trim()
      }
    }
  }

  const persist = () => {
    if (typeof file !== 'string' || file === '' || writeBlocked) return
    const json = JSON.stringify({ version: 1, outcomes: [...entries.values()] })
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
        warn(`原运行结果记录无法解析，已备份到 ${backup}`)
      } catch (error) {
        warn(`无法备份损坏的运行结果记录，放弃本次写入以保留原文件：${error?.message ?? error}`)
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
      warn(`原子写入子代理运行结果记录失败（保留原文件）：${error?.message ?? error}`)
      return
    }
    try {
      chmodSync(file, 0o600)
    } catch {
      /* Windows / 权限不允许时忽略 */
    }
  }

  return {
    /** 首次终局锁定：同一 run id 后续再写一律忽略。 */
    finish(id, status, meta = {}) {
      const entry = cleanEntry({ ...meta, id, status }, now())
      if (entry === undefined || entries.has(entry.id)) return false
      entries.set(entry.id, entry)
      trim()
      persist()
      return true
    },
    list(sid = '') {
      const all = [...entries.values()]
      const filtered = typeof sid === 'string' && sid !== '' ? all.filter((entry) => entry.sid === sid) : all
      return filtered.map((entry) => ({ ...entry }))
    },
    get(id) {
      const entry = entries.get(id)
      return entry === undefined ? undefined : { ...entry }
    },
    get size() {
      return entries.size
    },
  }
}
