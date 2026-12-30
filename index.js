/**
 * dsh-multi-subagent — 宿主半边入口。
 *
 * 三件事：
 *   1. 设置存储：全局一份 + 每会话副本（会话首次读状态时从全局取快照）
 *   2. 注册外部子代理工具（惰性取 ctx.subagents；默认等结果，失败带原因交回主会话，不自动回退本地子代理）
 *   3. 挂输入框图标用的本地 HTTP 数据面
 *
 * 刻意不 import 任何 @deepseek-ai/* 包：link 安装的插件目录没有 node_modules。
 *
 * inject 只声明 tools：subagents 在执行时惰性获取。理由是本插件少了 subagent 服务
 * 只是工具报错，但如果 inject 里写了一个不存在的服务名，整条条目会永远挂起，
 * 连日志都不会留下。
 */

import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAskHub } from './lib/ask-main.mjs'
import { createCliManager } from './lib/cli-manager.mjs'
import { createSubagentTools } from './lib/delegate.mjs'
import { cleanupRunDiagnostics } from './lib/diagnostics.mjs'
import { createDisclosure } from './lib/gate.mjs'
import { ASK_MCP_PATH, CONVERSATIONS_TOOL_NAME, REPLY_TOOL_NAME, STATUS_TOOL_NAME, TOOL_NAME } from './lib/identity.mjs'
import { filterEventsByRunTag, readLiveTail, sanitize, stripRunTag } from './lib/live-log.mjs'
import { mountWebServerRoutes } from './lib/http-utils.mjs'
import { createOutcomeStore, OUTCOMES_LIMIT } from './lib/outcomes.mjs'
import { createRunArchive, RUN_EVENT_HEAD_LINES, RUN_EVENT_LINES_MAX } from './lib/run-archive.mjs'
import { createPreflight, RUNTIME_FILES } from './lib/preflight.mjs'
import { setCliQuotaLogger } from './lib/cli-quota.mjs'
import { setModelLogger } from './lib/cli-models.mjs'
import { setQuotaLogger } from './lib/quota.mjs'
import { mountStateRoutes } from './lib/routes.mjs'
import { migrateLegacyState } from './lib/state-migration.mjs'
import { createStatusTool } from './lib/status.mjs'
import { createWelcomeStore } from './lib/welcome.mjs'
import {
  DEFAULT_PROMPT_PRESET,
  emptyUsage,
  isValidEngine,
  isValidEngineEffort,
  isValidModelId,
  isValidPermissionSetting,
  isValidPromptPreset,
  liveLogPath,
  loadSettings,
  messageOf,
  normalizeCustomPrompt,
  saveSettings,
  stateDir,
  runtimeDirPath,
  hostLogPath,
} from './lib/settings.mjs'
import { ensureStepCategory } from './lib/step-category.mjs'

export const name = 'multi-subagent'
export const inject = ['tools']

/** 本进程内是否曾实际写入分类补丁；插件热重载后仍要继续提示，直到完全重启 DSH。 */
const UI_PATCH_RESTART_KEY = Symbol.for('dsh-multi-subagent.uiPatchRestartRequired')

function pick(patch) {
  const out = {}
  if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled
  if (isValidPermissionSetting(patch.permission)) out.permission = patch.permission
  if (typeof patch.model === 'string' && isValidModelId(patch.model)) out.model = patch.model.trim()
  if (typeof patch.acpLog === 'boolean') out.acpLog = patch.acpLog
  if (Array.isArray(patch.models) && patch.models.length > 0) out.models = patch.models
  if (isValidPromptPreset(patch.promptPreset)) out.promptPreset = patch.promptPreset
  if (typeof patch.customPrompt === 'string') out.customPrompt = normalizeCustomPrompt(patch.customPrompt)
  if (isValidEngine(patch.engine)) out.engine = patch.engine
  if (typeof patch.codexModel === 'string' && isValidModelId(patch.codexModel)) out.codexModel = patch.codexModel.trim()
  if (typeof patch.claudeModel === 'string' && isValidModelId(patch.claudeModel)) out.claudeModel = patch.claudeModel.trim()
  if (isValidEngineEffort('codex', patch.codexEffort)) out.codexEffort = patch.codexEffort
  if (isValidEngineEffort('claude', patch.claudeEffort)) out.claudeEffort = patch.claudeEffort
  return out
}

/** 会话副本只包含会话级字段；models / acpLog / liveLog 永远只读全局。 */
const SESSION_KEYS = new Set([
  'enabled',
  'engine',
  'permission',
  'model',
  'codexModel',
  'codexEffort',
  'claudeModel',
  'claudeEffort',
  'promptPreset',
  'customPrompt',
])

