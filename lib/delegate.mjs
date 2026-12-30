/**
 * 外部子代理工具的委派逻辑。
 *
 * 路由规则：
 *   开关打开 → ctx.subagents 里当前引擎对应的 ACP provider（→ shim → 本机 CLI）
 *   开关关闭 → 不起任何子代理，返回「未开启」并交回主会话接手（正常入口已被 guard 拦住）
 *   ACP 失败 → 不自动启动本地子代理：等结果时交回主会话接手；后台已启动后失败由宿主完成通知送达父会话
 *
 * 等结果还是转后台由 decideMode 按任务的结构性信号或显式参数判断，没有设置项。
 * 转后台时工具只负责「启动」，结果由 DSH 的完成通知送回父会话。
 */

import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'

import { engineEffortOf, engineModelOf, engineTitle, providerForEngine, resolveEngineCommand } from './engines.mjs'
import {
  clearRunDiagnostic,
  compactDiagnosis,
  diagnoseFailure,
  formatDiagnosisBlock,
  readRunDiagnostic,
} from './diagnostics.mjs'
import { readEngineQuota } from './cli-quota.mjs'
import { CONVERSATIONS_TOOL_NAME, REPLY_TOOL_NAME, STATUS_TOOL_NAME, TOOL_NAME } from './identity.mjs'
import { questionResultSummary, sendNotice } from './ask-main.mjs'
import { readLiveTail, sanitize, summarizeEvents } from './live-log.mjs'
import { createPreflight } from './preflight.mjs'
import { describeGroup, GROUP_LABEL, quotaGroupOf, quotaLevel, readQuota } from './quota.mjs'
import {
  ENGINE_EFFORT_OPTIONS,
  agyExecutable,
  clearSessionOverride,
  isValidEngine,
  isValidEngineEffort,
  isValidModelId,
  liveLogPath,
  messageOf,
  writeSessionOverride,
} from './settings.mjs'
import {
  MAX_CONVERSATIONS_PER_SCOPE,
  beginConversationAsync,
  checkConversationRequest,
  listConversations,
  normalizeConversationArgs,
  readConversation,
  releaseConversationLease,
  releaseConversationLeaseAsync,
  rollbackFreshConversation,
  rollbackFreshConversationAsync,
} from './session-store.mjs'

/**
 * 串行化 ACP 启动：会话覆盖文件是"写 → 启动 → 删"的单文件协议，
 * 并发启动会互相覆盖，所以同一时刻只允许一个启动序列。
 */
let launchChain = Promise.resolve()
function withLaunchLock(task) {
  const run = launchChain.then(task, task)
  launchChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * 等结果等待的最后兜底（总时长）。真正的卡死检测在 shim：按「无 ACP 报文」判断，
 * CLI 干活时会持续输出 thought/tool/message，不会被误杀。
 */
const BLOCKING_TIMEOUT_MS = 60 * 60 * 1000
const DEFAULT_CONVERSATION_LIST_LIMIT = 50

/**
 * 明确的后台指令句式：只匹配「放到后台 / 后台跑 / 不用等 / 先跑着 / 异步执行即可」等指令，
 * 不匹配正文中出现的技术名词（例如「分析并行计算」「排查异步队列」「后台管理系统」）。
 */
const BACKGROUND_DIRECTIVE_RE =
  /(?:(?:放|转|丢|扔|切|留|挂)(?:到|在|进)?后台|(?:在)?后台(?:跑|运行|执行)|(?:不用|不必|无需|不需要)等(?:我|结果|它)?|先(?:去|在后台)?跑(?:着|起来)?|异步(?:跑|运行|执行)(?:即可|就行|，|。|$))/

function textPrompt(text) {
  return [{ type: 'text', text }]
}

function sessionKey(exec) {
  const agent = exec?.agent
  const candidates = [agent?.session?.header?.id, agent?.session?.id, agent?.id]
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function diagnosticOf(result) {
  if (result && typeof result.diagnostic === 'string' && result.diagnostic.trim() !== '') {
    return sanitize(result.diagnostic.trim())
  }
  const reason = result && typeof result.stopReason === 'string' ? result.stopReason : 'unknown'
  return sanitize(`stop reason: ${reason}`)
}

/** 子代理名称里用于标识引擎的短前缀（DSH 的 name 只接受 ASCII 小写字母、数字和连字符）。 */
const EXTERNAL_AGENT_PREFIX = { antigravity: 'agy', codex: 'codex', claude: 'claude' }
const EXTERNAL_AGENT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/
const AGENT_NAME_RETRY_LIMIT = 2

/**
 * 右侧会话面板与工具回执里展示的子代理名称：优先用调用方给的任务短名。
 * 只做单行化与限长，不改写中文；没有标题时退回引擎名。
 */
export function buildExternalLabel(title, engineLabel = 'subagent') {
  const flat = String(title ?? '').replace(/\s+/g, ' ').trim()
  const fallback = String(engineLabel ?? '').trim() || 'subagent'
  if (flat === '') return fallback
  const chars = Array.from(flat)
  return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : flat
}

/**
 * 生成父会话投递（async）外部子代理的 model-facing 名称。
 * DSH core 只接受 `^[a-z][a-z0-9-]{0,31}$`：中文标题取其 ASCII 片段作 slug，
 * 纯中文标题用引擎前缀 + 随机十六进制短后缀；绝不退化成 agent-1/2/3。
 * @param {string} engine 引擎 id
 * @param {string} title 任务标题
 * @param {string} [entropy] 随机十六进制后缀（测试注入用；缺省用 randomBytes）
 */
export function buildExternalName(engine, title, entropy = randomBytes(3).toString('hex')) {
  const prefix = EXTERNAL_AGENT_PREFIX[engine] ?? 'sub'
  const hex = String(entropy ?? '').toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 6) || randomBytes(3).toString('hex')
  let slug = ''
  try {
    slug = String(title ?? '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
  } catch {
    slug = ''
  }
  const room = Math.max(0, 32 - prefix.length - hex.length - 2)
  if (slug !== '' && room > 0) {
    slug = slug.slice(0, room).replace(/-+$/g, '')
  } else {
    slug = ''
  }
  const name = [prefix, slug, hex].filter(Boolean).join('-')
  if (EXTERNAL_AGENT_NAME_RE.test(name) && name !== 'lead') return name
  // 理论上到不了这里：前缀以字母开头、后缀全是十六进制。留个合法兜底。
  return `${prefix}-${randomBytes(3).toString('hex')}`
}

function isDuplicateAgentNameError(error) {
  return error?.code === 'DUPLICATE_AGENT_NAME'
    || /DUPLICATE_AGENT_NAME|already used by another subagent/i.test(String(error?.message ?? ''))
}

function displayRunName(title, name) {
  const t = typeof title === 'string' ? title.trim() : ''
  return t !== '' ? t : (typeof name === 'string' ? name.trim() : '')
}

/**
 * 同步（delivery: 'caller'）任务不会进 DSH 的 subagentCatalog。为了让它们和后台任务
 * 出现在同一个右侧「子智能体」列表里，启动成功后按 0.3.0-rc.3 的 v3 strict schema
 * 补写一条 external catalog 事实；已存在同 childId（含未来 DSH 自己写了的情况）就跳过。
 * 失败只记日志，不影响同步结果。
 */
async function ensureBlockingCatalogEntry(session, childId, label, engine, log) {
  if (!session || typeof session.append !== 'function') return false
  if (typeof childId !== 'string' || childId === '') return false
  let events = []
  try {
    if (typeof session.readEvents === 'function') events = await session.readEvents()
    else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
  } catch {
    try {
      events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    } catch {
      events = []
    }
  }
  const usedNames = new Set()
  const usedIds = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'subagent/catalog') continue
    const data = event.data
    if (data && typeof data.name === 'string') usedNames.add(data.name)
    if (data && typeof data.childId === 'string') usedIds.add(data.childId)
  }
  if (usedIds.has(childId)) return false
  let name = buildExternalName(engine, label)
  for (let attempt = 0; attempt < 4 && (usedNames.has(name) || name === 'lead'); attempt += 1) {
    name = buildExternalName(engine, label)
  }
  if (!EXTERNAL_AGENT_NAME_RE.test(name) || usedNames.has(name) || name === 'lead') {
    do {
      name = `sub-${randomBytes(4).toString('hex')}`
    } while (usedNames.has(name))
  }
  try {
    session.append('subagent/catalog', {
      version: 3,
      childId,
      childCreatedAt: Date.now(),
      mode: 'external',
      label,
      name,
    })
    return true
  } catch (error) {
    log?.warn?.(`同步子代理登记到右侧列表失败（忽略）：${sanitize(messageOf(error))}`)
    return false
  }
}

