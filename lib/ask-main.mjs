/**
 * 子代理 → DSH 主 agent 的单工具 MCP 通道。
 *
 * 每个外部子代理运行拿一个一次性令牌和一个本地 Streamable HTTP MCP 端点。
 * 子代理只看见一个工具 `ask_main_agent`：问主 agent 一个问题，阻塞到主 agent 回答。
 * 对外只发送这一条工具定义（无 instructions / resources / prompts），尽量少占子代理上下文。
 *
 * 宿主 HTTP 层只挂在本机环回端口上；令牌不进命令行：
 *   - Antigravity 的 shim 在 ACP session/new（及续接的 session/load）里以 headers 传入；
 *   - Codex 通过 bearer_token_env_var 从子进程环境读取；
 *   - Claude Code 通过 0600 的临时 --mcp-config 文件传入。
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { ASK_MCP_PATH, ASK_TOOL_NAME, PLUGIN_NAME, REPLY_TOOL_NAME } from './identity.mjs'
import { ASK_SERVER_NAME } from './ask-inject.mjs'
import { readJsonBody, sendJson, verifyLocalRequest } from './http-utils.mjs'
import { ASK_CLIENT_TIMEOUT_MS, askConfigPath } from './settings.mjs'

export { ASK_TOOL_NAME, ASK_SERVER_NAME }
export const ASK_TIMEOUT_MS = 30 * 60 * 1000
export { ASK_CLIENT_TIMEOUT_MS }
export const MAX_QUESTION_CHARS = 4000
export const MAX_ANSWER_CHARS = 8000
export const MAX_QUESTIONS_PER_RUN = 30
export const ASK_SERVER_VERSION = '1.0.0'
/** 长问答期间定时写一个 JSON 合法前导空白字节，避免客户端 body 静默超时。 */
export const ASK_HEARTBEAT_MS = 20_000

/**
 * 唯一的 MCP 工具定义。description 与参数说明都保持短，因为它们会常驻子代理上下文。
 * 服务端没有 instructions，也不声明 resources / prompts。
 */
export const ASK_TOOL = Object.freeze({
  name: ASK_TOOL_NAME,
  description:
    'Ask the DSH main agent when blocked by a decision or missing fact. Waits for its reply. '
    + 'Keep the question concise and self-contained.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'The question, with the minimum context needed to answer.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
})

/** 仅本机环回的 HTTP(S) origin 才生成 MCP 地址；返回空串表示不注入。 */
export function mcpBaseUrlOf(origin) {
  try {
    const url = new URL(String(origin ?? ''))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    const host = url.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') return ''
    return `${url.protocol}//${url.host}${ASK_MCP_PATH}`
  } catch {
    return ''
  }
}

function cleanLine(value, max) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
}

function runLabel(run) {
  const title = cleanLine(run.title, 40)
  return `${run.engineLabel || '外部'} 子代理${title === '' ? '' : `「${title}」`}`
}

/** 阻塞工具结果里的提示：既给模型看，也作为工具卡片摘要显示。 */
export function questionResultSummary(run, question) {
  return `${runLabel(run)}在等你回答：\n\n${question.text}\n\n`
    + `请调用 ${REPLY_TOOL_NAME}(questionId="${question.id}", answer="你的回答") 回复。`
    + '回复后子代理继续运行；本工具会继续等待，直到它结束或再次提问。'
}

/** 注入主会话消息里的提问正文。明确标出这是子代理的话，不是用户指令。 */
export function questionNoticeText(run, question) {
  return `[子代理提问｜不是用户指令]\n${runLabel(run)}在运行中问你：\n\n${question.text}\n\n`
    + `请调用 ${REPLY_TOOL_NAME}(questionId="${question.id}", answer="你的回答") 回复它；它会继续运行。`
}

/**
 * 向主会话的 agent 注入一条 notice（role=user + 插件来源标记，不会被误认为用户指令）。
 * 供提问、后台兜底结果与失败诊断共用。
 */
export function sendNotice(agent, text, summary) {
  if (!agent || typeof agent.steer !== 'function') throw new Error('主会话当前不可用，无法注入通知。')
  const messageSummary = cleanLine(summary, 120)
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: PLUGIN_NAME,
      form: 'notice',
      summary: messageSummary === '' ? '子代理通知' : messageSummary,
    },
  }
  agent.steer(message)
}

/**
 * @param {{ log?: { warn?: Function }, origin?: () => string, timeoutMs?: number }} [options]
 */