export function createStore(log, onUpdate) {
  let global = loadSettings()
  const sessions = new Map()

  const copies = (source) => ({
    enabled: source.enabled,
    engine: source.engine,
    permission: source.permission,
    model: source.model,
    codexModel: source.codexModel,
    codexEffort: source.codexEffort,
    claudeModel: source.claudeModel,
    claudeEffort: source.claudeEffort,
    promptPreset: source.promptPreset,
    customPrompt: source.customPrompt,
  })

  return {
    global() {
      return global
    },
    /** 会话副本；首次访问时从全局取快照并固定下来。 */
    forSession(sid) {
      if (typeof sid !== 'string' || sid === '') return copies(global)
      let copy = sessions.get(sid)
      if (copy === undefined) {
        copy = copies(global)
        sessions.set(sid, copy)
      }
      return copy
    },
    update(patch, sid) {
      const next = pick(patch)
      if (Object.keys(next).length === 0) return global
      try {
        global = saveSettings({ ...global, ...next })
      } catch (error) {
        log?.warn?.(`保存设置失败：${messageOf(error)}`)
        throw error
      }
      if (typeof sid === 'string' && sid !== '') {
        // 只把本次真正改动的字段合并进该会话现有快照，避免把别的会话早先改过的
        // 全局值（如 model）顺带覆盖进这个会话，破坏「会话副本首次固定」的语义。
        const applied = {}
        for (const key of SESSION_KEYS) {
          if (Object.prototype.hasOwnProperty.call(next, key)) applied[key] = global[key]
        }
        if (Object.keys(applied).length > 0) {
          const merged = { ...(sessions.get(sid) ?? copies(global)), ...applied }
          // 兜底不变式：自定义挡位不能搭配空文本（与 normalizeSettings 回退规则一致）。
          if (merged.promptPreset === 'custom' && String(merged.customPrompt ?? '').trim() === '') {
            merged.promptPreset = DEFAULT_PROMPT_PRESET
          }
          sessions.set(sid, merged)
        }
      } else if (Object.keys(next).some((key) => SESSION_KEYS.has(key))) {
        // 全局改动：丢掉所有会话快照，下次读取时按新的全局值重建。
        // 不这么做的话，已 attach 的会话会被 attach 那一刻的旧快照锁死，开关等于没改。
        // 只有会话级字段才需要清；在新建会话页改 acpLog / models 这类全局字段时
        // 不能把所有在线会话的独立快照一起清掉。
        sessions.clear()
      }
      // 开关变化要立刻对在线会话生效：披露层在这里被叫醒。
      try {
        onUpdate?.(typeof sid === 'string' ? sid : '', next)
      } catch (error) {
        log?.warn?.(`同步披露状态失败：${messageOf(error)}`)
      }
      return global
    },
    /** 某个会话的累计用量（跑过多少次、多少 token），按会话隔离。 */
    usage(sid) {
      const key = typeof sid === 'string' ? sid : ''
      const entry = key !== '' && global.usage && typeof global.usage === 'object' ? global.usage[key] : undefined
      return entry && typeof entry === 'object' ? { ...emptyUsage(), ...entry } : emptyUsage()
    },
    /** 运行结束时累加一次，直接落到设置文件里。 */
    addUsage(sid, stats) {
      const key = typeof sid === 'string' && sid !== '' ? sid : ''
      if (key === '') return
      const current = global.usage && typeof global.usage === 'object' ? global.usage : {}
      const entry = current[key] && typeof current[key] === 'object' ? current[key] : emptyUsage()
      const next = {
        runs: (Number(entry.runs) || 0) + 1,
        toolCalls: (Number(entry.toolCalls) || 0) + (Number(stats?.toolCalls) || 0),
        tokens: (Number(entry.tokens) || 0) + (Number(stats?.tokens) || 0),
        seconds: (Number(entry.seconds) || 0) + (Number(stats?.seconds) || 0),
      }
      try {
        global = saveSettings({ ...global, usage: { ...current, [key]: next } })
      } catch (error) {
        log?.warn?.(`保存用量失败：${messageOf(error)}`)
      }
    },
  }
}

/**
 * 运行中的 activation 表：手动终止入口，DSH 卸载时统一清理。
 * killed 集合独立于 map，避免 dispose 已删除条目后 settle 回调误判为普通失败。
 */
