/**
 * shim 会话续接进程级自测：假 agy / Codex / Claude CLI 只实现最小协议，不联网、不调用真实模型。
 * 跑法：node tools/conversation-shim-selftest.mjs
 * Windows 只跳过依赖 POSIX shebang 可执行脚本的 agy 进程级用例；shim-cli 的 Codex / Claude 用例跨平台运行。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeSessionOverride } from '../lib/settings.mjs'
import { readRunDiagnostic } from '../lib/diagnostics.mjs'
import {
  beginConversation,
  readConversation,
  recordConversationSession,
  releaseConversationLease,
  sessionFilePath,
} from '../lib/session-store.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const base = mkdtempSync(join(tmpdir(), 'dsh-conversation-shim-'))
const previousHome = process.env.DSH_HOME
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const runAgyProcessTests = process.platform !== 'win32'
console.log('shim 多会话续接自测')
if (!runAgyProcessTests) {
  console.log('  skip agy shim 进程级用例：Windows 不执行 POSIX shebang 夹具；仍运行 shim-cli Codex/Claude 用例')
}
const home = join(base, 'home')
mkdirSync(home, { recursive: true })
process.env.DSH_HOME = home
writeFileSync(join(home, 'multi-subagent.json'), JSON.stringify({ enabled: true, permission: 'allow', liveLog: false, acpLog: false }), 'utf8')
const stateFile = join(base, 'agy-state.json')
const logFile = join(base, 'agy-log.jsonl')
writeFileSync(stateFile, JSON.stringify({ counter: 0, sessions: [] }), 'utf8')
writeFileSync(logFile, '', 'utf8')
const fakeAgy = join(base, 'fake-agy.cjs')
writeFileSync(
  fakeAgy,
  [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    `const stateFile = ${JSON.stringify(stateFile)}`,
    `const logFile = ${JSON.stringify(logFile)}`,
    "function frame(obj) { const text = JSON.stringify(obj); return 'Content-Length: ' + Buffer.byteLength(text, 'utf8') + '\\r\\n\\r\\n' + text }",
    "function send(obj) { process.stdout.write(frame(obj)) }",
    "const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
    "const writeState = (state) => fs.writeFileSync(stateFile, JSON.stringify(state))",
    "function handle(msg) {",
    "  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, id: msg.id, params: msg.params ?? null }) + '\\n')",
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } }); return }",
    "  if (msg.method === 'session/new') { const state = readState(); state.counter += 1; const id = 'agy-up-' + state.counter; state.sessions.push(id); writeState(state); send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: id } }); return }",
    "  if (msg.method === 'session/load') { const state = readState(); const wanted = msg.params && msg.params.sessionId; if (state.sessions.includes(wanted)) { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: wanted } }); send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: wanted, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HISTORY-REPLAY' } } } }); } else { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session not found: ' + wanted } }); } return }",
    "  if (msg.method === 'session/prompt') { const text = msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text; send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params && msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ANSWER ' + text } } } }); send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }); return }",
    "}",
    "let buffer = Buffer.alloc(0)",
    "process.stdin.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); for (;;) { const head = buffer.indexOf('\\r\\n\\r\\n'); if (head < 0) return; const header = buffer.subarray(0, head).toString('ascii'); const match = /content-length:\\s*(\\d+)/i.exec(header); if (!match) { buffer = buffer.subarray(head + 4); continue } const len = Number(match[1]); if (buffer.length < head + 4 + len) return; const body = buffer.subarray(head + 4, head + 4 + len).toString('utf8'); buffer = buffer.subarray(head + 4 + len); let parsed; try { parsed = JSON.parse(body) } catch { continue } handle(parsed) } })",
  ].join('\n'),
  'utf8',
)
chmodSync(fakeAgy, 0o755)

function readFakeLog() {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}
function readAgyState() {
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}
async function runShim({ sid, conversationId, conversationMode, conversationStrict, prompt = '继续任务', runTag }) {
  writeSessionOverride({
    enabled: true,
    engine: 'antigravity',
    permission: 'allow',
    model: 'follow',
    effort: 'follow',
    sid,
    resume: conversationMode !== 'fresh',
    conversationId,
    conversationMode,
    conversationStrict,
    agyPath: fakeAgy,
    runTag,
  })
  const child = spawn(process.execPath, [join(root, 'lib', 'shim.mjs')], {
    cwd: base,
    env: { ...process.env, DSH_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const messages = []
  let buffer = ''
  let stderr = ''
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line === '') continue
      try {
        messages.push(JSON.parse(line))
      } catch {
        /* ignore non-JSON */
      }
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const waitFor = (predicate, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const hit = messages.find(predicate)
        if (hit !== undefined) {
          clearInterval(timer)
          resolve(hit)
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer)
          reject(new Error(`等待 shim 响应超时；stderr=${stderr}；messages=${JSON.stringify(messages)}`))
        }
      }, 10)
    })
  const writeLine = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  writeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
  writeLine({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: base, mcpServers: [] } })
  const newResponse = await waitFor((message) => message.id === 2)
  let promptResponse
  if (newResponse.error === undefined) {
    writeLine({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: newResponse.result?.sessionId ?? 's', prompt: [{ type: 'text', text: prompt }] },
    })
    promptResponse = await waitFor((message) => message.id === 3)
  }
  await sleep(150)
  child.stdin.end()
  const exit = await Promise.race([exited, sleep(6000).then(() => ({ timeout: true }))])
  if (exit.timeout === true) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
  return { newResponse, promptResponse, messages, stderr }
}

