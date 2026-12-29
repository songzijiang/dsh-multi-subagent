/**
 * 外部子代理会话注册表。
 *
 * 每个 (DSH 会话 sid, 引擎 engine) 一个文件：$DSH_HOME/multi-subagent-sessions/<sha256(key)>.json。
 * 文件内存多个 conversation 记录与一个默认（最近使用）指针。这样并行 fresh 子任务不会互相覆盖；
 * 显式 conversation_id 可精确定位并续接某一条；无 ID 且非 fresh 时沿用默认指针（旧行为）。
 *
 * 版本 2 结构：
 *   { version: 2, conversations: { <conversationId>: { sessionId, title, createdAt, updatedAt, lastUsedAt } },
 *     defaultConversationId, updatedAt, sessionId?, at? }
 * 顶层 sessionId/at 只是给旧版插件读默认会话的兼容镜像，不参与新逻辑。
 *
 * 兼容：
 *   - 旧单会话文件 `{ sessionId, at }` 读取时无损视为一条记录（ID 由 sessionId 确定性派生）；
 *   - 旧 `antigravity-sessions.json` 映射只在新文件不存在（ENOENT）时作为回退记录；
 *     新文件存在但损坏、不可读或版本高于当前实现时明确报错，绝不静默覆盖；
 *   - `{ forgotten: true }` 仍表示该 (sid, engine) 没有可续接会话。
 *
 * 并发：注册表读改写用跨进程目录锁（mkdir 原子）+ 临时文件 rename；运行中的同一会话使用独立租约文件，
 * 同一 conversation_id 同时只允许一个运行，第二个调用明确返回 busy，绝不静默并到同一上游会话。
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

import { stateDir } from './settings.mjs'

export const REGISTRY_VERSION = 2
export const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const DEFAULT_CONVERSATION_TITLE = '未命名会话'
export const LEGACY_CONVERSATION_TITLE = '旧版会话'
/** 每个（DSH 会话 + 引擎）最多保留的会话记录数；超出时淘汰最久未用且未被租用的非默认记录。 */
export const MAX_CONVERSATIONS_PER_SCOPE = 200
const MAX_TITLE_CHARS = 200
const HOSTNAME = hostname()
const LOCK_STALE_MS = 15_000
const LOCK_MAX_AGE_MS = 60_000
const LOCK_TIMEOUT_MS = 6_000
const LEASE_HEARTBEAT_MS = 60_000
const LEASE_STALE_MS = 5 * 60_000

export function sessionsDirPath() {
  return join(stateDir(), 'multi-subagent-sessions')
}

function legacySessionsPath() {
  return join(stateDir(), 'antigravity-sessions.json')
}

function normalizeEngine(engine) {
  return typeof engine === 'string' && engine !== '' ? engine : 'antigravity'
}

function keyOf(engine, sid) {
  const cleanEngine = normalizeEngine(engine)
  const cleanSid = typeof sid === 'string' ? sid.trim() : ''
  if (cleanSid === '') return ''
  return `${cleanSid}::${cleanEngine}`
}

function hashKey(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 32)
}

function fileOf(key) {
  return join(sessionsDirPath(), `${hashKey(key)}.json`)
}

/** 旧单会话文件的路径（供测试与兼容检查使用）。 */
export function sessionFilePath(engine, sid) {
  const key = keyOf(engine, sid)
  return key === '' ? '' : fileOf(key)
}

function isConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value)
}

export function isValidConversationId(value) {
  return isConversationId(value)
}

/** 生成新的稳定 conversation_id（随机、与 sid/引擎无关，跨重启不变）。 */
export function newConversationId() {
  return `conv-${randomBytes(8).toString('hex')}`
}

function cleanTitle(value) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…` : chars.join('')
}

function finiteTime(value, fallback = 0) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback
}

function legacyConversationId(sessionId) {
  const hash = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)
  return `legacy-${hash}`
}

function makeRecord({ conversationId, sessionId = '', title = '', createdAt = 0, updatedAt = 0, lastUsedAt = 0, legacy = false }) {
  const created = finiteTime(createdAt) || finiteTime(updatedAt) || finiteTime(lastUsedAt)
  const updated = finiteTime(updatedAt) || finiteTime(lastUsedAt) || created
  const used = finiteTime(lastUsedAt) || updated || created
  return {
    conversationId,
    sessionId: typeof sessionId === 'string' && sessionId.length <= 500 ? sessionId : '',
    title: cleanTitle(title),
    createdAt: created,
    updatedAt: updated,
    lastUsedAt: used,
    legacy: legacy === true,
  }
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
  const cleanEngine = normalizeEngine(engine)
  const candidates = cleanEngine === 'antigravity' ? [sid, `${sid}::antigravity`] : [`${sid}::${cleanEngine}`]
  for (const key of candidates) {
    const entry = map[key]
    if (entry && typeof entry === 'object' && typeof entry.sessionId === 'string' && entry.sessionId !== '') return entry
  }
  return undefined
}

function storeError(message) {
  const error = new Error(message)
  error.code = 'CONVERSATION_STORE_ERROR'
  return error
}

/** 严格读取本实现的注册表文件：不存在→missing；其他错误/损坏/高版本全部抛出，绝不回退覆盖。 */
function readRegistryDocument(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' }
    throw storeError(`无法读取会话注册表（${error?.code ?? error?.message ?? error}）：${file}`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw storeError(`会话注册表已损坏，JSON 无法解析：${file}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw storeError(`会话注册表结构无效：${file}`)
  }
  return { state: 'ready', raw }
}