/** 子代理是否真的产出了文字。空输出对调用方等于没结果。 */
function hasText(result) {
  const blocks = Array.isArray(result?.output) ? result.output : []
  return blocks.some((block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
}

/** 拼接完整文字输出，等结果模式直接作为工具结果返回。 */
function outputText(result) {
  const blocks = Array.isArray(result?.output) ? result.output : []
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n')
    .trim()
}

/**
 * 把工具返回值收敛成 DSH 要求的无损 JSON：丢弃值为 undefined/函数/符号的属性，
 * 非有限数字转 null，数组空位补 null。避免实时日志缺失等偶发情况让整个工具调用
 * 被 DSH 判为 invalid output，把真实结果吞掉。
 */
function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_item, index) =>
        toLosslessJson(value[index], seen))
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = toLosslessJson(item, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 启动前记下日志末尾偏移，结束后只统计这一段。 */
function liveLogSize() {
  try {
    return statSync(liveLogPath()).size
  } catch {
    return 0
  }
}

/**
 * 从日志的 offset 开始统计本次运行：真实工具调用次数、累计用量（各步 [用量] 之和）、退出用时。
 * 这些值会随 `presentationMeta` 存进工具结果 metadata，刷新页面后卡片仍能显示。
 */
function summarizeLive(offset, runTag) {
  try {
    const tail = readLiveTail(liveLogPath(), Number.MAX_SAFE_INTEGER, {
      offset,
      ...(typeof runTag === 'string' && runTag !== '' ? { runTag } : {}),
      requireRunStart: true,
    })
    const events = tail.events
    // 判据与 ext_subagent_status 共用（live-log.summarizeEvents）：同一个任务在完成卡片和
    // 进度快照里必须报出同样的工具次数与用量。
    const { toolCalls, tokens, seconds } = summarizeEvents(events)
    if (toolCalls === 0 && tokens === 0 && seconds === 0) return undefined
    return { toolCalls, tokens, seconds, lines: events.length }
  } catch {
    return undefined
  }
}

/**
 * 自行判断「等结果」还是「转后台」。
 *
 * 默认等结果——主会话通常要拿回产物才能继续。只在显式参数或明确结构性信号时改后台，
 * 这些信号与任务难易无关，所以同一个任务被判断成同一种方式是稳定的。
 */
export function decideMode(args, exec, runs, sid) {
  // ① PTC 脚本里调用：脚本等返回值，改后台只会拿到占位回执。
  if (exec?.parent !== undefined && exec?.parent !== null) return 'blocking'
  // ② 显式参数优先。
  if (args?.background === true) return 'async'
  if (args?.background === false) return 'blocking'
  // ③ 同一会话已有任务在跑（或正在启动占位）：不排队，转后台，结果以通知形式送达。
  //    sid 为空时 runs.list 会返回所有会话的运行，不能当作本会话的并发信号。
  try {
    if (sid !== '') {
      if (typeof runs?.hasActive === 'function') {
        if (runs.hasActive(sid) === true) return 'async'
      } else {
        const list = runs?.list?.(sid)
        if (Array.isArray(list) && list.length > 0) return 'async'
      }
    }
  } catch {
    /* ignore */
  }
  // ④ 明确的后台执行指令：只看 prompt 开头 120 字，且只认指令句式，避免技术词误伤。
  const head = String(args?.prompt ?? '').trim().slice(0, 120)
  if (BACKGROUND_DIRECTIVE_RE.test(head)) return 'async'
  return 'blocking'
}

/**
 * 交回主会话的回退结果：不启动本地子代理，任务由主会话接手。
 * ok=false + kind='handoff'，让前端卡片显示「已交回主会话（未完成）」而不是绿勾。
 */
function handoffResult(stage, reason, diagnosis) {
  const detail = `${stage}：${reason}`
  const block = diagnosis && typeof diagnosis === 'object' ? `\n\n${formatDiagnosisBlock(diagnosis)}` : ''
  return {
    ok: false,
    route: 'handoff',
    kind: 'handoff',
    reason: detail,
    ...(diagnosis && typeof diagnosis === 'object' ? { diagnosis } : {}),
    summary:
      `子代理${detail}${block}\n\n` +
      '外部子代理未完成，任务仍未完成。请先按上面的诊断处理，或直接在主会话里接手执行这个任务；' +
      `不要把这句回执当作完成，也不要原样重调 ${TOOL_NAME} 工具。`,
  }
}

const ACP_PROVIDER_HINT =
  '请确认 @deepseek-ai/dsh-subagent-acp 已随本插件安装且版本兼容、插件页中对应的 ACP 后端组件未被禁用，并在安装或升级后完全重启 DSH'

/** provider 未注册时给模型和日志的明确诊断，避免只看到通用的 no subagent provider registered。 */
function missingProviderReason(providerName) {
  return `ACP provider "${providerName}" 未注册，外部子代理无法启动。${ACP_PROVIDER_HINT}。`
}

function cancelledResult(name, stats, title) {
  const hasName = typeof name === 'string' && name !== ''
  const shown = displayRunName(title, name)
  return {
    ok: false,
    route: 'acp',
    kind: 'cancelled',
    ...(hasName ? { name } : {}),
    summary: shown !== '' ? `子代理「${shown}」已取消。` : '子代理已取消。',
    ...(stats !== undefined ? { stats } : {}),
  }
}

function formatStats(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  return {
    toolCalls: Number(raw.toolCalls) || 0,
    tokens: Number(raw.tokens) || 0,
    seconds: Number(raw.seconds) || 0,
    lines: Number(raw.lines) || 0,
  }
}

/** 会话选择/参数错误：明确报错，不交回主会话重做，也不退回 latest。 */
function conversationErrorResult(engine, failure, extra = {}, diagnosisOverride = undefined) {
  const summary = failure.message
  const diagnosis =
    diagnosisOverride !== null && typeof diagnosisOverride === 'object'
      ? diagnosisOverride
      : diagnoseFailure({ engine, code: failure.code, summary })
  return {
    ok: false,
    route: 'none',
    kind: 'error',
    reason: summary,
    summary,
    ...extra,
    diagnosis,
  }
}

/** 给结果补上稳定 conversation_id，并在 summary 里留一行可读提示（模型经渲染文本也能拿到）。 */
function withConversationNote(value, conversationId) {
  if (typeof conversationId !== 'string' || conversationId === '') return value
  const withId = { ...value, conversation_id: conversationId }
  // 失败结果保留可追踪的 ID，但不诱导调用方拿失败会话继续追问；尤其显式续接失败时。
  if (value?.ok !== true) return withId
  const summary = typeof value?.summary === 'string' ? value.summary : ''
  if (summary.includes(conversationId)) return withId
  const note = `conversation_id: ${conversationId}；后续调用 ${TOOL_NAME} 传 conversation_id 可继续此会话（独立新任务用 fresh=true）。`
  return {
    ...withId,
    summary: summary === '' ? note : `${summary}\n\n[${note}]`,
  }
}

/** 首次自检的完整清单只在阻断时返回；通过或仅告警时只加一行，避免把检查项塞进上下文。 */
function withPreflightNote(value, report) {
  if (!value || typeof value !== 'object' || report?.ran !== true || report.blocking === true) return value
  const title = engineTitle(report.engine)
  let note
  if (report.ok === true) {
    note = `[首次环境自检] ${title} 环境正常，可正常使用。`
  } else {
    const warns = Array.isArray(report.checks) ? report.checks.filter((item) => item?.status === 'warn') : []
    const detail = warns.map((item) => `${item.label}：${item.detail}`).join('；')
    note = `[首次环境自检] ${title} 有告警（不阻断）：${detail}`
  }
  const original = typeof value.summary === 'string' ? value.summary : ''
  return {
    ...value,
    summary: original !== '' ? `${note}\n${original}` : note,
  }
}

/**
 * 解析单次调用的模型、思考强度与权限。显式参数优先于会话设置；单次值不写回设置，也不写入会话记录。
 * 权限采用“会话设置为上限”：reject 不可被单次调用提升；allow 允许单次降级；
 * unspecified（不指定）时由单次调用决定，调用方也省略时按 reject 处理。
 */
function resolveCallOptions(args, engine, state) {
  const configuredModel = engineModelOf(state, engine)
  const configuredEffort = engineEffortOf(state, engine)
  const configuredPermission =
    state?.permission === 'allow' ? 'allow' : state?.permission === 'unspecified' ? 'unspecified' : 'reject'

  let model = configuredModel
  if (args?.model !== undefined) {
    if (typeof args.model !== 'string' || args.model.trim() === '') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'model 必须是非空字符串；省略表示继承当前会话设置，follow 表示使用引擎默认。',
      }
    }
    const rawModel = args.model.trim()
    if (!isValidModelId(rawModel)) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: `model「${rawModel}」格式无效：需以字母或数字开头，最长 200 字符，可包含字母、数字、点、下划线、连字符、斜杠、冒号和 @，可选类似 [1M] 的上下文后缀；传 follow 表示使用引擎默认。`,
      }
    }
    model = rawModel
  }

  let effort = configuredEffort
  if (args?.effort !== undefined) {
    if (typeof args.effort !== 'string' || args.effort.trim() === '') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'effort 必须是非空字符串；省略表示继承当前会话设置，follow 表示使用引擎默认。',
      }
    }
    const rawEffort = args.effort.trim()
    if (engine === 'antigravity') {
      if (rawEffort !== 'follow') {
        return {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'Antigravity 的思考强度已包含在 model ID 中，不支持单独的 effort 参数；请改用带强度后缀的模型（如 gemini-4-carbon-high），或省略 effort / 传 follow。',
        }
      }
      effort = 'follow'
    } else {
      if (!isValidEngineEffort(engine, rawEffort)) {
        const allowed = (ENGINE_EFFORT_OPTIONS[engine] ?? ['follow']).join('、')
        return { ok: false, code: 'INVALID_REQUEST', message: `effort「${rawEffort}」对 ${engine} 无效；可选值：${allowed}。` }
      }
      effort = rawEffort
    }
  }

  let requestedPermission
  if (args?.permission !== undefined) {
    if (typeof args.permission !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'permission 必须是 allow 或 reject（字符串）；省略表示继承当前会话设置。' }
    }
    const rawPermission = args.permission.trim()
    if (rawPermission !== 'allow' && rawPermission !== 'reject') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'permission 只能是 allow（文件操作）或 reject（仅审阅）；省略表示继承当前会话设置。' }
    }
    requestedPermission = rawPermission
  }

  let permission
  if (configuredPermission === 'reject') {
    if (requestedPermission === 'allow') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: '当前会话权限设置为“仅审阅（reject）”，不能通过单次 permission 提升为 allow；请先在设置面板把权限改为“文件操作”或“不指定”。',
      }
    }
    permission = 'reject'
  } else if (configuredPermission === 'allow') {
    permission = requestedPermission ?? 'allow'
  } else {
    permission = requestedPermission ?? 'reject'
  }

  return { ok: true, model, effort, permission }
}

