/**
 * 外部子代理状态查询 —— 宿主侧只读的「子代理现在在干什么」。
 *
 * 为什么要有它：antigravity 工具在 `background=true` 时只回一句"已启动"，真正的结果由宿主
 * 完成通知送回；在通知到达之前，主会话对 agy 的进展一无所知，只能干等。而 shim 本来就在
 * 把 agy 的 ACP `session/update` 写成人类可读日志（lib/live-log.mjs），运行表里也有每次
 * 运行的 id 与起始偏移 —— 数据已经齐了，缺的只是一个给模型的读取入口。
 *
 * 只读：不启动、不终止、不改任何设置。想看进度就调它，不调就不产生任何副作用。
 *
 * 归属判定用的是「启动时记下的日志偏移」，不是时间窗：一个 shim 进程写一个日志文件，
 * 多个运行并发时按偏移取各自那一段，避免把别人的工具调用算到自己头上。
 * （日志滚动重写会让偏移失效，readLiveTail 会回退到尾部并在 reset 里标明。）
 */

import { engineTitle } from './engines.mjs'
import { STATUS_TOOL_NAME, TOOL_NAME as DELEGATE_TOOL_NAME } from './identity.mjs'
import { readLiveTail, stripRunTag, summarizeEvents } from './live-log.mjs'
import { liveLogPath, messageOf } from './settings.mjs'

const TOOL_NAME = STATUS_TOOL_NAME
const DEFAULT_LINES = 60
const MAX_LINES = 300
/** 所有运行加起来最多给模型这么多行事件，避免一次快照吃掉上下文。 */
const TOTAL_LINE_BUDGET = 400