export function createRuns(log, options = {}) {
  const runs = new Map()
  const pending = new Map()
  const killed = new Set()
  const disposing = new Map()
  let disposed = false
  /** 刚结束的运行：供进度日志接口把 callId 映射回它自己的日志偏移窗口。 */
  const recent = new Map()
  const RECENT_LIMIT = 128
  const RECENT_TTL_MS = 60 * 60 * 1000
  let seq = 0
  let pendingSeq = 0

  // 终态历史跨重启保留，右侧面板才能把已完成/失败/终止的任务画成对应图标。
  let outcomeFile
  try {
    outcomeFile = join(stateDir(), 'multi-subagent-outcomes.json')
  } catch {
    outcomeFile = undefined
  }
  const outcomes = createOutcomeStore({ file: outcomeFile, log })
  let archiveFile
  try {
    archiveFile = join(stateDir(), 'multi-subagent-runs.json')
  } catch {
    archiveFile = undefined
  }
  const archive = options.archive ?? createRunArchive({ file: archiveFile, log })

  /** 读取一次运行在实时日志中的过程事件：先按 runTag 过滤，再保留头尾窗口。 */
  const captureRunEventData = (run) => {
    const runTag = typeof run?.runTag === 'string' ? run.runTag : ''
    const start = Number(run?.liveOffset)
    if (runTag === '' || !Number.isFinite(start) || start < 0) return { events: [], eventsTruncated: false }
    try {
      const scoped = readLiveTail(liveLogPath(), Number.MAX_SAFE_INTEGER, {
        maxBytes: 2 * 1024 * 1024,
        offset: start,
        runTag,
        requireRunStart: true,
      })
      const filtered = scoped.events.map(stripRunTag)
      // 按 runTag 过滤后再裁剪；起始 [启动] 丢失说明滚动已把本次运行前半段截掉。
      const eventsTruncated =
        (scoped.windowStart > 0 && filtered.length > 0 && scoped.runStartSeen !== true) ||
        filtered.length > RUN_EVENT_LINES_MAX
      const events = filtered.length > RUN_EVENT_LINES_MAX
        ? [...filtered.slice(0, RUN_EVENT_HEAD_LINES), ...filtered.slice(-(RUN_EVENT_LINES_MAX - RUN_EVENT_HEAD_LINES))]
        : filtered
      return { events, eventsTruncated }
    } catch {
      return { events: [], eventsTruncated: false }
    }
  }
  const captureRunEvents = (run) => captureRunEventData(run).events

  const legacyDetail = (entry) => ({
    ...entry,
    permission: '',
    model: '',
    effort: '',
    prompt: '',
    reply: '',
    startedAt: 0,
    endedAt: Number.isFinite(entry.endedAt) ? entry.endedAt : 0,
    events: [],
    eventsTruncated: false,
  })
  const runSortTime = (run) => (Number(run?.startedAt) > 0 ? Number(run.startedAt) : Number(run?.endedAt) || 0)

  const activeRunDetail = (run) => {
    const eventData = captureRunEventData(run)
    if (typeof run.prompt === 'string' && typeof run.promptPreview !== 'string') {
      run.promptPreview = Array.from(sanitize(run.prompt.slice(0, 256 * 1024)).trim()).slice(0, 8000).join('')
    }
    return {
    id: run.id,
    sid: run.sid,
    status: 'running',
    title: run.title,
    name: run.name,
    engine: run.engine,
    mode: run.mode,
    ...(typeof run.conversationId === 'string' && run.conversationId !== '' ? { conversationId: run.conversationId } : {}),
    permission: run.permission === 'allow' ? 'allow' : run.permission === 'reject' ? 'reject' : '',
    model: typeof run.model === 'string' ? run.model : '',
    effort: typeof run.effort === 'string' ? run.effort : '',
    prompt: typeof run.promptPreview === 'string' ? run.promptPreview : '',
    reply: '',
    startedAt: Number.isFinite(run.startedAt) ? run.startedAt : 0,
    endedAt: 0,
    events: eventData.events,
    eventsTruncated: eventData.eventsTruncated,
    }
  }

  const recordCanceled = (run) => {
    if (!run || typeof run.id !== 'string' || run.id === '') return
    try {
      const eventData = captureRunEventData(run)
      archive.record({
        id: run.id,
        sid: run.sid,
        status: 'canceled',
        title: run.title,
        name: run.name,
        engine: run.engine,
        mode: run.mode,
        conversationId: typeof run.conversationId === 'string' ? run.conversationId : '',
        permission: typeof run.permission === 'string' ? run.permission : '',
        model: typeof run.model === 'string' ? run.model : '',
        effort: typeof run.effort === 'string' ? run.effort : '',
        prompt: typeof run.prompt === 'string' ? run.prompt : '',
        startedAt: Number.isFinite(run.startedAt) ? run.startedAt : 0,
        endedAt: Date.now(),
        events: eventData.events,
        eventsTruncated: eventData.eventsTruncated,
      })
    } catch (error) {
      log?.warn?.(`写入已终止运行归档失败（忽略）：${sanitize(messageOf(error))}`)
    }
    outcomes.finish(run.id, 'canceled', {
      sid: run.sid,
      title: run.title,
      name: run.name,
      engine: run.engine,
      mode: run.mode,
      ...(typeof run.conversationId === 'string' && run.conversationId !== ''
        ? { conversationId: run.conversationId }
        : {}),
    })
    // 取消结果随后到达时允许补填一次已产出的部分回复；不阻塞终止/卸载路径。
    const activation = run?.activation
    if (activation && activation.result !== undefined && typeof activation.result?.then === 'function') {
      Promise.resolve(activation.result).then((settled) => {
        const blocks = Array.isArray(settled?.output) ? settled.output : []
        const text = blocks
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n\n')
          .trim()
        if (!disposed && text !== '') archive.fillReply?.(run.id, run.sid, text)
      }).catch(() => {})
    }
  }

  const remember = (run) => {
    if (!run || typeof run !== 'object') return
    const now = Date.now()
    recent.delete(run.id)
    recent.set(run.id, {
      id: run.id,
      sid: run.sid,
      callId: run.callId,
      liveOffset: run.liveOffset,
      endedAt: now,
      runTag: run.runTag,
    })
    for (const [id, item] of recent) {
      if (now - item.endedAt > RECENT_TTL_MS) recent.delete(id)
    }
    while (recent.size > RECENT_LIMIT) {
      const first = recent.keys().next().value
      if (first === undefined) break
      recent.delete(first)
    }
  }

  /** 兜底结束会话运行：清理未启动成功的空记录并释放租约；不依赖 provider 是否及时结算 activation.result。 */
  const settleRunConversation = async (run) => {
    try {
      if (typeof run?.finishConversation === 'function') {
        await run.finishConversation(run)
      } else {
        run?.releaseConversationLease?.()
      }
    } catch {
      /* ignore */
    }
  }

  const dispose = (id) => {
    const inflight = disposing.get(id)
    if (inflight !== undefined) return inflight
    const run = runs.get(id)
    if (run === undefined) return Promise.resolve(false)
    const task = (async () => {
      killed.add(id)
      try {
        await run.activation?.dispose?.()
      } catch (error) {
        log?.warn?.(`终止运行失败：${messageOf(error)}`)
      }
      await settleRunConversation(run)
      // 手动终止的终局已确定：在从 active 表移除前写入，下一次轮询不会空窗闪回灰横杠。
      recordCanceled(run)
      runs.delete(id)
      remember(run)
      // 不能在这里清 killed：delegate 的 await 恢复后还要 consumeKilled(id) 判断
      // 「是手动终止还是真失败」，这里先删会让终止 100% 被当成失败、让主会话重做。
      return true
    })()
    disposing.set(id, task)
    return task.finally(() => { disposing.delete(id) })
  }

  return {
    /** 启动前占位：避免同轮多个调用竞态漏判并发，也允许在启动中按 callId 取消。 */
    reserve(sid, callId) {
      const token = `pending-${++pendingSeq}`
      const entry = {
        sid: typeof sid === 'string' ? sid : '',
        callId: typeof callId === 'string' ? callId : '',
        cancelled: false,
      }
      pending.set(token, entry)
      return {
        isCancelled: () => entry.cancelled === true,
        release: () => pending.delete(token),
      }
    },
    hasActive(sid) {
      if (typeof sid !== 'string' || sid === '') return false
      for (const run of runs.values()) {
        if (run.sid === sid) return true
      }
      for (const entry of pending.values()) {
        if (entry.sid === sid && entry.cancelled !== true) return true
      }
      return false
    },
    /**
     * 登记一次运行。
     *
      * meta 是「进度快照」需要的定位信息（标题、模式、日志起始偏移）：ext_subagent_status
     * 靠 liveOffset 从共用日志里切出本次运行那一段，靠 title 让模型认得出是哪个任务。
     * 全部可选，缺了就是降级（状态工具仍能按时间与日志尾部给个大概）。
     */
    add(activation, sid, callId, meta = {}) {
      const id =
        typeof activation?.childId === 'string' && activation.childId !== ''
          ? activation.childId
          : typeof activation?.name === 'string' && activation.name !== ''
            ? activation.name
            : `run-${++seq}`
      const liveOffset = Number(meta?.liveOffset)
      runs.set(id, {
        id,
        name: activation?.name ?? id,
        activation,
        startedAt: Number.isFinite(meta?.startedAt) && meta.startedAt > 0 ? meta.startedAt : Date.now(),
        sid: typeof sid === 'string' ? sid : '',
        callId: typeof callId === 'string' ? callId : '',
        title: typeof meta?.title === 'string' ? meta.title.trim() : '',
        engine: isValidEngine(meta?.engine) ? meta.engine : 'antigravity',
        mode: meta?.mode === 'async' || meta?.mode === 'blocking' ? meta.mode : '',
        liveOffset: Number.isFinite(liveOffset) && liveOffset >= 0 ? liveOffset : -1,
        promptHead: typeof meta?.promptHead === 'string' ? meta.promptHead.trim() : '',
        runTag: typeof meta?.runTag === 'string' && /^[a-z0-9]{6,16}$/.test(meta.runTag) ? meta.runTag : '',
        conversationId:
          typeof meta?.conversationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(meta.conversationId)
            ? meta.conversationId
            : '',
        permission: meta?.permission === 'allow' ? 'allow' : meta?.permission === 'reject' ? 'reject' : '',
        prompt: typeof meta?.prompt === 'string' ? meta.prompt : '',
        model: typeof meta?.model === 'string' ? meta.model : '',
        effort: typeof meta?.effort === 'string' ? meta.effort : '',
        finishConversation: typeof meta?.finishConversation === 'function' ? meta.finishConversation : undefined,
        finishConversationSync: typeof meta?.finishConversationSync === 'function' ? meta.finishConversationSync : undefined,
        releaseConversationLease:
          typeof meta?.releaseConversationLease === 'function' ? meta.releaseConversationLease : undefined,
        conversationStrict: meta?.conversationStrict === true,
      })
      return id
    },
    /** 取运行记录本身（宿主工具与问主 agent 通道路由用）。 */
    get(id) {
      return typeof id === 'string' ? runs.get(id) : undefined
    },
    remove(id) {
      if (typeof id !== 'string') return
      const run = runs.get(id)
      if (run !== undefined) remember(run)
      runs.delete(id)
    },
    /** 按 callId + 会话定位活跃或刚结束的运行（日志按偏移过滤用）。 */
    locate(callId, sid) {
      if (typeof callId !== 'string' || callId === '' || typeof sid !== 'string') return undefined
      for (const run of runs.values()) {
        if (run.callId === callId && run.sid === sid) return run
      }
      for (const run of recent.values()) {
        if (run.callId === callId && run.sid === sid) return run
      }
      return undefined
    },
    /** 活跃与 recently-finished 运行的全部 liveOffset，供日志窗口计算上界。 */
    offsets() {
      const out = []
      for (const run of runs.values()) out.push(Number(run.liveOffset))
      for (const run of recent.values()) out.push(Number(run.liveOffset))
      return out.filter((value) => Number.isFinite(value) && value >= 0)
    },
    list(sid) {
      const all = [...runs.values()]
      const filtered = typeof sid === 'string' && sid !== '' ? all.filter((run) => run.sid === sid) : all
      return filtered.map((run) => ({
        id: run.id,
        name: run.name,
        startedAt: run.startedAt,
        sid: run.sid,
        callId: run.callId,
        // 进度快照用：标题、模式、日志起点。前端不展示 promptHead，但状态工具靠它做模糊匹配。
        title: run.title,
        engine: run.engine,
        mode: run.mode,
        liveOffset: run.liveOffset,
        promptHead: run.promptHead,
        runTag: run.runTag,
        conversationId: run.conversationId,
      }))
    },
    /**
     * 记录终态。首次终局锁定：同一 run id 后续再写（例如 dispose 与 delegate settle 交叉）被忽略。
     * 同时把仍留在 active 表里的同一 run 摘除，避免下一次轮询还把它当 running。
     */
    finish(id, status, meta = {}) {
      if (typeof id !== 'string' || id === '') return false
      const run = runs.get(id)
      const source = run ?? {}
      const sid = typeof meta.sid === 'string' ? meta.sid : source.sid
      const conversationId =
        typeof meta.conversationId === 'string'
          ? meta.conversationId
          : typeof source.conversationId === 'string'
            ? source.conversationId
            : ''
      const accepted = meta.archiveOnly === true ? true : outcomes.finish(id, status, {
        sid,
        title: typeof meta.title === 'string' ? meta.title : source.title,
        name: typeof meta.name === 'string' ? meta.name : source.name,
        engine: typeof meta.engine === 'string' ? meta.engine : source.engine,
        mode: typeof meta.mode === 'string' ? meta.mode : source.mode,
        conversationId,
        ...(meta.diagnosis && typeof meta.diagnosis === 'object' ? { diagnosis: meta.diagnosis } : {}),
      })
      try {
          const eventSource = {
            ...source,
            ...(typeof meta.runTag === 'string' && meta.runTag !== '' ? { runTag: meta.runTag } : {}),
            ...(Number.isFinite(meta.liveOffset) && meta.liveOffset >= 0 ? { liveOffset: meta.liveOffset } : {}),
          }
          const captured = Array.isArray(meta.events)
            ? { events: meta.events, eventsTruncated: meta.eventsTruncated === true }
            : captureRunEventData(eventSource)
          archive.record({
            id,
            sid,
            status,
            title: typeof meta.title === 'string' ? meta.title : source.title,
            name: typeof meta.name === 'string' ? meta.name : source.name,
            engine: typeof meta.engine === 'string' ? meta.engine : source.engine,
            mode: typeof meta.mode === 'string' ? meta.mode : source.mode,
            conversationId,
            permission:
              typeof meta.permission === 'string'
                ? meta.permission
                : typeof source.permission === 'string'
                  ? source.permission
                  : '',
            model: typeof meta.model === 'string' ? meta.model : typeof source.model === 'string' ? source.model : '',
            effort: typeof meta.effort === 'string' ? meta.effort : typeof source.effort === 'string' ? source.effort : '',
            prompt: typeof meta.prompt === 'string' ? meta.prompt : typeof source.prompt === 'string' ? source.prompt : '',
            reply: typeof meta.reply === 'string' ? meta.reply : '',
            diagnosis: meta.diagnosis && typeof meta.diagnosis === 'object' ? meta.diagnosis : source.diagnosis,
            startedAt:
              Number.isFinite(source.startedAt) ? source.startedAt : Number.isFinite(meta.startedAt) ? meta.startedAt : 0,
            endedAt: Date.now(),
            events: captured.events,
            eventsTruncated: captured.eventsTruncated,
            ...(meta.archiveOnly === true ? { archiveOnly: true } : {}),
          })
      } catch (error) {
          log?.warn?.(`写入外部子代理运行归档失败（忽略）：${sanitize(messageOf(error))}`)
      }
      if (run !== undefined) {
        remember(run)
        runs.delete(id)
      }
      return accepted
    },
    listOutcomes(sid = '') {
      const listed = outcomes.list(sid)
      const merged = new Map(listed.map((entry) => [entry.id, { ...entry }]))
      for (const summary of archive.listSummaries(typeof sid === 'string' ? sid : '')) {
        const existing = merged.get(summary.id)
        if (existing !== undefined) {
          if (!existing.conversationId && summary.conversationId) existing.conversationId = summary.conversationId
          if (!existing.diagnosis && summary.diagnosis) existing.diagnosis = summary.diagnosis
          continue
        }
        if (summary.archiveOnly === true) continue
        if (summary.status === 'running') continue
        merged.set(summary.id, summary)
      }
      return [...merged.values()].sort((a, b) => (Number(b.endedAt) || 0) - (Number(a.endedAt) || 0)).slice(0, OUTCOMES_LIMIT)
    },
    /** 查看器接口：按 childId 定位运行并聚合同一 conversation_id 的归档/活跃运行。 */
    archiveDetail({ sid, childId } = {}) {
      if (typeof sid !== 'string' || sid === '' || typeof childId !== 'string' || childId === '') return undefined
      const active = runs.get(childId)
      const activeEntry = active !== undefined && active.sid === sid ? activeRunDetail(active) : undefined
      const archived = archive.get(childId, sid)
      const legacyOutcome = archived === undefined && activeEntry === undefined ? outcomes.get(childId) : undefined
      const legacy = legacyOutcome !== undefined && legacyOutcome.sid === sid ? legacyDetail(legacyOutcome) : undefined
      const base = archived ?? activeEntry ?? legacy
      if (base === undefined) return undefined
      const conversationId = typeof base.conversationId === 'string' ? base.conversationId : ''
      const baseEngine = typeof base.engine === 'string' ? base.engine : ''
      const sameEngine = (item) => {
        const itemEngine = typeof item.engine === 'string' ? item.engine : ''
        return baseEngine === '' || itemEngine === '' || itemEngine === baseEngine
      }
      const byId = new Map()
      if (conversationId !== '') {
        for (const item of archive.list({ sid, conversationId })) {
          if (sameEngine(item)) byId.set(item.id, item)
        }
        for (const item of runs.values()) {
          if (item.sid !== sid || item.conversationId !== conversationId) continue
          if (!sameEngine(item)) continue
          if (item.id === childId && activeEntry !== undefined) byId.set(item.id, activeEntry)
          else byId.set(item.id, activeRunDetail(item))
        }
        for (const item of outcomes.list(sid)) {
          if (!item || typeof item.id !== 'string' || item.id === '') continue
          if (item.conversationId === conversationId && sameEngine(item) && !byId.has(item.id)) {
            byId.set(item.id, legacyDetail(item))
          }
        }
      }
      if (!byId.has(base.id)) byId.set(base.id, base)
      const detailRuns = [...byId.values()].sort(
        (a, b) => runSortTime(a) - runSortTime(b) || (Number(a.endedAt) || 0) - (Number(b.endedAt) || 0),
      )
      return { sid, conversationId, runs: detailRuns }
    },
    consumeKilled(id) {
      if (typeof id !== 'string' || !killed.has(id)) return false
      killed.delete(id)
      return true
    },
    dispose,
    killById(id, sid = '') {
      if (typeof id !== 'string' || id === '' || !runs.has(id)) return { found: false }
      const run = runs.get(id)
      if (typeof sid !== 'string' || run.sid !== sid) return { found: false }
      void dispose(id)
      return { found: true, id }
    },
    killByCallId(callId, sid = '') {
      if (typeof callId !== 'string' || callId === '') return { found: false }
      for (const run of runs.values()) {
        if (run.callId === callId && run.sid === sid) {
          void dispose(run.id)
          return { found: true, id: run.id }
        }
      }
      for (const entry of pending.values()) {
        if (entry.callId === callId && entry.sid === sid) {
          entry.cancelled = true
          return { found: true, pending: true }
        }
      }
      return { found: false }
    },
    clear() {
      disposed = true
      for (const entry of pending.values()) entry.cancelled = true
      pending.clear()
      const tasks = []
      for (const run of runs.values()) {
        if (disposing.has(run.id)) {
          tasks.push(disposing.get(run.id))
          continue
        }
        killed.add(run.id)
        tasks.push((async () => {
          let disposal
          try {
            disposal = run.activation?.dispose?.()
          } catch {
            /* ignore */
          }
          if (disposal && typeof disposal.then === 'function') {
            // 旧子进程真正退出后才释放租约，避免热重载后的新实例并发占用同一上游会话。
            await Promise.resolve(disposal).catch(() => {})
          }
          try {
            if (typeof run.finishConversationSync === 'function') run.finishConversationSync(run)
            else run.releaseConversationLease?.(run)
          } catch {
            /* ignore */
          }
          recordCanceled(run)
        })())
      }
      runs.clear()
      return Promise.all(tasks)
    },
  }
}

