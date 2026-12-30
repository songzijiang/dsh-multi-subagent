/**
 * 人类可读的实时进度日志。
 *
 * 数据全部来自外部 CLI（Antigravity / Codex / Claude Code）推送的 ACP `session/update`
 * 通知与 shim 拦截到的权限请求——
 * 这些报文 shim 本来就会收到，这里只是把其中的文本、工具名、状态取出来写成一行行
 * 可读记录。不新增任何模型请求，不改变转发给 provider 的内容，CLI 完全无感知。
 *
 * 写失败即静默停写：日志是旁路观察，出错绝不能让 shim 崩掉（shim 崩了整次运行就失败）。
 *
 * 落盘位置默认 $DSH_HOME/multi-subagent-live.log，见 settings.mjs 的 liveLogPath()。
 */

import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

/** 超过这个大小就滚动。 */
const MAX_BYTES = 2 * 1024 * 1024
/** 滚动后保留的尾部字节数。 */
const KEEP_BYTES = 1024 * 1024
/** 每写多少行检查一次文件大小（避免每条都 stat）。 */
const CHECK_EVERY = 40
/** 普通事件单行上限，防止超长命令把文件撑爆。 */
const LINE_LIMIT = 2000
/** 任务正文单行上限：保留完整 prompt 正文，在卡片过程区完整展示。 */
export const TASK_LINE_LIMIT = 20000
/** 工具参数摘要上限：再长就只剩路径噪声，卡片一行放不下。 */
const ARG_LIMIT = 100
/** 权限行里的工具名上限。 */
const TOOL_NAME_LIMIT = 60

/**
 * 敏感键名：允许常见的厂商前缀（DEEPSEEK_API_KEY、ANTHROPIC_AUTH_TOKEN、x-api-key 等）。
 * 只匹配「键 + 分隔符 + 值」，不把普通句子里的敏感词当键。
 */