/** 读取注册表（含旧格式与仅在新文件缺失时的旧映射兼容），不写盘。 */
function loadRegistry(engine, sid) {
  const key = keyOf(engine, sid)
  if (key === '') return { conversations: [], defaultConversationId: '', forgotten: false, source: 'none' }
  const file = fileOf(key)
  const doc = readRegistryDocument(file)
  if (doc.state === 'ready') {
    const raw = doc.raw
    if (typeof raw.version === 'number' && raw.version > REGISTRY_VERSION) {
      throw storeError(`会话注册表版本 ${raw.version} 高于当前支持的版本 ${REGISTRY_VERSION}，拒绝降级读取或覆盖：${file}`)
    }
    if (raw.forgotten === true) {
      if (raw.version === undefined || raw.version === REGISTRY_VERSION) {
        return { conversations: [], defaultConversationId: '', forgotten: true, source: 'forgotten' }
      }
      throw storeError(`无法识别会话注册表版本 ${String(raw.version)}：${file}`)
    }
    if (raw.version === REGISTRY_VERSION) {
      if (raw.conversations === null || typeof raw.conversations !== 'object' || Array.isArray(raw.conversations)) {
        throw storeError(`会话注册表缺少有效的 conversations 映射：${file}`)
      }
      const conversations = []
      for (const [id, entry] of Object.entries(raw.conversations)) {
        if (!isConversationId(id) || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw storeError(`会话注册表包含无效记录：${file}`)
        }
        const record = makeRecord({
          conversationId: id,
          sessionId: entry.sessionId,
          title: entry.title,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          lastUsedAt: entry.lastUsedAt,
        })
        if (!record.sessionId && !record.title) record.title = ''
        conversations.push(record)
      }
      let defaultConversationId =
        typeof raw.defaultConversationId === 'string' && conversations.some((record) => record.conversationId === raw.defaultConversationId)
          ? raw.defaultConversationId
          : ''
      if (defaultConversationId === '' && conversations.length > 0) {
        defaultConversationId = mostRecent(conversations).conversationId
      }
      return { conversations, defaultConversationId, forgotten: false, source: 'v2' }
    }
    if (raw.version !== undefined) {
      throw storeError(`无法识别会话注册表版本 ${String(raw.version)}：${file}`)
    }
    // 旧单会话文件：{ sessionId, at }；只认没有 version 的旧格式。
    if (typeof raw.sessionId === 'string' && raw.sessionId !== '') {
      const record = makeRecord({
        conversationId: legacyConversationId(raw.sessionId),
        sessionId: raw.sessionId,
        title: LEGACY_CONVERSATION_TITLE,
        createdAt: raw.at,
        updatedAt: raw.at,
        lastUsedAt: raw.at,
        legacy: true,
      })
      return { conversations: [record], defaultConversationId: record.conversationId, forgotten: false, source: 'legacy-file' }
    }
    throw storeError(`会话注册表结构无效（既不是 v2，也不是旧单会话文件）：${file}`)
  }
  const legacy = legacyEntry(engine, sid)
  if (legacy !== undefined) {
    const record = makeRecord({
      conversationId: legacyConversationId(legacy.sessionId),
      sessionId: legacy.sessionId,
      title: LEGACY_CONVERSATION_TITLE,
      createdAt: legacy.at,
      updatedAt: legacy.at,
      lastUsedAt: legacy.at,
      legacy: true,
    })
    return { conversations: [record], defaultConversationId: record.conversationId, forgotten: false, source: 'legacy-map' }
  }
  return { conversations: [], defaultConversationId: '', forgotten: false, source: 'none' }
}

function mostRecent(conversations) {
  let best = conversations[0]
  for (const record of conversations) {
    if (
      record.lastUsedAt > best.lastUsedAt ||
      (record.lastUsedAt === best.lastUsedAt && record.updatedAt > best.updatedAt)
    ) best = record
  }
  return best
}

function toDocument(registry, now) {
  const conversations = {}
  for (const record of registry.conversations) {
    conversations[record.conversationId] = {
      sessionId: record.sessionId,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastUsedAt: record.lastUsedAt,
    }
  }
  const defaultRecord = registry.conversations.find((record) => record.conversationId === registry.defaultConversationId)
  return {
    version: REGISTRY_VERSION,
    conversations,
    defaultConversationId: defaultRecord === undefined ? '' : defaultRecord.conversationId,
    updatedAt: now,
    ...(defaultRecord !== undefined && defaultRecord.sessionId !== ''
      ? { sessionId: defaultRecord.sessionId, at: defaultRecord.lastUsedAt }
      : {}),
  }
}