/**
 * shim 运行时在 $DSH_HOME 下的展开目录（multi-subagent-runtime）。
 *
 * cordis.patch.yml 里 provider 的 args 用 !!js 读 process.env.DSH_HOME 拼出这个路径，
 * 所以插件装在哪里都不影响 provider 找到 shim；这里在启动时把 shim 及其两个相对依赖
 * 复制过去（内容相同就跳过），保证首次调用前文件就绪。
 */
function prepareRuntime(log) {
  try {
    const sourceDir = join(dirname(fileURLToPath(import.meta.url)), 'lib')
    const targetDir = runtimeDirPath()
    mkdirSync(targetDir, { recursive: true })
    for (const name of RUNTIME_FILES) {
      const source = readFileSync(join(sourceDir, name), 'utf8')
      const target = join(targetDir, name)
      let current
      try {
        current = readFileSync(target, 'utf8')
      } catch {
        current = undefined
      }
      if (current === source) continue
      const temp = `${target}.${process.pid}.tmp`
      writeFileSync(temp, source, 'utf8')
      renameSync(temp, target)
    }
    log.info(`shim 运行时已展开到 ${targetDir}`)
    return targetDir
  } catch (error) {
    log.warn(`展开 shim 运行时失败：${messageOf(error)}`)
    return undefined
  }
}

