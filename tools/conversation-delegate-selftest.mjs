/**
 * ext_subagent 多会话行为自测：mock ACP/agent，只在临时 DSH_HOME 写状态，不启动真实 CLI。
 * 跑法：node tools/conversation-delegate-selftest.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSubagentTools } from '../lib/delegate.mjs'
import { CONVERSATIONS_TOOL_NAME, REPLY_TOOL_NAME, STATUS_TOOL_NAME, TOOL_NAME } from '../lib/identity.mjs'
import { createOutcomeStore } from '../lib/outcomes.mjs'
import { readSessionOverride } from '../lib/settings.mjs'
import { writeRunDiagnostic } from '../lib/diagnostics.mjs'
import {
  beginConversation,
  conversationLeaseOwner,
  listConversations,
  readConversation,
  recordConversationSession,
  releaseConversationLease,
  sessionFilePath,
} from '../lib/session-store.mjs'
import { createStatusTool } from '../lib/status.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const base = mkdtempSync(join(tmpdir(), 'dsh-conversation-delegate-'))
const previousHome = process.env.DSH_HOME
let homeIndex = 0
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
function freshHome() {
  homeIndex += 1
  const dir = join(base, `home-${homeIndex}`)
  mkdirSync(dir, { recursive: true })
  process.env.DSH_HOME = dir
  return dir
}
async function waitFor(condition, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`等待超时：${label}`)
}
function createMockRuns() {
  const active = new Map()
  const finished = []
  let seq = 0
  let cancelCheck = () => false
  return {
    active,
    finished,
    setCancelCheck(fn) { cancelCheck = fn },
    reserve() {
      return { isCancelled: () => cancelCheck() === true, release() {} }
    },
    hasActive() {
      return false
    },
    add(activation, sid, callId, meta = {}) {
      const id = activation.childId ?? `run-${++seq}`
      active.set(id, {
        id,
        name: activation.name,
        activation,
        sid,
        callId,
        startedAt: Date.now(),
        ...meta,
      })
      return id
    },
    get(id) {
      return active.get(id)
    },
    remove(id) {
      active.delete(id)
    },
    finish(id, status, meta = {}) {
      finished.push({ id, status, meta })
      active.delete(id)
      return true
    },
    consumeKilled() {
      return false
    },
    list(sid = '') {
      return [...active.values()].filter((run) => sid === '' || run.sid === sid).map((run) => ({ ...run }))
    },
    offsets() {
      return []
    },
  }
}

function createHarness({ engine = 'antigravity', permission = 'allow', deferResults = false, preflight = false } = {}) {
  const state = {
    enabled: true,
    engine,
    permission,
    model: 'follow',
    codexModel: 'follow',
    codexEffort: 'follow',
    claudeModel: 'follow',
    claudeEffort: 'follow',
  }
  const starts = []
  const pendingResults = []
  const runs = createMockRuns()
  const log = { info() {}, warn() {} }
  let seq = 0
  let callSeq = 0
  const harness = {
    state,
    starts,
    runs,
    log,
    failNextStart: false,
    // 让下一次 startActivation 成功但模拟上游运行期失败（用于 activation.result 阶段）
    skipRecordNext: false,
    nextResult: null,
    diagnosticNext: null,
    // 模拟 startActivation 返回后、进入运行前被手动取消
    cancelOnStart: false,
    cancelStarted: false,
    releaseAll() {
      for (const resolve of pendingResults.splice(0)) resolve()
    },
  }
  const mockSubagents = {
    getProvider: (name) => ({ name }),
    startActivation: async (options) => {
      const override = readSessionOverride()
      starts.push({ options, override })
      if (override === undefined) throw new Error('会话覆盖文件缺失')
      if (harness.failNextStart) {
        harness.failNextStart = false
        throw new Error('mock start failure')
      }
      if (harness.skipRecordNext === true) {
        harness.skipRecordNext = false
      } else if (override.conversationId) {
        const upstreamId = `up-${override.conversationId}-${++seq}`
        recordConversationSession(override.engine, override.sid, override.conversationId, upstreamId)
      }
      if (harness.diagnosticNext !== null) {
        writeRunDiagnostic(override.runTag, harness.diagnosticNext)
        harness.diagnosticNext = null
      }
      if (harness.cancelOnStart === true) harness.cancelStarted = true
      const output = [{ type: 'text', text: `done:${override.conversationId}` }]
      const finalValue = harness.nextResult === null ? { stopReason: 'completed', output } : harness.nextResult
      harness.nextResult = null
      const result = deferResults
        ? new Promise((resolve) => pendingResults.push(() => resolve(finalValue)))
        : Promise.resolve(finalValue)
      return {
        childId: `child-${++seq}`,
        name: options.name ?? `agy-${seq}`,
        result,
        dispose: async () => {},
      }
    },
  }
  harness.tools = createSubagentTools({
    getSubagents: () => mockSubagents,
    store: { forSession: () => state, addUsage() {} },
    runs,
    log,
    preflight,
    refreshQuota: false,
  })
  harness.execFor = (sid, extra = {}) => ({
    agent: { session: { header: { id: sid } } },
    callId: `call-${++callSeq}`,
    signal: new AbortController().signal,
    ...extra,
  })
  harness.call = (sid, args, extra = {}) =>
    harness.tools.tool.execute({ title: '测试任务', prompt: '做一件事', ...args }, harness.execFor(sid, extra))
  harness.list = (sid) => harness.tools.conversationsTool.execute({}, harness.execFor(sid))
  runs.setCancelCheck(() => harness.cancelStarted === true)
  return harness
}

console.log('ext_subagent 多会话自测')

await check('工具 schema：conversation_id 参数、返回字段与列表工具', async () => {
  freshHome()
  const harness = createHarness()
  const delegate = harness.tools.tool
  assert.equal(delegate.name, TOOL_NAME)
  assert.ok(delegate.description.includes(CONVERSATIONS_TOOL_NAME), '主工具描述应指向列表工具')
  assert.ok(delegate.parameters.properties.conversation_id, '必须声明 conversation_id 参数')
  assert.equal(delegate.parameters.properties.conversation_id.type, 'string')
  assert.match(delegate.parameters.properties.conversation_id.description, /ext_subagent_conversations/)
  assert.match(delegate.parameters.properties.conversation_id.description, /不会退回默认/)
  assert.match(delegate.parameters.properties.fresh.description, /互斥/)
  assert.equal(delegate.parameters.properties.fresh.type, 'boolean')
  assert.ok(delegate.parameters.properties.prompt && delegate.parameters.properties.title && delegate.parameters.properties.cwd)
  assert.ok(delegate.parameters.properties.background)
  assert.equal(delegate.parameters.properties.model.type, 'string')
  assert.match(delegate.parameters.properties.model.description, /省略继承/)
  assert.deepEqual(delegate.parameters.properties.permission.enum, ['allow', 'reject'])
  assert.match(delegate.parameters.properties.permission.description, /reject.*不能提升为 allow/)
  assert.equal(delegate.parameters.properties.effort.type, 'string')
  assert.match(delegate.parameters.properties.effort.description, /Antigravity/)
  assert.ok(delegate.output.schema.properties.conversation_id)
  assert.equal(harness.tools.replyTool.name, REPLY_TOOL_NAME)
  const listTool = harness.tools.conversationsTool
  assert.equal(listTool.name, CONVERSATIONS_TOOL_NAME)
  assert.equal(CONVERSATIONS_TOOL_NAME, 'ext_subagent_conversations')
  assert.match(listTool.description, /只返回当前 DSH 会话|不返回其他 DSH 会话/)
  assert.equal(listTool.parameters.additionalProperties, false)
})

await check('单次 model / effort / permission：覆盖继承、follow 与权限上限、不指定语义', async () => {
  freshHome()
  const codex = createHarness({ engine: 'codex', permission: 'allow' })
  codex.state.codexModel = 'gpt-5-codex'
  codex.state.codexEffort = 'low'
  const sid = 'sid-overrides'
  const overridden = await codex.call(sid, {
    fresh: true,
    title: '覆盖',
    model: 'gpt-5-codex-mini',
    effort: 'high',
    permission: 'reject',
  })
  assert.equal(overridden.ok, true, overridden.summary)
  assert.equal(codex.starts[0].override.model, 'gpt-5-codex-mini')
  assert.equal(codex.starts[0].override.effort, 'high')
  assert.equal(codex.starts[0].override.permission, 'reject')
  assert.equal(codex.state.codexModel, 'gpt-5-codex', '单次 model 不写回会话设置')
  assert.equal(codex.state.codexEffort, 'low')
  assert.equal(codex.state.permission, 'allow')
  const record = readConversation('codex', sid, overridden.conversation_id)
  assert.ok(record)
  for (const key of ['model', 'permission', 'effort']) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, key), false, `会话记录不得写入单次 ${key}`)
  }
  const inherited = await codex.call(sid, { fresh: true, title: '继承' })
  assert.equal(inherited.ok, true, inherited.summary)
  assert.equal(codex.starts[1].override.model, 'gpt-5-codex')
  assert.equal(codex.starts[1].override.effort, 'low')
  assert.equal(codex.starts[1].override.permission, 'allow')
  const defaults = await codex.call(sid, { fresh: true, title: '引擎默认', model: 'follow', effort: 'follow' })
  assert.equal(defaults.ok, true, defaults.summary)
  assert.equal(codex.starts[2].override.model, 'follow')
  assert.equal(codex.starts[2].override.effort, 'follow')

  // 会话权限为仅审阅时，单次调用不能提升为 allow，且参数错误不得启动或创建会话。
  const rejected = createHarness({ engine: 'codex', permission: 'reject' })
  const escalated = await rejected.call('sid-perm-reject', { fresh: true, permission: 'allow' })
  assert.equal(escalated.ok, false)
  assert.equal(escalated.diagnosis.code, 'INVALID_REQUEST')
  assert.equal(rejected.starts.length, 0, '被拒绝的权限提升不得启动 CLI')
  assert.equal((await rejected.list('sid-perm-reject')).conversations.length, 0, '参数错误不得创建会话记录')
  const enforced = await rejected.call('sid-perm-reject', { fresh: true, permission: 'reject' })
  assert.equal(enforced.ok, true, enforced.summary)
  assert.equal(rejected.starts[0].override.permission, 'reject')

  // 设置为“不指定”时由单次调用决定；调用也不传时按 reject 处理。
  const unspecified = createHarness({ engine: 'codex', permission: 'unspecified' })
  const sidUnspecified = 'sid-perm-unspecified'
  const unspecifiedDefault = await unspecified.call(sidUnspecified, { fresh: true, title: '未声明' })
  assert.equal(unspecifiedDefault.ok, true, unspecifiedDefault.summary)
  assert.equal(unspecified.starts[0].override.permission, 'reject')
  const specifiedAllow = await unspecified.call(sidUnspecified, { fresh: true, title: '单次允许', permission: 'allow' })
  assert.equal(specifiedAllow.ok, true, specifiedAllow.summary)
  assert.equal(unspecified.starts[1].override.permission, 'allow')
  const specifiedReject = await unspecified.call(sidUnspecified, { fresh: true, title: '单次拒绝', permission: 'reject' })
  assert.equal(specifiedReject.ok, true, specifiedReject.summary)
  assert.equal(unspecified.starts[2].override.permission, 'reject')

  // 非法参数必须在写会话/启动之前报 INVALID_REQUEST。
  const invalid = createHarness({ engine: 'codex', permission: 'allow' })
  for (const bad of [
    { model: '../evil' },
    { model: '' },
    { model: null },
    { model: '   ' },
    { model: 123 },
    { effort: 'ultra' },
    { effort: '' },
    { effort: null },
    { effort: '   ' },
    { effort: false },
    { permission: 'admin' },
    { permission: 'unspecified' },
    { permission: null },
    { permission: '   ' },
    { permission: {} },
  ]) {
    const result = await invalid.call('sid-invalid', { fresh: true, ...bad })
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.equal(result.diagnosis.code, 'INVALID_REQUEST', JSON.stringify(bad))
  }
  assert.equal(invalid.starts.length, 0, '非法参数不得启动 CLI')
  assert.equal((await invalid.list('sid-invalid')).conversations.length, 0, '非法参数不得创建会话记录')

  // 对已有 conversation_id 传非法单次参数：不改默认会话、不占租约、不再启动。
  const existing = createHarness({ engine: 'codex', permission: 'allow' })
  const first = await existing.call('sid-invalid-existing', { fresh: true, title: '已有会话' })
  assert.equal(first.ok, true, first.summary)
  await waitFor(
    () => conversationLeaseOwner('codex', 'sid-invalid-existing', first.conversation_id) === undefined,
    3000,
    '首个租约释放',
  )
  const beforeInvalid = await existing.list('sid-invalid-existing')
  const badExisting = await existing.call('sid-invalid-existing', {
    conversation_id: first.conversation_id,
    title: '非法覆盖',
    model: null,
  })
  assert.equal(badExisting.ok, false)
  assert.equal(badExisting.diagnosis.code, 'INVALID_REQUEST')
  assert.equal(existing.starts.length, 1, '非法参数不得为已有会话再启动')
  const afterInvalid = await existing.list('sid-invalid-existing')
  assert.equal(afterInvalid.conversations.length, beforeInvalid.conversations.length)
  assert.equal(afterInvalid.default_conversation_id, first.conversation_id)
  assert.equal(afterInvalid.conversations[0].last_used_at, beforeInvalid.conversations[0].last_used_at)
  assert.equal(conversationLeaseOwner('codex', 'sid-invalid-existing', first.conversation_id), undefined)

  // Antigravity 的强度包含在模型 ID 中：可单次覆盖模型，但不能单独传具体 effort。
  const agy = createHarness({ engine: 'antigravity', permission: 'allow' })
  agy.state.model = 'gemini-4-neon-medium'
  const agyModel = await agy.call('sid-agy', {
    fresh: true,
    model: 'gemini-4-carbon-high',
    effort: 'follow',
  })
  assert.equal(agyModel.ok, true, agyModel.summary)
  assert.equal(agy.starts[0].override.model, 'gemini-4-carbon-high')
  assert.equal(agy.starts[0].override.effort, 'follow')
  assert.equal(agy.state.model, 'gemini-4-neon-medium', '单次 model 不写回会话设置')
  const agyBad = await agy.call('sid-agy', { effort: 'high' })
  assert.equal(agyBad.ok, false)
  assert.equal(agyBad.diagnosis.code, 'INVALID_REQUEST')
  assert.match(agyBad.summary, /Antigravity/)
  assert.equal(agy.starts.length, 1, 'Antigravity 不支持的单独 effort 不得启动')

  // 首次自检必须看到本次生效模型/权限，而不是未覆盖的会话快照。
  const preflightCalls = []
  const preflightHarness = createHarness({
    engine: 'antigravity',
    permission: 'allow',
    preflight: {
      ensure: async (input) => {
        preflightCalls.push({ engine: input.engine, model: input.state.model, permission: input.state.permission })
        return { ran: false }
      },
    },
  })
  preflightHarness.state.model = 'gemini-4-neon-medium'
  const preflightResult = await preflightHarness.call('sid-preflight', {
    fresh: true,
    title: '自检生效模型',
    model: 'claude-sonnet-5-5-high',
    permission: 'reject',
  })
  assert.equal(preflightResult.ok, true, preflightResult.summary)
  assert.equal(preflightCalls.length, 1)
  assert.equal(preflightCalls[0].model, 'claude-sonnet-5-5-high', '自检必须按本次生效模型检查额度分组')
  assert.equal(preflightCalls[0].permission, 'reject', '自检必须看到本次生效权限')
  assert.equal(preflightHarness.state.model, 'gemini-4-neon-medium', '自检快照不得写回会话设置')

  // Claude 的思考强度是独立参数。
  const claude = createHarness({ engine: 'claude', permission: 'allow' })
  claude.state.claudeModel = 'claude-sonnet-5-5-high'
  claude.state.claudeEffort = 'low'
  const claudeRun = await claude.call('sid-claude', {
    fresh: true,
    effort: 'max',
    model: 'claude-opus-5-5-high',
  })
  assert.equal(claudeRun.ok, true, claudeRun.summary)
  assert.equal(claude.starts[0].override.engine, 'claude')
  assert.equal(claude.starts[0].override.model, 'claude-opus-5-5-high')
  assert.equal(claude.starts[0].override.effort, 'max')
  assert.equal(claude.state.claudeModel, 'claude-sonnet-5-5-high')
  assert.equal(claude.state.claudeEffort, 'low')
  assert.equal(claude.state.permission, 'allow')

  // Codex 支持 minimal，Claude 不支持。
  const codexMinimal = createHarness({ engine: 'codex', permission: 'allow' })
  const minimalOk = await codexMinimal.call('sid-codex-minimal', { fresh: true, effort: 'minimal' })
  assert.equal(minimalOk.ok, true, minimalOk.summary)
  assert.equal(codexMinimal.starts[0].override.effort, 'minimal')
  const claudeMinimal = createHarness({ engine: 'claude', permission: 'allow' })
  const minimalBad = await claudeMinimal.call('sid-claude-minimal', { fresh: true, effort: 'minimal' })
  assert.equal(minimalBad.ok, false)
  assert.equal(minimalBad.diagnosis.code, 'INVALID_REQUEST')
  assert.equal(claudeMinimal.starts.length, 0)
})

await check('生效权限贯穿运行记录、失败诊断与后台提示', async () => {
  freshHome()
  const diag = createHarness({ engine: 'codex', permission: 'allow' })
  diag.nextResult = { stopReason: 'completed', output: [] }
  const rejectedDiag = await diag.call('sid-diag-reject', {
    fresh: true,
    title: '空输出降级',
    permission: 'reject',
  })
  assert.equal(rejectedDiag.ok, false)
  assert.equal(rejectedDiag.diagnosis.code, 'EMPTY_OUTPUT')
  assert.ok(
    JSON.stringify(rejectedDiag.diagnosis.fixes).includes('仅审阅'),
    '失败诊断必须使用本次生效的 reject 权限，而不是会话的 allow',
  )

  const bg = createHarness({ engine: 'codex', permission: 'allow', deferResults: true })
  const start = await bg.call('sid-bg-perm', {
    fresh: true,
    title: '后台降级',
    permission: 'reject',
    background: true,
  })
  assert.equal(start.ok, true, start.summary)
  assert.ok(start.summary.includes('当前权限为 reject'), '后台回执应提示本次生效的 reject 权限')
  assert.equal(bg.runs.list('sid-bg-perm')[0].permission, 'reject')
  bg.releaseAll()
  await waitFor(() => bg.runs.finished.length === 1, 3000, '后台完成')

  const bgAllow = createHarness({ engine: 'codex', permission: 'unspecified', deferResults: true })
  const startAllow = await bgAllow.call('sid-bg-allow', {
    fresh: true,
    title: '后台允许',
    permission: 'allow',
    background: true,
  })
  assert.equal(startAllow.ok, true, startAllow.summary)
  assert.ok(!startAllow.summary.includes('当前权限为 reject'), '生效权限为 allow 时不得出现 reject 提示')
  assert.equal(bgAllow.runs.list('sid-bg-allow')[0].permission, 'allow')
  bgAllow.releaseAll()
  await waitFor(() => bgAllow.runs.finished.length === 1, 3000, '后台完成（允许）')
})

await check('fresh 两个会话各自 ID；默认 latest；按 ID 续接任一会话且互不覆盖', async () => {
  freshHome()
  const harness = createHarness()
  const sid = 'sid-main'
  const first = await harness.call(sid, { fresh: true, title: '会话一', prompt: '第一件事' })
  assert.equal(first.ok, true, first.summary)
  assert.match(first.conversation_id, /^conv-[0-9a-f]{16}$/)
  assert.ok(first.summary.includes(first.conversation_id), '同步结果摘要也应让调用方看到 conversation_id')
  assert.equal(harness.starts.length, 1)
  assert.equal(harness.starts[0].override.conversationId, first.conversation_id)
  assert.equal(harness.starts[0].override.conversationMode, 'fresh')
  assert.equal(harness.starts[0].override.conversationStrict, false)
  await waitFor(() => conversationLeaseOwner('antigravity', sid, first.conversation_id) === undefined, 3000, '首个租约释放')

  const second = await harness.call(sid, { fresh: true, title: '会话二', prompt: '第二件事', background: true })
  assert.equal(second.ok, true, second.summary)
  assert.equal(second.kind, 'activation')
  assert.notEqual(second.conversation_id, first.conversation_id)
  assert.ok(second.summary.includes(second.conversation_id), '后台立即返回结果也应带 conversation_id')
  assert.equal(harness.starts[1].override.conversationId, second.conversation_id)
  assert.equal(harness.starts[1].override.conversationMode, 'fresh')
  await waitFor(() => conversationLeaseOwner('antigravity', sid, second.conversation_id) === undefined, 3000, '后台租约释放')

  const listed = await harness.list(sid)
  assert.equal(listed.ok, true)
  assert.equal(listed.kind, 'conversations')
  assert.equal(listed.conversations.length, 2)
  const ids = listed.conversations.map((item) => item.conversation_id)
  assert.ok(ids.includes(first.conversation_id) && ids.includes(second.conversation_id))
  const itemFirst = listed.conversations.find((item) => item.conversation_id === first.conversation_id)
  const itemSecond = listed.conversations.find((item) => item.conversation_id === second.conversation_id)
  assert.equal(itemFirst.title, '会话一')
  assert.equal(itemSecond.title, '会话二')
  assert.equal(itemFirst.is_default, false)
  assert.equal(itemSecond.is_default, true, '最近新建的会话是默认')
  assert.match(itemFirst.last_used_at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(itemFirst.resumable, true)
  assert.equal(itemFirst.session_id, undefined, '列表不泄露上游 sessionId')
  assert.ok(listed.summary.includes(first.conversation_id) && listed.summary.includes(second.conversation_id))

  // 无 fresh 且无 ID：续接默认（最新）会话
  const latest = await harness.call(sid, { title: '续默认', prompt: '第三件事' })
  assert.equal(latest.ok, true, latest.summary)
  assert.equal(latest.conversation_id, second.conversation_id)
  assert.equal(harness.starts[2].override.conversationId, second.conversation_id)
  assert.equal(harness.starts[2].override.conversationMode, 'resume')
  assert.equal(harness.starts[2].override.conversationStrict, false)

  // 显式 ID：精确定位到旧会话，且旧会话变成默认，新会话记录仍在
  const explicit = await harness.call(sid, { conversation_id: first.conversation_id, title: '续旧会话' })
  assert.equal(explicit.ok, true, explicit.summary)
  assert.equal(explicit.conversation_id, first.conversation_id)
  assert.equal(harness.starts[3].override.conversationId, first.conversation_id)
  assert.equal(harness.starts[3].override.conversationMode, 'resume')
  assert.equal(harness.starts[3].override.conversationStrict, true)
  const after = await harness.list(sid)
  assert.equal(after.conversations.length, 2)
  assert.equal(after.default_conversation_id, first.conversation_id)
  assert.equal(after.conversations.find((item) => item.conversation_id === first.conversation_id).is_default, true)
  assert.equal(after.conversations.find((item) => item.conversation_id === second.conversation_id).is_default, false)
  assert.equal(after.conversations.find((item) => item.conversation_id === first.conversation_id).title, '会话一')

  // 再续接第二个：两者都可持续独立存在
  const back = await harness.call(sid, { conversation_id: second.conversation_id })
  assert.equal(back.conversation_id, second.conversation_id)
  const afterBack = await harness.list(sid)
  assert.equal(afterBack.conversations.length, 2)
  assert.equal(afterBack.default_conversation_id, second.conversation_id)
})

await check('非法/不存在/未建立的 conversation_id 与 fresh 冲突都明确报错且不启动子代理', async () => {
  freshHome()
  const harness = createHarness()
  const sid = 'sid-errors'
  const conflict = await harness.call(sid, { fresh: true, conversation_id: 'conv-abc', title: '冲突' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.kind, 'error')
  assert.equal(conflict.diagnosis.code, 'INVALID_REQUEST')
  assert.match(conflict.summary, /fresh=true 与 conversation_id 不能同时使用/)
  assert.equal(harness.starts.length, 0)
  assert.equal((await harness.list(sid)).conversations.length, 0)

  for (const bad of ['', 123, '../x', 'has space', 'a'.repeat(129)]) {
    const result = await harness.call(sid, { conversation_id: bad, title: '非法' })
    assert.equal(result.ok, false, `非法 ID 应报错：${JSON.stringify(bad)}`)
    assert.equal(result.diagnosis.code, 'INVALID_REQUEST')
  }
  assert.equal(harness.starts.length, 0)
  assert.equal((await harness.list(sid)).conversations.length, 0)

  const missing = await harness.call(sid, { conversation_id: 'conv-doesnotexist', title: '不存在' })
  assert.equal(missing.ok, false)
  assert.equal(missing.diagnosis.code, 'CONVERSATION_NOT_FOUND')
  assert.match(missing.summary, /不会退回最新会话/)
  assert.equal(missing.conversation_id, 'conv-doesnotexist', '错误结果保留调用方给的 ID 便于定位')
  assert.equal(harness.starts.length, 0, '不存在 ID 不得启动子代理')
  assert.equal((await harness.list(sid)).conversations.length, 0, '不存在 ID 不得新建记录')

  // 记录存在但还没有上游 sessionId（模拟上次新建未启动成功）
  const unstarted = beginConversation('antigravity', sid, { fresh: true, title: '未启动' })
  releaseConversationLease('antigravity', sid, unstarted.conversationId, unstarted.leaseToken)
  const notReady = await harness.call(sid, { conversation_id: unstarted.conversationId, title: '续未启动' })
  assert.equal(notReady.ok, false)
  assert.equal(notReady.diagnosis.code, 'CONVERSATION_NOT_RESUMABLE')
  assert.equal(notReady.conversation_id, unstarted.conversationId)
  assert.equal(harness.starts.length, 0, '不可续接的显式 ID 不得退回新建')
  const unstartedList = await harness.list(sid)
  assert.equal(unstartedList.conversations.length, 1)
  assert.equal(unstartedList.conversations[0].resumable, false)
})

await check('fresh 启动失败回滚空记录并恢复原默认会话；旧记录不丢', async () => {
  freshHome()
  const harness = createHarness()
  const sid = 'sid-rollback'
  const first = await harness.call(sid, { fresh: true, title: '保留会话' })
  assert.equal(first.ok, true)
  harness.failNextStart = true
  const failed = await harness.call(sid, { fresh: true, title: '会失败的新会话' })
  assert.equal(failed.ok, false)
  assert.equal(failed.conversation_id, undefined, '已回滚的空会话不应作为 conversation_id 返回')
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 1, '失败的新会话不应留下空记录')
  assert.equal(listed.conversations[0].conversation_id, first.conversation_id)
  assert.equal(listed.default_conversation_id, first.conversation_id, '默认指针应恢复到失败前的会话')
  await waitFor(() => conversationLeaseOwner('antigravity', sid, first.conversation_id) === undefined, 1000)
  const again = await harness.call(sid, { title: '继续保留会话' })
  assert.equal(again.ok, true, again.summary)
  assert.equal(again.conversation_id, first.conversation_id)

  // 显式续接启动失败：不删除已有记录，且默认指针恢复为失败前会话
  const second = await harness.call(sid, { fresh: true, title: '第二会话' })
  assert.equal(second.ok, true)
  assert.equal((await harness.list(sid)).default_conversation_id, second.conversation_id)
  harness.failNextStart = true
  const failedExplicit = await harness.call(sid, { conversation_id: first.conversation_id, title: '失败续接' })
  assert.equal(failedExplicit.ok, false)
  const afterExplicitFail = await harness.list(sid)
  assert.equal(afterExplicitFail.conversations.length, 2, '显式续接启动失败不得丢记录')
  assert.equal(afterExplicitFail.default_conversation_id, second.conversation_id, '失败不应改变默认会话')
})

await check('同一 conversation_id 并发使用明确拒绝；并行 fresh 各自保存不丢记录', async () => {
  freshHome()
  const harness = createHarness()
  const sid = 'sid-busy'
  const first = await harness.call(sid, { fresh: true, title: '忙碌测试' })
  const held = beginConversation('antigravity', sid, { explicit: true, conversationId: first.conversation_id })
  assert.equal(held.ok, true)
  const startsBefore = harness.starts.length
  const busy = await harness.call(sid, { conversation_id: first.conversation_id, title: '并发续接' })
  assert.equal(busy.ok, false)
  assert.equal(busy.diagnosis.code, 'CONVERSATION_BUSY')
  assert.match(busy.summary, /正在被另一个任务使用/)
  assert.equal(busy.conversation_id, first.conversation_id)
  assert.equal(harness.starts.length, startsBefore, '忙时不得启动子代理或静默新建')
  const busyLatest = await harness.call(sid, { title: '并发续默认' })
  assert.equal(busyLatest.ok, false)
  assert.equal(busyLatest.diagnosis.code, 'CONVERSATION_BUSY')
  assert.equal(harness.starts.length, startsBefore)
  releaseConversationLease('antigravity', sid, first.conversation_id, held.leaseToken)
  const ok = await harness.call(sid, { conversation_id: first.conversation_id, title: '释放后续接' })
  assert.equal(ok.ok, true, ok.summary)

  const parallel = await Promise.all(
    Array.from({ length: 3 }, (_, index) => harness.call(sid, { fresh: true, title: `并行-${index}`, prompt: `并行任务 ${index}` })),
  )
  assert.equal(parallel.length, 3)
  const ids = parallel.map((item) => item.conversation_id)
  for (const item of parallel) {
    assert.equal(item.ok, true, item.summary)
    assert.match(item.conversation_id, /^conv-[0-9a-f]{16}$/)
  }
  assert.equal(new Set(ids).size, 3, '并行 fresh 必须各有独立 conversation_id')
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 4, '并行 fresh 不得互相覆盖或丢掉旧记录')
  for (const id of [first.conversation_id, ...ids]) {
    assert.ok(listed.conversations.some((item) => item.conversation_id === id), `记录 ${id} 仍在`)
    assert.equal(listed.conversations.find((item) => item.conversation_id === id).resumable, true)
  }
})

await check('不同 DSH 会话与不同引擎之间列表/显式续接互相隔离', async () => {
  freshHome()
  const harness = createHarness()
  const a = await harness.call('sid-a', { fresh: true, title: 'A 会话' })
  const b = await harness.call('sid-b', { fresh: true, title: 'B 会话' })
  const listA = await harness.list('sid-a')
  const listB = await harness.list('sid-b')
  assert.equal(listA.conversations.length, 1)
  assert.equal(listB.conversations.length, 1)
  assert.equal(listA.conversations[0].conversation_id, a.conversation_id)
  assert.equal(listB.conversations[0].conversation_id, b.conversation_id)
  assert.ok(!listA.summary.includes(b.conversation_id), '不能泄露其他 DSH 会话的 ID/标题')
  assert.ok(!listB.summary.includes(a.conversation_id))
  assert.equal(listA.conversations[0].title, 'A 会话')
  const cross = await harness.call('sid-a', { conversation_id: b.conversation_id, title: '跨会话' })
  assert.equal(cross.ok, false)
  assert.equal(cross.diagnosis.code, 'CONVERSATION_NOT_FOUND')
  assert.match(cross.summary, /不属于当前 DSH 会话与当前引擎/)
  assert.equal(harness.starts.length, 2, '跨会话显式续接不得启动')

  harness.state.engine = 'codex'
  const codexEmpty = await harness.list('sid-a')
  assert.equal(codexEmpty.ok, true)
  assert.equal(codexEmpty.kind, 'empty')
  assert.equal(codexEmpty.conversations.length, 0, '列表只返回当前引擎')
  const crossEngine = await harness.call('sid-a', { conversation_id: a.conversation_id, title: '跨引擎' })
  assert.equal(crossEngine.ok, false)
  assert.equal(crossEngine.diagnosis.code, 'CONVERSATION_NOT_FOUND')
  assert.equal(harness.starts.length, 2)
  const c = await harness.call('sid-a', { fresh: true, title: 'Codex 会话' })
  assert.equal(c.ok, true)
  assert.equal(harness.starts[2].override.engine, 'codex')
  const codexList = await harness.list('sid-a')
  assert.equal(codexList.conversations.length, 1)
  assert.equal(codexList.conversations[0].conversation_id, c.conversation_id)
  assert.equal(codexList.conversations[0].title, 'Codex 会话')
  harness.state.engine = 'antigravity'
  const agyList = await harness.list('sid-a')
  assert.equal(agyList.conversations.length, 1)
  assert.equal(agyList.conversations[0].conversation_id, a.conversation_id)
  assert.equal(readConversation('codex', 'sid-a', c.conversation_id).sessionId !== '', true)
  assert.equal(readConversation('antigravity', 'sid-a', c.conversation_id), undefined)
})

await check('旧单会话文件迁移：列表可发现、按稳定 ID 续接、fresh 保留旧记录、设置文件不受影响', async () => {
  const dir = freshHome()
  const sid = 'sid-legacy'
  const oldFile = sessionFilePath('antigravity', sid)
  mkdirSync(dirname(oldFile), { recursive: true })
  writeFileSync(oldFile, JSON.stringify({ sessionId: 'agy-legacy-session', at: 100 }), 'utf8')
  const settingsPath = join(dir, 'multi-subagent.json')
  const settingsRaw = JSON.stringify({ enabled: true, permission: 'reject', engine: 'antigravity', note: 'keep-me' })
  writeFileSync(settingsPath, settingsRaw, 'utf8')
  const harness = createHarness({ permission: 'reject' })
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 1)
  const legacy = listed.conversations[0]
  assert.equal(legacy.legacy, true)
  assert.equal(legacy.title, '旧版会话')
  assert.equal(legacy.is_default, true)
  assert.match(legacy.conversation_id, /^legacy-[0-9a-f]{16}$/)
  assert.equal(readConversation('antigravity', sid, legacy.conversation_id).sessionId, 'agy-legacy-session')
  const resumed = await harness.call(sid, { conversation_id: legacy.conversation_id, title: '续旧版' })
  assert.equal(resumed.ok, true, resumed.summary)
  assert.equal(resumed.conversation_id, legacy.conversation_id)
  assert.equal(harness.starts[0].override.conversationId, legacy.conversation_id)
  assert.equal(harness.starts[0].override.conversationMode, 'resume')
  assert.equal(harness.starts[0].override.conversationStrict, true)
  assert.equal(harness.starts[0].override.permission, 'reject', '权限语义不变')
  const fresh = await harness.call(sid, { fresh: true, title: '新会话' })
  assert.equal(fresh.ok, true)
  assert.notEqual(fresh.conversation_id, legacy.conversation_id)
  const after = await harness.list(sid)
  assert.equal(after.conversations.length, 2)
  assert.ok(after.conversations.some((item) => item.conversation_id === legacy.conversation_id && item.title === '旧版会话'))
  assert.equal(after.default_conversation_id, fresh.conversation_id)
  assert.equal(readFileSync(settingsPath, 'utf8'), settingsRaw, '设置/usage 文件不被会话注册表改动')
  const oldJson = JSON.parse(readFileSync(oldFile, 'utf8'))
  assert.equal(oldJson.version, 2)
  assert.ok(oldJson.conversations[legacy.conversation_id])
})

await check('更旧的 antigravity-sessions.json 映射：无 ID 的旧行为收敛为续接 legacy latest', async () => {
  const dir = freshHome()
  const sid = 'sid-old-map'
  writeFileSync(
    join(dir, 'antigravity-sessions.json'),
    JSON.stringify({ [sid]: { sessionId: 'agy-from-old-map', at: 222 } }),
    'utf8',
  )
  const harness = createHarness()
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 1)
  const legacyId = listed.conversations[0].conversation_id
  assert.equal(listed.conversations[0].legacy, true)
  const latest = await harness.call(sid, { title: '续旧映射默认' })
  assert.equal(latest.ok, true, latest.summary)
  assert.equal(latest.conversation_id, legacyId)
  assert.equal(harness.starts[0].override.conversationId, legacyId)
  assert.equal(harness.starts[0].override.conversationMode, 'resume')
  assert.equal(harness.starts[0].override.conversationStrict, false)
  // 再新建一个，旧映射记录仍保留并可显式续接
  const fresh = await harness.call(sid, { fresh: true, title: '旧映射之后的新会话' })
  assert.equal(fresh.ok, true)
  const after = await harness.list(sid)
  assert.equal(after.conversations.length, 2)
  const back = await harness.call(sid, { conversation_id: legacyId, title: '再续旧映射' })
  assert.equal(back.ok, true)
  assert.equal(back.conversation_id, legacyId)
  assert.equal(after.conversations.some((item) => item.conversation_id === legacyId), true)
})

await check('后台运行与终态记录保留 conversation_id；权限仍按设置传给 shim', async () => {
  freshHome()
  const harness = createHarness({ permission: 'reject', deferResults: true })
  const sid = 'sid-bg'
  const started = await harness.call(sid, { fresh: true, title: '后台会话', background: true })
  assert.equal(started.ok, true, started.summary)
  assert.equal(started.kind, 'activation')
  assert.equal(harness.starts[0].override.permission, 'reject')
  const run = harness.runs.list(sid)[0]
  assert.ok(run, '后台应立即出现在运行表')
  assert.equal(run.conversationId, started.conversation_id)
  const statusTool = createStatusTool({ runs: harness.runs, log: harness.log })
  const status = await statusTool.execute({}, harness.execFor(sid))
  assert.equal(status.ok, true)
  assert.ok(status.summary.includes(started.conversation_id), '状态工具应显示 conversation_id')
  assert.equal(status.runs[0].conversationId, started.conversation_id)
  harness.releaseAll()
  await waitFor(() => harness.runs.finished.length === 1, 3000, '后台终态记录')
  const terminal = harness.runs.finished[0]
  assert.equal(terminal.status, 'done')
  assert.equal(terminal.meta.conversationId, started.conversation_id)
  const outcomeFile = join(process.env.DSH_HOME, 'multi-subagent-outcomes.json')
  const store = createOutcomeStore({ file: outcomeFile, log: harness.log })
  const saved = store.finish('run-outcome-conv', 'done', {
    sid,
    title: '后台会话',
    name: 'agy-bg',
    engine: 'antigravity',
    mode: 'async',
    conversationId: started.conversation_id,
  })
  assert.equal(saved, true)
  assert.equal(store.get('run-outcome-conv').conversationId, started.conversation_id, '终态存储应保留 conversationId')
  await waitFor(() => conversationLeaseOwner('antigravity', sid, started.conversation_id) === undefined, 3000, '后台结束释放租约')
})

await check('运行期失败：fresh 空记录回滚，显式失败不改默认/时间戳，且按会话错误返回', async () => {
  freshHome()
  const harness = createHarness({ engine: 'codex', permission: 'reject' })
  const sid = 'sid-runtime-fail'
  const a = await harness.call(sid, { fresh: true, title: '会话A' })
  const b = await harness.call(sid, { fresh: true, title: '会话B' })
  assert.equal(a.ok, true, a.summary)
  assert.equal(b.ok, true, b.summary)
  const before = await harness.list(sid)
  assert.equal(before.default_conversation_id, b.conversation_id, '成功后新会话成为默认')
  const beforeA = before.conversations.find((item) => item.conversation_id === a.conversation_id)
  const beforeB = before.conversations.find((item) => item.conversation_id === b.conversation_id)

  // fresh 在 startActivation 返回后失败（Codex/Claude 在 prompt 阶段才发现 CLI 失败）
  harness.skipRecordNext = true
  harness.nextResult = { stopReason: 'refusal', output: [] }
  harness.diagnosticNext = { engine: 'codex', phase: 'prompt', code: 'PROCESS_EXIT', error: 'mock fresh failure' }
  const failedFresh = await harness.call(sid, { fresh: true, title: '失败的新会话' })
  assert.equal(failedFresh.ok, false)
  assert.equal(failedFresh.conversation_id, undefined, '被回滚的空 fresh 会话不得再返回 ID')
  assert.ok(!/传 conversation_id 可继续此会话/.test(failedFresh.summary || ''), '失败结果不得诱导继续已回滚会话')
  let after = await harness.list(sid)
  assert.equal(after.conversations.length, 2, '空 fresh 记录必须被回滚')
  assert.equal(after.default_conversation_id, b.conversation_id, 'fresh 失败不得改变原默认会话')
  assert.equal(after.conversations.find((item) => item.conversation_id === b.conversation_id).last_used_at, beforeB.last_used_at)

  // 显式续接 A 在运行期失败：默认仍是 B，时间戳不污染，且返回 conversation 选择错误而非 handoff
  harness.skipRecordNext = true
  harness.nextResult = { stopReason: 'refusal', output: [] }
  harness.diagnosticNext = { engine: 'codex', phase: 'prompt', code: 'CONVERSATION_NOT_RESUMABLE', error: 'mock: session not found' }
  const failedResume = await harness.call(sid, { conversation_id: a.conversation_id, title: '显式续接失败' })
  assert.equal(failedResume.ok, false)
  assert.equal(failedResume.kind, 'error', '显式会话续接失败应返回 error 而不是 handoff')
  assert.equal(failedResume.route, 'none')
  assert.equal(failedResume.diagnosis.code, 'CONVERSATION_NOT_RESUMABLE')
  assert.equal(failedResume.conversation_id, a.conversation_id)
  assert.ok(!/传 conversation_id 可继续此会话/.test(failedResume.summary || ''), '失败结果不得附带可继续提示')
  after = await harness.list(sid)
  assert.equal(after.default_conversation_id, b.conversation_id, '显式续接失败不得劫持默认会话')
  assert.equal(after.conversations.find((item) => item.conversation_id === a.conversation_id).last_used_at, beforeA.last_used_at, '失败不得污染 A 的最近使用时间')
  assert.equal(after.conversations.find((item) => item.conversation_id === b.conversation_id).last_used_at, beforeB.last_used_at, '失败不得污染 B 的最近使用时间')
  assert.equal(conversationLeaseOwner('codex', sid, a.conversation_id), undefined, '失败后必须释放租约')
  let leases = []
  try { leases = readdirSync(join(process.env.DSH_HOME, 'multi-subagent-sessions', 'leases')) } catch {}
  assert.deepEqual(leases, [], '失败后不得残留租约文件')
})

await check('后台运行期失败：回滚空 fresh 记录，终态与通知不保留失效 ID', async () => {
  freshHome()
  const harness = createHarness({ permission: 'reject', deferResults: true })
  const sid = 'sid-bg-fail'
  harness.skipRecordNext = true
  harness.nextResult = { stopReason: 'refusal', output: [] }
  harness.diagnosticNext = { engine: 'antigravity', phase: 'prompt', code: 'PROCESS_EXIT', error: 'mock background failure' }
  const started = await harness.call(sid, { fresh: true, title: '后台失败会话', background: true })
  assert.equal(started.ok, true, started.summary)
  assert.match(started.conversation_id, /^conv-[0-9a-f]{16}$/)
  harness.releaseAll()
  await waitFor(() => harness.runs.finished.length === 1, 3000, '后台失败终态')
  const terminal = harness.runs.finished[0]
  assert.equal(terminal.status, 'failed')
  assert.equal(terminal.meta.conversationId, undefined, '被回滚的会话 ID 不得写入终态')
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 0, '后台失败后空 fresh 记录必须回滚')
  assert.equal(conversationLeaseOwner('antigravity', sid, started.conversation_id), undefined)
})

await check('后台立即失败（未延迟结果）：回滚空记录后终态不泄露失效 ID', async () => {
  freshHome()
  const harness = createHarness({ permission: 'reject', deferResults: false })
  const sid = 'sid-bg-immediate-fail'
  harness.skipRecordNext = true
  harness.nextResult = { stopReason: 'refusal', output: [] }
  harness.diagnosticNext = { engine: 'antigravity', phase: 'prompt', code: 'PROCESS_EXIT', error: 'mock immediate failure' }
  const started = await harness.call(sid, { fresh: true, title: '后台秒退', background: true })
  assert.equal(started.ok, true, started.summary)
  assert.match(started.conversation_id, /^conv-[0-9a-f]{16}$/)
  await waitFor(() => harness.runs.finished.length === 1, 3000, '后台秒退终态')
  const terminal = harness.runs.finished[0]
  assert.equal(terminal.status, 'failed')
  assert.equal(terminal.meta.conversationId, undefined, '已回滚的空记录 ID 不得写入终态')
  const listed = await harness.list(sid)
  assert.equal(listed.conversations.length, 0, '后台秒退后空 fresh 记录必须回滚')
})

await check('启动窗口被取消：回滚 fresh 记录后结果与终态都不再返回已删除 ID', async () => {
  freshHome()
  const harness = createHarness({ permission: 'reject' })
  const sid = 'sid-killed-start'
  harness.skipRecordNext = true
  harness.cancelOnStart = true
  const result = await harness.call(sid, { fresh: true, title: '启动即取消', background: true })
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'cancelled')
  assert.equal(result.conversation_id, undefined, '启动取消后不得返回已回滚的 conversation_id')
  assert.equal((await harness.list(sid)).conversations.length, 0)
  assert.equal(harness.runs.finished.length, 1)
  assert.equal(harness.runs.finished[0].status, 'canceled')
  assert.equal(harness.runs.finished[0].meta.conversationId, undefined, '启动取消终态不得记录已删除 ID')
  const attemptedId = harness.starts[0]?.override?.conversationId
  assert.match(attemptedId || '', /^conv-/, '取消前应确实分配过会话 ID')
  assert.equal(conversationLeaseOwner('antigravity', sid, attemptedId), undefined, '取消后应释放租约')
})

await check('损坏注册表：列表/执行明确失败，不启动子代理，也不覆盖原文件', async () => {
  const dir = freshHome()
  const sid = 'sid-corrupt-delegate'
  const file = sessionFilePath('codex', sid)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{not-json', 'utf8')
  const raw = readFileSync(file, 'utf8')
  const harness = createHarness({ engine: 'codex' })
  const listed = await harness.list(sid)
  assert.equal(listed.ok, false, '损坏注册表不得伪装成空列表')
  assert.match(listed.summary, /失败|注册表/)
  const result = await harness.call(sid, { fresh: true, title: '损坏测试' })
  assert.equal(result.ok, false)
  assert.equal(result.diagnosis.code, 'CONVERSATION_STORE_ERROR')
  assert.equal(harness.starts.length, 0, '注册表损坏时不得启动子代理')
  assert.equal(readFileSync(file, 'utf8'), raw, '损坏文件必须原样保留')
  assert.equal(dir, process.env.DSH_HOME)
})

await check('列表 limit 与开关校验；reply schema 声明 conversation_id', async () => {
  freshHome()
  const harness = createHarness({ engine: 'codex' })
  const sid = 'sid-list-limit'
  for (const name of ['一', '二', '三']) assert.equal((await harness.call(sid, { fresh: true, title: '会话' + name })).ok, true)
  const limited = await harness.tools.conversationsTool.execute({ limit: 2 }, harness.execFor(sid))
  assert.equal(limited.ok, true)
  assert.equal(limited.conversations.length, 2)
  assert.equal(limited.total, 3)
  assert.equal(limited.limit, 2)
  assert.equal(limited.truncated, true)
  // 不依赖同毫秒内 lastUsedAt 的排序；只验证 limit 截断和返回项来自当前列表。
  assert.equal(new Set(limited.conversations.map((item) => item.title)).size, 2)
  const allTitles = new Set((await harness.list(sid)).conversations.map((item) => item.title))
  for (const item of limited.conversations) assert.equal(allTitles.has(item.title), true)
  const invalid = await harness.tools.conversationsTool.execute({ limit: 0 }, harness.execFor(sid))
  assert.equal(invalid.ok, false)
  harness.state.enabled = false
  const disabled = await harness.tools.conversationsTool.execute({}, harness.execFor(sid))
  assert.equal(disabled.ok, false)
  assert.match(disabled.summary, /未开启/)
  harness.state.enabled = true
  assert.ok(harness.tools.replyTool.output.schema.properties.conversation_id, 'reply 输出 schema 应声明 conversation_id')
})


await check('runs.dispose/clear 先完成会话清理再锁定终态', async () => {
  freshHome()
  const { createRuns } = await import('../index.js')
  const runs = createRuns({ info() {}, warn() {} })
  const sid = 'sid-lifecycle'
  const firstActivation = {
    childId: 'child-lifecycle-dispose',
    name: 'sub-dispose',
    result: Promise.resolve({ stopReason: 'completed', output: [] }),
    dispose: async () => {},
  }
  const id1 = runs.add(firstActivation, sid, 'call-d', {
    title: 'dispose 测试',
    engine: 'codex',
    mode: 'async',
    conversationId: 'conv-disposetest000001',
  })
  const run1 = runs.get(id1)
  let disposedCleaned = false
  run1.finishConversation = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    run1.conversationId = ''
    disposedCleaned = true
    return true
  }
  run1.finishConversationSync = () => { run1.conversationId = ''; return true }
  assert.equal(await runs.dispose(id1), true)
  assert.equal(disposedCleaned, true, 'dispose 必须等待 finishConversation')
  let found = runs.listOutcomes(sid).find((entry) => entry.id === id1)
  assert.ok(found, 'dispose 应写入终态')
  assert.equal(found.status, 'canceled')
  assert.equal(found.conversationId, undefined, 'dispose 不得写入已清理的 conversationId')

  const secondActivation = {
    childId: 'child-lifecycle-clear',
    name: 'sub-clear',
    result: Promise.resolve({ stopReason: 'completed', output: [] }),
    dispose: async () => {},
  }
  const id2 = runs.add(secondActivation, sid, 'call-c', {
    title: 'clear 测试',
    engine: 'codex',
    mode: 'async',
    conversationId: 'conv-cleartest00000002',
  })
  const run2 = runs.get(id2)
  let syncCleaned = false
  run2.finishConversation = async () => { run2.conversationId = ''; return true }
  run2.finishConversationSync = () => { run2.conversationId = ''; syncCleaned = true; return true }
  await runs.clear()
  assert.equal(syncCleaned, true, 'clear 必须先执行同步清理')
  found = runs.listOutcomes(sid).find((entry) => entry.id === id2)
  assert.ok(found, 'clear 应写入终态')
  assert.equal(found.status, 'canceled')
  assert.equal(found.conversationId, undefined, 'clear 不得写入已清理的 conversationId')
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