function hasConversation(registry, conversationId) {
  return registry.conversations.some((record) => record.conversationId === conversationId)
}

// ── 跨进程锁与原子写 ─────────────────────────────────────────────────────────

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const LOCK_OWNER_FILE = 'owner.json'
function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* spin fallback */ }
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function ensureSessionsDir() {
  mkdirSync(sessionsDirPath(), { recursive: true })
}

/** mkdir 原子拿锁后写入 owner.json；返回本进程的锁 token，已被占用则返回 null。 */
function tryCreateRegistryLock(lockPath) {
  const token = randomBytes(12).toString('hex')
  try {
    mkdirSync(lockPath)
  } catch (error) {
    if (error?.code === 'EEXIST') return null
    throw error
  }
  try {
    const owner = JSON.stringify({ token, pid: process.pid, host: HOSTNAME, createdAt: Date.now() })
    writeFileSync(join(lockPath, LOCK_OWNER_FILE), owner, { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    try { rmSync(lockPath, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
  return token
}

/** 同机持锁进程死亡立即回收；存活 PID 也有最大持锁时长（防 PID 复用永久死锁）；跨机/无 owner 仍按 15 秒回收。 */
function registryLockIsStale(lockPath, now = Date.now()) {
  let info
  try {
    info = statSync(lockPath)
  } catch {
    return false
  }
  const owner = readJsonObject(join(lockPath, LOCK_OWNER_FILE))
  if (owner !== null && typeof owner.host === 'string' && owner.host === HOSTNAME) {
    if (!pidAlive(Number(owner.pid))) return true
    // 临界区只有毫秒级同步 JSON 读写：存活进程持锁超过上限通常是 PID 被复用或进程卡死，必须允许回收。
    const newestOwnerTimestamp = Math.max(info.mtimeMs, finiteTime(owner.createdAt, info.mtimeMs))
    return now - newestOwnerTimestamp > LOCK_MAX_AGE_MS
  }
  return now - info.mtimeMs > LOCK_STALE_MS
}

/** 恢复闸门若超过陈旧阈值则清理；正常回收在闸门内重新判定并移除旧锁，避免延迟唤醒的等待者挪走新锁。 */
function recoveryGateBlocks(lockPath, now = Date.now()) {
  const gatePath = lockPath + '.recovery'
  try {
    const info = statSync(gatePath)
    if (now - info.mtimeMs > LOCK_STALE_MS) {
      try { rmSync(gatePath, { recursive: true, force: true }) } catch { /* ignore */ }
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * 回收陈旧锁：先用独立 recovery 闸门串行化所有回收者，闸门内重新确认陈旧后才 rename 到唯一 tombstone 再删除。
 * 这样在旧的“已判定陈旧但尚未动手”的等待者恢复后，会重新看到新锁并放弃，不会误删别人刚重建的锁。
 */
function reclaimStaleRegistryLock(lockPath) {
  const gatePath = lockPath + '.recovery'
  try {
    mkdirSync(gatePath)
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  try {
    if (!registryLockIsStale(lockPath, Date.now())) return false
    const tombstone = lockPath + '.stale.' + process.pid + '.' + randomBytes(4).toString('hex')
    try {
      renameSync(lockPath, tombstone)
    } catch {
      return false
    }
    try { rmSync(tombstone, { recursive: true, force: true }) } catch { /* ignore */ }
    return true
  } finally {
    try { rmSync(gatePath, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** 仅删除仍属于自己 token 的锁目录；绝不误删别人的锁。 */
function releaseRegistryLock(lockPath, token) {
  try {
    const owner = readJsonObject(join(lockPath, LOCK_OWNER_FILE))
    if (owner === null || owner.token !== token) return
    rmSync(lockPath, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/** 在目录锁内同步执行 fn（shim / 旧同步 API 使用）；锁等待会阻塞当前线程。 */
function withRegistryLock(engine, sid, fn) {
  const key = keyOf(engine, sid)
  if (key === '') throw new Error('缺少 DSH 会话 ID')
  ensureSessionsDir()
  const lockPath = fileOf(key) + '.lock'
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let token = null
  for (;;) {
    if (recoveryGateBlocks(lockPath)) {
      if (Date.now() >= deadline) throw new Error('读取会话注册表超时（另一个进程正在回收陈旧锁）')
      sleepSync(8 + Math.floor(Math.random() * 12))
      continue
    }
    token = tryCreateRegistryLock(lockPath)
    if (token !== null) break
    if (registryLockIsStale(lockPath) && reclaimStaleRegistryLock(lockPath)) continue
    if (Date.now() >= deadline) throw new Error('读取会话注册表超时（另一个进程长时间占用锁）')
    sleepSync(8 + Math.floor(Math.random() * 12))
  }
  try {
    return fn()
  } finally {
    releaseRegistryLock(lockPath, token)
  }
}

/** 宿主侧异步拿锁版本：等待期间不阻塞事件循环；同名锁协议与同步版本完全兼容。 */
async function withRegistryLockAsync(engine, sid, fn) {
  const key = keyOf(engine, sid)
  if (key === '') throw new Error('缺少 DSH 会话 ID')
  ensureSessionsDir()
  const lockPath = fileOf(key) + '.lock'
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let token = null
  for (;;) {
    if (recoveryGateBlocks(lockPath)) {
      if (Date.now() >= deadline) throw new Error('读取会话注册表超时（另一个进程正在回收陈旧锁）')
      await sleep(8 + Math.floor(Math.random() * 12))
      continue
    }
    token = tryCreateRegistryLock(lockPath)
    if (token !== null) break
    if (registryLockIsStale(lockPath) && reclaimStaleRegistryLock(lockPath)) continue
    if (Date.now() >= deadline) throw new Error('读取会话注册表超时（另一个进程长时间占用锁）')
    await sleep(8 + Math.floor(Math.random() * 12))
  }
  let result
  try {
    result = fn()
    // 关键：fn 是同步临界区时不要 await（await 会让锁跨越微任务），
    // 否则同进程的同步入口（例如 shim 测试夹具）会同步等待本进程异步持有的锁，
    // 阻塞事件循环导致自己等自己超时。只有 fn 真返回 Promise 时才等待并继续持锁。
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') return await result
    return result
  } finally {
    releaseRegistryLock(lockPath, token)
  }
}

function writeRegistry(engine, sid, registry, now = Date.now()) {
  const file = fileOf(keyOf(engine, sid))
  writeFileAtomic(file, JSON.stringify(toDocument(registry, now)))
}

// ── 租约：同一 conversation_id 同一时刻只允许一个运行 ─────────────────────────

const leaseHeartbeatTimers = new Map()

function leasePathOf(engine, sid, conversationId) {
  const key = keyOf(engine, sid) + '::' + conversationId
  return join(sessionsDirPath(), 'leases', hashKey(key) + '.json')
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 租约存活判断：依赖定期刷新 mtime 的心跳；同机还会检查持约进程是否仍在。 */
function leaseState(path, now = Date.now()) {
  let info
  try {
    info = statSync(path)
  } catch {
    return { exists: false, fresh: false, owner: null }
  }
  const owner = readJsonObject(path)
  if (owner === null) return { exists: true, fresh: false, owner: null }
  if (now - info.mtimeMs >= LEASE_STALE_MS) return { exists: true, fresh: false, owner }
  if (typeof owner.host === 'string' && owner.host === HOSTNAME) {
    return { exists: true, fresh: pidAlive(Number(owner.pid)), owner }
  }
  return { exists: true, fresh: true, owner }
}

function stopLeaseHeartbeat(token) {
  const timer = leaseHeartbeatTimers.get(token)
  if (timer !== undefined) clearInterval(timer)
  leaseHeartbeatTimers.delete(token)
}

function startLeaseHeartbeat(path, token) {
  const timer = setInterval(() => {
    try {
      const existing = readJsonObject(path)
      if (existing === null || existing.token !== token) {
        stopLeaseHeartbeat(token)
        return
      }
      const now = new Date()
      utimesSync(path, now, now)
    } catch {
      stopLeaseHeartbeat(token)
    }
  }, LEASE_HEARTBEAT_MS)
  if (typeof timer.unref === 'function') timer.unref()
  leaseHeartbeatTimers.set(token, timer)
}

/**
 * 内部拿租约版本：调用方必须已持有该 (sid, engine) 的注册表锁。
 * 先写随机临时文件，再用 linkSync 原子发布到租约路径；租约从可见第一刻起内容就是完整的。
 */
function acquireConversationLeaseInLock(engine, sid, conversationId, { now = Date.now() } = {}) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) {
    return { ok: false, reason: 'error', message: '会话租约参数无效' }
  }
  try {
    ensureSessionsDir()
    mkdirSync(join(sessionsDirPath(), 'leases'), { recursive: true })
  } catch (error) {
    return { ok: false, reason: 'error', message: String(error?.message ?? error) }
  }
  const path = leasePathOf(engine, sid, conversationId)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const token = randomBytes(12).toString('hex')
    const payload = JSON.stringify({
      token,
      pid: process.pid,
      host: HOSTNAME,
      conversationId,
      engine: normalizeEngine(engine),
      createdAt: now,
      heartbeatAt: now,
    })
    const temp = path + '.' + process.pid + '.' + token + '.tmp'
    let published = false
    try {
      writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try {
        linkSync(temp, path)
        published = true
      } catch (error) {
        if (error?.code === 'EEXIST') {
          const state = leaseState(path, now)
          if (state.exists && state.fresh) return { ok: false, reason: 'busy' }
          try { rmSync(path, { force: true }) } catch { /* 别人已清理 */ }
          continue
        }
        // 个别文件系统不支持硬链接：退回到注册表锁内的 wx 写入（仍有锁保护，不是裸并发）。
        try {
          writeFileSync(path, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
          published = true
        } catch (fallbackError) {
          if (fallbackError?.code === 'EEXIST') {
            const state = leaseState(path, now)
            if (state.exists && state.fresh) return { ok: false, reason: 'busy' }
            try { rmSync(path, { force: true }) } catch { /* 别人已清理 */ }
            continue
          }
          return { ok: false, reason: 'error', message: String(fallbackError?.message ?? fallbackError) }
        }
      }
    } catch (error) {
      return { ok: false, reason: 'error', message: String(error?.message ?? error) }
    } finally {
      try { rmSync(temp, { force: true }) } catch { /* ignore */ }
    }
    if (!published) continue
    try { chmodSync(path, 0o600) } catch { /* ignore */ }
    startLeaseHeartbeat(path, token)
    return { ok: true, token }
  }
  return { ok: false, reason: 'busy' }
}

/**
 * 获取某会话的运行租约（对外独立调用入口）。
 * @returns {{ok: true, token: string} | {ok: false, reason: 'busy'|'error', message?: string}}
 */
export function acquireConversationLease(engine, sid, conversationId, { now = Date.now() } = {}) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) {
    return { ok: false, reason: 'error', message: '会话租约参数无效' }
  }
  try {
    return withRegistryLock(engine, sid, () => acquireConversationLeaseInLock(engine, sid, conversationId, { now }))
  } catch (error) {
    return { ok: false, reason: 'error', message: String(error?.message ?? error) }
  }
}

/** 必须在已持有该 (sid, engine) 注册表锁时调用的租约释放核心。 */
function releaseConversationLeaseInLock(engine, sid, conversationId, token) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  if (typeof token !== 'string' || token === '') return false
  try {
    const path = leasePathOf(engine, sid, conversationId)
    const existing = readJsonObject(path)
    if (existing === null || existing.token !== token) return false
    stopLeaseHeartbeat(token)
    rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}

/** 释放本进程持有的租约（同步入口）：在注册表锁内校验 token 再删除，避免释放竞态误删新租约。 */
export function releaseConversationLease(engine, sid, conversationId, token) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  if (typeof token !== 'string' || token === '') return false
  let released = false
  try {
    released = withRegistryLock(engine, sid, () => releaseConversationLeaseInLock(engine, sid, conversationId, token))
  } catch {
    released = false
  }
  // 拿锁失败或 token 已不匹配时不再续心跳，让仍属于本进程的残留租约在陈旧窗口后可被回收，避免永久 BUSY。
  if (!released) stopLeaseHeartbeat(token)
  return released
}

/** 宿主侧异步入口：释放租约时同样在注册表锁内校验 token，且不阻塞事件循环。 */
export async function releaseConversationLeaseAsync(engine, sid, conversationId, token) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  if (typeof token !== 'string' || token === '') return false
  let released = false
  try {
    released = await withRegistryLockAsync(engine, sid, () => releaseConversationLeaseInLock(engine, sid, conversationId, token))
  } catch {
    released = false
  }
  if (!released) stopLeaseHeartbeat(token)
  return released
}

/** 查询某会话当前是否被租约占用（只读，测试与诊断用）。 */
export function conversationLeaseOwner(engine, sid, conversationId) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return undefined
  const path = leasePathOf(engine, sid, conversationId)
  const existing = readJsonObject(path)
  if (existing === null) return undefined
  return {
    pid: Number(existing.pid),
    token: existing.token,
    host: typeof existing.host === 'string' ? existing.host : '',
    createdAt: finiteTime(existing.createdAt),
  }
}

/** 该会话是否仍有新鲜租约（用于淘汰旧会话时保护运行中的记录）。 */
function hasActiveLease(engine, sid, conversationId, now = Date.now()) {
  return leaseState(leasePathOf(engine, sid, conversationId), now).fresh
}

// ── 对外读取 API ─────────────────────────────────────────────────────────────

function publicRecord(record, defaultConversationId) {
  return {
    conversationId: record.conversationId,
    title: record.title || DEFAULT_CONVERSATION_TITLE,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastUsedAt: record.lastUsedAt,
    isDefault: record.conversationId === defaultConversationId,
    resumable: record.sessionId !== '',
    legacy: record.legacy === true,
  }
}

/**
 * 列出某 (DSH 会话, 引擎) 的已保存会话，按最近使用时间倒序。
 * 不返回上游 sessionId，且 sid 为空时返回空表，绝不跨会话共享。
 * @returns {{ conversations: Array<object>, defaultConversationId: string }}
 */
export function listConversations(engine, sid) {
  if (keyOf(engine, sid) === '') return { conversations: [], defaultConversationId: '' }
  const registry = loadRegistry(engine, sid)
  const conversations = registry.conversations
    .map((record) => publicRecord(record, registry.defaultConversationId))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt)
  return { conversations, defaultConversationId: registry.defaultConversationId }
}

/** 读取单条会话（含上游 sessionId，仅供宿主与 shim 内部使用）。 */
export function readConversation(engine, sid, conversationId) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return undefined
  const registry = loadRegistry(engine, sid)
  const record = registry.conversations.find((item) => item.conversationId === conversationId)
  return record === undefined ? undefined : { ...record }
}

/** 旧 API：读取默认（最近使用）会话的上游 ID。 */
export function readSavedSession(engine, sid) {
  if (keyOf(engine, sid) === '') return undefined
  const registry = loadRegistry(engine, sid)
  const record = registry.conversations.find((item) => item.conversationId === registry.defaultConversationId)
  if (record === undefined || record.sessionId === '') return undefined
  return { sessionId: record.sessionId, at: record.lastUsedAt, legacy: record.legacy === true }
}

/** 参数归一化：返回明确错误，不吞掉非法 conversation_id 或与 fresh 的冲突。 */
export function normalizeConversationArgs(args) {
  const fresh = args?.fresh === true
  const raw = args?.conversation_id
  let conversationId = ''
  let explicit = false
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'conversation_id 必须是字符串（使用 ext_subagent_conversations 返回的 ID）。' }
    }
    conversationId = raw.trim()
    if (conversationId === '') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'conversation_id 不能为空；不指定时请省略该参数。' }
    }
    if (!isConversationId(conversationId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'conversation_id 格式无效：只接受字母、数字、点、下划线、连字符，长度 1-128，且必须以字母或数字开头。请直接使用 ext_subagent_conversations 返回的 ID。' }
    }
    explicit = true
  }
  if (fresh && explicit) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'fresh=true 与 conversation_id 不能同时使用：新建独立会话请只传 fresh=true；续接指定会话请只传 conversation_id。' }
  }
  return { ok: true, fresh, explicit, conversationId }
}

/** 只读检查显式 conversation_id 是否存在且可续接；不写盘、不占租约。 */
export function checkConversationRequest(engine, sid, request) {
  if (keyOf(engine, sid) === '') {
    return { ok: false, code: 'INVALID_REQUEST', message: '无法确定当前 DSH 会话 ID，不能保存或续接外部会话。' }
  }
  if (request?.explicit !== true) return { ok: true }
  let registry
  try {
    registry = loadRegistry(engine, sid)
  } catch (error) {
    return {
      ok: false,
      code: 'CONVERSATION_STORE_ERROR',
      message: '无法读取会话注册表：' + String(error?.message ?? error),
    }
  }
  const record = registry.conversations.find((item) => item.conversationId === request.conversationId)
  if (record === undefined) {
    return {
      ok: false,
      code: 'CONVERSATION_NOT_FOUND',
      message: `找不到 conversation_id「${request.conversationId}」：它不属于当前 DSH 会话与当前引擎的已保存会话。不会退回最新会话，也不会新建；请先用 ext_subagent_conversations 查看可用 ID。`,
    }
  }
  if (record.sessionId === '') {
    return {
      ok: false,
      code: 'CONVERSATION_NOT_RESUMABLE',
      message: `conversation_id「${request.conversationId}」还没有已建立的上游会话（上次运行可能未成功启动）。不会静默新建；请用 fresh=true 新建会话，或选择 ext_subagent_conversations 中其他可续接的会话。`,
    }
  }
  return { ok: true }
}

function failure(code, message) {
  return { ok: false, code, message }
}

function leaseFailure(lease, conversationId) {
  if (lease.reason === 'busy') {
    return failure(
      'CONVERSATION_BUSY',
      `conversation_id「${conversationId}」正在被另一个任务使用，不能并发续接同一会话（避免串话）。请等它结束后重试，或用 fresh=true 新建独立会话。`,
    )
  }
  return failure('CONVERSATION_STORE_ERROR', `无法锁定会话「${conversationId}」：${lease.message ?? lease.reason ?? '未知错误'}`)
}

function findConversation(registry, conversationId) {
  return registry.conversations.find((item) => item.conversationId === conversationId)
}

function nextConversationId(registry) {
  let id = newConversationId()
  while (hasConversation(registry, id)) id = newConversationId()
  return id
}

/** 超出单会话记录上限时，淘汰最久未用且未被租用的非默认记录；不碰当前目标。 */
function pruneConversations(engine, sid, registry, now, protectId) {
  if (registry.conversations.length <= MAX_CONVERSATIONS_PER_SCOPE) return 0
  const protectedIds = new Set([protectId, registry.defaultConversationId].filter((id) => typeof id === 'string' && id !== ''))
  const candidates = registry.conversations
    .filter((record) => !protectedIds.has(record.conversationId) && !hasActiveLease(engine, sid, record.conversationId, now))
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt)
  let removed = 0
  for (const victim of candidates) {
    if (registry.conversations.length <= MAX_CONVERSATIONS_PER_SCOPE) break
    const index = registry.conversations.findIndex((item) => item.conversationId === victim.conversationId)
    if (index >= 0) {
      registry.conversations.splice(index, 1)
      removed += 1
    }
  }
  return removed
}

