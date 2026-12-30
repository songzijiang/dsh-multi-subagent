/**
 * 设置读写 —— 宿主半边、shim 共用同一份实现，保证两边解析出同一个文件。
 *
 * 文件：$DSH_HOME/multi-subagent.json（DSH_HOME 未设置时取 ~/.dsh）。
 * 旧版文件 $DSH_HOME/antigravity-subagent.json 只在读取时作为兼容回退；首次写入后以新文件为准。
 *
 * 字段：
 *   enabled    布尔，决定 ext_subagent 等工具是否进模型上下文；默认 true，关闭时对本会话隐身、调用被 guard 拦下
 *   permission 'allow' | 'reject' | 'unspecified'，会话默认权限；unspecified 表示由每次调用的 permission 决定
 *   （调用方也未指定时按 reject 处理）。写入 shim 的单次 override 始终是 allow 或 reject。
 *   model      模型 id，或 'follow' 表示不传 --model、跟随 agy 自身当前选择
 *   models     模型清单（静态内置，可在弹层里刷新）
 *   liveLog    布尔，是否把 agy 的执行过程写成人类可读的实时日志，默认 true
 *   acpLog     布尔，是否把脱敏后的 ACP 双向诊断报文写入 multi-subagent-acp.log，默认 false
 *   promptPreset  调用倾向挡位：passive | cautious | balanced | proactive | all | custom
 *   customPrompt  自定义挡位的手动提示词（promptPreset === 'custom' 时生效）
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ASK_MCP_PATH } from './identity.mjs'
import { isExecutableFile, pathOpsFor, posixFallbackDirs, unquotePath } from './platform.mjs'

/** 客户端侧 MCP 调用超时（毫秒）：要比服务端 30 分钟的问答超时长，避免子代理先断。 */
export const ASK_CLIENT_TIMEOUT_MS = 60 * 60 * 1000

let settingsWriteBlocked = false
let settingsCorruptPending = false

/** agy models 在 2026-12-02 报出的完整清单。 */
export const DEFAULT_MODELS = [
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
]

export const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}(?:\[[0-9]+[kKmM]\])?$/

/** 设置面板里的权限档：allow=文件操作，reject=仅审阅，unspecified=不指定（交给单次调用决定）。 */
export const PERMISSION_VALUES = ['allow', 'reject', 'unspecified']

export function isValidPermissionSetting(value) {
  return typeof value === 'string' && PERMISSION_VALUES.includes(value)
}

