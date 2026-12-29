/**
 * 多会话注册表自测（不启动真实 CLI，不碰真实 ~/.dsh）。
 * 跑法：node tools/conversation-store-selftest.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  acquireConversationLease,
  beginConversation,
  beginConversationAsync,
  checkConversationRequest,
  conversationLeaseOwner,
  forgetSession,
  listConversations,
  MAX_CONVERSATIONS_PER_SCOPE,
  normalizeConversationArgs,
  readConversation,
  readSavedSession,
  recordConversationSession,
  releaseConversationLease,
  rollbackFreshConversation,
  saveSession,
  sessionFilePath,
  clearConversationSession,
} from '../lib/session-store.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const storeUrl = pathToFileURL(join(root, 'lib', 'session-store.mjs')).href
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

const base = mkdtempSync(join(tmpdir(), 'dsh-conversation-store-'))
const previousHome = process.env.DSH_HOME
const oldFilePath = (engine, sid, home = base) => {
  const cleanEngine = typeof engine === 'string' && engine !== '' ? engine : 'antigravity'
  const hash = createHash('sha256').update(`${sid}::${cleanEngine}`).digest('hex').slice(0, 32)
  return join(home, 'multi-subagent-sessions', `${hash}.json`)
}
function freshHome(name) {
  const dir = join(base, name)
  mkdirSync(dir, { recursive: true })
  process.env.DSH_HOME = dir
  return dir
}

console.log('多会话注册表自测')

await check('参数归一化：非法 ID、空 ID、fresh 与 conversation_id 冲突都明确报错', async () => {
  assert.deepEqual(normalizeConversationArgs({}), { ok: true, fresh: false, explicit: false, conversationId: '' })
  assert.equal(normalizeConversationArgs({ fresh: true }).fresh, true)
  assert.equal(normalizeConversationArgs({ conversation_id: 'conv-abc' }).explicit, true)
  assert.equal(normalizeConversationArgs({ conversation_id: 'conv-abc' }).conversationId, 'conv-abc')
  for (const bad of [123, {}, [], '']) {
    const got = normalizeConversationArgs({ conversation_id: bad })
    assert.equal(got.ok, false, `conversation_id=${JSON.stringify(bad)} 应报错`)
    assert.equal(got.code, 'INVALID_REQUEST')
  }
  for (const bad of ['../x', 'a b', 'a/b', '-bad', 'x'.repeat(129)]) {
    const got = normalizeConversationArgs({ conversation_id: bad })
    assert.equal(got.ok, false, `格式非法应报错：${bad}`)
    assert.equal(got.code, 'INVALID_REQUEST')
  }
  const both = normalizeConversationArgs({ fresh: true, conversation_id: 'conv-abc' })
  assert.equal(both.ok, false)
  assert.equal(both.code, 'INVALID_REQUEST')
  assert.match(both.message, /fresh=true 与 conversation_id 不能同时使用/)
})

await check('多个 fresh 会话各有稳定 ID、标题、默认指针与按 ID 精确定位', async () => {
  freshHome('multi')
  assert.deepEqual(listConversations('antigravity', 'sid-a').conversations, [])
  assert.deepEqual(listConversations('antigravity', '').conversations, [], '空 sid 不返回任何会话')
  const a = beginConversation('antigravity', 'sid-a', { fresh: true, title: '任务 A' })
  assert.equal(a.ok, true)
  assert.equal(a.mode, 'fresh')
  assert.match(a.conversationId, /^conv-[0-9a-f]{16}$/)
  assert.equal(recordConversationSession('antigravity', 'sid-a', a.conversationId, 'upstream-a'), true)
  releaseConversationLease('antigravity', 'sid-a', a.conversationId, a.leaseToken)
  const b = beginConversation('antigravity', 'sid-a', { fresh: true, title: '任务 B' })
  assert.equal(b.ok, true)
  assert.notEqual(b.conversationId, a.conversationId)
  assert.equal(recordConversationSession('antigravity', 'sid-a', b.conversationId, 'upstream-b'), true)
  releaseConversationLease('antigravity', 'sid-a', b.conversationId, b.leaseToken)

  const listed = listConversations('antigravity', 'sid-a')
  assert.equal(listed.conversations.length, 2)
  assert.equal(listed.defaultConversationId, b.conversationId, '最新使用的会话是默认')
  const itemA = listed.conversations.find((item) => item.conversationId === a.conversationId)
  const itemB = listed.conversations.find((item) => item.conversationId === b.conversationId)
  assert.equal(itemA.title, '任务 A')
  assert.equal(itemB.title, '任务 B')
  assert.equal(itemA.isDefault, false)
  assert.equal(itemB.isDefault, true)
  assert.equal(itemA.sessionId, undefined, '列表不返回上游 sessionId')
  assert.equal(readConversation('antigravity', 'sid-a', a.conversationId).sessionId, 'upstream-a')
  assert.equal(readSavedSession('antigravity', 'sid-a').sessionId, 'upstream-b')

  // 无 ID 且非 fresh：续接默认（最新）会话
  const latest = beginConversation('antigravity', 'sid-a', {})
  assert.equal(latest.conversationId, b.conversationId)
  assert.equal(latest.mode, 'resume')
  assert.equal(latest.strict, false)
  releaseConversationLease('antigravity', 'sid-a', b.conversationId, latest.leaseToken)

  // 显式 ID：精确定位且变成默认；旧会话不丢
  const explicit = beginConversation('antigravity', 'sid-a', { explicit: true, conversationId: a.conversationId, title: '新标题' })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.conversationId, a.conversationId)
  assert.equal(explicit.mode, 'resume')
  assert.equal(explicit.strict, true)
  assert.equal(listConversations('antigravity', 'sid-a').defaultConversationId, b.conversationId, '仅 begin 续接不提前改默认会话')
  assert.equal(recordConversationSession('antigravity', 'sid-a', a.conversationId, 'upstream-a'), true, '上游会话真正续接成功')
  releaseConversationLease('antigravity', 'sid-a', a.conversationId, explicit.leaseToken)
  const after = listConversations('antigravity', 'sid-a')
  assert.equal(after.conversations.length, 2)
  assert.equal(after.defaultConversationId, a.conversationId)
  assert.equal(after.conversations.find((item) => item.conversationId === a.conversationId).title, '任务 A', '续接不覆盖原会话标题')
  assert.equal(after.conversations.find((item) => item.conversationId === b.conversationId).title, '任务 B')

  // 不存在 / 不可续接
  const missing = checkConversationRequest('antigravity', 'sid-a', { explicit: true, conversationId: 'conv-doesnotexist' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'CONVERSATION_NOT_FOUND')
  const missingBegin = beginConversation('antigravity', 'sid-a', { explicit: true, conversationId: 'conv-doesnotexist' })
  assert.equal(missingBegin.code, 'CONVERSATION_NOT_FOUND')
  const c = beginConversation('antigravity', 'sid-a', { fresh: true, title: '尚未启动' })
  releaseConversationLease('antigravity', 'sid-a', c.conversationId, c.leaseToken)
  const notReady = checkConversationRequest('antigravity', 'sid-a', { explicit: true, conversationId: c.conversationId })
  assert.equal(notReady.ok, false)
  assert.equal(notReady.code, 'CONVERSATION_NOT_RESUMABLE')
  const notReadyBegin = beginConversation('antigravity', 'sid-a', { explicit: true, conversationId: c.conversationId })
  assert.equal(notReadyBegin.code, 'CONVERSATION_NOT_RESUMABLE')
})

await check('不同 DSH 会话与不同引擎隔离', async () => {
  freshHome('isolation')
  const a = beginConversation('antigravity', 'sid-one', { fresh: true, title: 'one-agy' })
  recordConversationSession('antigravity', 'sid-one', a.conversationId, 'up-one')
  releaseConversationLease('antigravity', 'sid-one', a.conversationId, a.leaseToken)
  const codex = beginConversation('codex', 'sid-one', { fresh: true, title: 'one-codex' })
  recordConversationSession('codex', 'sid-one', codex.conversationId, 'up-one-codex')
  releaseConversationLease('codex', 'sid-one', codex.conversationId, codex.leaseToken)
  const other = beginConversation('antigravity', 'sid-two', { fresh: true, title: 'two-agy' })
  recordConversationSession('antigravity', 'sid-two', other.conversationId, 'up-two')
  releaseConversationLease('antigravity', 'sid-two', other.conversationId, other.leaseToken)
  assert.equal(listConversations('antigravity', 'sid-one').conversations.length, 1, '同会话同引擎只有一条')
  assert.equal(listConversations('antigravity', 'sid-one').conversations[0].title, 'one-agy')
  assert.equal(listConversations('codex', 'sid-one').conversations[0].title, 'one-codex')
  assert.equal(listConversations('antigravity', 'sid-two').conversations[0].title, 'two-agy')
  assert.equal(listConversations('claude', 'sid-one').conversations.length, 0)
  assert.equal(readConversation('codex', 'sid-one', a.conversationId), undefined, '别引擎的 ID 不能串用')
  assert.equal(readConversation('antigravity', 'sid-two', a.conversationId), undefined, '别 DSH 会话的 ID 不能串用')
  const wrongSession = checkConversationRequest('antigravity', 'sid-two', { explicit: true, conversationId: a.conversationId })
  assert.equal(wrongSession.code, 'CONVERSATION_NOT_FOUND')
  assert.equal(readSavedSession('antigravity', 'sid-one').sessionId, 'up-one')
  assert.equal(readSavedSession('codex', 'sid-one').sessionId, 'up-one-codex')
})

await check('旧单会话文件兼容迁移为一条记录，新会话加入后旧记录不丢', async () => {
  const dir = freshHome('legacy-file')
  const sid = 'sid-legacy-file'
  const file = oldFilePath('antigravity', sid, dir)
  assert.equal(file, sessionFilePath('antigravity', sid), '兼容路径必须仍是 sha256(sid::engine) 前缀')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ sessionId: 'agy-old-session', at: 1234 }), 'utf8')
  const listed = listConversations('antigravity', sid)
  assert.equal(listed.conversations.length, 1)
  assert.equal(listed.conversations[0].title, '旧版会话')
  assert.equal(listed.conversations[0].legacy, true)
  assert.equal(listed.conversations[0].isDefault, true)
  const legacyId = listed.conversations[0].conversationId
  assert.match(legacyId, /^legacy-[0-9a-f]{16}$/)
  assert.equal(readConversation('antigravity', sid, legacyId).sessionId, 'agy-old-session')
  const resumed = beginConversation('antigravity', sid, { explicit: true, conversationId: legacyId })
  assert.equal(resumed.ok, true, '旧会话的稳定 ID 可以直接显式续接')
  assert.equal(resumed.mode, 'resume')
  assert.equal(resumed.strict, true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, undefined, '尚未成功续接时不改写旧文件')
  assert.equal(recordConversationSession('antigravity', sid, legacyId, 'agy-old-session'), true, '旧会话成功 session/load 后写入新格式')
  releaseConversationLease('antigravity', sid, legacyId, resumed.leaseToken)
  const migrated = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(migrated.version, 2)
  assert.ok(migrated.conversations[legacyId], '迁移后仍保留旧记录')
  assert.equal(migrated.conversations[legacyId].sessionId, 'agy-old-session')
  const fresh = beginConversation('antigravity', sid, { fresh: true, title: '新会话' })
  recordConversationSession('antigravity', sid, fresh.conversationId, 'agy-new-session')
  releaseConversationLease('antigravity', sid, fresh.conversationId, fresh.leaseToken)
  const after = listConversations('antigravity', sid)
  assert.equal(after.conversations.length, 2)
  assert.equal(after.conversations.find((item) => item.conversationId === legacyId).title, '旧版会话')
  assert.equal(after.conversations.find((item) => item.conversationId === fresh.conversationId).title, '新会话')
  assert.equal(after.defaultConversationId, fresh.conversationId)
  // 继续显式续接旧会话，新会话记录仍在
  const again = beginConversation('antigravity', sid, { explicit: true, conversationId: legacyId })
  assert.equal(again.ok, true)
  releaseConversationLease('antigravity', sid, legacyId, again.leaseToken)
  assert.equal(listConversations('antigravity', sid).conversations.length, 2)
})

await check('更旧的 antigravity-sessions.json 映射回退兼容，且不跨引擎', async () => {
  const dir = freshHome('legacy-map')
  writeFileSync(
    join(dir, 'antigravity-sessions.json'),
    JSON.stringify({
      'sid-map-agy': { sessionId: 'from-old-map-agy', at: 11 },
      'sid-map-codex::codex': { sessionId: 'from-old-map-codex', at: 12 },
    }),
    'utf8',
  )
  assert.equal(listConversations('antigravity', 'sid-map-agy').conversations.length, 1)
  assert.equal(listConversations('codex', 'sid-map-agy').conversations.length, 0)
  assert.equal(listConversations('antigravity', 'sid-map-codex').conversations.length, 0)
  assert.equal(listConversations('codex', 'sid-map-codex').conversations[0].title, '旧版会话')
  const agyId = listConversations('antigravity', 'sid-map-agy').conversations[0].conversationId
  assert.equal(readConversation('antigravity', 'sid-map-agy', agyId).sessionId, 'from-old-map-agy')
  const resumed = beginConversation('antigravity', 'sid-map-agy', { explicit: true, conversationId: agyId })
  assert.equal(resumed.ok, true)
  assert.equal(recordConversationSession('antigravity', 'sid-map-agy', agyId, 'from-old-map-agy'), true)
  releaseConversationLease('antigravity', 'sid-map-agy', agyId, resumed.leaseToken)
  assert.ok(existsSync(sessionFilePath('antigravity', 'sid-map-agy')), '首次写入后生成新注册表')
  assert.equal(listConversations('codex', 'sid-map-codex').conversations.length, 1, '其他引擎的旧映射记录不受影响')
})

await check('forgotten 标记抑制旧映射；旧 saveSession/forgetSession API 仍兼容', async () => {
  const dir = freshHome('forgotten')
  writeFileSync(
    join(dir, 'antigravity-sessions.json'),
    JSON.stringify({ 'sid-forgot': { sessionId: 'old', at: 1 } }),
    'utf8',
  )
  const file = sessionFilePath('antigravity', 'sid-forgot')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ forgotten: true, at: 2 }), 'utf8')
  assert.equal(listConversations('antigravity', 'sid-forgot').conversations.length, 0)
  assert.equal(readSavedSession('antigravity', 'sid-forgot'), undefined)
  assert.equal(saveSession('antigravity', 'sid-forgot', 'new-after-forget'), true)
  assert.equal(readSavedSession('antigravity', 'sid-forgot').sessionId, 'new-after-forget')
  assert.equal(listConversations('antigravity', 'sid-forgot').conversations.length, 1)
  assert.equal(saveSession('antigravity', '', 'x'), false)
  saveSession('codex', 'sid-old-api', 'thread-1')
  assert.equal(readSavedSession('codex', 'sid-old-api').sessionId, 'thread-1')
  assert.equal(readSavedSession('codex', 'sid-old-api').legacy, false)
  assert.equal(saveSession('codex', 'sid-old-api', 'thread-2'), true)
  assert.equal(listConversations('codex', 'sid-old-api').conversations.length, 1, '旧 API 更新默认记录而不是新增')
  assert.equal(readSavedSession('codex', 'sid-old-api').sessionId, 'thread-2')
  forgetSession('codex', 'sid-old-api')
  assert.equal(readSavedSession('codex', 'sid-old-api'), undefined)
  assert.equal(listConversations('codex', 'sid-old-api').conversations.length, 0)
})

await check('同一会话租约：并发占用明确 BUSY，释放后可续接；空会话可回滚', async () => {
  freshHome('lease')
  const sid = 'sid-lease'
  const a = beginConversation('antigravity', sid, { fresh: true, title: '租约测试' })
  // 尚未记录上游 sessionId -> 显式续接不可用；先回滚空记录
  assert.equal(rollbackFreshConversation('antigravity', sid, a.conversationId, a.previousDefaultId), true)
  assert.equal(conversationLeaseOwner('antigravity', sid, a.conversationId) !== undefined, true, '回滚不回滚租约')
  releaseConversationLease('antigravity', sid, a.conversationId, a.leaseToken)
  assert.equal(listConversations('antigravity', sid).conversations.length, 0)
  const b = beginConversation('antigravity', sid, { fresh: true, title: '租约测试2' })
  recordConversationSession('antigravity', sid, b.conversationId, 'up-lease')
  releaseConversationLease('antigravity', sid, b.conversationId, b.leaseToken)
  const hold = beginConversation('antigravity', sid, { explicit: true, conversationId: b.conversationId })
  assert.equal(hold.ok, true)
  const second = beginConversation('antigravity', sid, { explicit: true, conversationId: b.conversationId })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'CONVERSATION_BUSY')
  const latest = beginConversation('antigravity', sid, {})
  assert.equal(latest.ok, false, '无 ID 续接默认同样受租约保护')
  assert.equal(latest.code, 'CONVERSATION_BUSY')
  const fresh = beginConversation('antigravity', sid, { fresh: true, title: '并行独立会话' })
  assert.equal(fresh.ok, true, '同一 DSH 会话的并行 fresh 不受已有会话租约影响')
  releaseConversationLease('antigravity', sid, fresh.conversationId, fresh.leaseToken)
  releaseConversationLease('antigravity', sid, b.conversationId, hold.leaseToken)
  const third = beginConversation('antigravity', sid, { explicit: true, conversationId: b.conversationId })
  assert.equal(third.ok, true)
  releaseConversationLease('antigravity', sid, b.conversationId, third.leaseToken)
  const direct = acquireConversationLease('antigravity', '', 'conv-x')
  assert.equal(direct.ok, false)
})

await check('跨进程并行 fresh：多个进程同时写同一注册表不丢记录', async () => {
  freshHome('parallel-writes')
  const dir = process.env.DSH_HOME
  const sid = 'sid-parallel'
  const childScript = join(dir, 'child-fresh.mjs')
  writeFileSync(
    childScript,
    [
      `import { existsSync, writeFileSync } from 'node:fs'`,
      `const m = await import(${JSON.stringify(storeUrl)})`,
      `const [sid, countRaw, gate, out] = process.argv.slice(2)`,
      `const count = Number(countRaw)`,
      `while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 5))`,
      `const ids = []`,
      `for (let i = 0; i < count; i += 1) {`,
      `  const b = m.beginConversation('antigravity', sid, { fresh: true, title: 'proc-' + process.pid + '-' + i })`,
      `  if (!b.ok) throw new Error('begin failed: ' + JSON.stringify(b))`,
      `  if (!m.recordConversationSession('antigravity', sid, b.conversationId, 'up-' + process.pid + '-' + i)) throw new Error('record failed')`,
      `  m.releaseConversationLease('antigravity', sid, b.conversationId, b.leaseToken)`,
      `  ids.push(b.conversationId)`,
      `}`,
      `writeFileSync(out, JSON.stringify(ids))`,
    ].join('\n'),
    'utf8',
  )
  const gate = join(dir, 'go')
  const processCount = 6
  const perProcess = 5
  const children = []
  const outs = []
  for (let i = 0; i < processCount; i += 1) {
    const out = join(dir, `out-${i}.json`)
    outs.push(out)
    const child = spawn(process.execPath, [childScript, sid, String(perProcess), gate, out], {
      cwd: root,
      env: { ...process.env, DSH_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(new Promise((resolve, reject) => {
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', reject)
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${stderr}`)))
    }))
  }
  writeFileSync(gate, 'go', 'utf8')
  await Promise.all(children)
  const ids = []
  for (const out of outs) ids.push(...JSON.parse(readFileSync(out, 'utf8')))
  assert.equal(ids.length, processCount * perProcess)
  assert.equal(new Set(ids).size, ids.length, '所有进程的会话 ID 必须唯一')
  const listed = listConversations('antigravity', sid)
  assert.equal(listed.conversations.length, processCount * perProcess, '并行写入不能丢记录')
  assert.equal(new Set(listed.conversations.map((item) => item.conversationId)).size, ids.length)
  for (const id of ids) {
    assert.equal(listed.conversations.find((item) => item.conversationId === id)?.resumable, true, `记录 ${id} 必须保留上游会话` )
  }
  const defaultId = listed.defaultConversationId
  assert.ok(ids.includes(defaultId), '默认指针必须指向一条真实记录')
})

await check('跨进程租约互斥：另一进程持有会话时，本进程 begin 返回 BUSY', async () => {
  const dir = freshHome('parallel-lease')
  const sid = 'sid-cross-lease'
  const created = beginConversation('antigravity', sid, { fresh: true, title: '跨进程租约' })
  recordConversationSession('antigravity', sid, created.conversationId, 'up-cross-lease')
  releaseConversationLease('antigravity', sid, created.conversationId, created.leaseToken)
  const childScript = join(dir, 'child-hold.mjs')
  writeFileSync(
    childScript,
    [
      `import { existsSync, writeFileSync } from 'node:fs'`,
      `const m = await import(${JSON.stringify(storeUrl)})`,
      `const [sid, conv, out, release] = process.argv.slice(2)`,
      `const b = m.beginConversation('antigravity', sid, { explicit: true, conversationId: conv })`,
      `writeFileSync(out, JSON.stringify(b))`,
      `if (b.ok) {`,
      `  while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 5))`,
      `  m.releaseConversationLease('antigravity', sid, conv, b.leaseToken)`,
      `}`,
    ].join('\n'),
    'utf8',
  )
  const out = join(dir, 'hold.json')
  const release = join(dir, 'release')
  const child = spawn(process.execPath, [childScript, sid, created.conversationId, out, release], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = new Promise((resolve, reject) => {
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`holder exit ${code}: ${stderr}`)))
  })
  const deadline = Date.now() + 5000
  while (!existsSync(out) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(existsSync(out), '持锁子进程应写出 begin 结果')
  const held = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(held.ok, true)
  const blocked = beginConversation('antigravity', sid, { explicit: true, conversationId: created.conversationId })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'CONVERSATION_BUSY')
  writeFileSync(release, 'go', 'utf8')
  await exited
  const after = beginConversation('antigravity', sid, { explicit: true, conversationId: created.conversationId })
  assert.equal(after.ok, true)
  releaseConversationLease('antigravity', sid, created.conversationId, after.leaseToken)
})

await check('注册表损坏或高版本时明确报错，绝不回退旧映射或覆盖原文件', async () => {
  const dir = freshHome('corrupt-registry')
  const sid = 'sid-corrupt-store'
  const file = sessionFilePath('antigravity', sid)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{broken-json', 'utf8')
  writeFileSync(
    join(dir, 'antigravity-sessions.json'),
    JSON.stringify({ [sid]: { sessionId: 'legacy-should-not-resurrect', at: 99 } }),
    'utf8',
  )
  const corruptRaw = readFileSync(file, 'utf8')
  assert.throws(() => listConversations('antigravity', sid), /损坏|无法解析/)
  const failed = beginConversation('antigravity', sid, { fresh: true, title: '损坏' })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'CONVERSATION_STORE_ERROR')
  assert.match(failed.message, /损坏|无法解析/)
  const asyncFailed = await beginConversationAsync('antigravity', sid, { fresh: true, title: '损坏异步' })
  assert.equal(asyncFailed.ok, false)
  assert.equal(asyncFailed.code, 'CONVERSATION_STORE_ERROR')
  const precheck = checkConversationRequest('antigravity', sid, { explicit: true, conversationId: 'conv-doesnotexist' })
  assert.equal(precheck.code, 'CONVERSATION_STORE_ERROR')
  assert.equal(readFileSync(file, 'utf8'), corruptRaw, '损坏文件必须原样保留')
  forgetSession('antigravity', sid)
  assert.equal(readFileSync(file, 'utf8'), corruptRaw, '损坏文件也不得被 forgetSession 覆盖')

  const v3 = {
    version: 3,
    conversations: {
      'conv-aaaaaaaaaaaaaaaa': { sessionId: 'up-a', title: 'A', createdAt: 1, updatedAt: 1, lastUsedAt: 1 },
      'conv-bbbbbbbbbbbbbbbb': { sessionId: 'up-b', title: 'B', createdAt: 2, updatedAt: 2, lastUsedAt: 2 },
    },
    defaultConversationId: 'conv-bbbbbbbbbbbbbbbb',
    updatedAt: 3,
    sessionId: 'up-b',
    at: 2,
  }
  writeFileSync(file, JSON.stringify(v3), 'utf8')
  const v3Raw = readFileSync(file, 'utf8')
  assert.throws(() => listConversations('antigravity', sid), /版本 3/)
  const v3Begin = beginConversation('antigravity', sid, { fresh: true, title: '不应覆盖高版本' })
  assert.equal(v3Begin.ok, false)
  assert.equal(v3Begin.code, 'CONVERSATION_STORE_ERROR')
  assert.equal(readFileSync(file, 'utf8'), v3Raw, '高版本文件必须原样保留')
})

await check('异步注册表入口等待锁时不阻塞事件循环', async () => {
  freshHome('async-lock')
  const sid = 'sid-async-lock'
  const file = sessionFilePath('antigravity', sid)
  mkdirSync(dirname(file), { recursive: true })
  const lockPath = file + '.lock'
  mkdirSync(lockPath)
  writeFileSync(
    join(lockPath, 'owner.json'),
    JSON.stringify({ token: 'other-owner', pid: process.pid, host: hostname(), createdAt: Date.now() }),
    'utf8',
  )
  let timerFired = false
  const timer = setTimeout(() => {
    timerFired = true
    rmSync(lockPath, { recursive: true, force: true })
  }, 80)
  const started = Date.now()
  const begun = await beginConversationAsync('antigravity', sid, { fresh: true, title: '异步等锁' })
  clearTimeout(timer)
  assert.equal(begun.ok, true, JSON.stringify(begun))
  assert.equal(timerFired, true, '等待锁期间事件循环必须能执行计时器')
  assert.ok(Date.now() - started >= 60, '应确实等待过锁')
  releaseConversationLease('antigravity', sid, begun.conversationId, begun.leaseToken)
  assert.equal(rollbackFreshConversation('antigravity', sid, begun.conversationId, begun.previousDefaultId), true)
})

await check('超过单会话记录上限时淘汰最旧未被租用的非默认会话', async () => {
  freshHome('cap')
  const sid = 'sid-cap'
  const file = sessionFilePath('codex', sid)
  mkdirSync(dirname(file), { recursive: true })
  const conversations = {}
  for (let i = 0; i < MAX_CONVERSATIONS_PER_SCOPE; i += 1) {
    const id = 'conv-' + String(i).padStart(16, '0')
    conversations[id] = { sessionId: 'up-' + i, title: 'old-' + i, createdAt: 1000 + i, updatedAt: 1000 + i, lastUsedAt: 1000 + i }
  }
  const ids = Object.keys(conversations)
  const defaultId = ids[ids.length - 1]
  writeFileSync(file, JSON.stringify({ version: 2, conversations, defaultConversationId: defaultId, updatedAt: Date.now() }), 'utf8')
  const lease = acquireConversationLease('codex', sid, ids[0])
  assert.equal(lease.ok, true)
  const fresh = beginConversation('codex', sid, { fresh: true, title: '新会话' })
  assert.equal(fresh.ok, true)
  const listed = listConversations('codex', sid)
  assert.equal(listed.conversations.length, MAX_CONVERSATIONS_PER_SCOPE)
  assert.equal(listed.conversations.some((item) => item.conversationId === fresh.conversationId), true)
  assert.equal(listed.conversations.some((item) => item.conversationId === ids[0]), true, '租约占用中的旧会话不得被淘汰')
  assert.equal(listed.conversations.some((item) => item.conversationId === defaultId), true, '默认会话不得被淘汰')
  assert.equal(listed.conversations.some((item) => item.conversationId === ids[1]), false, '应淘汰最旧的可淘汰会话')
  releaseConversationLease('codex', sid, ids[0], lease.token)
  releaseConversationLease('codex', sid, fresh.conversationId, fresh.leaseToken)
})


await check('租约释放按 token 校验；同机存活 PID 的陈旧目录锁仍可按最大持有时长回收', async () => {
  freshHome('lock-pid-reuse')
  const sid = 'sid-pid-reuse'
  const conv = 'conv-1111111111111111'
  const first = acquireConversationLease('antigravity', sid, conv)
  assert.equal(first.ok, true)
  assert.equal(releaseConversationLease('antigravity', sid, conv, 'wrong-token'), false)
  assert.equal(conversationLeaseOwner('antigravity', sid, conv)?.token, first.token)
  assert.equal(releaseConversationLease('antigravity', sid, conv, first.token), true)
  assert.equal(conversationLeaseOwner('antigravity', sid, conv), undefined)
  const second = acquireConversationLease('antigravity', sid, conv)
  assert.equal(second.ok, true)
  assert.equal(releaseConversationLease('antigravity', sid, conv, first.token), false, '旧 token 不得删除新租约')
  assert.equal(conversationLeaseOwner('antigravity', sid, conv)?.token, second.token)
  assert.equal(releaseConversationLease('antigravity', sid, conv, second.token), true)

  const lockSid = 'sid-stale-lock'
  const file = sessionFilePath('antigravity', lockSid)
  mkdirSync(dirname(file), { recursive: true })
  const lockPath = file + '.lock'
  mkdirSync(lockPath)
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  writeFileSync(
    join(lockPath, 'owner.json'),
    JSON.stringify({ token: 'crashed-owner', pid: process.pid, host: hostname(), createdAt: old.getTime() }),
    'utf8',
  )
  utimesSync(lockPath, old, old)
  const started = Date.now()
  const begun = beginConversation('antigravity', lockSid, { fresh: true, title: 'PID 复用锁' })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  assert.ok(Date.now() - started < 5000, '陈旧目录锁不应再等待 6 秒超时')
  assert.equal(rollbackFreshConversation('antigravity', lockSid, begun.conversationId, begun.previousDefaultId), true)
  assert.equal(releaseConversationLease('antigravity', lockSid, begun.conversationId, begun.leaseToken), true)
})


await check('跨主机租约在心跳新鲜期内不按本机 PID 误判陈旧', async () => {
  freshHome('cross-host-lease')
  const sid = 'sid-remote-lease'
  const conv = 'conv-2222222222222222'
  const leasesDir = join(process.env.DSH_HOME, 'multi-subagent-sessions', 'leases')
  mkdirSync(leasesDir, { recursive: true })
  const key = sid + '::antigravity::' + conv
  const fileName = createHash('sha256').update(key).digest('hex').slice(0, 32) + '.json'
  const file = join(leasesDir, fileName)
  const now = Date.now()
  writeFileSync(
    file,
    JSON.stringify({ token: 'remote-token', pid: 999999, host: 'definitely-other-host', createdAt: now, heartbeatAt: now }),
    { encoding: 'utf8', mode: 0o600 },
  )
  const blocked = acquireConversationLease('antigravity', sid, conv)
  assert.equal(blocked.ok, false, '远端主机的新鲜租约应视为占用，不能因本机不存在该 PID 而回收')
  assert.equal(blocked.reason, 'busy')
  assert.equal(conversationLeaseOwner('antigravity', sid, conv)?.token, 'remote-token')
  const old = new Date(Date.now() - 10 * 60 * 1000)
  utimesSync(file, old, old)
  const taken = acquireConversationLease('antigravity', sid, conv)
  assert.equal(taken.ok, true, '远端租约超过 5 分钟无心跳应可回收')
  assert.equal(releaseConversationLease('antigravity', sid, conv, taken.token), true)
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