function sidOf(exec) {
  const agent = exec?.agent
  const candidates = [agent?.session?.header?.id, agent?.session?.id, agent?.id]
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function clampLines(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LINES
  return Math.min(Math.floor(value), MAX_LINES)
}

/** 4m12s / 38s / 1h04m —— 秒数够用，不引入时间库。 */
function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

function shortSid(sid) {
  if (typeof sid !== 'string' || sid === '') return ''
  return sid.length > 8 ? sid.slice(0, 8) : sid
}

function startOf(run) {
  const value = Number(run?.liveOffset)
  return Number.isFinite(value) && value >= 0 ? value : -1
}

/**
 * 本次运行在共用日志里的只读上界：所有起点比它大的运行中，最小的那个起点。
 *
 * 没有上界就会从自己的起点一直读到文件末尾——并发的另一个 run 在这段时间里追加的行
 * 会被算进自己的工具次数，进度就成了别人的。起点缺失（老数据）时不给上界，退回读尾部。
 */
function endOf(run, offsets) {
  const start = startOf(run)
  if (start < 0) return undefined
  let end = Number.POSITIVE_INFINITY
  for (const rawEach of Array.isArray(offsets) ? offsets : []) {
    const each = Number(rawEach)
    if (each > start && each < end) end = each
  }
  return Number.isFinite(end) ? end : undefined
}

/** 读某个运行自起点以来的事件；偏移不可用时返回空并让调用方标注。 */
function tailOf(run, lines, endOffset) {
  const options = {}
  const start = startOf(run)
  if (start >= 0) options.offset = start
  if (typeof endOffset === 'number' && endOffset > 0) options.endOffset = endOffset
  try {
    return readLiveTail(liveLogPath(), lines, options)
  } catch {
    return { events: [], truncated: false, offset: 0, reset: false }
  }
}

function labelOf(run) {
  const title = typeof run?.title === 'string' ? run.title.trim() : ''
  if (title !== '') return title
  const name = typeof run?.name === 'string' ? run.name.trim() : ''
  return name !== '' ? name : String(run?.id ?? 'run')
}

function matches(run, want) {
  if (want === '') return true
  const id = String(run?.id ?? '').toLowerCase()
  const name = String(run?.name ?? '').toLowerCase()
  const title = String(run?.title ?? '').toLowerCase()
  const head = String(run?.promptHead ?? '').toLowerCase()
  const conversation = String(run?.conversationId ?? '').toLowerCase()
  return (
    id === want ||
    (id !== '' && id.includes(want)) ||
    (name !== '' && name.includes(want)) ||
    (title !== '' && title.includes(want)) ||
    (head !== '' && head.includes(want)) ||
    (conversation !== '' && (conversation === want || conversation.includes(want)))
  )
}

function describeRun(run, sid, lines, index, offsets) {
  const runTag = typeof run?.runTag === 'string' ? run.runTag : ''
  let tail
  let summaryEvents
  if (runTag !== '') {
    // 行尾带 [run:tag] 的日志可以精确隔离；统计必须基于本次运行的全部事件，展示再裁到尾部。
    const start = startOf(run)
    const raw = readLiveTail(liveLogPath(), Number.MAX_SAFE_INTEGER, {
      ...(start >= 0 ? { offset: start } : {}),
      maxBytes: 2 * 1024 * 1024,
      runTag,
      requireRunStart: true,
    })
    const all = raw.events.map(stripRunTag)
    summaryEvents = all
    tail = {
      events: all.slice(-lines),
      truncated: raw.truncated,
      reset: raw.reset,
    }
  } else {
    tail = tailOf(run, lines, endOf(run, offsets))
    summaryEvents = tail.events
  }
  const stats = summarizeEvents(summaryEvents)
  const startedAt = Number(run?.startedAt)
  const elapsed = Number.isFinite(startedAt) && startedAt > 0 ? formatDuration(Date.now() - startedAt) : '?'
  const mode = run?.mode === 'async' ? '后台' : run?.mode === 'blocking' ? '等结果' : ''
  const owner =
    typeof run?.sid === 'string' && run.sid !== ''
      ? run.sid === sid
        ? '本会话'
        : `会话 ${shortSid(run.sid)}`
      : '会话未记录'
  const head = [owner, mode].filter((part) => part !== '').join(' · ')
  const runEngine = engineTitle(typeof run?.engine === 'string' ? run.engine : '')

  const conversationId = typeof run?.conversationId === 'string' ? run.conversationId : ''
  const header =
    `${index + 1}. 「${labelOf(run)}」 ${runEngine} · id=${String(run?.id ?? '?')} · 已跑 ${elapsed}` +
    (head !== '' ? ` · ${head}` : '') +
    (conversationId !== '' ? ` · conversation_id=${conversationId}` : '')

  const facts = [`工具 ${stats.toolCalls} 次`]
  if (stats.tokens > 0) facts.push(`累计上下文用量 ${stats.tokens}`)
  if (tail.events.length > 0) facts.push(`读到 ${tail.events.length} 行`)
  const factLine = `   ${facts.join(' · ')}${tail.reset ? ' · 日志已滚动，只读到尾部' : ''}`

  let body
  if (tail.events.length === 0) {
    body = `   （还没有事件：${runEngine} 可能仍在启动，或这段时间没有可记录的输出）`
  } else {
    body = tail.events.map((line) => `   ${line}`).join('\n')
  }

  return {
    line: `${header}\n${factLine}\n${body}`,
    detail: {
      id: String(run?.id ?? ''),
      name: String(run?.name ?? ''),
      title: typeof run?.title === 'string' ? run.title : '',
      sid: typeof run?.sid === 'string' ? run.sid : '',
      engine: typeof run?.engine === 'string' ? run.engine : '',
      mode: typeof run?.mode === 'string' ? run.mode : '',
      conversationId,
      elapsedSeconds: Number.isFinite(startedAt) && startedAt > 0 ? Math.round((Date.now() - startedAt) / 1000) : null,
      toolCalls: stats.toolCalls,
      tokens: stats.tokens,
      model: typeof run?.model === 'string' ? run.model : '',
      effort: typeof run?.effort === 'string' ? run.effort : '',
      permission: typeof run?.permission === 'string' ? run.permission : '',
      events: tail.events.slice(-lines),
      rotated: tail.reset === true,
    },
  }
}

export function createStatusTool({ runs, log }) {
  return {
    name: TOOL_NAME,
    description:
      '查看正在运行的外部子代理（Antigravity / Codex / Claude Code）任务进度：每次运行的标题、已跑时长、工具调用次数、' +
      '累计上下文用量（各步 [用量] 之和），以及最近若干行人类可读事件（思考 / 工具调用 / 状态 / 权限 / 用量）。' +
      '只读，不启动也不终止任何任务。' +
      `用于 background=true 的 ${DELEGATE_TOOL_NAME} 调用之后、完成通知到达之前想知道当前引擎在做什么；` +
      '只能看到当前会话里的运行。不传 run 时列出本会话所有运行。',
    parameters: {
      type: 'object',
      properties: {
        run: {
          type: 'string',
          description: '可选：运行 id、标题、名字、prompt 开头或 conversation_id 片段，用来只看某一个任务；省略则列出全部运行。',
        },
        lines: {
          type: 'number',
          description: `每个运行返回最近多少行事件，默认 ${DEFAULT_LINES}，上限 ${MAX_LINES}。`,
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
          summary: { type: 'string' },
          runs: { type: 'array' },
        },
        required: ['ok', 'summary'],
        additionalProperties: true,
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.summary ?? '') }]
      },
      presentationMeta() {
        // 无结构化展示：必须返回 null（返回 undefined 会被 snapshotProjection 当错误）。
        return null
      },
    },
    async execute(args, exec) {
      try {
        const all = typeof runs?.list === 'function' ? runs.list('') : []
        const list = Array.isArray(all) ? all : []
        // 窗口上界要用全部运行（含 recent / 别会话）的偏移池；不能用过滤后的 picked。
        const allOffsets = typeof runs?.offsets === 'function' ? runs.offsets() : list.map((run) => run?.liveOffset)
        const sid = sidOf(exec)
        const want = String(args?.run ?? '').trim().toLowerCase()

        // 只允许读当前会话自己的运行：别的会话的标题、思考、命令摘要不能进本会话的模型上下文。
        const mine = sid === '' ? [] : list.filter((run) => typeof run?.sid === 'string' && run.sid !== '' && run.sid === sid)
        const picked = want !== '' ? mine.filter((run) => matches(run, want)) : mine

        if (picked.length === 0) {
          const summary =
            want !== ''
              ? `本会话没有匹配「${args?.run}」的外部子代理运行。`
              : '本会话没有正在运行的外部子代理任务。'
          return { ok: true, kind: 'empty', runs: [], summary }
        }

        // 多个运行同时查看时按条数预算摊薄，避免一次快照把上下文塞满。
        const requested = clampLines(args?.lines)
        const budgeted = Math.max(8, Math.floor(TOTAL_LINE_BUDGET / picked.length))
        const lines = Math.min(requested, budgeted)

        const blocks = []
        const details = []
        for (let index = 0; index < picked.length; index += 1) {
          const described = describeRun(picked[index], sid, lines, index, allOffsets)
          blocks.push(described.line)
          details.push(described.detail)
        }

        const head = `外部子代理正在运行：${picked.length} 个任务`
        return { ok: true, kind: 'runs', runs: details, summary: `${head}\n\n${blocks.join('\n\n')}` }
      } catch (error) {
        const reason = messageOf(error)
        log?.warn?.(`读取外部子代理进度失败：${reason}`)
        return { ok: false, kind: 'error', runs: [], summary: `读取外部子代理进度失败：${reason}` }
      }
    },
  }
}

export { STATUS_TOOL_NAME }