/**
 * 在已持有的注册表锁内解析目标会话并占用租约。
 * 关键不变量：begin 阶段不提升默认指针、不刷新 lastUsedAt/updatedAt。
 * 这些变化只在不同会话真正成功 session/new 或 session/load 后由 recordConversationSession 完成；
 * 这样启动/运行期失败不会劫持默认会话或污染排序。
 */
function beginConversationInLock(engine, sid, { fresh = false, explicit = false, conversationId = '', title = '' } = {}) {
  const now = Date.now()
  const registry = loadRegistry(engine, sid)
  const previousDefaultId = registry.defaultConversationId
  const titleText = cleanTitle(title)
  let target
  let mode = 'resume'
  let strict = false
  let created = false
  if (fresh) {
    const id = nextConversationId(registry)
    target = makeRecord({
      conversationId: id,
      sessionId: '',
      title: titleText,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    })
    registry.conversations.push(target)
    mode = 'fresh'
    created = true
  } else if (explicit) {
    target = findConversation(registry, conversationId)
    if (target === undefined) {
      return failure(
        'CONVERSATION_NOT_FOUND',
        '找不到 conversation_id「' + conversationId + '」：它不属于当前 DSH 会话与当前引擎的已保存会话。不会退回最新会话，也不会新建；请先用 ext_subagent_conversations 查看可用 ID。',
      )
    }
    if (target.sessionId === '') {
      return failure(
        'CONVERSATION_NOT_RESUMABLE',
        'conversation_id「' + conversationId + '」还没有已建立的上游会话（上次运行可能未成功启动）。不会静默新建；请用 fresh=true 新建会话，或选择 ext_subagent_conversations 中其他可续接的会话。',
      )
    }
    mode = 'resume'
    strict = true
  } else {
    target = findConversation(registry, registry.defaultConversationId)
    if (target === undefined) {
      const id = nextConversationId(registry)
      target = makeRecord({
        conversationId: id,
        sessionId: '',
        title: titleText,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      })
      registry.conversations.push(target)
      mode = 'fresh'
      created = true
    } else {
      mode = target.sessionId === '' ? 'fresh' : 'resume'
    }
  }
  const lease = acquireConversationLeaseInLock(engine, sid, target.conversationId, { now })
  if (!lease.ok) return leaseFailure(lease, target.conversationId)
  let changed = created
  try {
    if (mode === 'fresh' && target.sessionId === '' && target.title === '' && titleText !== '') {
      target.title = titleText
      changed = true
    }
    if (pruneConversations(engine, sid, registry, now, target.conversationId) > 0) changed = true
    if (changed) writeRegistry(engine, sid, registry, now)
  } catch (error) {
    releaseConversationLeaseInLock(engine, sid, target.conversationId, lease.token)
    throw error
  }
  return {
    ok: true,
    conversationId: target.conversationId,
    mode,
    strict,
    leaseToken: lease.token,
    previousDefaultId,
    createdFresh: created,
  }
}