if (runAgyProcessTests) {
await check('fresh 新建 agy 会话并写入对应 conversation_id 记录', async () => {
  const sid = 'sid-shim-one'
  const begun = beginConversation('antigravity', sid, { fresh: true, title: 'shim 会话一' })
  assert.equal(begun.ok, true)
  releaseConversationLease('antigravity', sid, begun.conversationId, begun.leaseToken)
  const before = readFakeLog().length
  const run = await runShim({
    sid,
    conversationId: begun.conversationId,
    conversationMode: 'fresh',
    conversationStrict: false,
    runTag: 'shimfresh01',
  })
  assert.ok(run.newResponse.result, `session/new 应成功：${JSON.stringify(run)}`)
  assert.equal(run.newResponse.result.sessionId, 'agy-up-1')
  assert.equal(run.promptResponse?.result?.stopReason, 'end_turn')
  assert.ok(run.messages.some((message) => message.method === 'session/update' && message.params?.update?.content?.text === 'ANSWER 继续任务'))
  assert.equal(readConversation('antigravity', sid, begun.conversationId)?.sessionId, 'agy-up-1')
  const requests = readFakeLog().slice(before)
  assert.equal(requests.filter((item) => item.method === 'session/new').length, 1)
  assert.equal(requests.filter((item) => item.method === 'session/load').length, 0, 'fresh 不得先 load 旧会话')
})

await check('显式 conversation_id 通过 session/load 精确续接，不新建且不重放历史', async () => {
  const sid = 'sid-shim-one'
  const listed = (await import('../lib/session-store.mjs')).listConversations('antigravity', sid)
  assert.equal(listed.conversations.length, 1)
  const conversationId = listed.conversations[0].conversationId
  const before = readFakeLog().length
  const run = await runShim({
    sid,
    conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    prompt: '接着上次',
    runTag: 'shimresume1',
  })
  assert.ok(run.newResponse.result, `session/new 应被 load 结果满足：${JSON.stringify(run)}`)
  assert.equal(run.newResponse.result.sessionId, 'agy-up-1')
  assert.equal(run.promptResponse?.result?.stopReason, 'end_turn')
  const requests = readFakeLog().slice(before)
  const loads = requests.filter((item) => item.method === 'session/load')
  assert.equal(loads.length, 1)
  assert.equal(loads[0].params.sessionId, 'agy-up-1')
  assert.equal(requests.filter((item) => item.method === 'session/new').length, 0, '显式续接不得发 session/new')
  assert.ok(run.messages.some((message) => message.method === 'session/update' && message.params?.update?.content?.text === 'ANSWER 接着上次'))
  assert.ok(!JSON.stringify(run.messages).includes('HISTORY-REPLAY'), 'load 后的历史重放必须被丢弃')
  assert.equal(readConversation('antigravity', sid, conversationId)?.sessionId, 'agy-up-1', '续接不改变上游会话')
  assert.equal(readAgyState().sessions.length, 1, '没有创建新的上游会话')
})

await check('显式续接不存在/未建立/load 失败的会话直接报错，绝不静默新建或退回最新', async () => {
  const sid = 'sid-shim-one'
  // 1) 注册表里不存在的 conversation_id
  let before = readFakeLog().length
  let counterBefore = readAgyState().counter
  let run = await runShim({
    sid,
    conversationId: 'conv-missing-shim',
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'shimstrict1',
  })
  assert.ok(run.newResponse.error, `不存在的会话应返回错误：${JSON.stringify(run)}`)
  assert.match(run.newResponse.error.message, /没有可续接的上游会话/)
  let requests = readFakeLog().slice(before)
  assert.equal(requests.filter((item) => item.method === 'session/new' || item.method === 'session/load').length, 0)
  assert.equal(readAgyState().counter, counterBefore, '不得创建新上游会话')

  // 2) 记录存在但还没有上游 sessionId（上次新建未启动成功）
  const unstarted = beginConversation('antigravity', sid, { fresh: true, title: '未启动' })
  releaseConversationLease('antigravity', sid, unstarted.conversationId, unstarted.leaseToken)
  before = readFakeLog().length
  counterBefore = readAgyState().counter
  run = await runShim({
    sid,
    conversationId: unstarted.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'shimstrict2',
  })
  assert.ok(run.newResponse.error)
  requests = readFakeLog().slice(before)
  assert.equal(requests.filter((item) => item.method === 'session/new' || item.method === 'session/load').length, 0)
  assert.equal(readAgyState().counter, counterBefore)
  assert.equal(readConversation('antigravity', sid, unstarted.conversationId)?.sessionId, '')

  // 3) 记录里的上游 sessionId 已失效，load 失败
  const broken = beginConversation('antigravity', sid, { fresh: true, title: '失效会话' })
  recordConversationSession('antigravity', sid, broken.conversationId, 'agy-up-missing')
  releaseConversationLease('antigravity', sid, broken.conversationId, broken.leaseToken)
  before = readFakeLog().length
  counterBefore = readAgyState().counter
  run = await runShim({
    sid,
    conversationId: broken.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'shimstrict3',
  })
  assert.ok(run.newResponse.error, `load 失败应返回错误：${JSON.stringify(run)}`)
  assert.match(run.newResponse.error.message, /续接失败/)
  requests = readFakeLog().slice(before)
  assert.equal(requests.filter((item) => item.method === 'session/load').length, 1)
  assert.equal(requests.filter((item) => item.method === 'session/new').length, 0, '显式续接失败后不得退回 session/new')
  assert.equal(readAgyState().counter, counterBefore)
  assert.equal(readConversation('antigravity', sid, broken.conversationId)?.sessionId, 'agy-up-missing', '显式续接失败不销毁原记录')
})

await check('非严格续接（旧 latest 语义）：load 失败仍可回退新会话，并将新上游 ID 记到同一记录', async () => {
  const sid = 'sid-shim-latest'
  const first = beginConversation('antigravity', sid, { fresh: true, title: '旧会话' })
  recordConversationSession('antigravity', sid, first.conversationId, 'agy-up-stale')
  releaseConversationLease('antigravity', sid, first.conversationId, first.leaseToken)
  const other = beginConversation('antigravity', sid, { fresh: true, title: '并行保留会话' })
  recordConversationSession('antigravity', sid, other.conversationId, 'agy-up-keep')
  releaseConversationLease('antigravity', sid, other.conversationId, other.leaseToken)
  // 显式再选回 first，使其成为默认（latest）
  const selected = beginConversation('antigravity', sid, { explicit: true, conversationId: first.conversationId })
  assert.equal(selected.ok, true)
  assert.equal(recordConversationSession('antigravity', sid, first.conversationId, 'agy-up-stale'), true, '模拟 session/load 成功后 first 成为默认')
  releaseConversationLease('antigravity', sid, first.conversationId, selected.leaseToken)
  const before = readFakeLog().length
  const counterBefore = readAgyState().counter
  const run = await runShim({
    sid,
    conversationId: first.conversationId,
    conversationMode: 'resume',
    conversationStrict: false,
    prompt: '回退新会话',
    runTag: 'shimlatest1',
  })
  assert.ok(run.newResponse.result, `非严格 latest 续接失败应回退新会话：${JSON.stringify(run)}`)
  const newUpstream = run.newResponse.result.sessionId
  assert.notEqual(newUpstream, 'agy-up-stale')
  assert.equal(readAgyState().counter, counterBefore + 1)
  const requests = readFakeLog().slice(before)
  assert.equal(requests.filter((item) => item.method === 'session/load').length, 1, '先尝试 load 旧会话')
  assert.equal(requests.filter((item) => item.method === 'session/new').length, 1, '失败后回退 session/new')
  assert.equal(readConversation('antigravity', sid, first.conversationId)?.sessionId, newUpstream)
  assert.equal(readConversation('antigravity', sid, other.conversationId)?.sessionId, 'agy-up-keep', '回退新会话不得丢其他会话')
  const listed = (await import('../lib/session-store.mjs')).listConversations('antigravity', sid)
  assert.equal(listed.conversations.length, 2)
})

await check('读取损坏注册表时 agy shim 的 session/new 返回 JSON-RPC 错误而不是崩溃', async () => {
  const sid = 'sid-shim-agy-corrupt'
  const file = sessionFilePath('antigravity', sid)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{broken', 'utf8')
  const run = await runShim({
    sid,
    conversationId: 'conv-corruptagy0000001',
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'shimcorrupt01',
  })
  assert.ok(run.newResponse.error, '损坏注册表应返回错误：' + JSON.stringify(run))
  assert.match(run.newResponse.error.message, /读取会话注册表失败/)
  const agyDiag = readRunDiagnostic('shimcorrupt01', { consume: false })
  assert.equal(agyDiag?.code, 'CONVERSATION_STORE_ERROR', 'agy shim 的诊断码不应被白名单清空')
})


}

// ── shim-cli（Codex）多会话：用假 Codex CLI 验证参数与严格续接 ─────────────
const codexStateFile = join(base, 'codex-state.json')
const codexLogFile = join(base, 'codex-log.jsonl')
const codexCountFile = join(base, 'codex-count.txt')
writeFileSync(codexStateFile, JSON.stringify({ sessions: [] }), 'utf8')
writeFileSync(codexLogFile, '', 'utf8')
const fakeCodex = join(base, 'fake-codex.cjs')
writeFileSync(
  fakeCodex,
  [
    "const fs = require('node:fs');",
    `const stateFile = ${JSON.stringify(codexStateFile)};`,
    `const logFile = ${JSON.stringify(codexLogFile)};`,
    `const countFile = ${JSON.stringify(codexCountFile)};`,
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');",
    "let count = 0; try { count = Number(fs.readFileSync(countFile, 'utf8')) || 0 } catch {} count += 1; fs.writeFileSync(countFile, String(count));",
    "const resumeIndex = args.indexOf('resume');",
    'const resumeId = resumeIndex >= 0 ? args[args.length - 2] : "";',
    "if (resumeIndex >= 0) { const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (!state.sessions.includes(resumeId)) { process.stderr.write('session not found: ' + resumeId + '\\n'); process.exit(1) } }",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    '  let id = resumeId;',
    '  if (resumeIndex < 0) {',
    "    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));",
    "    id = 'thread-' + count;",
    '    state.sessions.push(id);',
    '    fs.writeFileSync(stateFile, JSON.stringify(state));',
    '  }',
    "  console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));",
    "  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex answer' } }));",
    "  console.log(JSON.stringify({ type: 'turn.completed', usage: { total_tokens: 3 } }));",
    '});',
  ].join('\n'),
  'utf8',
)
function readCodexLog() {
  return readFileSync(codexLogFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}
function readCodexCount() {
  try { return Number(readFileSync(codexCountFile, 'utf8')) || 0 } catch { return 0 }
}
async function runCodexShim({ sid, conversationId, conversationMode, conversationStrict, prompt = '检查项目', runTag }) {
  writeSessionOverride({
    enabled: true,
    engine: 'codex',
    permission: 'allow',
    model: 'follow',
    effort: 'follow',
    sid,
    resume: conversationMode !== 'fresh',
    conversationId,
    conversationMode,
    conversationStrict,
    runTag,
  })
  const child = spawn(process.execPath, [join(root, 'lib', 'shim-cli.mjs'), 'codex'], {
    cwd: base,
    env: { ...process.env, DSH_HOME: home, MULTI_SUBAGENT_CODEX: fakeCodex },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const messages = []
  let buffer = ''
  let stderr = ''
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line === '') continue
      try { messages.push(JSON.parse(line)) } catch { /* ignore */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const waitFor = (predicate, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const hit = messages.find(predicate)
        if (hit !== undefined) { clearInterval(timer); resolve(hit) }
        else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error(`等待 shim-cli 响应超时；stderr=${stderr}；messages=${JSON.stringify(messages)}`)) }
      }, 10)
    })
  const writeLine = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  writeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
  writeLine({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: base, mcpServers: [] } })
  await waitFor((message) => message.id === 2)
  writeLine({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: prompt }] } })
  const promptResponse = await waitFor((message) => message.id === 3)
  await sleep(150)
  child.stdin.end()
  const exit = await Promise.race([exited, sleep(6000).then(() => ({ timeout: true }))])
  if (exit.timeout === true) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
  return { promptResponse, messages, stderr }
}