/** 外部子代理引擎。 */
export const ENGINE_IDS = ['antigravity', 'codex', 'claude']
export const DEFAULT_ENGINE = 'antigravity'
export const ENGINE_EFFORT_OPTIONS = {
  antigravity: ['follow'],
  codex: ['follow', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['follow', 'low', 'medium', 'high', 'xhigh', 'max'],
}

export function isValidEngine(value) {
  return typeof value === 'string' && ENGINE_IDS.includes(value)
}

export function isValidEngineEffort(engine, value) {
  return typeof value === 'string' && (ENGINE_EFFORT_OPTIONS[engine] ?? []).includes(value)
}

/** 「调用倾向」挡位。custom 使用 customPrompt；其余五档的文案在 prompts.mjs。 */
export const PROMPT_PRESET_IDS = ['passive', 'cautious', 'balanced', 'proactive', 'all', 'custom']
export const DEFAULT_PROMPT_PRESET = 'balanced'
export const MAX_CUSTOM_PROMPT_LENGTH = 2000

export function isValidPromptPreset(value) {
  return typeof value === 'string' && PROMPT_PRESET_IDS.includes(value)
}

/** 统一换行、去掉 NUL 并 trim；不限长，供路由先判断超长、再决定报错还是截断。 */
export function cleanCustomPrompt(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
}

/** 落盘/读盘时对自定义提示词的兜底规范化：超长截断到上限。 */
export function normalizeCustomPrompt(value) {
  return cleanCustomPrompt(value).slice(0, MAX_CUSTOM_PROMPT_LENGTH)
}

/** 校验模型 id 是否安全（'follow'、常规 id，或带 [1M] 上下文后缀的 Claude 模型 id）。 */
export function isValidModelId(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed === 'follow' || SAFE_MODEL_RE.test(trimmed)
}

export const DEFAULTS = Object.freeze({
  enabled: true,
  engine: DEFAULT_ENGINE,
  permission: 'allow',
  model: 'follow',
  codexModel: 'follow',
  codexEffort: 'follow',
  claudeModel: 'follow',
  claudeEffort: 'follow',
  liveLog: true,
  acpLog: false,
  promptPreset: DEFAULT_PROMPT_PRESET,
  customPrompt: '',
  usage: {},
  models: DEFAULT_MODELS,
})

/**
 * 新环境变量优先，旧 ANTIGRAVITY_* 仍兼容；两者都为空时返回空串。
 * 新变量用 MULTI_SUBAGENT_* 而不是 DSH_*：官方 subagent-acp 通过 subprocess seam 启动
 * shim 时会 scrub 掉所有 DSH_* 环境变量，DSH_* 名到不了 shim。
 */
export function envCompat(primary, legacy, env = process.env) {
  for (const key of [primary, legacy]) {
    const raw = env?.[key]
    if (typeof raw === 'string' && raw.trim() !== '') return raw
  }
  return ''
}

function absoluteExecutablePath(value) {
  if (typeof value !== 'string') return ''
  const trimmed = unquotePath(value)
  if (trimmed === '' || trimmed.length > 4096 || trimmed.includes('\0')) return ''
  return isAbsolute(trimmed) ? trimmed : ''
}

/** agy 可执行文件路径；MULTI_SUBAGENT_AGY 可覆盖（兼容旧名 ANTIGRAVITY_AGY）。 */
let resolvedAgy

/** 纯解析逻辑：供宿主、shim 与自测共用，不读写缓存。 */
export function resolveAgyExecutable({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  fileExists,
  isExecutable,
  separator,
} = {}) {
  const pathOps = pathOpsFor(platform)
  const sep = typeof separator === 'string' && separator !== '' ? separator : pathOps.delimiter
  const checkExec =
    typeof isExecutable === 'function'
      ? isExecutable
      : typeof fileExists === 'function'
        ? fileExists
        : (candidate) => isExecutableFile(candidate, { platform })
  const name = platform === 'win32' ? 'agy.exe' : 'agy'
  const dirs = String(env.PATH ?? env.Path ?? '').split(sep)
  for (const dir of dirs) {
    const trimmed = unquotePath(dir)
    if (trimmed === '') continue
    const candidate = pathOps.join(trimmed, name)
    if (checkExec(candidate)) return candidate
  }
  const fallbacks = []
  const seen = new Set()
  const addFallback = (candidate) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seen.has(key)) return
    seen.add(key)
    fallbacks.push(candidate)
  }
  if (platform === 'win32') {
    const localAppData =
      typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
        ? env.LOCALAPPDATA.trim()
        : pathOps.join(home, 'AppData', 'Local')
    addFallback(pathOps.join(localAppData, 'agy', 'bin', 'agy.exe'))
    addFallback(pathOps.join(home, '.gemini', 'bin', name))
  } else {
    addFallback(pathOps.join(home, '.gemini', 'bin', name))
    for (const dir of posixFallbackDirs(platform, home)) {
      addFallback(pathOps.join(dir, name))
    }
  }
  for (const candidate of fallbacks) {
    if (checkExec(candidate)) return candidate
  }
  return platform === 'win32' ? fallbacks[fallbacks.length - 1] : fallbacks[0]
}

export function agyExecutable({ fresh = false } = {}) {
  const raw = envCompat('MULTI_SUBAGENT_AGY', 'ANTIGRAVITY_AGY')
  if (typeof raw === 'string' && raw.trim() !== '') return unquotePath(raw)
  if (!fresh && resolvedAgy !== undefined && isExecutableFile(resolvedAgy)) return resolvedAgy
  // 用户已把 agy 加进 PATH：优先按 PATH 解析，找不到再回退默认安装位置；
  // 仅缓存真实存在且可执行的路径，避免装完 agy 后进程内一直命中旧的不存在路径。
  const candidate = resolveAgyExecutable()
  resolvedAgy = isExecutableFile(candidate) ? candidate : undefined
  return candidate
}