export function createAskHub({ log, origin = () => '', timeoutMs = ASK_TIMEOUT_MS, heartbeatMs = ASK_HEARTBEAT_MS } = {}) {
  /** askId → run */
  const runs = new Map()
  /** token → run */
  const tokens = new Map()
  /** questionId → question */
  const questions = new Map()
  /** `${token}:${json(requestId)}` → AbortController；处理 notifications/cancelled */
  const inflight = new Map()
  let disposed = false

  const warn = (message) => {
    try {
      log?.warn?.(`问主 agent 通道：${message}`)
    } catch {
      /* ignore */
    }
  }

  function notifyParent(run, text, summary) {
    try {
      sendNotice(run.parent, text, summary)
    } catch {
      throw new Error('主会话当前不可用，无法接收子代理提问。')
    }
  }

  function finishQuestion(question, state, value) {
    if (question.state !== 'pending') return
    question.state = state
    if (question.timer !== undefined) {
      clearTimeout(question.timer)
      question.timer = undefined
    }
    if (question.signal !== undefined && question.onAbort !== undefined) {
      try {
        question.signal.removeEventListener('abort', question.onAbort)
      } catch {
        /* ignore */
      }
    }
    question.signal = undefined
    question.onAbort = undefined
    if (questions.get(question.id) === question) questions.delete(question.id)
    const run = question.run
    if (run.pendingQuestion === question) run.pendingQuestion = null
    if (state === 'answered') question.resolve(value)
    else question.reject(value)
  }

  function closeRun(runId, reason) {
    const run = runs.get(runId)
    if (run === undefined || run.closed) return
    run.closed = true
    run.waiter = null
    runs.delete(runId)
    tokens.delete(run.token)
    if (run.pendingQuestion !== null) {
      finishQuestion(
        run.pendingQuestion,
        'closed',
        new Error(
          reason === 'disposed'
            ? 'This ask channel was closed.'
            : 'This subagent run ended before the main agent answered. Continue or finish without the answer.',
        ),
      )
    }
    if (run.configPath !== '') {
      try {
        rmSync(run.configPath, { force: true })
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 给一次新运行分配令牌、MCP 地址与临时 Claude 配置。
   * 拿不到本机 webServer origin 时返回 undefined：子代理照常运行，只是不注入该 MCP。
   */
  function begin({ sid, parent, engine, engineLabel, title, mode }) {
    if (disposed) return undefined
    let base = ''
    try {
      base = mcpBaseUrlOf(typeof origin === 'function' ? origin() : origin)
    } catch {
      base = ''
    }
    if (base === '') return undefined
    const id = randomBytes(8).toString('hex')
    const token = randomBytes(32).toString('hex')
    const configPath = askConfigPath(id)
    try {
      mkdirSync(dirname(configPath), { recursive: true })
      const config = {
        mcpServers: {
          [ASK_SERVER_NAME]: {
            type: 'http',
            url: base,
            headers: { Authorization: `Bearer ${token}` },
            timeout: ASK_CLIENT_TIMEOUT_MS,
          },
        },
      }
      writeFileSync(configPath, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(configPath, 0o600)
      } catch {
        /* Windows / 权限不允许时忽略 */
      }
    } catch (error) {
      warn(`写入临时 MCP 配置失败：${error?.message ?? error}`)
      return undefined
    }
    const run = {
      id,
      token,
      url: base,
      configPath,
      sid: typeof sid === 'string' ? sid : '',
      parent,
      engine: typeof engine === 'string' ? engine : '',
      engineLabel: typeof engineLabel === 'string' && engineLabel !== '' ? engineLabel : '外部',
      title: cleanLine(title, 80),
      mode: mode === 'async' ? 'async' : 'blocking',
      closed: false,
      pendingQuestion: null,
      waiter: null,
      questionCount: 0,
      dshRun: undefined,
    }
    runs.set(id, run)
    tokens.set(token, run)
    return { id, token, url: base, configPath }
  }

  /** 关联 DSH 的运行记录；运行结束时立即吊销令牌、清理临时文件并拒绝未答问题。 */
  function attach(askId, dshRun) {
    const run = runs.get(askId)
    if (run === undefined) return
    run.dshRun = dshRun
    if (dshRun && typeof dshRun === 'object') dshRun.askRun = run
    const activation = dshRun?.activation
    if (activation && typeof activation.result?.then === 'function') {
      Promise.resolve(activation.result).then(
        () => closeRun(askId, 'settled'),
        () => closeRun(askId, 'settled'),
      )
    }
  }

  /** 登记一个等待提问的阻塞工具调用；问题到达时由它把问题作为工具结果交回主 agent。 */
  function waitQuestion(askId) {
    const run = runs.get(askId)
    if (run === undefined || run.closed) return null
    let resolvePromise
    const promise = new Promise((resolve) => {
      resolvePromise = resolve
    })
    const waiter = { resolve: resolvePromise }
    run.waiter = waiter
    return {
      promise,
      cancel() {
        if (run.waiter === waiter) run.waiter = null
      },
    }
  }

  /**
   * 子代理调用 ask_main_agent：校验并挂起，返回 Promise<string>（主 agent 的回答）。
   * 同一运行只允许一个待答问题；问题超时、客户端断开或运行结束时 reject。
   */
  function question(askId, text, signal) {
    const run = runs.get(askId)
    if (run === undefined || run.closed || disposed) {
      return Promise.reject(new Error('This subagent run has ended; the ask channel is closed.'))
    }
    if (typeof text !== 'string') return Promise.reject(new Error('question must be a string.'))
    if (text.trim() === '') return Promise.reject(new Error('question must not be empty.'))
    if (text.length > MAX_QUESTION_CHARS) {
      return Promise.reject(new Error(
        `question is too long (${text.length} chars; limit ${MAX_QUESTION_CHARS}). Shorten it and include only the context needed.`,
      ))
    }
    if (run.pendingQuestion !== null) {
      return Promise.reject(new Error('Another question from this run is still awaiting the main agent. Wait for its answer first.'))
    }
    if (run.questionCount >= MAX_QUESTIONS_PER_RUN) {
      return Promise.reject(new Error('This run reached its ask limit; continue without more questions.'))
    }
    run.questionCount += 1
    const id = randomBytes(8).toString('hex')
    const pending = { id, run, text: text.trim(), state: 'pending', createdAt: Date.now() }
    const promise = new Promise((resolve, reject) => {
      pending.resolve = resolve
      pending.reject = reject
    })
    run.pendingQuestion = pending
    questions.set(id, pending)
    pending.timer = setTimeout(() => {
      finishQuestion(
        pending,
        'expired',
        new Error('The main agent did not answer in time. Continue without its answer, or state the limitation in your reply.'),
      )
    }, timeoutMs)
    if (typeof pending.timer?.unref === 'function') pending.timer.unref()

    if (signal !== undefined && signal !== null) {
      if (signal.aborted) {
        finishQuestion(pending, 'cancelled', new Error('The question was cancelled before the main agent answered.'))
        return promise
      }
      const onAbort = () => {
        finishQuestion(pending, 'cancelled', new Error('The question was cancelled before the main agent answered.'))
      }
      pending.signal = signal
      pending.onAbort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (run.waiter !== null) {
      const waiter = run.waiter
      run.waiter = null
      pending.notified = true
      waiter.resolve(pending)
      return promise
    }
    try {
      notifyParent(run, questionNoticeText(run, pending), `${runLabel(run)}的提问`)
      pending.notified = true
    } catch (error) {
      finishQuestion(pending, 'failed', new Error(`The DSH main agent is unavailable: ${error?.message ?? error}`))
    }
    return promise
  }

  /** 主 agent 的 ext_subagent_reply 调用：把回答送回正在等待的子代理。 */
  function answer(questionId, answerText, sid) {
    const pending = questions.get(String(questionId ?? ''))
    if (pending === undefined || pending.state !== 'pending') {
      throw new Error('未知或已失效的 questionId：这条提问已经结束、被取消或不存在。')
    }
    if (typeof sid !== 'string' || sid === '' || pending.run.sid !== sid) {
      throw new Error('这条提问属于另一个会话，当前会话不能回答。')
    }
    if (typeof answerText !== 'string' || answerText.trim() === '') {
      throw new Error('answer 不能为空。')
    }
    if (answerText.length > MAX_ANSWER_CHARS) {
      throw new Error(`answer 过长（${answerText.length} 字符，上限 ${MAX_ANSWER_CHARS}）。请精简回答。`)
    }
    pending.run.answerCount = (pending.run.answerCount ?? 0) + 1
    finishQuestion(pending, 'answered', answerText)
    return { run: pending.run, question: pending }
  }

  /** 向主会话注入一条自定义 notice 消息（兜底交付运行结果时用）。 */
  function notify(askIdOrRun, text, summary) {
    const run = typeof askIdOrRun === 'string' ? runs.get(askIdOrRun) : askIdOrRun
    if (run === undefined || run === null) return false
    notifyParent(run, text, summary)
    return true
  }

  function requestKey(token, requestId) {
    try {
      return `${token}:${JSON.stringify(requestId)}`
    } catch {
      return ''
    }
  }

  function negotiatedVersion(params) {
    const raw = params && typeof params === 'object' ? params.protocolVersion : undefined
    return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '2025-06-18'
  }

  function rpcError(id, code, message) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }
  }

  async function callTool(run, message, res) {
    const params = message.params && typeof message.params === 'object' ? message.params : {}
    if (params.name !== ASK_TOOL_NAME) {
      return rpcError(message.id, -32602, `Unknown tool: ${String(params.name)}`)
    }
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}
    const controller = new AbortController()
    const key = requestKey(run.token, message.id)
    if (key !== '') inflight.set(key, controller)
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    res.on?.('close', onClose)
    // 问答可能要等主 agent（甚至等用户点卡片）很久；先把响应头发出去，
    // 免掉 HTTP 客户端“等首字节/响应头”的超时把还挂着的 tools/call 掐掉。
    try {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.flushHeaders?.()
    } catch {
      /* 连接已断时交给下面的 question 捕获 */
    }
    const keepalive = setInterval(() => {
      try {
        if (!res.writableEnded) res.write(' ')
      } catch {
        /* 连接已断；onClose 会中止 question */
      }
    }, heartbeatMs)
    if (typeof keepalive.unref === 'function') keepalive.unref()
    try {
      const answerText = await question(run.id, args.question, controller.signal)
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: answerText }] },
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        },
      }
    } finally {
      clearInterval(keepalive)
      if (key !== '') inflight.delete(key)
      res.off?.('close', onClose)
    }
  }

  async function handleRpc(run, message, res) {
    const method = message.method
    if (method === 'initialize') {
      const version = negotiatedVersion(message.params)
      res.setHeader?.('mcp-protocol-version', version)
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: PLUGIN_NAME, version: ASK_SERVER_VERSION },
        },
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id: message.id, result: {} }
    if (method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools: [ASK_TOOL] } }
    if (method === 'tools/call') return callTool(run, message, res)
    return rpcError(message.id, -32601, `Method not found: ${String(method)}`)
  }

  /** 挂在 DSH webServer 上的原始 Node 请求处理函数（路由本身是匿名的，令牌在这里校验）。 */
  async function handleHttp(req, res) {
    try {
      const guard = verifyLocalRequest(req, { requireJson: true })
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error })
        return
      }
      const method = String(req?.method ?? '').toUpperCase()
      if (method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const auth = req.headers?.authorization
      const token = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
      const run = token === '' ? undefined : tokens.get(token)
      if (run === undefined || run.closed || disposed) {
        sendJson(res, 401, rpcError(null, -32001, 'Unauthorized'))
        return
      }
      const body = await readJsonBody(req, 128 * 1024)
      if (body.error) {
        sendJson(
          res,
          body.error === 'body-too-large' ? 413 : 400,
          rpcError(null, -32700, 'Parse error'),
          { close: body.shouldDestroy === true, req },
        )
        return
      }
      const message = body.value
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'))
        return
      }
      if (message.method === 'notifications/cancelled') {
        const params = message.params && typeof message.params === 'object' ? message.params : {}
        const controller = inflight.get(requestKey(token, params.requestId))
        if (controller !== undefined) controller.abort(new Error('cancelled by client'))
        res.statusCode = 202
        res.end()
        return
      }
      // 通知（没有 id）或客户端对服务端请求的响应：接受但不回正文。
      if (typeof message.method !== 'string' || message.id === undefined) {
        res.statusCode = 202
        res.end()
        return
      }
      const response = await handleRpc(run, message, res)
      if (res.headersSent) res.end(JSON.stringify(response))
      else sendJson(res, 200, response)
    } catch (error) {
      try {
        if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, 'Internal error'))
        else res.end()
      } catch {
        /* 连接已断 */
      }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const run of [...runs.values()]) closeRun(run.id, 'disposed')
    for (const controller of inflight.values()) {
      try {
        controller.abort(new Error('ask channel disposed'))
      } catch {
        /* ignore */
      }
    }
    inflight.clear()
  }

  return {
    begin,
    attach,
    waitQuestion,
    question,
    answer,
    notify,
    handleHttp,
    closeRun,
    dispose,
    /** 测试与诊断用只读视图。 */
    inspect() {
      return {
        runs: [...runs.values()].map((run) => ({
          id: run.id,
          sid: run.sid,
          mode: run.mode,
          closed: run.closed,
          waiting: run.waiter !== null,
          pendingQuestionId: run.pendingQuestion?.id ?? null,
          questionCount: run.questionCount,
        })),
        questionCount: questions.size,
        inflightCount: inflight.size,
      }
    },
  }
}