await check('shim-cli Codex 多会话：fresh 记录 thread_id、显式 resume 传位置参数，严格失败不重试新会话', async () => {
  const sid = 'sid-shim-codex'
  const begun = beginConversation('codex', sid, { fresh: true, title: 'Codex 会话' })
  assert.equal(begun.ok, true)
  releaseConversationLease('codex', sid, begun.conversationId, begun.leaseToken)
  const beforeFresh = readCodexLog().length
  const fresh = await runCodexShim({
    sid,
    conversationId: begun.conversationId,
    conversationMode: 'fresh',
    conversationStrict: false,
    runTag: 'codexfresh01',
  })
  assert.equal(fresh.promptResponse?.result?.stopReason, 'end_turn', `fresh 运行应成功：${JSON.stringify(fresh)}`)
  const threadId = readConversation('codex', sid, begun.conversationId)?.sessionId
  assert.match(threadId, /^thread-\d+$/)
  const freshArgs = readCodexLog().slice(beforeFresh)
  assert.equal(freshArgs.length, 1)
  assert.ok(!freshArgs[0].includes('resume'), 'fresh 不得带 resume')
  assert.ok(freshArgs[0].includes('--json'))

  const beforeResume = readCodexLog().length
  const resumed = await runCodexShim({
    sid,
    conversationId: begun.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'codexresume1',
  })
  assert.equal(resumed.promptResponse?.result?.stopReason, 'end_turn', `显式续接应成功：${JSON.stringify(resumed)}`)
  const resumeArgs = readCodexLog().slice(beforeResume)
  assert.equal(resumeArgs.length, 1)
  assert.ok(resumeArgs[0].includes('resume'))
  assert.equal(resumeArgs[0][resumeArgs[0].length - 2], threadId, 'resume 参数必须是被选会话的 thread_id')
  assert.equal(readConversation('codex', sid, begun.conversationId)?.sessionId, threadId)

  // 记录存在但无效的上游 thread：严格续接应失败且只调用一次 CLI，不回退新建
  const broken = beginConversation('codex', sid, { fresh: true, title: '失效 Codex 会话' })
  recordConversationSession('codex', sid, broken.conversationId, 'thread-does-not-exist')
  releaseConversationLease('codex', sid, broken.conversationId, broken.leaseToken)
  const beforeBroken = readCodexLog().length
  const countBefore = readCodexCount()
  const failed = await runCodexShim({
    sid,
    conversationId: broken.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'codexbroken1',
  })
  assert.equal(failed.promptResponse?.result?.stopReason, 'refusal', `严格续接失败应返回 refusal：${JSON.stringify(failed)}`)
  assert.equal(readCodexCount(), countBefore + 1, '严格续接失败不得再启动一次新会话')
  const brokenArgs = readCodexLog().slice(beforeBroken)
  assert.equal(brokenArgs.length, 1)
  assert.ok(brokenArgs[0].includes('resume'))
  assert.equal(readConversation('codex', sid, broken.conversationId)?.sessionId, 'thread-does-not-exist', '严格失败不销毁原记录')

  // 非严格续接（旧 latest 语义）：坏会话回退新会话，不破坏同注册表其他会话
  const beforeFallbackLog = readCodexLog().length
  const beforeFallbackCount = readCodexCount()
  const fallback = await runCodexShim({
    sid,
    conversationId: broken.conversationId,
    conversationMode: 'resume',
    conversationStrict: false,
    runTag: 'codexfallback1',
  })
  assert.equal(fallback.promptResponse?.result?.stopReason, 'end_turn', `非严格续接应回退成功：${JSON.stringify(fallback)}`)
  const fallbackArgs = readCodexLog().slice(beforeFallbackLog)
  assert.equal(fallbackArgs.length, 2, '先尝试 resume，失败后重试一次新会话')
  assert.ok(fallbackArgs[0].includes('resume'))
  assert.ok(!fallbackArgs[1].includes('resume'), '回退新会话不得再带 resume')
  const fallbackId = readConversation('codex', sid, broken.conversationId)?.sessionId
  assert.match(fallbackId, /^thread-\d+$/, '回退后的新 thread_id 应记回原记录')
  assert.notEqual(fallbackId, 'thread-does-not-exist')
  assert.equal(readCodexCount(), beforeFallbackCount + 2)
  assert.equal(readConversation('codex', sid, begun.conversationId)?.sessionId, threadId, '回退不得破坏其他会话')

  // 没有上游 sessionId 的显式会话：不启动 CLI，直接返回错误
  const unstarted = beginConversation('codex', sid, { fresh: true, title: '未启动 Codex' })
  releaseConversationLease('codex', sid, unstarted.conversationId, unstarted.leaseToken)
  const countUnstarted = readCodexCount()
  const notStarted = await runCodexShim({
    sid,
    conversationId: unstarted.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'codexunstart1',
  })
  assert.ok(notStarted.promptResponse?.error, `未建立上游会话应返回错误：${JSON.stringify(notStarted)}`)
  assert.match(notStarted.promptResponse.error.message, /没有可续接的上游会话/)
  assert.equal(readCodexCount(), countUnstarted, '严格续接未开始会话不得启动 CLI')
})