/**
 * 刷新 agy 的更新检查时间戳，让本次启动命中 agy 自己的「15 分钟内跳过」快速路径。
 *
 * 背景：agy 每次真正检查更新都会 fork 一个后台更新子进程。Windows 上这个子进程拿不到
 * 父进程的控制台（宿主是 GUI 进程，agy 以 CREATE_NO_WINDOW 启动），系统就给它新开一个
 * 可见的 Windows Terminal 窗口——用户看到的就是这个弹窗。把时间戳刷成现在，agy 直接走
 * fast path，不 fork 子进程，也就不弹窗。
 *
 * 只压制 DSH 发起的调用；用户自己在终端跑 agy 仍按 15 分钟周期检查更新，需要立刻升级
 * 时手动执行 `agy update`。失败静默忽略，最多这次多弹一个窗口，不影响功能。
 */
export function suppressAgyUpdateCheck() {
  if (process.platform !== 'win32') return
  const stamp = join(homedir(), '.gemini', 'antigravity-cli', 'last_check.timestamp')
  try {
    mkdirSync(dirname(stamp), { recursive: true })
    try {
      const now = new Date()
      utimesSync(stamp, now, now)
    } catch {
      writeFileSync(stamp, '')
      const now = new Date()
      utimesSync(stamp, now, now)
    }
  } catch {
    /* 无权限或路径异常时忽略 */
  }
}

/** 把任意异常归一化成可读文本。 */
export function messageOf(error) {
  try {
    return error?.message ?? String(error)
  } catch {
    return 'unknown-error'
  }
}

/**
 * 从模块自身位置反推状态目录：settings.mjs 被展开到
 * `$DSH_HOME/multi-subagent-runtime/settings.mjs` 时，上一级就是 $DSH_HOME。
 * 官方子进程 seam 会清掉 DSH_HOME，shim 不能再只依赖环境变量。
 */
export function stateDirFromModuleUrl(moduleUrl) {
  try {
    const here = dirname(fileURLToPath(moduleUrl))
    return basename(here) === 'multi-subagent-runtime' ? dirname(here) : ''
  } catch {
    return ''
  }
}

function runtimeParentStateDir() {
  return stateDirFromModuleUrl(import.meta.url)
}

/** 插件状态目录：$DSH_HOME（未设置时取 ~/.dsh；runtime 内的 shim 从自身路径反推）。 */
export function stateDir() {
  const raw = process.env.DSH_HOME
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  const fromRuntime = runtimeParentStateDir()
  if (fromRuntime !== '') return fromRuntime
  return join(homedir(), '.dsh')
}

/** 设置文件绝对路径（新命名）。 */
export function settingsPath() {
  return join(stateDir(), 'multi-subagent.json')
}

/** 旧设置文件路径：只用于一次性读取兼容，不再写入。 */
export function legacySettingsPath() {
  return join(stateDir(), 'antigravity-subagent.json')
}

/** shim 运行时展开目录与运行期临时文件所在目录。 */
export function runtimeDirPath() {
  return join(stateDir(), 'multi-subagent-runtime')
}

/** ACP 诊断报文日志。 */
export function acpLogPath() {
  return join(stateDir(), 'multi-subagent-acp.log')
}

/** 宿主启动日志。 */
export function hostLogPath() {
  return join(stateDir(), 'multi-subagent.log')
}

/** 实时进度日志路径；MULTI_SUBAGENT_LIVE_LOG 可覆盖（兼容旧名 ANTIGRAVITY_LIVE_LOG）。 */
export function liveLogPath() {
  const raw = envCompat('MULTI_SUBAGENT_LIVE_LOG', 'ANTIGRAVITY_LIVE_LOG')
  if (raw !== '') return raw.trim()
  return join(stateDir(), 'multi-subagent-live.log')
}

/** 子代理问主 agent 的一次性令牌（不进入命令行，只写进程环境或 0600 临时配置）。 */
export function isValidAskToken(value) {
  return typeof value === 'string' && /^[a-f0-9]{32,128}$/.test(value)
}

