/**
 * 外部子代理会话续接 ID 的持久化。
 *
 * 旧实现把所有会话写进同一个 antigravity-sessions.json，读-改-写没有加锁：
 * 两个 shim 同时结束时会互相覆盖；override 缺少 sid 时还会共用 `default` 键串话。
 * 现在：
 *   - 每个 (engine, sid) 一个文件（名称为 sha256 前缀），天然无并发读改写；
 *   - sid 为空时拒绝读写，不再有共享默认键；
 *   - 读取时若新文件不存在，回退查旧 antigravity-sessions.json 里的对应键，升级后不丢续接。
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDir } from './settings.mjs'

export function sessionsDirPath() {
  return join(stateDir(), 'multi-subagent-sessions')
}

function legacySessionsPath() {
  return join(stateDir(), 'antigravity-sessions.json')
}

function keyOf(engine, sid) {
  const cleanEngine = typeof engine === 'string' && engine !== '' ? engine : 'antigravity'
  const cleanSid = typeof sid === 'string' ? sid.trim() : ''
  if (cleanSid === '') return ''
  return `${cleanSid}::${cleanEngine}`
}

function fileOf(key) {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 32)
  return join(sessionsDirPath(), `${hash}.json`)
}

function readJsonObject(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  } catch {
    return null
  }
}

function legacyEntry(engine, sid) {
  if (typeof sid !== 'string' || sid === '') return undefined
  const map = readJsonObject(legacySessionsPath())
  if (map === null) return undefined
  // 旧 antigravity shim 直接用 sid 当键；codex/claude shim 用 `${sid}::${engine}`。
  // 裸 sid 键只属于 antigravity，不能被其他引擎当成自己的历史会话。
  const candidates = engine === 'antigravity' ? [sid, `${sid}::antigravity`] : [`${sid}::${engine}`]
  for (const key of candidates) {
    const entry = map[key]
    if (entry && typeof entry === 'object' && typeof entry.sessionId === 'string' && entry.sessionId !== '') return entry
  }
  return undefined
}

/**
 * 读取某引擎 + 某 DSH 会话保存的外部会话 ID；没有记录返回 undefined。
 * @param {string} engine
 * @param {string} sid
 */
export function readSavedSession(engine, sid) {
  const key = keyOf(engine, sid)
  if (key === '') return undefined
  const entry = readJsonObject(fileOf(key))
  if (entry !== null) {
    // 删除标记：旧映射里的同名键也不能再被读出来。
    if (entry.forgotten === true) return undefined
    if (typeof entry.sessionId === 'string' && entry.sessionId !== '') {
      return { sessionId: entry.sessionId, at: Number.isFinite(entry.at) ? entry.at : 0, legacy: false }
    }
  }
  const legacy = legacyEntry(engine, sid)
  if (legacy !== undefined) {
    return {
      sessionId: legacy.sessionId,
      at: Number.isFinite(legacy.at) ? legacy.at : 0,
      legacy: true,
    }
  }
  return undefined
}

/** 原子写入单个会话的续接 ID；sid 为空时直接返回 false。 */
export function saveSession(engine, sid, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 500) return false
  const key = keyOf(engine, sid)
  if (key === '') return false
  try {
    writeFileAtomic(fileOf(key), JSON.stringify({ sessionId, at: Date.now() }))
    return true
  } catch {
    return false
  }
}

function writeFileAtomic(target, text) {
  mkdirSync(sessionsDirPath(), { recursive: true })
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  try {
    chmodSync(target, 0o600)
  } catch {
    /* ignore */
  }
}

/** 删除某会话保存的续接 ID；写一个删除标记文件，绝不改写旧版共享映射。 */
export function forgetSession(engine, sid) {
  const key = keyOf(engine, sid)
  if (key === '') return
  try {
    writeFileAtomic(fileOf(key), JSON.stringify({ forgotten: true, at: Date.now() }))
  } catch {
    /* ignore */
  }
}