// ── shim-cli（Claude）多会话：用假 Claude CLI 验证 --resume 与事件写回 ───────────
const claudeStateFile = join(base, 'claude-state.json')
const claudeLogFile = join(base, 'claude-log.jsonl')
const claudeCountFile = join(base, 'claude-count.txt')
writeFileSync(claudeStateFile, JSON.stringify({ sessions: [] }), 'utf8')
writeFileSync(claudeLogFile, '', 'utf8')
const fakeClaude = join(base, 'fake-claude.cjs')
writeFileSync(
  fakeClaude,
  [
    "const fs = require('node:fs');",
    "const stateFile = " + JSON.stringify(claudeStateFile) + ";",
    "const logFile = " + JSON.stringify(claudeLogFile) + ";",
    "const countFile = " + JSON.stringify(claudeCountFile) + ";",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');",
    "let count = 0; try { count = Number(fs.readFileSync(countFile, 'utf8')) || 0 } catch {} count += 1; fs.writeFileSync(countFile, String(count));",
    "const resumeIndex = args.indexOf('--resume');",
    "const resumeId = resumeIndex >= 0 ? args[resumeIndex + 1] || '' : '';",
    "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));",
    "const shouldFail = state.failNext === true;",
    "if (shouldFail) { state.failNext = false; fs.writeFileSync(stateFile, JSON.stringify(state)); }",
    "if (resumeId && !state.sessions.includes(resumeId)) { process.stderr.write('session not found: ' + resumeId + '\\n'); process.exit(1); }",
    "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (chunk) => { input += chunk });",
    "process.stdin.on('end', () => {",
    "  if (shouldFail) {",
    "    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'claude-failed-ghost', result: 'mock failure', errors: ['mock failure'] }));",
    "    return;",
    "  }",
    "  let id = resumeId;",
    "  if (!id) { id = 'claude-session-' + count; state.sessions.push(id); fs.writeFileSync(stateFile, JSON.stringify(state)); }",
    "  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));",
    "  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'claude answer' }] } }));",
    "  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: 'claude answer', usage: { input_tokens: 1, output_tokens: 2 } }));",
    "});",
  ].join('\n'),
  'utf8',
)
function readClaudeLog() {
  return readFileSync(claudeLogFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}
function readClaudeCount() {
  try { return Number(readFileSync(claudeCountFile, 'utf8')) || 0 } catch { return 0 }
}
async function runClaudeShim({ sid, conversationId, conversationMode, conversationStrict, prompt = '检查项目', runTag }) {
  writeSessionOverride({
    enabled: true,
    engine: 'claude',
    permission: 'allow',
    model: 'follow',
    effort: 'follow',
    sid,
    resume: conversationMode !== 'fresh',
    conversationId,
    conversationMode,
    conversationStrict,
    runTag,
  })
  const child = spawn(process.execPath, [join(root, 'lib', 'shim-cli.mjs'), 'claude'], {
    cwd: base,
    env: { ...process.env, DSH_HOME: home, MULTI_SUBAGENT_CLAUDE: fakeClaude },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const messages = []
  let buffer = ''
  let stderr = ''
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line === '') continue
      try { messages.push(JSON.parse(line)) } catch { /* ignore */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const waitFor = (predicate, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const hit = messages.find(predicate)
        if (hit !== undefined) { clearInterval(timer); resolve(hit) }
        else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('等待 shim-cli Claude 响应超时；stderr=' + stderr + '；messages=' + JSON.stringify(messages))) }
      }, 10)
    })
  const writeLine = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  writeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
  writeLine({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: base, mcpServers: [] } })
  await waitFor((message) => message.id === 2)
  writeLine({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: prompt }] } })
  const promptResponse = await waitFor((message) => message.id === 3)
  await sleep(150)
  child.stdin.end()
  const exit = await Promise.race([exited, sleep(6000).then(() => ({ timeout: true }))])
  if (exit.timeout === true) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
  return { promptResponse, messages, stderr }
}