/** 每次运行独立的 ask 运行 id；同时用于临时 MCP 配置文件名。 */
export function isValidAskId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8,32}$/.test(value)
}

/**
 * 只接受本机环回的 MCP 地址，且路径必须正好是本插件的问询端点。
 * 不接受 URL 里携带 query / hash / 用户信息，避免把令牌写进命令行或日志。
 */
export function isValidAskUrl(value) {
  if (typeof value !== 'string' || value.length > 300) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') return false
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
    return url.pathname === ASK_MCP_PATH
  } catch {
    return false
  }
}

/** 单次运行临时的 Claude `--mcp-config` 文件路径；内容含一次性令牌，写后 0600。 */
export function askConfigPath(askId) {
  const id = isValidAskId(askId) ? askId : 'invalid'
  return join(runtimeDirPath(), `ask-${id}.json`)
}

/**
 * 累计用量：随设置一起存在 multi-subagent.json 里，按会话分组。
 * tokens 为各步上下文用量之和（0.6.4 起），旧版本按每轮末次上下文累计的历史值未回溯换算。
 */
export function emptyUsage() {
  return { runs: 0, toolCalls: 0, tokens: 0, seconds: 0 }
}

function normalizeUsage(input) {
  const out = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const key of Object.keys(input)) {
    if (key === '') continue
    const entry = input[key]
    if (!entry || typeof entry !== 'object') continue
    out[key] = {
      runs: Number.isFinite(entry.runs) ? entry.runs : 0,
      toolCalls: Number.isFinite(entry.toolCalls) ? entry.toolCalls : 0,
      tokens: Number.isFinite(entry.tokens) ? entry.tokens : 0,
      seconds: Number.isFinite(entry.seconds) ? entry.seconds : 0,
    }
  }
  return out
}

/** 会话级覆盖文件：delegate 启动 ACP 前写入，shim 启动时消费，启动完即删。 */
function sessionOverridePath() {
  return join(stateDir(), 'multi-subagent-session-override.json')
}

/** 把当前会话生效值写给下一次 shim 启动；60 秒内的文件才算有效。 */
export function writeSessionOverride(value) {
  const source = value && typeof value === 'object' ? value : {}
  const target = sessionOverridePath()
  const rawModel = typeof source.model === 'string' ? source.model.trim() : ''
  const engine = isValidEngine(source.engine) ? source.engine : DEFAULT_ENGINE
  const rawEffort = typeof source.effort === 'string' ? source.effort.trim() : 'follow'
  const runTag = typeof source.runTag === 'string' && /^[a-z0-9]{6,16}$/.test(source.runTag) ? source.runTag : ''
  const askUrl = isValidAskUrl(source.askUrl) ? source.askUrl : ''
  const askToken = isValidAskToken(source.askToken) ? source.askToken : ''
  const askId = isValidAskId(source.askId) ? source.askId : ''
  const agyPath = absoluteExecutablePath(source.agyPath)
  const codexPath = absoluteExecutablePath(source.codexPath)
  const claudePath = absoluteExecutablePath(source.claudePath)
  const conversationId =
    typeof source.conversationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(source.conversationId)
      ? source.conversationId
      : ''
  const conversationMode =
    source.conversationMode === 'fresh' || source.conversationMode === 'resume' ? source.conversationMode : ''
  const payload = {
    enabled: source.enabled === true,
    engine,
    permission: source.permission === 'allow' ? 'allow' : 'reject',
    model: isValidModelId(rawModel) ? rawModel : 'follow',
    effort: isValidEngineEffort(engine, rawEffort) ? rawEffort : 'follow',
    // 会话 id：shim 用它给「接着上次对话」做键，空串表示不区分会话。
    sid: typeof source.sid === 'string' ? source.sid : '',
    // false = 本次开新会话，不沿用上次对话。
    resume: source.resume !== false,
    // 多会话：conversationId 指定本次使用/新建的注册表记录；conversationMode 决定新建还是续接；
    // conversationStrict=true 时显式续接失败必须报错，绝不能静默新建。旧宿主不传时保持旧行为。
    ...(conversationId !== ''
      ? {
          conversationId,
          conversationMode: conversationMode !== '' ? conversationMode : source.resume === false ? 'fresh' : 'resume',
          conversationStrict: source.conversationStrict === true,
        }
      : {}),
    runTag,
    ...(agyPath !== '' ? { agyPath } : {}),
    ...(codexPath !== '' ? { codexPath } : {}),
    ...(claudePath !== '' ? { claudePath } : {}),
    ...(askUrl !== '' && askToken !== '' && askId !== '' ? { askUrl, askToken, askId } : {}),
    createdAt: Date.now(),
  }
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  try { chmodSync(target, 0o600) } catch { /* Windows / 权限不允许时忽略 */ }
  return payload
}

