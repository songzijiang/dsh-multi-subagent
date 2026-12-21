/**
 * 子代理问主 agent（MCP ask_main_agent + ext_subagent_reply）自测。
 * 用一个真实的本机 HTTP 小服务跑 MCP 协议，用假的外部子代理运行验证阻塞/后台状态机。
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const testHome = mkdtempSync(join(tmpdir(), 'dsh-ask-selftest-'))
const previousHome = process.env.DSH_HOME
const previousLiveLog = process.env.ANTIGRAVITY_LIVE_LOG
process.env.DSH_HOME = testHome
process.env.ANTIGRAVITY_LIVE_LOG = join(testHome, 'live.log')

const { createAskHub, ASK_TOOL, ASK_TOOL_NAME, MAX_QUESTION_CHARS, questionNoticeText } = await import('../lib/ask-main.mjs')
const { buildExternalLabel, buildExternalName, createSubagentTools } = await import('../lib/delegate.mjs')
const { REPLY_TOOL_NAME } = await import('../lib/identity.mjs')
const {
  askConfigPath,
  clearSessionOverride,
  readSessionOverride,
  writeSessionOverride,
} = await import('../lib/settings.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
async function check(name, body) {
  try {
    await body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.stack ?? error}`)
  }
}

function fakeAgent(sid) {
  const steered = []
  const appended = []
  const events = []
  return {
    agent: {
      session: {
        header: { id: sid },
        snapshotEvents: () => events.slice(),
        append(type, data) {
          const event = { type, data: { ...data } }
          events.push(event)
          appended.push(event)
          return event
        },
      },
      steer(message) {
        steered.push(message)
      },
    },
    steered,
    appended,
    events,
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFakeRuns() {
  const entries = new Map()
  const outcomes = new Map()
  let seq = 0
  return {
    entries,
    outcomes,
    reserve: () => ({ isCancelled: () => false, release() {} }),
    hasActive: () => entries.size > 0,
    add(activation, sid, callId, meta) {
      const id = activation?.childId ?? activation?.name ?? `run-${++seq}`
      entries.set(id, {
        id,
        name: activation?.name ?? id,
        activation,
        startedAt: Date.now(),
        sid,
        callId,
        ...meta,
      })
      return id
    },
    get: (id) => entries.get(id),
    remove: (id) => entries.delete(id),
    finish(id, status, meta = {}) {
      if (outcomes.has(id)) return false
      const run = entries.get(id)
      outcomes.set(id, {
        id,
        status,
        sid: meta.sid ?? run?.sid ?? '',
        title: meta.title ?? run?.title ?? '',
        name: meta.name ?? run?.name ?? '',
        engine: meta.engine ?? run?.engine ?? '',
        mode: meta.mode ?? run?.mode ?? '',
      })
      entries.delete(id)
      return true
    },
    consumeKilled: () => false,
  }
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(5)
  }
}

let rpcSeq = 0
async function rpc(url, method, params, token, options = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (options.authorization !== undefined) headers.authorization = options.authorization
  else if (token !== undefined) headers.authorization = `Bearer ${token}`
  const body = options.body !== undefined
    ? (options.body ?? undefined)
    : JSON.stringify({ jsonrpc: '2.0', id: options.id ?? ++rpcSeq, method, ...(params === undefined ? {} : { params }) })
  return fetch(url, { method: options.method ?? 'POST', headers, body })
}

async function startServer(hub) {
  const server = createServer((req, res) => {
    void hub.handleHttp(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { port, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

console.log('dsh-multi-subagent 问主 agent 自测')

await check('工具定义极简：只有一个工具、无 instructions/resources/prompts', async () => {
  assert.equal(ASK_TOOL.name, 'ask_main_agent')
  assert.ok(JSON.stringify(ASK_TOOL).length < 500, '工具定义超过 500 字符，检查是否携带了多余文案')
  let base = ''
  const hub = createAskHub({ origin: () => base, heartbeatMs: 5 })
  const server = await startServer(hub)
  try {
    base = `http://127.0.0.1:${server.port}`
    const parent = fakeAgent('sid-schema')
    const started = hub.begin({ sid: 'sid-schema', parent: parent.agent, engine: 'codex', engineLabel: 'Codex', title: '小任务', mode: 'async' })
    assert.ok(started)
    const initRes = await rpc(`${started.url}`, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, started.token)
    assert.equal(initRes.status, 200)
    const init = await initRes.json()
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.instructions, undefined)
    assert.equal(init.result.capabilities.tools !== undefined, true)
    assert.equal(init.result.capabilities.resources, undefined)
    assert.equal(init.result.capabilities.prompts, undefined)
    const list = await (await rpc(started.url, 'tools/list', {}, started.token)).json()
    assert.deepEqual(list.result.tools, [ASK_TOOL])
    assert.equal(list.result.tools.length, 1)
    assert.equal(list.result.tools[0].name, ASK_TOOL_NAME)
    assert.equal(list.result.tools[0].outputSchema, undefined)
    const initialized = await rpc(started.url, undefined, undefined, started.token, {
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(initialized.status, 202)
    const ping = await (await rpc(started.url, 'ping', {}, started.token)).json()
    assert.deepEqual(ping.result, {})
    const missing = await rpc(started.url, 'tools/list', {}, undefined)
    assert.equal(missing.status, 401)
    const wrong = await rpc(started.url, 'tools/list', {}, 'a'.repeat(64))
    assert.equal(wrong.status, 401)
    // 通知型请求不需要响应正文
    const notif = await rpc(started.url, 'notifications/cancelled', { requestId: 999 }, started.token)
    assert.equal(notif.status, 202)
    hub.dispose()
    const revoked = await rpc(started.url, 'tools/list', {}, started.token)
    assert.equal(revoked.status, 401)
  } finally {
    hub.dispose()
    await server.close()
  }
})

await check('HTTP MCP：后台运行时提问 → 注入主会话消息 → ext_subagent_reply 回答返回子代理', async () => {
  let base = ''
  const hub = createAskHub({ origin: () => base, heartbeatMs: 5 })
  const server = await startServer(hub)
  try {
    base = `http://127.0.0.1:${server.port}`
    const parent = fakeAgent('sid-http')
    const started = hub.begin({ sid: 'sid-http', parent: parent.agent, engine: 'claude', engineLabel: 'Claude Code', title: '查资料', mode: 'async' })
    assert.ok(started)
    // 配置文件的权限/内容
    const cfg = JSON.parse(readFileSync(started.configPath, 'utf8'))
    assert.equal(cfg.mcpServers.dsh.type, 'http')
    assert.equal(cfg.mcpServers.dsh.url, started.url)
    assert.equal(cfg.mcpServers.dsh.headers.Authorization, `Bearer ${started.token}`)
    assert.ok(cfg.mcpServers.dsh.timeout >= 60 * 60 * 1000)
    if (process.platform !== 'win32') assert.equal(statSync(started.configPath).mode & 0o777, 0o600)
    const callPromise = rpc(started.url, 'tools/call', { name: 'ask_main_agent', arguments: { question: '该用哪种格式？' } }, started.token, { id: 777 })
    await waitFor(() => parent.steered.length === 1, '主会话收到提问注入消息')
    const injected = parent.steered[0]
    assert.equal(injected.role, 'user')
    assert.equal(injected.source.form, 'notice')
    assert.ok(injected.content[0].text.includes('该用哪种格式？'))
    assert.ok(injected.content[0].text.includes('不是用户指令'))
    assert.ok(injected.content[0].text.includes(REPLY_TOOL_NAME))
    const qidMatch = /questionId="([a-f0-9]+)"/.exec(injected.content[0].text)
    assert.ok(qidMatch, '注入消息里必须带 questionId')
    assert.throws(() => hub.answer(qidMatch[1], 'PDF', 'sid-other'), /另一个会话/)
    assert.throws(() => hub.answer(qidMatch[1], '   ', 'sid-http'), /不能为空/)
    // 等几个心跳周期：响应体先写 JSON 合法前导空白，客户端必须仍能解析
    await sleep(20)
    const answered = hub.answer(qidMatch[1], 'PDF', 'sid-http')
    assert.equal(answered.run.id, started.id)
    const callRes = await callPromise
    assert.equal(callRes.status, 200)
    assert.match(callRes.headers.get('content-type') ?? '', /application\/json/)
    const payload = await callRes.json()
    assert.equal(payload.id, 777)
    assert.equal(payload.result.content[0].text, 'PDF')
    assert.equal(payload.result.isError, undefined)
    assert.throws(() => hub.answer(qidMatch[1], '再答一次', 'sid-http'), /已失效/)
    // 第二个问题：这一次用 notifications/cancelled 取消
    const cancelCall = rpc(started.url, 'tools/call', { name: 'ask_main_agent', arguments: { question: '第二个问题？' } }, started.token, { id: 888 })
    await waitFor(() => parent.steered.length === 2, '第二次注入 message')
    const qid2 = /questionId="([a-f0-9]+)"/.exec(parent.steered[1].content[0].text)[1]
    const cancelRes = await rpc(started.url, 'notifications/cancelled', { requestId: 888 }, started.token)
    assert.equal(cancelRes.status, 202)
    const cancelled = await (await cancelCall).json()
    assert.equal(cancelled.result.isError, true)
    assert.match(cancelled.result.content[0].text, /cancelled/i)
    assert.throws(() => hub.answer(qid2, '太迟了', 'sid-http'), /已失效/)
    // 非法工具参数走 isError 而不是把服务搞崩
    const emptyCall = await (await rpc(started.url, 'tools/call', { name: 'ask_main_agent', arguments: { question: '  ' } }, started.token)).json()
    assert.equal(emptyCall.result.isError, true)
    const unknownTool = await (await rpc(started.url, 'tools/call', { name: 'other', arguments: {} }, started.token)).json()
    assert.ok(unknownTool.error && unknownTool.error.code === -32602)
    const missingMethod = await (await rpc(started.url, 'does/not/exist', {}, started.token)).json()
    assert.equal(missingMethod.error.code, -32601)
    const getRes = await rpc(started.url, undefined, undefined, started.token, { method: 'GET', body: null })
    assert.equal(getRes.status, 405)
    hub.dispose()
    assert.equal(existsSync(started.configPath), false, '运行结束后必须删掉含令牌的临时配置')
  } finally {
    hub.dispose()
    await server.close()
  }
})

await check('问题超时 / 重复并发 / 过长 / 断连都正确拒绝', async () => {
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:1', timeoutMs: 40 })
  try {
    const parent = fakeAgent('sid-q')
    const run = hub.begin({ sid: 'sid-q', parent: parent.agent, engine: 'codex', engineLabel: 'Codex', title: 't', mode: 'async' })
    assert.ok(run)
    assert.ok(hub.waitQuestion(run.id))
    const q1 = hub.question(run.id, '  第一个问题？ ')
    const q1Rejected = assert.rejects(q1, /did not answer in time/)
    await waitFor(() => hub.inspect().runs[0]?.waiting === false, 'waiter 被问题消费')
    assert.equal(parent.steered.length, 0, '有阻塞 waiter 时不应重复注入消息')
    await assert.rejects(hub.question(run.id, '第二个问题？'), /still awaiting|still awaiting the main agent|Another question/i)
    await assert.rejects(hub.question(run.id, ''), /must not be empty/)
    await assert.rejects(hub.question(run.id, 'x'.repeat(MAX_QUESTION_CHARS + 1)), /too long/)
    await waitFor(() => hub.inspect().questionCount === 0, '超时清掉 pending question')
    await q1Rejected
    assert.throws(() => hub.answer('nope', 'a', 'sid-q'), /失效/)
    // 客户端断开（AbortSignal）
    const ac = new AbortController()
    const q2 = hub.question(run.id, '会断开的问题？')
    const q2Rejected = assert.rejects(q2, /closed/i)
    // 无 waiter 时注入一条消息并拿到 questionId
    await waitFor(() => parent.steered.length === 1, '等待注入提醒')
    const qid = /questionId="([a-f0-9]+)"/.exec(parent.steered[0].content[0].text)[1]
    hub.dispose()
    await q2Rejected
    assert.throws(() => hub.answer(qid, 'a', 'sid-q'), /失效/)
    ac.abort()
  } finally {
    hub.dispose()
  }
})

await check('会话覆盖：ask 三字段只接受本机 URL 且过期/非法值丢弃；临时配置写到 runtime 目录', async () => {
  const parent = fakeAgent('sid-override')
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:43210' })
  try {
    const run = hub.begin({ sid: 'sid-override', parent: parent.agent, engine: 'claude', engineLabel: 'Claude Code', title: 'x', mode: 'blocking' })
    assert.ok(run)
    assert.equal(run.configPath, askConfigPath(run.id))
    writeSessionOverride({
      enabled: true,
      engine: 'claude',
      sid: 's',
      askUrl: run.url,
      askToken: run.token,
      askId: run.id,
    })
    const read = readSessionOverride()
    assert.equal(read.askUrl, run.url)
    assert.equal(read.askToken, run.token)
    assert.equal(read.askId, run.id)
    // 非本机地址、带 query 的地址均拒绝
    writeSessionOverride({ enabled: true, engine: 'codex', askUrl: 'http://evil.example:1234/api/dsh-multi-subagent/mcp', askToken: run.token, askId: run.id })
    assert.equal(readSessionOverride().askUrl, undefined)
    writeSessionOverride({ enabled: true, engine: 'codex', askUrl: `${run.url}?token=leak`, askToken: run.token, askId: run.id })
    assert.equal(readSessionOverride().askUrl, undefined)
    writeSessionOverride({ enabled: true, engine: 'codex', askUrl: run.url, askToken: 'short', askId: run.id })
    assert.equal(readSessionOverride().askToken, undefined)
    clearSessionOverride()
  } finally {
    hub.dispose()
  }
})

await check('阻塞全流程：ext_subagent 返回 question → ext_subagent_reply 回答 → 继续等待到最终结果', async () => {
  const parent = fakeAgent('sid-block')
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:43211', timeoutMs: 5000 })
  const runs = makeFakeRuns()
  const result = deferred()
  let activationOptions
  let disposed = false
  const activation = { childId: 'child-block', name: 'fake-blocking-run', result: result.promise, dispose: async () => { disposed = true } }
  const subagents = {
    startActivation: async (options) => {
      activationOptions = options
      return activation
    },
  }
  const state = { enabled: true, engine: 'codex', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const noPreflight = { ensure: async () => ({ ran: false }) }
  const tools = createSubagentTools({
    getSubagents: () => subagents,
    store: { forSession: () => state, addUsage() {} },
    runs,
    log: {},
    hub,
    refreshQuota: false,
    preflight: noPreflight,
  })
  try {
    const exec = { agent: parent.agent, callId: 'call-block', signal: new AbortController().signal }
    const first = tools.tool.execute({ title: '阻塞任务', prompt: '做一件事' }, exec)
    await waitFor(() => hub.inspect().runs[0]?.waiting === true, '阻塞等待登记 waiter')
    const askId = hub.inspect().runs[0].id
    assert.equal(activationOptions.delivery, 'caller')
    assert.equal(activationOptions.label, '阻塞任务')
    assert.equal(activationOptions.name, undefined, 'caller 投递不能带 name（core 不支持）')
    assert.ok(readSessionOverride() === undefined, '启动后 override 应被清掉')
    assert.equal(parent.appended.length, 1, '同步任务应补写一条 subagent/catalog')
    const catalog = parent.appended[0]
    assert.equal(catalog.type, 'subagent/catalog')
    assert.deepEqual(Object.keys(catalog.data).sort(), ['childCreatedAt', 'childId', 'label', 'mode', 'name', 'version'])
    assert.equal(catalog.data.version, 3)
    assert.equal(catalog.data.childId, 'child-block')
    assert.equal(catalog.data.mode, 'external')
    assert.equal(catalog.data.label, '阻塞任务')
    assert.match(catalog.data.name, /^codex-[a-f0-9]{6}$/)
    const q1Promise = hub.question(askId, '选 A 还是 B？')
    const questionResult = await first
    assert.equal(questionResult.kind, 'question')
    assert.equal(questionResult.ok, true)
    assert.equal(questionResult.name, 'fake-blocking-run')
    assert.equal(runs.outcomes.has('child-block'), false, '提问/运行中不能记终态')
    assert.match(questionResult.summary, /选 A 还是 B/)
    assert.match(questionResult.summary, /ext_subagent_reply/)
    assert.equal(parent.steered.length, 0, '阻塞模式的提问直接作为工具结果返回，不应再注入消息')
    assert.equal(disposed, false, '提问返回时子代理应继续运行')
    const qid = questionResult.questionId
    const replyPromise = tools.replyTool.execute({ questionId: qid, answer: '选 A' }, exec)
    assert.equal(await q1Promise, '选 A')
    await waitFor(() => hub.inspect().runs[0]?.waiting === true, 'reply 后重新阻塞等待')
    assert.equal(disposed, false)
    // 连续第二问
    const q2Promise = hub.question(askId, '还有第二个问题？')
    const secondQuestion = await replyPromise
    assert.equal(secondQuestion.kind, 'question')
    const secondReply = tools.replyTool.execute({ questionId: secondQuestion.questionId, answer: '是' }, exec)
    assert.equal(await q2Promise, '是')
    result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '最终结果：A' }] })
    const final = await secondReply
    assert.equal(final.ok, true)
    assert.equal(final.kind, 'activation')
    assert.match(final.summary, /最终结果：A/)
    assert.equal(final.engine, 'codex')
    assert.equal(parent.steered.length, 0, '正常工具结果路径不应再发兜底通知')
    assert.equal(runs.entries.size, 0)
    assert.equal(runs.outcomes.get('child-block')?.status, 'done')
    assert.equal(runs.outcomes.get('child-block')?.title, '阻塞任务')
    assert.equal(hub.inspect().runs.length, 0)
  } finally {
    hub.dispose()
    result.resolve({ stopReason: 'aborted', output: [] })
  }
})

await check('后台全流程：无 waiter 时用 steer 注入提问，reply 立即返回，子代理拿到答案', async () => {
  const parent = fakeAgent('sid-async')
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:43212', timeoutMs: 5000 })
  const runs = makeFakeRuns()
  const result = deferred()
  const activation = { name: 'fake-async-run', result: result.promise, dispose: async () => {} }
  const state = { enabled: true, engine: 'claude', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const tools = createSubagentTools({
    getSubagents: () => ({
      getProvider: (name) => ({ name }),
      startActivation: async () => activation,
    }),
    store: { forSession: () => state, addUsage() {} },
    runs,
    log: {},
    hub,
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  try {
    const exec = { agent: parent.agent, callId: 'call-async', signal: new AbortController().signal }
    const started = await tools.tool.execute({ title: '后台任务', prompt: '后台做一件事', background: true }, exec)
    assert.equal(started.kind, 'activation')
    assert.match(started.summary, /后台执行/)
    assert.match(started.summary, /ask_main_agent/)
    assert.equal(hub.inspect().runs.length, 1)
    const askId = hub.inspect().runs[0].id
    const answerPromise = hub.question(askId, '后台问一下：要详细版吗？')
    await waitFor(() => parent.steered.length === 1, '主会话收到后台提问')
    const qid = /questionId="([a-f0-9]+)"/.exec(parent.steered[0].content[0].text)[1]
    const reply = await tools.replyTool.execute({ questionId: qid, answer: '要详细版' }, exec)
    assert.equal(reply.kind, 'answered')
    assert.match(reply.summary, /已把回答转给 Claude Code 子代理/)
    assert.equal(await answerPromise, '要详细版')
    assert.equal(parent.steered.length, 1, 'reply 在后台模式下不应再注入消息')
    result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '后台最终结果' }] })
    await waitFor(() => runs.entries.size === 0 && hub.inspect().runs.length === 0, '后台运行结算并清理')
    assert.equal(runs.outcomes.get('fake-async-run')?.status, 'done')
    assert.equal(parent.steered.length, 1)
  } finally {
    hub.dispose()
    result.resolve({ stopReason: 'aborted', output: [] })
  }
})

await check('阻塞返回问题后没人再等结果：子代理自行结束时用消息把最终结果交给主会话', async () => {
  const parent = fakeAgent('sid-orphan')
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:43213', timeoutMs: 5000 })
  const runs = makeFakeRuns()
  const result = deferred()
  const activation = { name: 'fake-orphan', result: result.promise, dispose: async () => {} }
  const state = { enabled: true, engine: 'codex', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const tools = createSubagentTools({
    getSubagents: () => ({ startActivation: async () => activation }),
    store: { forSession: () => state, addUsage() {} },
    runs,
    log: {},
    hub,
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  try {
    const exec = { agent: parent.agent, callId: 'call-orphan', signal: new AbortController().signal }
    const first = tools.tool.execute({ title: '兜底任务', prompt: '做一件事' }, exec)
    await waitFor(() => hub.inspect().runs[0]?.waiting === true, '等待阻塞 waiter')
    const askId = hub.inspect().runs[0].id
    const answerPromise = hub.question(askId, '你还在吗？')
    const answerRejected = assert.rejects(answerPromise, /ended before the main agent answered/)
    const questionResult = await first
    assert.equal(questionResult.kind, 'question')
    // 不回复；子代理因工具断开等原因自己结束了
    result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '兜底结果：我还在' }] })
    await answerRejected
    await waitFor(() => parent.steered.length === 1, '主会话收到兜底结果通知')
    assert.match(parent.steered[0].content[0].text, /兜底结果：我还在/)
    assert.ok(parent.steered[0].content[0].text.includes('不是用户指令'))
    await waitFor(() => runs.entries.size === 0 && hub.inspect().runs.length === 0, '兜底后清理')
  } finally {
    hub.dispose()
    result.resolve({ stopReason: 'aborted', output: [] })
  }
})

await check('reply 的错误输入返回可读失败且不影响通道', async () => {
  const parent = fakeAgent('sid-reply-err')
  const hub = createAskHub({ origin: () => 'http://127.0.0.1:43214', timeoutMs: 5000 })
  const tools = createSubagentTools({
    getSubagents: () => undefined,
    store: { forSession: () => ({}) },
    runs: makeFakeRuns(),
    log: {},
    hub,
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  try {
    const exec = { agent: parent.agent, callId: 'x', signal: new AbortController().signal }
    const missing = await tools.replyTool.execute({ questionId: '', answer: 'x' }, exec)
    assert.equal(missing.ok, false)
    const unknown = await tools.replyTool.execute({ questionId: 'abcdef0123456789', answer: 'x' }, exec)
    assert.equal(unknown.ok, false)
    assert.match(unknown.summary, /无法回答/)
    const run = hub.begin({ sid: 'sid-reply-err', parent: parent.agent, engine: 'codex', engineLabel: 'Codex', title: 'x', mode: 'async' })
    const q = hub.question(run.id, '问题？')
    await waitFor(() => parent.steered.length === 1, '拿到 questionId')
    const qid = /questionId="([a-f0-9]+)"/.exec(parent.steered[0].content[0].text)[1]
    const tooLong = await tools.replyTool.execute({ questionId: qid, answer: 'x'.repeat(8001) }, exec)
    assert.equal(tooLong.ok, false)
    const ok = await tools.replyTool.execute({ questionId: qid, answer: '简洁回答' }, exec)
    assert.equal(ok.ok, true)
    assert.equal(await q, '简洁回答')
  } finally {
    hub.dispose()
  }
})

await check('外部子代理显示名与 agent name：中文、混排、超长、特殊字符、引擎前缀', async () => {
  const nameRe = /^[a-z][a-z0-9-]{0,31}$/
  assert.equal(buildExternalLabel('  修复\n登录  ', 'Antigravity'), '修复 登录')
  assert.equal(buildExternalLabel('', 'Antigravity'), 'Antigravity')
  assert.equal(buildExternalLabel('   ', ''), 'subagent')
  assert.equal(Array.from(buildExternalLabel('长'.repeat(80), 'X')).length, 40)
  assert.ok(buildExternalLabel('长'.repeat(80), 'X').endsWith('…'))
  assert.equal(buildExternalName('antigravity', '只有中文', 'AbCd12'), 'agy-abcd12')
  assert.equal(buildExternalName('codex', '修复 Login Bug!', 'a1b2c3'), 'codex-login-bug-a1b2c3')
  for (const [engine, title] of [
    ['antigravity', '只有中文'],
    ['codex', 'Very Long '.repeat(10)],
    ['claude', 'lead'],
    ['antigravity', 'API/CLI 修复（第三轮）'],
    ['unknown', 'x'],
  ]) {
    const name = buildExternalName(engine, title, 'abcdef')
    assert.ok(nameRe.test(name), `非法 agent name：${name}`)
    assert.ok(name.length <= 32)
    assert.notEqual(name, 'lead')
  }
  assert.match(buildExternalName('antigravity', 'x', '!!!'), nameRe, '非法 entropy 也要产出合法名字')
  assert.notEqual(buildExternalName('antigravity', 'x', '000001'), buildExternalName('antigravity', 'x', '000002'))
})

await check('后台外部子代理：label=任务名，name=合法短名，同名冲突换后缀重试且不提前清覆盖文件', async () => {
  const parent = fakeAgent('sid-name-retry')
  const runs = makeFakeRuns()
  const result = deferred()
  const seen = []
  const overridesDuringStart = []
  const subagents = {
    startActivation: async (options) => {
      seen.push(options)
      overridesDuringStart.push(readSessionOverride())
      if (seen.length === 1) {
        const error = new Error('agent name is already used by another subagent you created; choose another name')
        error.code = 'DUPLICATE_AGENT_NAME'
        throw error
      }
      return { name: options.name, result: result.promise, dispose: async () => {} }
    },
  }
  const state = { enabled: true, engine: 'codex', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const tools = createSubagentTools({
    getSubagents: () => subagents,
    store: { forSession: () => state, addUsage() {} },
    runs,
    log: {},
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  try {
    const exec = { agent: parent.agent, callId: 'call-name-retry', signal: new AbortController().signal }
    const started = await tools.tool.execute({ title: '  Repair   Login \n flow  ', prompt: '后台做一件事', background: true }, exec)
    assert.equal(started.kind, 'activation')
    assert.equal(seen.length, 2, '同名冲突后应重试一次')
    for (const options of seen) {
      assert.equal(options.delivery, 'parent')
      assert.equal(options.label, 'Repair Login flow')
      assert.match(options.name, /^codex-repair-login-flow-[a-f0-9]{6}$/)
    }
    assert.notEqual(seen[0].name, seen[1].name, '重试必须换一个后缀')
    assert.equal(started.name, seen[1].name, '结构化 name 仍是 DSH core 的 activation.name')
    assert.match(started.summary, /Repair Login flow/)
    assert.ok(started.summary.includes(seen[1].name))
    for (const override of overridesDuringStart) assert.equal(override?.enabled, true, '重试期间会话覆盖文件必须仍然存在')
    assert.equal(readSessionOverride(), undefined, '启动结束后覆盖文件应被清掉')
    const entry = [...runs.entries.values()][0]
    assert.equal(entry.title, 'Repair Login flow', '面板用的运行记录标题要规整成单行任务名')
    assert.equal(entry.name, seen[1].name)
    result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    await waitFor(() => runs.entries.size === 0, '后台运行结算清理')
  } finally {
    clearSessionOverride()
    result.resolve({ stopReason: 'aborted', output: [] })
  }
})

await check('同步终态归类：无文本/异常→failed，aborted→canceled，并继续补写 catalog', async () => {
  const state = { enabled: true, engine: 'codex', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const cases = [
    { tag: 'empty', makeResult: () => Promise.resolve({ stopReason: 'completed', output: [] }), expected: 'failed', kind: 'handoff' },
    { tag: 'aborted', makeResult: () => Promise.resolve({ stopReason: 'aborted', output: [] }), expected: 'canceled', kind: 'cancelled' },
    { tag: 'reject', makeResult: () => Promise.reject(new Error('boom')), expected: 'failed', kind: 'handoff' },
  ]
  for (const item of cases) {
    const parent = fakeAgent(`sid-${item.tag}`)
    const runs = makeFakeRuns()
    const childId = `child-${item.tag}`
    const tools = createSubagentTools({
      getSubagents: () => ({
        startActivation: async (options) => ({
          childId,
          name: options.name ?? `agent-${item.tag}`,
          result: item.makeResult(),
          dispose: async () => {},
        }),
      }),
      store: { forSession: () => state, addUsage() {} },
      runs,
      log: {},
      refreshQuota: false,
      preflight: { ensure: async () => ({ ran: false }) },
    })
    const result = await tools.tool.execute(
      { title: `终态归类 ${item.tag}`, prompt: '做一件事' },
      { agent: parent.agent, callId: `call-${item.tag}`, signal: new AbortController().signal },
    )
    assert.equal(result.kind, item.kind, item.tag)
    assert.equal(runs.outcomes.get(childId)?.status, item.expected, item.tag)
    assert.equal(parent.appended.length, 1, `${item.tag}: 同步任务仍要有 catalog 行`)
    assert.equal(parent.appended[0].data.childId, childId)
  }
})

await check('provider 未注册：明确提示缺少 ACP 包，不启动子代理也不写会话覆盖', async () => {
  const parent = fakeAgent('sid-missing-provider')
  const warnings = []
  const state = { enabled: true, engine: 'antigravity', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  let started = 0
  const tools = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => undefined,
      startActivation: async () => {
        started += 1
        throw new Error('should not start')
      },
    }),
    store: { forSession: () => state, addUsage() {} },
    runs: makeFakeRuns(),
    log: { warn: (message) => warnings.push(String(message)), info() {} },
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  clearSessionOverride()
  try {
    const result = await tools.tool.execute(
      { title: '缺少 ACP 依赖', prompt: '做一件事' },
      { agent: parent.agent, callId: 'call-missing-provider', signal: new AbortController().signal },
    )
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'handoff')
    assert.match(result.reason, /ACP provider "antigravity" 未注册/)
    assert.ok(result.reason.includes('@deepseek-ai/dsh-subagent-acp'))
    assert.ok(result.summary.includes('@deepseek-ai/dsh-subagent-acp'))
    assert.equal(started, 0, 'provider 未注册时不应调用 startActivation')
    assert.equal(readSessionOverride(), undefined, 'provider 未注册不应写会话覆盖')
    assert.ok(warnings.some((line) => line.includes('@deepseek-ai/dsh-subagent-acp')))
  } finally {
    clearSessionOverride()
  }
})

await check('startActivation 报 provider 未注册：保留原始错误并补上可操作诊断', async () => {
  const parent = fakeAgent('sid-provider-start-error')
  const state = { enabled: true, engine: 'antigravity', permission: 'reject', model: 'follow', codexModel: 'follow', codexEffort: 'follow', claudeModel: 'follow', claudeEffort: 'follow', promptPreset: 'balanced', customPrompt: '' }
  const tools = createSubagentTools({
    getSubagents: () => ({
      startActivation: async () => {
        throw new Error('no subagent provider registered for "antigravity"')
      },
    }),
    store: { forSession: () => state, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: { ensure: async () => ({ ran: false }) },
  })
  clearSessionOverride()
  try {
    const result = await tools.tool.execute(
      { title: 'provider 注册竞态', prompt: '做一件事' },
      { agent: parent.agent, callId: 'call-provider-start-error', signal: new AbortController().signal },
    )
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'handoff')
    assert.match(result.reason, /ACP provider "antigravity" 未注册/)
    assert.ok(result.reason.includes('@deepseek-ai/dsh-subagent-acp'))
    assert.match(result.reason, /原始错误：no subagent provider registered/)
  } finally {
    clearSessionOverride()
  }
})

try {
  rmSync(testHome, { recursive: true, force: true })
} catch {
  /* ignore */
}
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome
if (previousLiveLog === undefined) delete process.env.ANTIGRAVITY_LIVE_LOG
else process.env.ANTIGRAVITY_LIVE_LOG = previousLiveLog

if (failures > 0) {
  console.log(`\n失败 ${failures} 项`)
  process.exitCode = 1
} else {
  console.log('\n全部通过')
}