/** 追加一行启动日志到 $DSH_HOME/multi-subagent.log，写失败不抛。 */
function createFileLog() {
  let target
  try {
    target = hostLogPath()
  } catch {
    return () => {}
  }
  let prepared = false
  let chmodded = false
  return (line) => {
    try {
      if (!prepared) {
        mkdirSync(dirname(target), { recursive: true })
        prepared = true
      }
      appendFileSync(target, `${new Date().toISOString()} ${line}\n`, { encoding: 'utf8', mode: 0o600 })
      if (!chmodded) {
        try {
          chmodSync(target, 0o600)
          chmodded = true
        } catch {
          /* 既有文件可能由旧版本以 0644 创建；无法 chmod 时仍保留日志功能 */
        }
      }
    } catch {
      /* ignore */
      prepared = false
    }
  }
}

export function apply(ctx, config = {}) {
  const fileLog = createFileLog()
  const log = {
    info: (message) => {
      const safe = sanitize(String(message ?? ''))
      ctx.logger?.info?.(`[multi-subagent] ${safe}`)
      fileLog(`INFO ${safe}`)
    },
    warn: (message) => {
      const safe = sanitize(String(message ?? ''))
      ctx.logger?.warn?.(`[multi-subagent] ${safe}`)
      fileLog(`WARN ${safe}`)
    },
  }

  fileLog('BOOT apply() entered')

  // 旧版（agy 时代）状态文件单向复制到新命名；所有新读写只用 multi-subagent-*。
  try {
    migrateLegacyState({ log })
  } catch (error) {
    log.warn(`迁移旧状态文件失败（忽略）：${messageOf(error)}`)
  }
  try {
    cleanupRunDiagnostics({ maxAgeMs: 24 * 60 * 60 * 1000 })
  } catch {
    /* 清理残留诊断只是卫生工作 */
  }

  // DSH 官方聊天前端把外部子代理当普通工具，过程组头显示「已调用工具」。
  // 每次加载插件时检测一次：已是修改版直接跳过；原版且锚点匹配就原地补上按引擎区分的分组；
  // DSH 结构变了（锚点对不上）则只记日志跳过，等插件更新适配。任何失败都不影响插件本体。
  let uiPatchState = 'unknown'
  let uiPatchRestartRequired = globalThis[UI_PATCH_RESTART_KEY] === true
  try {
    const uiPatch = ensureStepCategory({ log })
    uiPatchState = uiPatch.status
    // 只有本次真的改写了 app.asar 才提示：已打补丁的常规启动不该再让用户重启。
    // 热重载后再次 apply 会看到 already-patched，因此用进程级标记保持提示到真正重启。
    if (uiPatch.status === 'applied') {
      uiPatchRestartRequired = true
      globalThis[UI_PATCH_RESTART_KEY] = true
    }
  } catch (error) {
    uiPatchState = `failed: ${messageOf(error)}`
    log.warn(`子代理步骤分类补丁自动检测异常（已跳过）：${messageOf(error)}`)
  }

  prepareRuntime(log)
  // 额度查询失败时把原因写进 multi-subagent.log，便于排查宿主环境里 spawn agy 的问题。
  setQuotaLogger((message) => log.warn(message))
  setCliQuotaLogger((message) => log.warn(message))
  setModelLogger((message) => log.warn(message))

  /** 设置变更 → 披露层重算；gate 建好之前是空操作。 */
  let notifyState = () => {}
  const store = createStore(log, (sid) => notifyState(sid))
  const runs = createRuns(log)
  const welcome = createWelcomeStore({ log })
  const cliManager = createCliManager({ log })
  const disposers = []

  const getWebServer = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('webServer', false) : ctx.webServer
    } catch {
      return undefined
    }
  }
  const askHub = createAskHub({
    log,
    origin: () => {
      try {
        return getWebServer()?.getOrigin?.() ?? ''
      } catch {
        return ''
      }
    },
  })

  const getSubagents = () => {
    try {
      const viaGet = typeof ctx.get === 'function' ? ctx.get('subagents', false) : undefined
      return viaGet ?? ctx.subagents
    } catch {
      return undefined
    }
  }

  const preflight = createPreflight({ log })

  let toolState = 'unknown'
  try {
    const tools = createSubagentTools({ getSubagents, store, runs, log, hub: askHub, preflight })
    const disposeTool = ctx.tools.register(tools.tool)
    if (typeof disposeTool === 'function') disposers.push(disposeTool)
    const disposeReply = ctx.tools.register(tools.replyTool)
    if (typeof disposeReply === 'function') disposers.push(disposeReply)
    const disposeConversations = ctx.tools.register(tools.conversationsTool)
    if (typeof disposeConversations === 'function') disposers.push(disposeConversations)
    toolState = 'ok'
    log.info(`已注册 ${TOOL_NAME} / ${REPLY_TOOL_NAME} / ${CONVERSATIONS_TOOL_NAME} 工具`)
  } catch (error) {
    toolState = `failed: ${messageOf(error)}`
    log.warn(`注册 ${TOOL_NAME} 工具失败：${messageOf(error)}`)
  }

  // 进度快照工具：只读运行表 + 实时日志，给主会话一个「后台任务跑到哪了」的入口。
  // 单独注册（不改 antigravity 的参数语义）；披露层与开关绑定，见下面的 toolNames。
  let statusState = 'unknown'
  try {
    const statusTool = createStatusTool({ runs, log })
    const disposeStatus = ctx.tools.register(statusTool)
    if (typeof disposeStatus === 'function') disposers.push(disposeStatus)
    statusState = 'ok'
    log.info(`已注册 ${STATUS_TOOL_NAME} 工具`)
  } catch (error) {
    statusState = `failed: ${messageOf(error)}`
    log.warn(`注册 ${STATUS_TOOL_NAME} 工具失败：${messageOf(error)}`)
  }

  let disclosureState = 'unknown'
  try {
    // ext_subagent_reply 不随开关隐藏：关闭开关后仍可能有已启动的后台子代理提问，
    // 主 agent 必须能回答它，否则子代理会一直等到问答超时。
    const disclosure = createDisclosure(ctx, {
      store,
      log,
      toolNames: [TOOL_NAME, STATUS_TOOL_NAME, CONVERSATIONS_TOOL_NAME],
    })
    notifyState = (sid) => disclosure.resync(sid)
    disclosureState = 'ok'
    log.info(
      `披露层已就绪：${TOOL_NAME} / ${STATUS_TOOL_NAME} / ${CONVERSATIONS_TOOL_NAME} 按会话开关决定是否进模型上下文；${REPLY_TOOL_NAME} 始终可用`,
    )
  } catch (error) {
    disclosureState = `failed: ${messageOf(error)}`
    log.warn(`披露层挂载失败（工具将始终可见）：${messageOf(error)}`)
  }

  let routeState = 'unknown'
  try {
    const disposeRoutes = mountStateRoutes(ctx, { store, runs, welcome, log, uiPatchRestartRequired, cliManager })
    if (typeof disposeRoutes === 'function') disposers.push(disposeRoutes)
    routeState = 'ok'
    log.info('状态接口已交给 webServer 挂载')
  } catch (error) {
    routeState = `failed: ${messageOf(error)}`
    log.warn(`挂载状态接口失败：${messageOf(error)}`)
  }

  let askRouteState = 'unknown'
  try {
    const disposeAskRoute = mountWebServerRoutes(
      ctx,
      [{
        kind: 'exact',
        path: ASK_MCP_PATH,
        auth: 'anonymous',
        handler: (req, res) => askHub.handleHttp(req, res),
      }],
      { log },
    )
    if (typeof disposeAskRoute === 'function') disposers.push(disposeAskRoute)
    askRouteState = 'ok'
    log.info(`子代理问主 agent 的 MCP 端点已交给 webServer（${ASK_MCP_PATH}）`)
  } catch (error) {
    askRouteState = `failed: ${messageOf(error)}`
    log.warn(`挂载子代理问询端点失败：${messageOf(error)}`)
  }

  fileLog(`BOOT tool=${toolState} status=${statusState} disclosure=${disclosureState} routes=${routeState} ask=${askRouteState} uiPatch=${uiPatchState} subagents=${typeof getSubagents()?.startActivation === 'function'}`)

  ctx.effect(() => () => {
    fileLog('SHUTDOWN disposing')
    let clearing
    try {
      clearing = runs.clear()
    } catch {
      /* ignore */
    }
    try {
      askHub.dispose()
    } catch {
      /* ignore */
    }
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        dispose?.()
      } catch {
        /* ignore */
      }
    }
    return clearing
  })
}