await check('shim-cli Claude 多会话：事件写回 session_id、--resume、严格失败与宽松回退', async () => {
  const sid = 'sid-shim-claude'
  const fresh = beginConversation('claude', sid, { fresh: true, title: 'Claude 会话' })
  assert.equal(fresh.ok, true)
  releaseConversationLease('claude', sid, fresh.conversationId, fresh.leaseToken)
  const freshRun = await runClaudeShim({
    sid,
    conversationId: fresh.conversationId,
    conversationMode: 'fresh',
    conversationStrict: false,
    runTag: 'claudefresh01',
  })
  assert.equal(freshRun.promptResponse?.result?.stopReason, 'end_turn', 'Claude fresh 应成功：' + JSON.stringify(freshRun))
  const sessionId = readConversation('claude', sid, fresh.conversationId)?.sessionId
  assert.match(sessionId, /^claude-session-\d+$/, '应从 system/init 或 result 事件记录 session_id')
  const freshArgs = readClaudeLog()[0]
  assert.ok(!freshArgs.includes('--resume'), 'fresh 不得带 --resume')
  assert.ok(freshRun.messages.some((message) => message.method === 'session/update' && message.params?.update?.content?.text === 'claude answer'), 'Claude 文本应回传 ACP')
  const stateAfterFresh = JSON.parse(readFileSync(claudeStateFile, 'utf8'))
  assert.equal(stateAfterFresh.sessions.length, 1, 'fresh 只应建立一个 Claude 会话')

  const resumeLogStart = readClaudeLog().length
  const resumed = await runClaudeShim({
    sid,
    conversationId: fresh.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'clauderesume1',
  })
  assert.equal(resumed.promptResponse?.result?.stopReason, 'end_turn', 'Claude 显式续接应成功：' + JSON.stringify(resumed))
  const resumeArgs = readClaudeLog().slice(resumeLogStart)[0]
  assert.equal(resumeArgs[resumeArgs.indexOf('--resume') + 1], sessionId, 'Claude 应使用 --resume <session_id>')
  assert.equal(readConversation('claude', sid, fresh.conversationId)?.sessionId, sessionId, '成功续接后 session_id 不变')
  assert.equal(JSON.parse(readFileSync(claudeStateFile, 'utf8')).sessions.length, 1, '显式续接不得新建会话')

  const other = beginConversation('claude', sid, { fresh: true, title: 'Claude 保留会话' })
  recordConversationSession('claude', sid, other.conversationId, 'claude-keep')
  releaseConversationLease('claude', sid, other.conversationId, other.leaseToken)
  const broken = beginConversation('claude', sid, { fresh: true, title: '失效 Claude 会话' })
  recordConversationSession('claude', sid, broken.conversationId, 'claude-missing')
  releaseConversationLease('claude', sid, broken.conversationId, broken.leaseToken)
  const beforeStrict = readClaudeLog().length
  const countBeforeStrict = readClaudeCount()
  const failed = await runClaudeShim({
    sid,
    conversationId: broken.conversationId,
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'claudebroken1',
  })
  assert.equal(failed.promptResponse?.result?.stopReason, 'refusal', 'Claude 严格续接失败应返回 refusal：' + JSON.stringify(failed))
  assert.equal(readClaudeCount(), countBeforeStrict + 1, 'Claude 严格失败不得重试新会话')
  const failedArgs = readClaudeLog().slice(beforeStrict)
  assert.equal(failedArgs.length, 1)
  assert.equal(failedArgs[0][failedArgs[0].indexOf('--resume') + 1], 'claude-missing')
  assert.equal(readConversation('claude', sid, broken.conversationId)?.sessionId, 'claude-missing', 'Claude 严格失败不销毁原记录')

  const beforeFallback = readClaudeLog().length
  const countBeforeFallback = readClaudeCount()
  const fallback = await runClaudeShim({
    sid,
    conversationId: broken.conversationId,
    conversationMode: 'resume',
    conversationStrict: false,
    runTag: 'claudefallback1',
  })
  assert.equal(fallback.promptResponse?.result?.stopReason, 'end_turn', 'Claude 非严格续接应回退成功：' + JSON.stringify(fallback))
  assert.equal(readClaudeCount(), countBeforeFallback + 2, 'Claude 非严格失败后应重试一次新会话')
  const fallbackArgs = readClaudeLog().slice(beforeFallback)
  assert.equal(fallbackArgs.length, 2)
  assert.equal(fallbackArgs[0][fallbackArgs[0].indexOf('--resume') + 1], 'claude-missing')
  assert.ok(!fallbackArgs[1].includes('--resume'), 'Claude 回退后不得再带 --resume')
  const fallbackId = readConversation('claude', sid, broken.conversationId)?.sessionId
  assert.match(fallbackId, /^claude-session-\d+$/, 'Claude 回退的新 session_id 应写回原记录')
  assert.notEqual(fallbackId, 'claude-missing')
  assert.equal(readConversation('claude', sid, fresh.conversationId)?.sessionId, sessionId, 'Claude 回退不得破坏其他会话')
  assert.equal(readConversation('claude', sid, other.conversationId)?.sessionId, 'claude-keep', 'Claude 回退不得丢其他会话')

  // 失败的 result 即使带 session_id 也不得写回/提升默认；fresh 记录仍应为空等待宿主回滚
  const failureConv = beginConversation('claude', sid, { fresh: true, title: 'Claude 失败结果' })
  releaseConversationLease('claude', sid, failureConv.conversationId, failureConv.leaseToken)
  const claudeState = JSON.parse(readFileSync(claudeStateFile, 'utf8'))
  claudeState.failNext = true
  writeFileSync(claudeStateFile, JSON.stringify(claudeState), 'utf8')
  const failedResult = await runClaudeShim({
    sid,
    conversationId: failureConv.conversationId,
    conversationMode: 'fresh',
    conversationStrict: false,
    runTag: 'claudefailresult1',
  })
  assert.equal(failedResult.promptResponse?.result?.stopReason, 'refusal', 'Claude 失败 result 应返回 refusal：' + JSON.stringify(failedResult))
  assert.equal(readConversation('claude', sid, failureConv.conversationId)?.sessionId, '', '失败 result 中的 session_id 不得写入空记录')

  // 注册表损坏：shim-cli 读取失败应返回明确 JSON-RPC 错误，而不是挂起或崩溃
  const corruptSid = 'sid-shim-claude-corrupt'
  const corruptFile = sessionFilePath('claude', corruptSid)
  mkdirSync(dirname(corruptFile), { recursive: true })
  writeFileSync(corruptFile, '{broken', 'utf8')
  const corruptRun = await runClaudeShim({
    sid: corruptSid,
    conversationId: 'conv-corruptclaude0001',
    conversationMode: 'resume',
    conversationStrict: true,
    runTag: 'claudecorrupt1',
  })
  assert.ok(corruptRun.promptResponse?.error, '损坏注册表应返回 JSON-RPC error：' + JSON.stringify(corruptRun))
  assert.match(corruptRun.promptResponse.error.message, /读取会话注册表失败/)
  const claudeDiag = readRunDiagnostic('claudecorrupt1', { consume: false })
  assert.equal(claudeDiag?.code, 'CONVERSATION_STORE_ERROR', 'shim-cli 的诊断码不应被白名单清空')
})



try {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(base, { recursive: true, force: true })
} catch {
  /* ignore */
}
if (failures > 0) {
  console.log(`失败 ${failures} 项`)
  process.exit(1)
}
console.log('全部通过')