/**
 * 启动前解析目标会话并占用租约（同步入口：测试、旧调用方）。
 * 宿主侧请优先使用 beginConversationAsync，避免注册表锁等待阻塞事件循环。
 */
export function beginConversation(engine, sid, options = {}) {
  if (keyOf(engine, sid) === '') {
    return failure('INVALID_REQUEST', '无法确定当前 DSH 会话 ID，不能保存或续接外部会话。')
  }
  try {
    return withRegistryLock(engine, sid, () => beginConversationInLock(engine, sid, options))
  } catch (error) {
    return failure('CONVERSATION_STORE_ERROR', '读写会话注册表失败：' + String(error?.message ?? error))
  }
}

/** 宿主侧异步入口：注册表锁等待使用异步退避，不冻结宿主事件循环。 */
export async function beginConversationAsync(engine, sid, options = {}) {
  if (keyOf(engine, sid) === '') {
    return failure('INVALID_REQUEST', '无法确定当前 DSH 会话 ID，不能保存或续接外部会话。')
  }
  try {
    return await withRegistryLockAsync(engine, sid, () => beginConversationInLock(engine, sid, options))
  } catch (error) {
    return failure('CONVERSATION_STORE_ERROR', '读写会话注册表失败：' + String(error?.message ?? error))
  }
}