/** 读取会话覆盖；缺失、损坏或陈旧（>60 秒）时返回 undefined。 */
export function readSessionOverride() {
  try {
    const raw = JSON.parse(readFileSync(sessionOverridePath(), 'utf8'))
    if (!raw || typeof raw !== 'object') return undefined
    if (typeof raw.createdAt !== 'number' || Date.now() - raw.createdAt > 60_000) {
      clearSessionOverride()
      return undefined
    }
    const rawModel = typeof raw.model === 'string' ? raw.model.trim() : ''
    const engine = isValidEngine(raw.engine) ? raw.engine : DEFAULT_ENGINE
    const rawEffort = typeof raw.effort === 'string' ? raw.effort.trim() : 'follow'
    const askUrl = isValidAskUrl(raw.askUrl) ? raw.askUrl : ''
    const askToken = isValidAskToken(raw.askToken) ? raw.askToken : ''
    const askId = isValidAskId(raw.askId) ? raw.askId : ''
    const agyPath = absoluteExecutablePath(raw.agyPath)
    const codexPath = absoluteExecutablePath(raw.codexPath)
    const claudePath = absoluteExecutablePath(raw.claudePath)
    const rawConversationId = typeof raw.conversationId === 'string' ? raw.conversationId.trim() : ''
    const conversationId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rawConversationId) ? rawConversationId : ''
    const conversationMode = raw.conversationMode === 'fresh' || raw.conversationMode === 'resume' ? raw.conversationMode : ''
    return {
      enabled: raw.enabled === true,
      engine,
      permission: raw.permission === 'allow' ? 'allow' : 'reject',
      model: isValidModelId(rawModel) ? rawModel : 'follow',
      effort: isValidEngineEffort(engine, rawEffort) ? rawEffort : 'follow',
      sid: typeof raw.sid === 'string' ? raw.sid : '',
      resume: raw.resume !== false,
      ...(conversationId !== ''
        ? {
            conversationId,
            conversationMode: conversationMode !== '' ? conversationMode : raw.resume === false ? 'fresh' : 'resume',
            conversationStrict: raw.conversationStrict === true,
          }
        : {}),
      runTag: typeof raw.runTag === 'string' && /^[a-z0-9]{6,16}$/.test(raw.runTag) ? raw.runTag : '',
      ...(agyPath !== '' ? { agyPath } : {}),
      ...(codexPath !== '' ? { codexPath } : {}),
      ...(claudePath !== '' ? { claudePath } : {}),
      ...(askUrl !== '' && askToken !== '' && askId !== '' ? { askUrl, askToken, askId } : {}),
    }
  } catch {
    return undefined
  }
}

/** 删除会话覆盖；启动完成或失败后调用，避免影响下一次启动。 */
export function clearSessionOverride() {
  try {
    rmSync(sessionOverridePath(), { force: true })
  } catch {
    /* ignore */
  }
}