// 不再把裸 `key` 当敏感键：`invalid api key: ...` 这类诊断文本中的 key 不再是凭据赋值。
const SECRET_KEY_SOURCE = String.raw`(?:[A-Za-z0-9]+[_-])*(?:api[\s_-]?key|apikey|access[\s_-]?key|secret[\s_-]?key|private[\s_-]?key|client[\s_-]?secret|authorization|cookie|set[_-]?cookie|bearer|auth[\s_-]?key|token|secret|password|passwd|passphrase|credential)`
const ASSIGNMENT_RE = new RegExp(`\\b(${SECRET_KEY_SOURCE})\\b(?:\\\\*["'])?[ \\t]*[:=][ \\t]*`, 'gi')
const FLAG_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(--?(?:[A-Za-z0-9]+[-_])*(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|client[-_]?secret|token|secret|password|passwd|credential))\b[ \t]+`,
  'gi',
)
const BEARER_RE = /\b(bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi
const PRIVATE_KEY_RE = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END \1PRIVATE KEY\2-----/gi
const UNTERMINATED_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/gi
const URL_CREDENTIAL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@:]+(?::[^\s/@]*)?|:[^\s/@]+)@/gi
const URL_QUERY_SECRET_RE = /([?&](?:key|code|sig|signature|x-amz-signature|x-goog-signature)=)([^&#\s"']+)/gi
const STANDALONE_SECRET_RES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bya29\.[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
]

function pad(value) {
  return String(value).padStart(2, '0')
}

function stamp() {
  const now = new Date()
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/**
 * 找到赋值/参数后面的值区间。带引号的值支持 JSON 的 \" 转义；没闭合时宁可把本行剩余部分都打码。
 */
function secretValueEnd(text, start, headerKey) {
  let i = start
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1
  if (i >= text.length) return null
  const plainQuote = text[i] === '"' || text[i] === "'"
  const escapedQuote = text[i] === '\\' && (text[i + 1] === '"' || text[i + 1] === "'")
  if (plainQuote || escapedQuote) {
    const quote = escapedQuote ? text[i + 1] : text[i]
    let j = i + (escapedQuote ? 2 : 1)
    const begin = j
    while (j < text.length && text[j] !== '\n' && text[j] !== '\r') {
      if (text[j] === quote) {
        let slashes = 0
        for (let k = j - 1; k >= 0 && text[k] === '\\'; k -= 1) slashes += 1
        const closes = escapedQuote ? slashes % 2 === 1 : slashes % 2 === 0
        if (closes) {
          // 闭合引号后面应当是分隔符/行尾；否则更像值里被转义的引号，继续找。
          const next = text[j + 1]
          if (next === undefined || /[\s,;)}\]:]/.test(next)) return j + 1
        }
      }
      j += 1
    }
    return j > begin ? j : null
  }
  let j = i
  if (headerKey) {
    // Authorization / Cookie 的值可能含空格（Bearer xxx、a=b; c=d），整行打码。
    while (j < text.length && text[j] !== '\n' && text[j] !== '\r') j += 1
  } else {
    while (j < text.length && !/[\s"',;)&\]}]/.test(text[j])) j += 1
  }
  return j > i ? j : null
}

/** 在 pattern 的每个匹配之后，把紧随其后的值替换成 ****（键名保留，便于判断「这里确实有密钥」）。 */
function maskAfter(text, pattern) {
  let out = ''
  let last = 0
  pattern.lastIndex = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const valueStart = pattern.lastIndex
    const headerKey = /authorization|cookie|bearer/i.test(match[1] ?? '')
    const end = secretValueEnd(text, valueStart, headerKey)
    if (end === null) continue
    if (end - valueStart < 4) {
      pattern.lastIndex = end
      continue
    }
    out += text.slice(last, valueStart) + '****'
    last = end
    pattern.lastIndex = end
  }
  return out + text.slice(last)
}

/** 疑似凭据的值打码，键名保留。供实时日志与 ACP 诊断日志共用。 */
export function sanitize(text) {
  let out = String(text ?? '')
  out = out.replace(PRIVATE_KEY_RE, '[redacted private key]')
  // 输入被预截断时，PEM 可能缺少 END 行；从 BEGIN 到文本末尾一律折叠，避免只删掉尾标后漏出正文。
  out = out.replace(UNTERMINATED_PRIVATE_KEY_RE, '[redacted private key]')
  out = out.replace(URL_CREDENTIAL_RE, '$1****@')
  out = out.replace(URL_QUERY_SECRET_RE, '$1****')
  out = maskAfter(out, ASSIGNMENT_RE)
  out = maskAfter(out, FLAG_RE)
  out = out.replace(BEARER_RE, (_match, key) => `${key} ****`)
  for (const rule of STANDALONE_SECRET_RES) out = out.replace(rule, '****')
  return out
}

/** 从 ACP `session/prompt` 的 content 块数组拼出纯文本正文（agy / codex / claude 共用）。 */
export function promptTextOf(prompt) {
  if (!Array.isArray(prompt)) return ''
  return prompt
    .map((block) => (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

/** 折成单行：agy 的 thought 常带空行，逐行写会让日志变稀。 */
function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function clip(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/** agy 给每条 PowerShell 命令都加的编码前缀，对判断「在干什么」没有价值。 */
const COMMAND_NOISE_RE = /^\s*\[Console\]::OutputEncoding\s*=\s*\[[^\]]*\]::UTF8\s*[;\r\n]*/i

/** 取参数里第一个非空字符串，作为这步在干什么的摘要。 */
function firstStringArg(args) {
  if (args === null || typeof args !== 'object') return ''
  for (const value of Object.values(args)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const cleaned = value.replace(COMMAND_NOISE_RE, '').trim()
    return clip(oneLine(cleaned === '' ? value : cleaned), ARG_LIMIT)
  }
  return ''
}

function inert() {
  const noop = () => {}
  return { event: noop, update: noop, permission: noop, isActive: () => false, path: () => '' }
}

const RUN_TAG_RE = /^[a-z0-9]{6,16}$/
const RUN_TAG_SUFFIX_RE = / \[run:([a-z0-9]{6,16})\]$/

/** 去掉日志行尾的运行标记，得到给人/模型看的正文。 */
export function stripRunTag(line) {
  return String(line ?? '').replace(RUN_TAG_SUFFIX_RE, '')
}

/**
 * 一次运行的日志行在行尾带 `[run:<tag>]`；据此精确过滤并发交错的日志。
 * 返回仍带后缀的原始行（调用方需要展示时过 stripRunTag；统计函数不受后缀影响）。
 */
export function filterEventsByRunTag(events, runTag) {
  if (typeof runTag !== 'string' || !RUN_TAG_RE.test(runTag)) return Array.isArray(events) ? events : []
  const suffix = ` [run:${runTag}]`
  return (Array.isArray(events) ? events : []).filter((line) => typeof line === 'string' && line.endsWith(suffix))
}

/**
 * 建一个实时日志写入器。
 * @param {{ path?: string, enabled?: boolean, runTag?: string }} options - path 为空或 enabled 为 false 时整体禁用。
 */
export function createLiveLog(options = {}) {
  const target = typeof options.path === 'string' && options.path.trim() !== '' ? options.path.trim() : ''
  if (target === '' || options.enabled === false) return inert()
  const runTag = typeof options.runTag === 'string' && RUN_TAG_RE.test(options.runTag) ? options.runTag : ''
  const runSuffix = runTag === '' ? '' : ` [run:${runTag}]`

  let active = true
  let writes = 0
  /** toolCallId → 上次写过的签名，用于压掉 ACP 的重复 tool_call_update。 */
  const seenTool = new Map()

  function rotate() {
    try {
      if (statSync(target).size <= MAX_BYTES) return
      const tail = readFileSync(target)
      let start = Math.max(0, tail.length - KEEP_BYTES)
      if (start > 0) {
        // 对齐到下一条完整行的开头：不劈开 UTF-8 字符，也不留下半行。
        const newline = tail.indexOf(0x0a, start)
        if (newline >= 0 && newline + 1 < tail.length) start = newline + 1
      }
      const kept = tail.subarray(start)
      const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.rot.tmp`
      try {
        writeFileSync(temp, kept, { mode: 0o600 })
        renameSync(temp, target)
      } catch {
        try {
          rmSync(temp, { force: true })
        } catch {
          /* ignore */
        }
        // 某些文件系统不允许覆盖已打开的文件，退回原地覆盖。
        writeFileSync(target, kept, { mode: 0o600 })
      }
    } catch {
      /* 文件还不存在 */
    }
  }

  function event(kind, text) {
    if (!active) return
    const limit = kind === '任务' ? TASK_LINE_LIMIT : LINE_LIMIT
    const raw = String(text ?? '').slice(0, 256 * 1024)
    // 先在保留换行的原文上脱敏，再拍平为单行；否则 header 类凭据会吞掉后续正文。
    const body = clip(oneLine(sanitize(raw)), limit)
    if (body === '') return
    try {
      mkdirSync(dirname(target), { recursive: true })
      writes += 1
      if (writes === 1 || writes % CHECK_EVERY === 0) rotate()
      appendFileSync(target, `${stamp()} [${kind}] ${body}${runSuffix}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // 目录不可写、磁盘满、句柄被占——一律停写，不影响协议转发。
      active = false
    }
  }

  /** 处理一条 shim 收到的 JSON-RPC 报文；只认 `session/update`。 */
  function update(message) {
    if (!active || message === null || typeof message !== 'object') return
    if (message.method !== 'session/update') return
    const detail = message.params?.update
    if (detail === null || typeof detail !== 'object') return
    const text = detail.content?.type === 'text' ? detail.content.text : ''

    switch (detail.sessionUpdate) {
      case 'agent_thought_chunk':
        event('思考', text)
        return
      case 'agent_message_chunk':
        // 不记回复：最终答案会作为工具结果整段展示，这里再记一遍只会碎成一地。
        return
      case 'tool_call': {
        const name = typeof detail.name === 'string' && detail.name !== '' ? detail.name : 'tool'
        const arg = firstStringArg(detail.args)
        event('工具', arg === '' ? name : `${name}: ${arg}`)
        return
      }
      case 'tool_call_update': {
        const id = typeof detail.toolCallId === 'string' ? detail.toolCallId : ''
        const name = typeof detail.name === 'string' && detail.name !== '' ? detail.name : 'tool'
        const status = typeof detail.status === 'string' ? detail.status : ''
        // 参数已经在 [工具] 行出现过，状态行只报状态，否则每行都刷一整条命令。
        const line = status === '' ? name : `${name} → ${status}`
        const signature = `${name}|${status}`
        if (id !== '') {
          if (seenTool.get(id) === signature) return
          seenTool.set(id, signature)
          if (seenTool.size > 300) seenTool.clear()
        }
        event('状态', line)
        return
      }
      case 'usage_update': {
        const used = Number(detail.used)
        const size = Number(detail.size)
        if (!Number.isFinite(used)) return
        event('用量', Number.isFinite(size) && size > 0 ? `${used} / ${size}` : String(used))
        return
      }
      case 'plan': {
        const entries = Array.isArray(detail.entries) ? detail.entries : []
        const first = entries.find(
          (entry) =>
            entry !== null && typeof entry === 'object' && typeof entry.content === 'string' && entry.content.trim() !== '',
        )
        if (first !== undefined) event('计划', first.content)
        return
      }
      default:
        return
    }
  }

  /** 记录一次权限应答（shim 就地应答，agy 看不到人）。 */
  function permission(detail) {
    const raw = typeof detail?.tool === 'string' && detail.tool.trim() !== '' ? oneLine(detail.tool) : 'tool'
    const tool = clip(raw, TOOL_NAME_LIMIT)
    const policy = typeof detail?.policy === 'string' ? detail.policy : 'unknown'
    const decision = typeof detail?.decision === 'string' ? detail.decision : 'unknown'
    event('权限', `${tool} ${policy} → ${decision}`)
  }

  return { event, update, permission, isActive: () => active, path: () => target }
}

/**
 * 从事件行统计一次运行：真实工具调用次数、累计用量（各步 [用量] 之和）、退出用时。
 * 单步 [用量] 是 agy 上报的上下文占用；累加值近似本次运行各步送进模型的上下文总量，
 * 不等于账单 token，但比只取最后一条更能反映消耗。
 *
 * delegate（跑完后写用量）与 ext_subagent_status（跑的过程中看进度）必须用同一套判据，
 * 否则同一个任务的"工具 18 次"会在完成卡片和进度快照里对不上。
 *
 * @param {string[]} events - readLiveTail 返回的行。
 */
const TASK_LINE_RE = /^(?:\d{2}:\d{2}:\d{2} )?\[任务\] /

export function summarizeEvents(events) {
  let toolCalls = 0
  let tokens = 0
  let seconds = 0
  for (const line of Array.isArray(events) ? events : []) {
    if (typeof line !== 'string' || TASK_LINE_RE.test(line)) continue
    if (line.includes(' [工具] ') && !line.includes('[工具] update_steps')) toolCalls += 1
    const usage = /\[用量\] (\d+)\s*\//.exec(line)
    if (usage !== null) tokens += Number(usage[1])
    const ended = /\[退出\].*用时 (\d+)s/.exec(line)
    if (ended !== null) seconds = Number(ended[1])
  }
  return { toolCalls, tokens, seconds }
}

/**
 * 读日志尾部若干行，供 HTTP 接口或排障使用。
 *
 * 不传 offset 时读尾部 maxBytes 并返回文件末尾偏移；传 offset 时只读该偏移之后的增量，
 * 客户端凭返回值里的 offset 做下一次增量读取。文件被滚动重写、offset 越界或落后太多时
 * 回退到尾部读取，并在 reset 中标明，避免客户端把两段内容接错。
 *
 * `endOffset` 是只读上界（左闭右开），给「同一份日志里切出某一次运行」用：多个 shim
 * 并发追加同一文件时，按各自起点读到下一个运行的起点为止，否则会把别人的工具调用
 * 算到自己头上。不传时读到文件末尾（HTTP 增量接口的行为不变）。
 *
 * @param {string} path - 日志路径。
 * @param {number} limit - 最多返回多少行。
 * @param {{ maxBytes?: number, offset?: number, endOffset?: number }} options - 尾部读取上限、增量起点与只读上界。
 */
export function readLiveTail(path, limit = 200, options = {}) {
  const target = typeof path === 'string' ? path.trim() : ''
  if (target === '') return { events: [], truncated: false, offset: 0, reset: false }
  const lines = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.floor(options.maxBytes) : 256 * 1024
  const requested = Number.isFinite(options.offset) ? Math.floor(options.offset) : -1
  const requestedEnd = Number.isFinite(options.endOffset) ? Math.floor(options.endOffset) : -1
  const runTag = typeof options.runTag === 'string' && RUN_TAG_RE.test(options.runTag) ? options.runTag : ''
  const requireRunStart = options.requireRunStart === true
  try {
    const size = statSync(target).size
    const readRange = (begin, finish, dropFirstLine, boundedRange) => {
      const length = finish - begin
      if (length <= 0) return ''
      const buffer = Buffer.alloc(length)
      const fd = openSync(target, 'r')
      try {
        readSync(fd, buffer, 0, length, begin)
      } finally {
        closeSync(fd)
      }
      let text = buffer.toString('utf8')
      if (dropFirstLine) {
        // 从中间截断时丢掉第一条残缺的行。
        const newline = text.indexOf('\n')
        text = newline >= 0 ? text.slice(newline + 1) : ''
      }
      // 上界可能切在行中间：最后一条不完整的行不返回，等下一次读到完整内容。
      if (boundedRange && !text.endsWith('\n')) {
        const newline = text.lastIndexOf('\n')
        text = newline >= 0 ? text.slice(0, newline + 1) : ''
      }
      return text
    }
    let start
    let dropFirst = false
    let reset = false
    if (requested >= 0 && requested <= size && size - requested <= maxBytes) {
      start = requested
    } else {
      // 没给起点，或起点已不可用（滚动重写 / 落后太多）：回退到尾部并标记 reset。
      reset = requested >= 0
      start = Math.max(0, size - maxBytes)
      dropFirst = start > 0
    }
    // 上界只在它落在本次读取区间内时生效；比起点还小或越过文件尾就忽略。
    const bounded = requestedEnd > start && requestedEnd <= size
    const end = bounded ? requestedEnd : size
    if (end - start <= 0) {
      return { events: [], truncated: start > 0, offset: end, reset, ...(runTag !== '' ? { runStartSeen: false } : {}) }
    }
    let all = readRange(start, end, dropFirst, bounded).split(/\r?\n/).filter((line) => line.trim() !== '')
    let eventsAll = runTag === '' ? all : filterEventsByRunTag(all, runTag)
    let runStartSeen
    if (runTag !== '') {
      const hasStart = (list) => list.some((line) => /^\d{2}:\d{2}:\d{2} \[启动\] /.test(line))
      runStartSeen = hasStart(eventsAll)
      // 滚动重写后旧 offset 可能仍小于新文件长度，不能只靠 size 判断。
      // 本次运行的行里若找不到 [启动]，回退全文件按 runTag 重扫一次。
      if (requireRunStart && !runStartSeen && start > 0) {
        // 回退重扫也必须有硬上限，不能因缺少启动行就把任意大的日志整份读入主线程。
        const fallbackStart = Math.max(0, size - Math.max(maxBytes, 2 * 1024 * 1024))
        if (fallbackStart < start) {
          const fullAll = readRange(fallbackStart, size, fallbackStart > 0, false)
            .split(/\r?\n/)
            .filter((line) => line.trim() !== '')
          const fullEvents = filterEventsByRunTag(fullAll, runTag)
          if (fullEvents.length > 0) {
            all = fullAll
            eventsAll = fullEvents
            runStartSeen = hasStart(fullEvents)
            reset = true
            start = fallbackStart
          }
        }
      }
    }
    const events = eventsAll.slice(-lines)
    const truncated =
      start > 0 ||
      all.length > events.length ||
      eventsAll.length > events.length ||
      (requireRunStart && runTag !== '' && eventsAll.length > 0 && runStartSeen !== true)
    return {
      events,
      truncated,
      offset: end,
      reset,
      windowStart: start,
      ...(runTag !== '' ? { runStartSeen: eventsAll.length > 0 && runStartSeen === true } : {}),
    }
  } catch {
    return { events: [], truncated: false, offset: 0, reset: false, ...(runTag !== '' ? { runStartSeen: false } : {}) }
  }
}