function rollbackFreshConversationInLock(engine, sid, conversationId, previousDefaultId = '') {
  const registry = loadRegistry(engine, sid)
  const index = registry.conversations.findIndex((item) => item.conversationId === conversationId)
  if (index < 0) return false
  const target = registry.conversations[index]
  if (target.sessionId !== '') return false
  registry.conversations.splice(index, 1)
  if (registry.defaultConversationId === conversationId) {
    const fallback =
      findConversation(registry, previousDefaultId) ??
      (registry.conversations.length > 0 ? mostRecent(registry.conversations) : undefined)
    registry.defaultConversationId = fallback === undefined ? '' : fallback.conversationId
  }
  writeRegistry(engine, sid, registry, Date.now())
  return true
}

/** 启动失败时回滚刚创建的空会话；已经记录到上游 sessionId 的记录保留。 */
export function rollbackFreshConversation(engine, sid, conversationId, previousDefaultId = '') {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  try {
    return withRegistryLock(engine, sid, () => rollbackFreshConversationInLock(engine, sid, conversationId, previousDefaultId))
  } catch {
    return false
  }
}

/** 宿主侧异步回滚入口：避免等待注册表锁时阻塞事件循环。 */
export async function rollbackFreshConversationAsync(engine, sid, conversationId, previousDefaultId = '') {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  try {
    return await withRegistryLockAsync(engine, sid, () => rollbackFreshConversationInLock(engine, sid, conversationId, previousDefaultId))
  } catch {
    return false
  }
}