export function normalizeSettings(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const merged = { ...DEFAULTS, ...raw }
  const rawModels = Array.isArray(merged.models) && merged.models.length > 0 ? merged.models : DEFAULT_MODELS
  const filteredModels = rawModels
    .filter((m) => m && typeof m.id === 'string' && SAFE_MODEL_RE.test(m.id.trim()))
    .map((m) => {
      const id = m.id.trim()
      return { id, label: typeof m.label === 'string' && m.label.trim() !== '' ? m.label.trim() : id }
    })
  const rawModel = typeof merged.model === 'string' ? merged.model.trim() : ''
  const codexModel = typeof merged.codexModel === 'string' ? merged.codexModel.trim() : ''
  const claudeModel = typeof merged.claudeModel === 'string' ? merged.claudeModel.trim() : ''
  const codexEffort = typeof merged.codexEffort === 'string' ? merged.codexEffort.trim() : 'follow'
  const claudeEffort = typeof merged.claudeEffort === 'string' ? merged.claudeEffort.trim() : 'follow'
  const customPrompt = normalizeCustomPrompt(merged.customPrompt)
  let promptPreset = isValidPromptPreset(merged.promptPreset) ? merged.promptPreset : DEFAULT_PROMPT_PRESET
  // 自定义挡位不能是空文本：手工改坏或旧数据回退到均衡档，不抛错。
  if (promptPreset === 'custom' && customPrompt === '') promptPreset = DEFAULT_PROMPT_PRESET
  return {
    // 只有「字段缺失」才用新装默认值；显式给了非布尔值（手改坏了）按关闭处理，
    // 避免损坏的配置被 fail-open 成自动开启并拥有写文件权限。
    enabled: typeof merged.enabled === 'boolean' ? merged.enabled : raw.enabled === undefined ? DEFAULTS.enabled : false,
    engine: isValidEngine(merged.engine) ? merged.engine : DEFAULT_ENGINE,
    // 缺失时才取默认 allow；显式给了非法值按只读 reject 处理；unspecified 保留为“由单次调用决定”。
    permission: raw.permission === undefined ? DEFAULTS.permission : isValidPermissionSetting(merged.permission) ? merged.permission : 'reject',
    model: isValidModelId(rawModel) ? rawModel : 'follow',
    codexModel: isValidModelId(codexModel) ? codexModel : 'follow',
    codexEffort: isValidEngineEffort('codex', codexEffort) ? codexEffort : 'follow',
    claudeModel: isValidModelId(claudeModel) ? claudeModel : 'follow',
    claudeEffort: isValidEngineEffort('claude', claudeEffort) ? claudeEffort : 'follow',
    liveLog: merged.liveLog !== false,
    acpLog: merged.acpLog === true,
    promptPreset,
    customPrompt,
    usage: normalizeUsage(merged.usage),
    models: filteredModels.length > 0 ? filteredModels : DEFAULT_MODELS,
  }
}

/**
 * 读取设置；新文件优先，缺失时回退旧文件；均缺失或损坏时返回安全默认值，不抛。
 * 文件存在却读不了（权限/占用/IO）或损坏时保守回退到关闭 + 只读。
 */
export function loadSettings() {
  settingsWriteBlocked = false
  settingsCorruptPending = false
  for (const candidate of [settingsPath(), legacySettingsPath()]) {
    let text
    try {
      text = readFileSync(candidate, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        settingsWriteBlocked = true
        return normalizeSettings({ enabled: false, permission: 'reject' })
      }
      continue
    }
    try {
      return normalizeSettings(JSON.parse(text))
    } catch {
      // 文件损坏时不能静默按默认开启 + allow 运行。
      settingsCorruptPending = true
      return normalizeSettings({ enabled: false, permission: 'reject' })
    }
  }
  // 真的没有设置文件 → 新装默认（开启 + 文件操作）。
  return normalizeSettings({})
}

/** 原子写入设置，返回写入后的规范化值。 */
export function saveSettings(next) {
  const value = normalizeSettings(next)
  const target = settingsPath()
  if (settingsWriteBlocked) throw new Error('设置文件此前读取失败，本次仅使用内存只读设置，拒绝覆盖原文件')
  mkdirSync(dirname(target), { recursive: true })
  if (settingsCorruptPending) {
    const backup = `${target}.corrupt-${Date.now()}`
    try {
      renameSync(target, backup)
      settingsCorruptPending = false
    } catch (error) {
      throw new Error(`无法备份损坏的设置文件，拒绝覆盖原文件：${error?.message ?? error}`)
    }
  }
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, target)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* ignore */ }
    throw error
  }
  try { chmodSync(target, 0o600) } catch { /* ignore */ }
  return value
}