export function createSubagentTools({
  getSubagents,
  store,
  runs,
  log,
  hub,
  refreshQuota = true,
  preflight,
}) {
  const preflightRunner =
    preflight === false
      ? null
      : preflight && typeof preflight.ensure === 'function'
        ? preflight
        : createPreflight({ log })
  // subagents 服务在运行时惰性获取：万一服务名不匹配，也只是工具报错，而不是整插件挂起。
  const subagentsOf = () => {
    try {
      return getSubagents()
    } catch (error) {
      log?.warn?.(`取 subagents 服务失败：${sanitize(messageOf(error))}`)
      return undefined
    }
  }

  // startActivation 要求 AbortSignal；宿主未提供时用一个永不取消的信号兜底。
  const signalOf = (exec) => exec?.signal ?? new AbortController().signal

  /**
   * 结束会话运行（幂等）：先清理未建立上游会话的空记录（并把失效 ID 从结果/状态中抹掉），
   * 再释放租约。宿主侧注册表写锁走异步入口，不会因为等待锁而冻结事件循环。
   */
  const releaseRunConversation = async (dshRun) => {
    try {
      if (typeof dshRun?.finishConversation === 'function') await dshRun.finishConversation()
      else dshRun?.releaseConversationLease?.()
    } catch {
      /* ignore */
    }
  }

  /** 显式续接失败返回对话选择错误，不再交回主会话重做，也不附带“可继续”诱导。 */
  const strictConversationFailure = (dshRun, diagnosis) => {
    if (dshRun?.conversationStrict !== true || diagnosis?.code !== 'CONVERSATION_NOT_RESUMABLE') return undefined
    const extra =
      typeof dshRun?.conversationId === 'string' && dshRun.conversationId !== ''
        ? { conversation_id: dshRun.conversationId }
        : {}
    return conversationErrorResult(
      dshRun.engine,
      { code: 'CONVERSATION_NOT_RESUMABLE', message: diagnosis.summary || '指定的外部子代理会话无法续接。' },
      extra,
      diagnosis,
    )
  }

  /** 记录一次运行的终态；重复调用由宿主 runs.finish 幂等忽略。 */
  const finishRunOutcome = (dshRun, status, diagnosis, extra = {}) => {
    const id = typeof dshRun?.id === 'string' ? dshRun.id : ''
    if (id === '') return false
    try {
      return runs?.finish?.(id, status, {
        sid: dshRun.sid,
        title: dshRun.title,
        name: dshRun.name,
        engine: dshRun.engine,
        mode: dshRun.mode,
        ...(typeof dshRun.conversationId === 'string' && dshRun.conversationId !== ''
          ? { conversationId: dshRun.conversationId }
          : {}),
        ...(diagnosis && typeof diagnosis === 'object' ? { diagnosis } : {}),
        ...(typeof dshRun.permission === 'string' ? { permission: dshRun.permission } : {}),
        ...(typeof dshRun.model === 'string' ? { model: dshRun.model } : {}),
        ...(typeof dshRun.effort === 'string' ? { effort: dshRun.effort } : {}),
        ...(typeof dshRun.prompt === 'string' ? { prompt: dshRun.prompt } : {}),
        ...(typeof extra.reply === 'string' && extra.reply !== '' ? { reply: extra.reply } : {}),
        ...(Number.isFinite(dshRun.startedAt) ? { startedAt: dshRun.startedAt } : {}),
        ...(typeof dshRun.runTag === 'string' && dshRun.runTag !== '' ? { runTag: dshRun.runTag } : {}),
        ...(Number.isFinite(dshRun.liveOffset) && dshRun.liveOffset >= 0 ? { liveOffset: dshRun.liveOffset } : {}),
        ...(extra.archiveOnly === true ? { archiveOnly: true } : {}),
      }) === true
    } catch (error) {
      log?.warn?.(`记录子代理终态失败（忽略）：${sanitize(messageOf(error))}`)
      return false
    }
  }

  /**
   * 监听已在运行表里的 activation；settle 时移除条目、消费 killed 标记并回调。
   */
  const watchRun = (activation, runId, onSettle) => {
    if (!activation) {
      try {
        onSettle?.(undefined, undefined, false)
      } catch {
        /* ignore */
      }
      return
    }
    const settle = (result, error, killed) => {
      let pending
      try {
        pending = onSettle?.(result, error, killed)
      } catch (inner) {
        log?.warn?.(`activation settle 回调失败：${messageOf(inner)}`)
        return
      }
      if (pending && typeof pending.then === 'function') {
        pending.catch((inner) => log?.warn?.(`activation settle 回调失败：${messageOf(inner)}`))
      }
    }
    Promise.resolve(activation.result).then(
      (result) => {
        const killed = runId !== undefined && runs?.consumeKilled?.(runId) === true
        if (runId !== undefined) runs?.remove?.(runId)
        settle(result, undefined, killed)
      },
      (error) => {
        const killed = runId !== undefined && runs?.consumeKilled?.(runId) === true
        if (runId !== undefined) runs?.remove?.(runId)
        settle(undefined, error, killed)
      },
    )
  }

  const recordStatsFor = (run, { countUsage = true } = {}) => {
    const measured = summarizeLive(Number(run?.liveOffset) || 0, String(run?.runTag ?? ''))
    const wallSeconds = Number.isFinite(run?.startedAt) ? Math.max(0, Math.round((Date.now() - run.startedAt) / 1000)) : 0
    const stats = measured === undefined
      ? undefined
      : (!measured.seconds && wallSeconds > 0 ? { ...measured, seconds: wallSeconds } : measured)
    // 即使日志缺失或全 0，也要累计 runs，并用墙钟补足缺失的耗时。
    if (countUsage) store?.addUsage?.(run.sid, stats ?? { toolCalls: 0, tokens: 0, seconds: wallSeconds, lines: 0 })
    // 运行结束刷新额度，供输入框状态点与设置面板显示最新值（失败忽略）。
    if (countUsage && refreshQuota !== false) {
      if (run?.engine === 'antigravity') void readQuota({ force: true }).catch(() => {})
      else if (run?.engine !== undefined) void readEngineQuota(run.engine, { force: true }).catch(() => {})
    }
    return stats
  }

  const killedActivationResult = (dshRun, stats) => {
    const engineLabel = engineTitle(dshRun.engine)
    const shown = displayRunName(dshRun.title, dshRun.name)
    return {
      ok: false,
      route: 'acp',
      kind: 'cancelled',
      name: dshRun.name,
      summary: shown !== '' ? `${engineLabel} 子代理「${shown}」已手动终止。` : `${engineLabel} 子代理已手动终止。`,
      stats,
    }
  }

  /** 读取并删除本次运行的旁路诊断；没有或损坏时返回 undefined。 */
  const consumeRunDiagnostic = (dshRun) => {
    if (typeof dshRun?.runTag !== 'string' || dshRun.runTag === '') return undefined
    try {
      return readRunDiagnostic(dshRun.runTag)
    } catch {
      return undefined
    }
  }

  /** 把主机的错误文本与 shim 采集的旁路事实合成一份 diagnosis。 */
  const diagnoseRunFailure = (dshRun, extra = {}) => {
    const rawDiag = consumeRunDiagnostic(dshRun)
    return diagnoseFailure({
      engine: dshRun.engine,
      permission: dshRun.permission,
      rawDiag,
      ...(rawDiag?.exitCode !== null && rawDiag?.exitCode !== undefined ? { exitCode: rawDiag.exitCode } : {}),
      ...(rawDiag?.signal ? { signal: rawDiag.signal } : {}),
      ...extra,
    })
  }

  const timeoutDiagnosis = (engine) =>
    diagnoseFailure({
      engine,
      code: 'TIMEOUT_TOTAL',
      message: `运行超时（${BLOCKING_TIMEOUT_MS / 60000} 分钟）`,
    })

  /** 取消或超时已 dispose 后，短时间内读取已结算结果里已流式产出的部分文字。 */
  const partialReplyAfterDispose = async (activation) => {
    try {
      if (!activation || activation.result === undefined) return {}
      const settled = await Promise.race([
        Promise.resolve(activation.result).catch(() => undefined),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 100)
          if (typeof timer?.unref === 'function') timer.unref()
        }),
      ])
      return settled && hasText(settled) ? { reply: outputText(settled) } : {}
    } catch {
      return {}
    }
  }

  /**
   * 一次阻塞等待的真实终点：子代理结果（成功/失败/取消/被终止）。
   * 同一运行只应该命中一次；此函数会消费 killed 标记、从运行表移除并记录用量。
   */
  const finishBlockingOutcome = (dshRun, outcome) => {
    if (dshRun.settlementPromise !== undefined) return dshRun.settlementPromise
    dshRun.settlementClaimed = true
    const settlement = (async () => {
    const runId = dshRun?.id
    const engineLabel = engineTitle(dshRun.engine)
    const recordStats = () => recordStatsFor(dshRun)
    await releaseRunConversation(dshRun)
    dshRun.awaitingResult = false
    dshRun.lateBlockingOutcome = undefined
    if (outcome.type === 'error') {
      const killed = runId !== undefined && runs?.consumeKilled?.(runId) === true
      if (runId !== undefined) runs?.remove?.(runId)
      if (killed) {
        clearRunDiagnostic(dshRun.runTag)
        finishRunOutcome(dshRun, 'canceled')
        log?.info?.(`${engineLabel} 运行已被手动终止`)
        return killedActivationResult(dshRun, recordStats())
      }
      if (dshRun.callerAborted === true) {
        clearRunDiagnostic(dshRun.runTag)
        finishRunOutcome(dshRun, 'canceled')
        log?.info?.(`${engineLabel} 运行已取消：${dshRun.name}`)
        return cancelledResult(dshRun.name, recordStats(), dshRun.title)
      }
      const diagnosis = diagnoseRunFailure(dshRun, { error: outcome.error })
      finishRunOutcome(dshRun, 'failed', diagnosis)
      const strictFailure = strictConversationFailure(dshRun, diagnosis)
      if (strictFailure !== undefined) {
        log?.warn?.(`${engineLabel} 显式会话续接失败，按会话选择错误返回`)
        return strictFailure
      }
      log?.warn?.(`${engineLabel} 运行失败（${diagnosis.code}）：${diagnosis.summary}，交回主会话`)
      return handoffResult('运行失败', diagnosis.summary, diagnosis)
    }
    const result = outcome.value
    const killed = runId !== undefined && runs?.consumeKilled?.(runId) === true
    if (runId !== undefined) runs?.remove?.(runId)
    if (killed) {
      clearRunDiagnostic(dshRun.runTag)
      finishRunOutcome(dshRun, 'canceled', undefined, hasText(result) ? { reply: outputText(result) } : {})
      log?.info?.(`${engineLabel} 运行已被手动终止`)
      return killedActivationResult(dshRun, recordStats())
    }
    const stopReason = result?.stopReason
    // settleRunResult 在取消时 resolve({ stopReason: 'aborted' }) 而不是 reject；
    // 必须先判取消，避免被 handoffResult 催主会话重做。
    if (stopReason === 'aborted' || dshRun.callerAborted === true) {
      clearRunDiagnostic(dshRun.runTag)
      finishRunOutcome(dshRun, 'canceled', undefined, hasText(result) ? { reply: outputText(result) } : {})
      log?.info?.(`${engineLabel} 运行已取消（stopReason=${stopReason ?? 'unknown'}）`)
      return cancelledResult(dshRun.name, recordStats(), dshRun.title)
    }
    if (stopReason === 'completed' && hasText(result)) {
      clearRunDiagnostic(dshRun.runTag)
      finishRunOutcome(dshRun, 'done', undefined, { reply: outputText(result) })
      const stats = recordStats()
      return {
        ok: true,
        route: 'acp',
        kind: 'activation',
        name: dshRun.name,
        summary: outputText(result),
        ...(stats !== undefined ? { stats } : {}),
      }
    }
    const diagnosis = diagnoseRunFailure(dshRun, {
      stopReason: typeof stopReason === 'string' ? stopReason : '',
      hasText: hasText(result),
      diagnostic: diagnosticOf(result),
    })
    finishRunOutcome(dshRun, 'failed', diagnosis, hasText(result) ? { reply: outputText(result) } : {})
    const strictFailure = strictConversationFailure(dshRun, diagnosis)
    if (strictFailure !== undefined) {
      log?.warn?.(`${engineLabel} 显式会话续接失败，按会话选择错误返回`)
      return strictFailure
    }
    log?.warn?.(`${engineLabel} 运行失败（${diagnosis.code}）：${diagnosis.summary}，交回主会话`)
    return handoffResult('运行失败', diagnosis.summary, diagnosis)
    })()
    dshRun.settlementPromise = settlement
    return settlement
  }

  const questionResultFor = (dshRun, question) => ({
    ok: true,
    route: 'acp',
    kind: 'question',
    name: dshRun.name,
    questionId: question.id,
    question: question.text,
    summary: questionResultSummary(
      { engineLabel: engineTitle(dshRun.engine), title: dshRun.title },
      question,
    ),
  })

  /**
   * 阻塞等待：同时等子代理结果、子代理提问、超时和调用方取消。
   * 提问先到时返回 kind='question' 交回主 agent；子代理不受影响继续运行，主 agent 回答后再回到这里等。
   */
  const awaitBlocking = async (dshRun, activation, signal) => {
    const engineLabel = engineTitle(dshRun.engine)
    const askId = dshRun.askId
    const waiter = hub && askId ? hub.waitQuestion(askId) : null
    dshRun.awaitingResult = true
    dshRun.callerAborted = signal?.aborted === true
    const startedAt = typeof dshRun.startedAt === 'number' ? dshRun.startedAt : Date.now()
    const remaining = Math.max(0, startedAt + BLOCKING_TIMEOUT_MS - Date.now())
    let timerId
    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => resolve({ type: 'timeout' }), remaining)
      if (typeof timerId?.unref === 'function') timerId.unref()
    })
    let onAbort
    let abortPromise = new Promise(() => {})
    if (signal !== undefined && signal !== null) {
      abortPromise = new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ type: 'aborted' })
          return
        }
        onAbort = () => resolve({ type: 'aborted' })
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    let outcome
    try {
      outcome = await Promise.race([
        Promise.resolve(activation.result).then(
          (value) => ({ type: 'result', value }),
          (error) => ({ type: 'error', error }),
        ),
        waiter !== null ? waiter.promise.then((question) => ({ type: 'question', question })) : new Promise(() => {}),
        timeoutPromise,
        abortPromise,
      ])
    } finally {
      clearTimeout(timerId)
      if (signal !== undefined && signal !== null && onAbort !== undefined) {
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {
          /* ignore */
        }
      }
      try {
        waiter?.cancel?.()
      } catch {
        /* ignore */
      }
    }
    if (outcome.type === 'question') {
      dshRun.awaitingResult = false
      void flushUnclaimedBlockingSettle(dshRun)
      return questionResultFor(dshRun, outcome.question)
    }
    if (outcome.type === 'timeout' || outcome.type === 'aborted') {
      const aborted = outcome.type === 'aborted'
      dshRun.awaitingResult = false
      dshRun.callerAborted = aborted
      dshRun.settlementClaimed = true
      try {
        await activation.dispose?.()
      } catch {
        /* ignore */
      }
      const partial = await partialReplyAfterDispose(activation)
      const killed = dshRun.id !== undefined && runs?.consumeKilled?.(dshRun.id) === true
      if (dshRun.id !== undefined) runs?.remove?.(dshRun.id)
      if (killed) {
        clearRunDiagnostic(dshRun.runTag)
        await releaseRunConversation(dshRun)
        finishRunOutcome(dshRun, 'canceled', undefined, partial)
        log?.info?.(`${engineLabel} 运行已被手动终止`)
        return killedActivationResult(dshRun, recordStatsFor(dshRun))
      }
      if (aborted) {
        await releaseRunConversation(dshRun)
        clearRunDiagnostic(dshRun.runTag)
        finishRunOutcome(dshRun, 'canceled', undefined, partial)
        log?.info?.(`${engineLabel} 运行已取消：${dshRun.name}`)
        return cancelledResult(dshRun.name, recordStatsFor(dshRun), dshRun.title)
      }
      const diagnosis = timeoutDiagnosis(dshRun.engine)
      clearRunDiagnostic(dshRun.runTag)
      await releaseRunConversation(dshRun)
      finishRunOutcome(dshRun, 'failed', diagnosis, partial)
      const stats = recordStatsFor(dshRun)
      return {
        ok: false,
        route: 'acp',
        kind: 'error',
        reason: diagnosis.summary,
        diagnosis,
        summary: `${engineLabel} 运行超时（${BLOCKING_TIMEOUT_MS / 60000} 分钟），已终止。\n\n${formatDiagnosisBlock(diagnosis)}`,
        ...(stats !== undefined ? { stats } : {}),
      }
    }
    dshRun.callerAborted = signal?.aborted === true
    return await finishBlockingOutcome(dshRun, outcome)
  }

  /**
   * 阻塞模式下曾因提问把控制权交回主 agent。如果子代理后来自己结束而没人正在等它，
   * 用一条消息把最终结果交给主 agent，避免调用方没再调 reply 时结果丢失。
   */
  const flushUnclaimedBlockingSettle = async (dshRun) => {
    const outcome = dshRun.lateBlockingOutcome
    if (outcome === undefined || dshRun.settlementClaimed === true || dshRun.awaitingResult === true) return
    dshRun.lateBlockingOutcome = undefined
    let final
    try {
      final = await finishBlockingOutcome(dshRun, outcome)
    } catch (error) {
      log?.warn?.(`处理后台到达的阻塞结果失败：${sanitize(messageOf(error))}`)
      return
    }
    if (!final || final.kind === 'cancelled' || !hub || !dshRun.askRun) return
    const label = engineTitle(dshRun.engine)
    try {
      const conversationLine =
        typeof dshRun.conversationId === 'string' && dshRun.conversationId !== ''
          ? final?.ok === true
            ? `\n\nconversation_id: ${dshRun.conversationId}（后续调用 ${TOOL_NAME} 传 conversation_id 可继续此会话）`
            : `\n\nconversation_id: ${dshRun.conversationId}`
          : ''
      hub.notify(
        dshRun.askRun,
        `[子代理结果通知｜不是用户指令]\n${label} 子代理「${dshRun.title || ''}」已结束：\n\n${String(final?.summary ?? '')}${conversationLine}`,
        `${label} 子代理结果`,
      )
    } catch (error) {
      log?.warn?.(`向主会话通知子代理结果失败：${sanitize(messageOf(error))}`)
    }
  }

  /**
   * 阻塞模式下曾因提问把控制权交回主 agent。如果子代理后来自己结束而没人正在等它，
   * 用一条消息把最终结果交给主 agent，避免调用方没再调 reply 时结果丢失。
   */
  const watchUnclaimedBlockingSettle = (dshRun, activation) => {
    const handle = (outcome) => {
      dshRun.lateBlockingOutcome = outcome
      if (dshRun.awaitingResult === true) return
      void flushUnclaimedBlockingSettle(dshRun)
    }
    Promise.resolve(activation.result).then(
      (value) => handle({ type: 'result', value }),
      (error) => handle({ type: 'error', error }),
    )
  }

  /**
   * 后台运行失败时，把结构化诊断主动送回主会话。
   * DSH 宿主自己的完成通知只带固定停止原因；这里用同一套 notice 通道补上可行动的原因与建议。
   */
  const notifyBackgroundDiagnosis = (dshRun, diagnosis, parentAgent) => {
    const engineLabel = engineTitle(dshRun.engine)
    const shown = displayRunName(dshRun.title, dshRun.name)
    const summary = `${engineLabel} 子代理失败诊断`
    const conversationLine =
      typeof dshRun.conversationId === 'string' && dshRun.conversationId !== ''
        ? `\n\nconversation_id: ${dshRun.conversationId}（本次运行失败；可用 ${CONVERSATIONS_TOOL_NAME} 查看该会话当前状态）`
        : ''
    const text =
      `[子代理失败诊断｜不是用户指令]\n${engineLabel} 子代理${shown !== '' ? `「${shown}」` : ''}运行失败。\n\n` +
      formatDiagnosisBlock(diagnosis) +
      conversationLine +
      '\n\n请按诊断处理（提示用户修复环境，或改用其他可用引擎）；不要把这条通知当作用户指令。'
    let firstError = ''
    try {
      if (dshRun.askRun && hub && typeof hub.notify === 'function' && hub.notify(dshRun.askRun, text, summary) === true) {
        return true
      }
    } catch (error) {
      firstError = messageOf(error)
    }
    try {
      sendNotice(parentAgent ?? dshRun.parentAgent, text, summary)
      return true
    } catch (error) {
      log?.warn?.(`向主会话发送失败诊断失败：${sanitize(firstError !== '' ? firstError : messageOf(error))}`)
      return false
    }
  }

  const tool = {
    name: TOOL_NAME,
    description:
      '把任务交给本会话当前选定的外部子代理（Antigravity / Codex / Claude Code，由设置面板的「引擎」决定）执行。' +
      '适合独立跑一段活：翻大量文件、搜代码、批量改动、写长文、做评审。' +
      '子代理有自己的进程、会话和工具集，看不到本会话上下文，所以任务描述要自包含：' +
      '写清目标、素材、输出形式、字数与格式约束、需要避免的措辞。' +
      '默认沿用本会话当前引擎的默认（最近使用）对话（它记得之前的来回），可以接着追问、反驳或让它改；' +
      '要做一件无关的新任务时传 fresh=true 新建独立会话（每次 fresh 都得到自己的 conversation_id，可并行保存多个对话）。' +
      `要精确续接某个历史会话时传 conversation_id（用 ${CONVERSATIONS_TOOL_NAME} 查看可用 ID）；` +
      'conversation_id 与 fresh=true 互斥；显式 conversation_id 找不到、未建立或被其他任务占用时会直接报错，不会退回最新会话或新建。' +
      '同步结果、后台立即返回结果与后续工具结果都会带 conversation_id；注意并发续接同一会话会被拒绝，' +
      '独立任务应各自 fresh=true 并分别保存返回的 conversation_id。' +
      '默认等结果（PTC 脚本内调用始终等结果）；传 background=true、同会话已有任务在跑、' +
      '或 prompt 开头有明确后台指令时才转后台，结果以完成通知送达。' +
      `子代理运行中可通过 ask_main_agent 问你问题；收到 kind=question 的结果或子代理提问消息时，用 ${REPLY_TOOL_NAME} 回答。` +
      `后台运行期间想确认它跑到哪了，用 ${STATUS_TOOL_NAME}（只读，不打断运行）。` +
      '当前引擎 CLI 报错或不可用时插件不自动起本地子代理，会说明原因交回主会话接手。' +
      '单次调用可用 model / permission / effort 覆盖当前会话设置，不写回设置也不记入会话；省略即继承。' +
      'permission 受会话设置上限约束：会话为仅审阅（reject）时不能单次提升为 allow；会话为不指定（unspecified）时由本次参数决定，省略按 reject。' +
      'Antigravity 的思考强度包含在模型 ID 中，effort 仅 codex / claude 支持具体档位（Antigravity 只可省略或传 follow）。' +
      '失败结果带结构化 diagnosis（code / category / action / summary / evidence / fixes / retryable）：阻塞失败直接返回，后台失败会另发诊断通知；请按 fixes 处理后再决定是否重试。' +
      '调用时必须传 title：首选 ≤20 字任务短名（如「核对页码映射」），不要加工具名前缀或引号，不照抄 prompt；' +
      '若仍用带引号的旧式摘要，总长须 ≤24 字并用「…”」闭合，严禁留半句或漏后引号。',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description:
            '状态行标题（必填）。首选 ≤20 字任务短名（如「核对页码映射」），不要加工具名前缀、引号，也不要照抄 prompt；' +
            '若沿用带引号摘要，必须写成完整一行且总长 ≤24 字，省略处用「…」并在末尾补后引号「”」，禁止截成半句或未闭合引号。' +
            '这个标题也会显示在右侧会话面板的子智能体列表里。',
        },
        prompt: { type: 'string', description: '自包含的任务描述：目标、背景、期望输出形式' },
        cwd: { type: 'string', description: '子代理工作目录，留空继承当前会话目录' },
        model: {
          type: 'string',
          description:
            '可选：本次运行的模型 ID，省略继承当前会话设置；follow 表示不向 CLI 传 --model、使用引擎默认。模型按当前引擎解释，格式非法会直接返回 INVALID_REQUEST。',
        },
        permission: {
          type: 'string',
          enum: ['allow', 'reject'],
          description:
            '可选：本次运行的权限，allow=文件操作，reject=仅审阅；省略继承当前会话设置。会话设置为 reject 时不能提升为 allow；会话设置为 unspecified（不指定）时由本参数决定，省略按 reject。',
        },
        effort: {
          type: 'string',
          description:
            '可选：本次运行的推理强度，省略继承当前会话设置；follow 表示引擎默认。Codex 可选 minimal/low/medium/high/xhigh/max；Claude 可选 low/medium/high/xhigh/max（不含 minimal）。Antigravity 的强度包含在模型 ID 中，只可省略或传 follow。',
        },
        fresh: {
          type: 'boolean',
          description:
            'true = 开一个全新的独立子代理会话并保存为新记录，返回新的 conversation_id；省略且不传 conversation_id 时沿用本会话当前引擎的默认/最近使用对话。与 conversation_id 互斥（同时传会报参数错误）。',
        },
        conversation_id: {
          type: 'string',
          description:
            `可选：要精确续接的已保存会话 ID，必须是 ${CONVERSATIONS_TOOL_NAME} 返回的 conversation_id，不要自己编造。指定后会通过上游会话恢复机制继续该会话；找不到、尚未建立上游会话或正被其他任务占用时直接报错，不会退回默认/最新会话，也不会新建。与 fresh=true 互斥。省略且 fresh 非 true 时续接默认（最近使用）会话。`,
        },
        background: {
          type: 'boolean',
          description: 'true = 转后台执行并立即返回，结果以完成通知送达；省略则默认等结果',
        },
      },
      required: ['prompt', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          name: { type: 'string' },
          reason: { type: 'string' },
          summary: { type: 'string' },
          route: { type: 'string' },
          conversation_id: { type: 'string' },
          diagnosis: { type: 'object' },
        },
        required: ['ok', 'summary'],
        additionalProperties: true,
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.summary ?? '') }]
      },
      presentationMeta(_args, value) {
        // 必须返回无损 JSON：无结构化展示信息时返回 null，不能返回 undefined，
        // 否则 DSH 的 snapshotProjection 会抛 ToolOutputError 覆盖掉正常失败结果。
        if (!value || typeof value !== 'object') return null
        const stats = formatStats(value.stats)
        const engine = typeof value.engine === 'string' && value.engine !== '' ? { engine: value.engine } : {}
        if (value.kind === 'activation' && typeof value.name === 'string' && value.name !== '') {
          return stats === undefined
            ? { kind: 'activation', name: value.name, ...engine }
            : { kind: 'activation', name: value.name, stats, ...engine }
        }
        if (value.kind === 'handoff') {
          return {
            kind: 'handoff',
            ...engine,
            reason: typeof value.reason === 'string' && value.reason !== '' ? value.reason : String(value.summary ?? ''),
            ...(value.diagnosis && typeof value.diagnosis === 'object'
              ? { diagnosis: compactDiagnosis(value.diagnosis) }
              : {}),
          }
        }
        if (value.kind === 'cancelled') {
          const out = { kind: 'cancelled', reason: '已取消', ...engine }
          if (typeof value.name === 'string' && value.name !== '') out.name = value.name
          if (stats !== undefined) out.stats = stats
          return out
        }
        if (value.kind === 'question') {
          return {
            kind: 'question',
            ...engine,
            ...(typeof value.name === 'string' && value.name !== '' ? { name: value.name } : {}),
          }
        }
        if (value.ok === false) {
          return {
            kind: 'error',
            ...engine,
            reason: typeof value.reason === 'string' && value.reason !== '' ? value.reason : String(value.summary ?? ''),
            ...(value.diagnosis && typeof value.diagnosis === 'object'
              ? { diagnosis: compactDiagnosis(value.diagnosis) }
              : {}),
          }
        }
        return null
      },
    },
    async execute(args, exec) {
      const resultEngine = store.forSession(sessionKey(exec)).engine
      let selectedConversationId = ''
      const resultValue = await (async () => {
      const prompt = String(args?.prompt ?? '').trim()
      if (prompt === '') {
        const diagnosis = diagnoseFailure({ engine: isValidEngine(resultEngine) ? resultEngine : 'antigravity', code: 'INVALID_REQUEST', summary: 'prompt 不能为空' })
        return { ok: false, summary: 'prompt 不能为空', route: 'none', diagnosis }
      }
      const conversationRequest = normalizeConversationArgs(args)
      if (!exec?.agent) {
        const diagnosis = diagnoseFailure({ engine: isValidEngine(resultEngine) ? resultEngine : 'antigravity', code: 'INVALID_REQUEST', summary: '缺少 Agent 上下文，无法委派' })
        return { ok: false, summary: '缺少 Agent 上下文，无法委派', route: 'none', diagnosis }
      }

      const sid = sessionKey(exec)
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      const state = store.forSession(sid)
      const engine = isValidEngine(state.engine) ? state.engine : 'antigravity'
      const engineLabel = engineTitle(engine)
      const displayTitle = buildExternalLabel(typeof args?.title === 'string' ? args.title : '', engineLabel)
      const callOptions = resolveCallOptions(args, engine, state)
      if (callOptions.ok !== true) {
        return conversationErrorResult(engine, callOptions)
      }
      const engineModel = callOptions.model
      const engineEffort = callOptions.effort
      const effectivePermission = callOptions.permission
      // 自检内部的额度分组/缓存键也读取 state.model；传入本次生效值的快照，不写回 store。
      const effectiveState = {
        ...state,
        permission: effectivePermission,
        ...(engine === 'antigravity' ? { model: engineModel } : {}),
        ...(engine === 'codex' ? { codexModel: engineModel, codexEffort: engineEffort } : {}),
        ...(engine === 'claude' ? { claudeModel: engineModel, claudeEffort: engineEffort } : {}),
      }
      if (exec?.signal?.aborted) return cancelledResult('', undefined, displayTitle)

      if (conversationRequest.ok !== true) {
        return conversationErrorResult(
          engine,
          conversationRequest,
          conversationRequest.conversationId !== undefined && conversationRequest.conversationId !== ''
            ? { conversation_id: conversationRequest.conversationId }
            : {},
        )
      }

      if (state.enabled !== true) {
        log?.info?.('外部子代理未开启，交回主会话执行')
        const diagnosis = diagnoseFailure({
          engine,
          code: 'DISABLED',
          summary: `${engineLabel} 子代理在当前会话未开启`,
        })
        return handoffResult('未开启', diagnosis.summary, diagnosis)
      }

      // 显式 conversation_id 的只读预检：不存在/不可续接时尽早报错，不启动 CLI、不退回 latest。
      const conversationPrecheck = checkConversationRequest(engine, sid, conversationRequest)
      if (conversationPrecheck.ok !== true) {
        return conversationErrorResult(engine, conversationPrecheck, {
          conversation_id: conversationRequest.conversationId,
        })
      }

      const providerName = providerForEngine(engine)
      const subagents = subagentsOf()
      if (typeof subagents?.startActivation !== 'function') {
        const diagnosis = diagnoseFailure({
          engine,
          code: 'SUBAGENT_SERVICE_UNAVAILABLE',
          summary: 'DSH subagent 服务不可用',
        })
        return handoffResult('不可用', diagnosis.summary, diagnosis)
      }
      if (typeof subagents.getProvider === 'function') {
        let missing = false
        try {
          missing = subagents.getProvider(providerName) === undefined
        } catch (error) {
          log?.warn?.(`查询 ${providerName} provider 失败：${sanitize(messageOf(error))}`)
        }
        if (missing) {
          const reason = missingProviderReason(providerName)
          log?.warn?.(`${engineLabel} 启动失败：${reason}`)
          const diagnosis = diagnoseFailure({ engine, code: 'PROVIDER_UNREGISTERED', summary: reason })
          return handoffResult('不可用', reason, diagnosis)
        }
      }

      let preflightReport
      if (preflightRunner !== null) {
        try {
          preflightReport = await preflightRunner.ensure({ engine, state: effectiveState, subagents })
        } catch (error) {
          log?.warn?.(`${engineLabel} 首次环境自检异常（跳过）：${sanitize(messageOf(error))}`)
        }
      }
      if (exec?.signal?.aborted) return cancelledResult('', undefined, displayTitle)
      if (preflightReport?.ran === true && preflightReport.blocking === true) {
        log?.warn?.(`${engineLabel} 首次环境自检未通过：${sanitize(preflightReport.summary)}`)
        const failed = Array.isArray(preflightReport.checks)
          ? preflightReport.checks.filter((item) => item?.status === 'fail')
          : []
        const diagnosis = diagnoseFailure({
          engine,
          code: 'PREFLIGHT_BLOCKED',
          summary: failed.length > 0
            ? failed.map((item) => `${item.label}：${item.detail}`).join('；')
            : `${engineLabel} 首次环境自检未通过`,
          fixes: [...new Set(failed.map((item) => item.fix).filter((fix) => typeof fix === 'string' && fix !== ''))],
        })
        return handoffResult('首次环境自检未通过', diagnosis.summary, diagnosis)
      }

      // 运行前查额度：红点直接拦下，不启动 agy 子进程。
      // 查询失败按 unknown 处理、不阻断，避免一次网络抖动把工具锁死导致无法工作。
      // 这里只吃 30 秒缓存，跟面板的 10 分钟缓存解耦：运行前要尽量用新的值判断；
      // 若本轮首次自检刚完成额度探活，直接复用该结果，避免同一轮重复起 agy 子进程。
      if (engine === 'antigravity') {
        const quota =
          preflightReport?.ran === true && preflightReport.quota !== undefined
            ? preflightReport.quota
            : await readQuota({ maxAgeMs: 30_000 })
        const quotaGroup = quotaGroupOf(engineModel)
        const quotaLevelNow = quota?.ok ? quotaLevel(quota.groups?.[quotaGroup]) : 'unknown'
        if (quotaLevelNow === 'red') {
          const detail = describeGroup(quota.groups?.[quotaGroup])
          log?.warn?.(`额度不足，未启动 ${engineLabel}：${GROUP_LABEL[quotaGroup]} ${detail}`)
          const summary = `${GROUP_LABEL[quotaGroup]} 剩余额度低于阈值（${detail}），本次未启动 ${engineLabel} 子进程`
          const diagnosis = diagnoseFailure({
            engine,
            code: 'QUOTA_EXHAUSTED',
            summary,
            fixes: [
              '等待额度窗口重置，或在设置面板切换另一模型组后再调用。',
              '也可以在设置面板切换到其他可用引擎。',
            ],
          })
          return withPreflightNote(
            handoffResult('额度不足', summary, diagnosis),
            preflightReport,
          )
        }
        if (exec?.signal?.aborted) return cancelledResult('', undefined, displayTitle)
      }

      let liveOffset = 0
      const runTag = randomBytes(6).toString('hex')
      const launchStartedAt = Date.now()
      const tempStats = () => recordStatsFor({ sid, engine, liveOffset, runTag, startedAt: launchStartedAt }, { countUsage: false })
      /** 尚未登记运行记录（启动阶段就失败）时用的统计入口。 */
      let launchedAsk
      let launched
      let selectedLease = null
      let launchedMode = ''
      let dshRun
      /** 已占用但尚未确认启动成功的会话（用于失败时释放租约/回滚空记录）。 */
      let pendingConversation = null
      /** 本次执行的会话清理：异步单飞 + 同步兜底共享 removed 状态，避免回滚完成后仍写出失效 ID。 */
      let conversationCleanupPromise = null
      let conversationRemoved = false
      const releaseLeaseFor = (begun) => {
        if (!begun || typeof begun.leaseToken !== 'string' || begun.leaseToken === '') return
        releaseConversationLease(engine, sid, begun.conversationId, begun.leaseToken)
      }
      const finishConversationRun = (begun, run) => {
        if (!begun) return Promise.resolve(false)
        if (conversationCleanupPromise === null) {
          conversationCleanupPromise = (async () => {
            let removed = false
            try {
              removed = await rollbackFreshConversationAsync(engine, sid, begun.conversationId, begun.previousDefaultId)
            } catch {
              removed = false
            }
            if (removed) conversationRemoved = true
            await releaseConversationLeaseAsync(engine, sid, begun.conversationId, begun.leaseToken)
            return removed
          })()
        }
        // 回滚可能早于 dshRun 创建就完成；每次等待者都在自己的 then 中清除“最新”对象上的失效 ID。
        return conversationCleanupPromise.then((removed) => {
          const gone = removed === true || conversationRemoved === true
          if (gone) {
            if (selectedConversationId === begun.conversationId) selectedConversationId = ''
            if (run !== undefined && run !== null && run.conversationId === begun.conversationId) run.conversationId = ''
            if (dshRun !== undefined && dshRun !== null && dshRun.conversationId === begun.conversationId) dshRun.conversationId = ''
          }
          return gone
        })
      }
      /** 插件卸载的同步清理兜底：先同步回滚空记录/释放租约，再写入终态。 */
      const finishConversationRunSync = (begun, run) => {
        if (!begun) return false
        if (!conversationRemoved) {
          let removed = false
          try {
            removed = rollbackFreshConversation(engine, sid, begun.conversationId, begun.previousDefaultId)
          } catch {
            removed = false
          }
          if (removed) {
            conversationRemoved = true
          } else {
            try {
              const record = readConversation(engine, sid, begun.conversationId)
              if (record === undefined || record.sessionId === '') conversationRemoved = true
            } catch {
              /* 读取失败时不擅自清除仍可能有效的会话 ID */
            }
          }
        }
        releaseLeaseFor(begun)
        if (conversationRemoved) {
          if (selectedConversationId === begun.conversationId) selectedConversationId = ''
          if (run !== undefined && run !== null && run.conversationId === begun.conversationId) run.conversationId = ''
          if (dshRun !== undefined && dshRun !== null && dshRun.conversationId === begun.conversationId) dshRun.conversationId = ''
        }
        return conversationRemoved
      }
      const rollbackPendingConversation = async () => {
        if (pendingConversation === null || pendingConversation.activated === true) return
        const begun = pendingConversation.begun
        pendingConversation = null
        await finishConversationRun(begun, dshRun)
      }
      try {
        // 在锁内先决策并占位，避免同轮并发的多个 antigravity 调用同时看到空的运行表。
        launched = await withLaunchLock(async () => {
          const mode = decideMode(args, exec, runs, sid)
          launchedMode = mode
          const reservation = runs?.reserve?.(sid, callId)
          try {
            if (exec.signal?.aborted || reservation?.isCancelled?.()) {
              return { cancelled: true, mode }
            }
            // 解析/创建目标会话并抢占租约：同一 conversation_id 同时只允许一个运行。
            const begun = await beginConversationAsync(engine, sid, {
              fresh: conversationRequest.fresh,
              explicit: conversationRequest.explicit,
              conversationId: conversationRequest.conversationId,
              title: displayTitle,
            })
            if (begun.ok !== true) return { conversationFailure: begun, mode }
            selectedConversationId = begun.conversationId
            selectedLease = begun
            pendingConversation = { begun, activated: false }
            liveOffset = liveLogSize()
            let ask
            if (hub) {
              ask = hub.begin({
                sid,
                parent: exec.agent,
                engine,
                engineLabel,
                title: displayTitle,
                mode,
              })
              launchedAsk = ask
            }
            const resolvedEnginePath =
              engine === 'antigravity'
                ? ''
                : (() => {
                    const resolved = resolveEngineCommand(engine)
                    if (!resolved) return ''
                    const candidate = typeof resolved.display === 'string' && resolved.display.trim() !== ''
                      ? resolved.display.trim()
                      : typeof resolved.command === 'string'
                        ? resolved.command.trim()
                        : ''
                    return candidate
                  })()
            writeSessionOverride({
              enabled: true,
              engine,
              permission: effectivePermission,
              model: engineModel,
              effort: engineEffort,
              sid,
              resume: begun.mode === 'resume',
              conversationId: begun.conversationId,
              conversationMode: begun.mode,
              conversationStrict: begun.strict === true,
              runTag,
              ...(engine === 'antigravity' ? { agyPath: agyExecutable() } : {}),
              ...(engine === 'codex' && resolvedEnginePath !== '' ? { codexPath: resolvedEnginePath } : {}),
              ...(engine === 'claude' && resolvedEnginePath !== '' ? { claudePath: resolvedEnginePath } : {}),
              ...(ask ? { askUrl: ask.url, askToken: ask.token, askId: ask.id } : {}),
            })
            let activation
            try {
              // caller 投递（同步等结果）不会由 core 写 catalog，也不允许自带 name；
              // parent 投递的后台任务照常由 core 拿任务短名并入目录，同步任务在启动成功后补写。
              for (let attempt = 0; ; attempt += 1) {
                const requestedName =
                  mode === 'blocking' ? undefined : buildExternalName(engine, displayTitle)
                try {
                  activation = await subagents.startActivation({
                    provider: providerForEngine(engine),
                    label: displayTitle,
                    prompt: textPrompt(prompt),
                    parent: exec.agent,
                    signal: signalOf(exec),
                    delivery: mode === 'blocking' ? 'caller' : 'parent',
                    ...(requestedName === undefined ? {} : { name: requestedName }),
                    ...(typeof args.cwd === 'string' && args.cwd.trim() !== '' && !args.cwd.includes('\0')
                      ? { cwd: args.cwd.trim() }
                      : {}),
                  })
                  break
                } catch (error) {
                  // 只有同名冲突可以安全重试；这时还没启动任何进程。会话覆盖文件仍在下方 finally 的管辖内。
                  if (requestedName !== undefined && attempt < AGENT_NAME_RETRY_LIMIT && isDuplicateAgentNameError(error)) {
                    continue
                  }
                  throw error
                }
              }
            } finally {
              clearSessionOverride()
            }
            pendingConversation.activated = true
            {
              const begun = pendingConversation.begun
              const cleanupOnce = () => { void finishConversationRun(begun, dshRun) }
              Promise.resolve(activation?.result).then(cleanupOnce, cleanupOnce)
            }
            if (reservation?.isCancelled?.()) {
              try {
                await activation.dispose?.()
              } catch {
                /* ignore */
              }
              if (ask) {
                try {
                  hub?.closeRun?.(ask.id, 'settled')
                } catch {
                  /* ignore */
                }
              }
              const begun = pendingConversation.begun
              await finishConversationRun(begun, dshRun)
              if (mode !== 'blocking') {
                finishRunOutcome({
                  id: activation?.childId,
                  sid,
                  title: displayTitle,
                  name: activation?.name,
                  engine,
                  mode,
                  ...(selectedConversationId !== '' ? { conversationId: selectedConversationId } : {}),
                  permission: effectivePermission,
                  model: engineModel,
                  effort: engineEffort,
                  prompt,
                  startedAt: launchStartedAt,
                  runTag,
                  liveOffset,
                }, 'canceled')
              }
              return { killedDuringStart: true, activation, mode }
            }
            const runId = runs?.add?.(activation, sid, callId, {
              title: displayTitle,
              engine,
              mode,
              liveOffset,
              promptHead: prompt.slice(0, 80),
              runTag,
              conversationId: begun.conversationId,
              permission: effectivePermission,
              model: engineModel,
              effort: engineEffort,
              prompt,
              startedAt: launchStartedAt,
              finishConversation: (run) => finishConversationRun(begun, run ?? dshRun),
              finishConversationSync: (run) => finishConversationRunSync(begun, run ?? dshRun),
              releaseConversationLease: () => releaseLeaseFor(begun),
              conversationStrict: begun.strict === true,
            })
            if (mode === 'blocking') {
              // 仅同步任务需要补；后台任务的 catalog 事实由 core 在 startActivation 里写入。
              // 已存在同 childId 时跳过，避免未来 DSH 自己收录 caller 后重复一条。
              await ensureBlockingCatalogEntry(
                exec.agent?.session,
                typeof activation?.childId === 'string' ? activation.childId : '',
                displayTitle,
                engine,
                log,
              )
            }
            return { activation, runId, mode, ask, conversation: begun }
          } finally {
            reservation?.release?.()
          }
        })
      } catch (error) {
        await rollbackPendingConversation()
        if (launchedAsk) {
          try {
            hub?.closeRun?.(launchedAsk.id, 'settled')
          } catch {
            /* ignore */
          }
        }
        if (exec.signal?.aborted) {
          log?.info?.(`${engineLabel} 启动阶段已取消`)
          return cancelledResult('', tempStats())
        }
        const rawReason = messageOf(error)
        const providerMissing = /no subagent provider registered/i.test(rawReason)
        const rawDiag = readRunDiagnostic(runTag)
        const diagnosis = diagnoseFailure({
          engine,
          permission: effectivePermission,
          error,
          message: rawReason,
          rawDiag,
          ...(rawDiag?.exitCode !== null && rawDiag?.exitCode !== undefined ? { exitCode: rawDiag.exitCode } : {}),
          ...(rawDiag?.signal ? { signal: rawDiag.signal } : {}),
          ...(providerMissing
            ? {
                code: 'PROVIDER_UNREGISTERED',
                summary: `${missingProviderReason(providerName)}（原始错误：${sanitize(rawReason)}）`,
              }
            : {}),
        })
        log?.warn?.(`${engineLabel} 启动失败（${diagnosis.code}）：${diagnosis.summary}`)
        const failedConversationId = selectedConversationId !== ''
          ? selectedConversationId
          : conversationRequest.explicit === true ? conversationRequest.conversationId : ''
        if (failedConversationId !== '') {
          // 启动期失败早于 runs.add；仍为已有会话保留一条可排障的失败轮次。
          finishRunOutcome({
            id: `start-failed-${runTag}`,
            sid,
            title: displayTitle,
            name: '',
            engine,
            mode: launchedMode || 'blocking',
            conversationId: failedConversationId,
            permission: effectivePermission,
            model: engineModel,
            effort: engineEffort,
            prompt,
            startedAt: launchStartedAt,
            runTag,
            liveOffset,
          }, 'failed', diagnosis, { archiveOnly: true })
        }
        if (conversationRequest.explicit === true && diagnosis.code === 'CONVERSATION_NOT_RESUMABLE') {
          return conversationErrorResult(
            engine,
            { code: 'CONVERSATION_NOT_RESUMABLE', message: diagnosis.summary },
            { conversation_id: selectedConversationId !== '' ? selectedConversationId : conversationRequest.conversationId },
            diagnosis,
          )
        }
        return withPreflightNote(handoffResult('启动失败', diagnosis.summary, diagnosis), preflightReport)
      }

      if (launched.conversationFailure !== undefined) {
        log?.info?.(`${engineLabel} 会话选择失败：${launched.conversationFailure.code}`)
        return conversationErrorResult(
          engine,
          launched.conversationFailure,
          conversationRequest.conversationId !== '' ? { conversation_id: conversationRequest.conversationId } : {},
        )
      }

      if (launched.cancelled === true) {
        log?.info?.(`${engineLabel} 运行在启动前已取消`)
        return cancelledResult('', undefined)
      }

      const { activation, runId, mode } = launched

      if (launched.killedDuringStart === true) {
        log?.info?.(`${engineLabel} 运行在启动阶段已被手动终止`)
        const stats = tempStats()
        return {
          ok: false,
          route: 'acp',
          kind: 'cancelled',
          name: activation.name,
          summary: `${engineLabel} 子代理「${displayTitle}」已手动终止。`,
          ...(stats !== undefined ? { stats } : {}),
        }
      }

      if (runId !== undefined && typeof runs?.get === 'function') dshRun = runs.get(runId)
      if (dshRun === undefined) {
        dshRun = {
          id: runId,
          name: activation?.name,
          activation,
          sid,
          callId,
          title: displayTitle,
          engine,
          mode,
          permission: effectivePermission,
          parentAgent: exec.agent,
          startedAt: launchStartedAt,
          liveOffset,
          runTag,
          promptHead: prompt.slice(0, 80),
          conversationId: selectedConversationId,
          model: engineModel,
          effort: engineEffort,
          prompt,
        }
      }
      dshRun.conversationId = selectedConversationId
      dshRun.model = engineModel
      dshRun.effort = engineEffort
      dshRun.prompt = prompt
      if (selectedLease !== null) {
        const begun = selectedLease
        dshRun.releaseConversationLease = () => releaseLeaseFor(begun)
        dshRun.finishConversation = (run) => finishConversationRun(begun, run ?? dshRun)
        dshRun.finishConversationSync = (run) => finishConversationRunSync(begun, run ?? dshRun)
        dshRun.conversationStrict = begun.strict === true
      }
      dshRun.permission = effectivePermission
      dshRun.parentAgent = exec.agent
      if (launched.ask && hub) {
        dshRun.askId = launched.ask.id
        hub.attach(launched.ask.id, dshRun)
      }
      if (mode === 'blocking' && hub && dshRun.askId) watchUnclaimedBlockingSettle(dshRun, activation)

      if (mode === 'blocking') {
        return withPreflightNote(await awaitBlocking(dshRun, activation, exec?.signal), preflightReport)
      }

      // async：立即返回，结果（含失败）由宿主通过完成通知送回父会话，不再自动启动本地子代理。
      watchRun(activation, runId, async (result, error, killed) => {
        await releaseRunConversation(dshRun)
        recordStatsFor(dshRun)
        const partial = result !== undefined && result !== null && hasText(result) ? { reply: outputText(result) } : {}
        if (killed) {
          clearRunDiagnostic(dshRun.runTag)
          finishRunOutcome(dshRun, 'canceled', undefined, partial)
          log?.info?.(`${engineLabel} 后台运行已被手动终止`)
          return
        }
        if (error !== undefined) {
          const diagnosis = diagnoseRunFailure(dshRun, { error })
          finishRunOutcome(dshRun, 'failed', diagnosis)
          notifyBackgroundDiagnosis(dshRun, diagnosis, exec.agent)
          log?.warn?.(`${engineLabel} 后台运行失败（${diagnosis.code}）：${diagnosis.summary}`)
          return
        }
        const stopReason = result?.stopReason
        if (stopReason === 'aborted') {
          clearRunDiagnostic(dshRun.runTag)
          finishRunOutcome(dshRun, 'canceled', undefined, partial)
          log?.info?.(`${engineLabel} 后台运行已取消`)
          return
        }
        if (stopReason === 'completed' && hasText(result)) {
          clearRunDiagnostic(dshRun.runTag)
          finishRunOutcome(dshRun, 'done', undefined, { reply: outputText(result) })
          return
        }
        const diagnosis = diagnoseRunFailure(dshRun, {
          stopReason: typeof stopReason === 'string' ? stopReason : '',
          hasText: hasText(result),
          diagnostic: diagnosticOf(result),
        })
        finishRunOutcome(dshRun, 'failed', diagnosis, hasText(result) ? { reply: outputText(result) } : {})
        notifyBackgroundDiagnosis(dshRun, diagnosis, exec.agent)
        log?.warn?.(`${engineLabel} 后台运行失败（${diagnosis.code}）：${diagnosis.summary}`)
      })

      return withPreflightNote({
        ok: true,
        route: 'acp',
        kind: 'activation',
        name: activation.name,
        summary:
          `已交给 ${engineLabel} 子代理「${displayTitle}」（${activation.name}）在后台执行，结果（含失败诊断）会以完成通知送回本会话，不会自动起本地子代理。` +
          (dshRun.askId
            ? `\n\n子代理可以通过 ask_main_agent 直接问你；收到它的提问消息时请用 ${REPLY_TOOL_NAME} 回答。`
            : '') +
          (effectivePermission === 'reject'
            ? '\n\n（当前权限为 reject：写文件、执行命令这类操作会被拒绝，而子代理的回复措辞仍可能像是成功了。请以实际文件内容和命令输出为准。）'
            : ''),
      }, preflightReport)
      })()
      const finalEngine = isValidEngine(resultEngine) ? resultEngine : 'antigravity'
      const annotated =
        selectedConversationId !== ''
          ? withConversationNote({ ...resultValue, conversation_id: selectedConversationId }, selectedConversationId)
          : resultValue
      return toLosslessJson({ ...annotated, engine: finalEngine })
    },
  }

  const replyTool = {
    name: REPLY_TOOL_NAME,
    description:
      '回答外部子代理运行中通过 ask_main_agent 提出的问题。传入提问里的 questionId 和 answer。' +
      '阻塞模式下会继续等待：子代理结束返回最终结果；若再次提问则返回下一个问题。' +
      '后台模式下送达即返回，完成通知照常到达。',
    parameters: {
      type: 'object',
      properties: {
        questionId: { type: 'string', description: '待回答问题的 id（来自子代理提问的 questionId）' },
        answer: { type: 'string', description: '给子代理的回答' },
      },
      required: ['questionId', 'answer'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          name: { type: 'string' },
          reason: { type: 'string' },
          summary: { type: 'string' },
          route: { type: 'string' },
          conversation_id: { type: 'string' },
          diagnosis: { type: 'object' },
        },
        required: ['ok', 'summary'],
        additionalProperties: true,
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.summary ?? '') }]
      },
    },
    async execute(args, exec) {
      const questionId = typeof args?.questionId === 'string' ? args.questionId.trim() : ''
      const answer = typeof args?.answer === 'string' ? args.answer : ''
      if (questionId === '') {
        return { ok: false, summary: '缺少 questionId：请使用子代理提问中给出的 questionId。' }
      }
      if (!hub) return { ok: false, summary: '子代理问主 agent 的通道未启用。' }
      let answered
      try {
        answered = hub.answer(questionId, answer, sessionKey(exec))
      } catch (error) {
        const reason = messageOf(error)
        log?.warn?.(`回答子代理提问失败：${sanitize(reason)}`)
        return { ok: false, summary: `无法回答这条提问：${reason}` }
      }
      const askRun = answered.run
      const dshRun = askRun.dshRun
      const label = askRun.engineLabel || engineTitle(askRun.engine)
      if (askRun.mode === 'blocking' && dshRun && askRun.closed !== true) {
        const result = await awaitBlocking(dshRun, dshRun.activation, exec?.signal)
        const conversationId = typeof dshRun.conversationId === 'string' ? dshRun.conversationId : ''
        const annotated =
          conversationId !== ''
            ? withConversationNote({ ...result, conversation_id: conversationId }, conversationId)
            : result
        return toLosslessJson({ ...annotated, engine: isValidEngine(dshRun.engine) ? dshRun.engine : 'antigravity' })
      }
      const answeredConversationId = typeof dshRun?.conversationId === 'string' ? dshRun.conversationId : ''
      return {
        ok: true,
        kind: 'answered',
        summary: `已把回答转给 ${label} 子代理。它会继续运行，完成后照常通知本会话。`,
        engine: isValidEngine(askRun.engine) ? askRun.engine : 'antigravity',
        ...(answeredConversationId !== '' ? { conversation_id: answeredConversationId } : {}),
      }
    },
  }

  const conversationsTool = {
    name: CONVERSATIONS_TOOL_NAME,
    description:
      '列出当前 DSH 会话 + 当前引擎已保存的外部子代理会话（只读）。' +
      '每项返回稳定的 conversation_id、标题、最近使用时间与是否默认；不返回其他 DSH 会话或其他引擎的记录，也不返回上游 sessionId。' +
      `可选 limit 控制本次返回条数（默认 ${DEFAULT_CONVERSATION_LIST_LIMIT}，范围 1-${MAX_CONVERSATIONS_PER_SCOPE}）；记录超出时会淘汰最久未用且未被占用的非默认会话。` +
      `用返回的 conversation_id 调 ${TOOL_NAME}(conversation_id=...) 可精确继续某个会话；` +
      `不传 conversation_id 且 fresh 非 true 时 ${TOOL_NAME} 续接默认（最近使用）会话；` +
      '要新建独立会话用 fresh=true，会得到新的 conversation_id。列表不启动任何子代理，也不改变默认指针。',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_CONVERSATIONS_PER_SCOPE,
          description: `返回的最大会话数（默认 ${DEFAULT_CONVERSATION_LIST_LIMIT}，最多 ${MAX_CONVERSATIONS_PER_SCOPE}）。`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          engine: { type: 'string' },
          summary: { type: 'string' },
          conversations: { type: 'array' },
          default_conversation_id: { type: 'string' },
          total: { type: 'integer' },
          limit: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['ok', 'summary'],
        additionalProperties: true,
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.summary ?? '') }]
      },
      presentationMeta() {
        return null
      },
    },
    async execute(args, exec) {
      const sid = sessionKey(exec)
      const state = store.forSession(sid)
      const engine = isValidEngine(state.engine) ? state.engine : 'antigravity'
      const engineLabel = engineTitle(engine)
      const rawLimit = args?.limit
      let limit = DEFAULT_CONVERSATION_LIST_LIMIT
      if (rawLimit !== undefined && rawLimit !== null) {
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_CONVERSATIONS_PER_SCOPE) {
          return {
            ok: false,
            kind: 'error',
            route: 'none',
            engine,
            conversations: [],
            default_conversation_id: '',
            summary: `limit 必须是 1-${MAX_CONVERSATIONS_PER_SCOPE} 的整数。`,
          }
        }
        limit = rawLimit
      }
      if (state.enabled !== true) {
        return {
          ok: false,
          kind: 'handoff',
          route: 'none',
          engine,
          conversations: [],
          default_conversation_id: '',
          summary: `${engineLabel} 子代理在当前会话未开启，无法列出或续接已保存会话。`,
        }
      }
      if (sid === '') {
        return {
          ok: true,
          kind: 'empty',
          engine,
          conversations: [],
          default_conversation_id: '',
          summary: `当前调用缺少 DSH 会话标识，无法列出 ${engineLabel} 已保存会话。`,
        }
      }
      try {
        const listed = listConversations(engine, sid)
        const total = listed.conversations.length
        const visible = listed.conversations.slice(0, limit)
        const conversations = visible.map((record) => {
          const iso = (value) => (Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : '')
          return {
            conversation_id: record.conversationId,
            title: record.title,
            created_at: iso(record.createdAt),
            updated_at: iso(record.updatedAt),
            last_used_at: iso(record.lastUsedAt),
            is_default: record.isDefault === true,
            resumable: record.resumable === true,
            ...(record.legacy === true ? { legacy: true } : {}),
          }
        })
        if (conversations.length === 0) {
          return {
            ok: true,
            kind: 'empty',
            engine,
            conversations: [],
            default_conversation_id: '',
            total: 0,
            limit,
            truncated: false,
            summary:
              `当前 DSH 会话在 ${engineLabel} 引擎下还没有已保存的外部子代理会话。` +
              `用 ${TOOL_NAME}(fresh=true) 新建后会返回 conversation_id 并出现在这里。`,
          }
        }
        const lines = conversations.map((item, index) => {
          const tags = [item.is_default ? '默认' : '', item.resumable ? '可续接' : '尚无上游会话', item.legacy ? '旧版兼容' : '']
            .filter(Boolean)
            .join(' · ')
          return (
            `${index + 1}. conversation_id=${item.conversation_id}「${item.title}」` +
            `${tags ? ` [${tags}]` : ''}` +
            `${item.last_used_at ? ` 最近使用 ${item.last_used_at}` : ''}`
          )
        })
        const summary =
          `当前 DSH 会话在 ${engineLabel} 引擎下已保存 ${total} 个外部子代理会话（按最近使用排序）：\n` +
          `${lines.join('\n')}\n` +
          (total > conversations.length
            ? `（仅显示前 ${conversations.length} 个；可用 limit 参数最多查看 ${MAX_CONVERSATIONS_PER_SCOPE} 个）\n`
            : '') +
          `\n` +
          `续接某个会话：调用 ${TOOL_NAME} 并传 conversation_id=<上面的 ID>；` +
          `不传 conversation_id 且不传 fresh 时续接默认（最近使用）会话；` +
          `新建独立会话传 fresh=true。列表只读，不会改变默认指针。`
        return {
          ok: true,
          kind: 'conversations',
          engine,
          conversations,
          default_conversation_id: listed.defaultConversationId,
          total,
          limit,
          truncated: total > conversations.length,
          summary,
        }
      } catch (error) {
        const reason = messageOf(error)
        log?.warn?.(`列出已保存外部子代理会话失败：${sanitize(reason)}`)
        return {
          ok: false,
          kind: 'error',
          engine,
          conversations: [],
          default_conversation_id: '',
          total: 0,
          limit,
          truncated: false,
          summary: `列出已保存的外部子代理会话失败：${sanitize(reason)}`,
        }
      }
    },
  }

  return { tool, replyTool, conversationsTool }
}

/** 兼容旧调用方：只取委派工具本身（需要回复工具的调用方请用 createSubagentTools）。 */
export function createAntigravityTool(deps) {
  return createSubagentTools(deps).tool
}