function restoreConversationDefaultInLock(engine, sid, conversationId, previousDefaultId = '') {
  const registry = loadRegistry(engine, sid)
  if (registry.defaultConversationId !== conversationId) return false
  const fallback = findConversation(registry, previousDefaultId)
  if (fallback !== undefined) {
    registry.defaultConversationId = fallback.conversationId
  } else {
    const others = registry.conversations.filter((item) => item.conversationId !== conversationId)
    registry.defaultConversationId = others.length > 0 ? mostRecent(others).conversationId : ''
  }
  writeRegistry(engine, sid, registry, Date.now())
  return true
}

/** 启动失败时恢复原默认指针（默认指针已在失败前改变时的兼容兜底；不删除记录）。 */
export function restoreConversationDefault(engine, sid, conversationId, previousDefaultId = '') {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  try {
    return withRegistryLock(engine, sid, () => restoreConversationDefaultInLock(engine, sid, conversationId, previousDefaultId))
  } catch {
    return false
  }
}

/** 宿主侧异步兜底入口：恢复原默认指针，不阻塞事件循环。 */
export async function restoreConversationDefaultAsync(engine, sid, conversationId, previousDefaultId = '') {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  try {
    return await withRegistryLockAsync(engine, sid, () => restoreConversationDefaultInLock(engine, sid, conversationId, previousDefaultId))
  } catch {
    return false
  }
}

/** shim 记录上游 sessionId（session/new 返回或 session/load 成功后调用）。 */
export function recordConversationSession(engine, sid, conversationId, sessionId) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 500) return false
  const cleanSessionId = sessionId.trim()
  try {
    return withRegistryLock(engine, sid, () => {
      const now = Date.now()
      const registry = loadRegistry(engine, sid)
      const target = registry.conversations.find((item) => item.conversationId === conversationId)
      if (target === undefined) return false
      target.sessionId = cleanSessionId
      target.updatedAt = now
      target.lastUsedAt = now
      target.legacy = false
      // 只有真正建立起上游会话（session/new 或 session/load 成功）才提升为默认/最近使用。
      registry.defaultConversationId = conversationId
      writeRegistry(engine, sid, registry, now)
      return true
    })
  } catch {
    return false
  }
}

/** 非严格续接时清掉失效的上游 sessionId（随后新开会话并重新记录）。 */
export function clearConversationSession(engine, sid, conversationId) {
  if (keyOf(engine, sid) === '' || !isConversationId(conversationId)) return false
  try {
    return withRegistryLock(engine, sid, () => {
      const registry = loadRegistry(engine, sid)
      const target = registry.conversations.find((item) => item.conversationId === conversationId)
      if (target === undefined) return false
      const now = Date.now()
      target.sessionId = ''
      target.updatedAt = now
      writeRegistry(engine, sid, registry, now)
      return true
    })
  } catch {
    return false
  }
}

/**
 * 旧 API：保存默认会话的上游 ID；没有会话时新建一条并设为默认。
 * 仅兼容旧调用方，新代码使用 recordConversationSession。
 */
export function saveSession(engine, sid, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 500) return false
  if (keyOf(engine, sid) === '') return false
  const cleanSessionId = sessionId.trim()
  try {
    return withRegistryLock(engine, sid, () => {
      const now = Date.now()
      const registry = loadRegistry(engine, sid)
      let target = registry.conversations.find((item) => item.conversationId === registry.defaultConversationId)
      if (target === undefined) {
        let id = newConversationId()
        while (hasConversation(registry, id)) id = newConversationId()
        target = makeRecord({
          conversationId: id,
          sessionId: '',
          title: '',
          createdAt: now,
          updatedAt: now,
          lastUsedAt: now,
        })
        registry.conversations.push(target)
        registry.defaultConversationId = id
      }
      target.sessionId = cleanSessionId
      target.updatedAt = now
      target.lastUsedAt = now
      target.legacy = false
      registry.defaultConversationId = target.conversationId
      writeRegistry(engine, sid, registry, now)
      return true
    })
  } catch {
    return false
  }
}

/** 旧 API：整份 (sid, engine) 置为 forgotten（抑制旧映射回退）。 */
export function forgetSession(engine, sid) {
  if (keyOf(engine, sid) === '') return
  try {
    withRegistryLock(engine, sid, () => {
      // 损坏或高版本注册表不可被旧入口一删了之；先只读校验，失败时保留原文件。
      loadRegistry(engine, sid)
      writeFileAtomic(fileOf(keyOf(engine, sid)), JSON.stringify({ version: REGISTRY_VERSION, forgotten: true, updatedAt: Date.now() }))
    })
  } catch {
    /* ignore */
  }
}

function writeFileAtomic(target, text) {
  ensureSessionsDir()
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
