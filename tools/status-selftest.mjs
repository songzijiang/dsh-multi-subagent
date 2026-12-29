/**
 * antigravity_status 自测：不启动 agy、不碰真实 ~/.dsh。
 *
 * 覆盖的判据：
 *   · 没有运行时返回可读的空结果，而不是抛错；
 *   · 两个运行共用一份日志文件时，各自按 liveOffset 只看到自己那一段
 *     （这是本工具和"直接读日志尾部"的关键区别，错了就会把别人的工具调用算到自己头上）；
 *   · 工具次数/用量与 delegate 完成卡片用同一套统计（live-log.summarizeEvents）；
 *   · run 过滤、lines 上限、跨会话运行不冒充本会话。
 *
 * 跑法：node tools/status-selftest.mjs
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'agy-status-selftest-'))
const logPath = join(dir, 'live.log')
process.env.ANTIGRAVITY_LIVE_LOG = logPath

let failures = 0
function check(name, body) {
  try {
    body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

try {
  // 第一段：上一个运行留下的完整事件
  const first = [
    '14:00:01 [思考] 先读入口',
    '14:00:02 [工具] read: index.js',
    '14:00:03 [用量] 1200 / 2000000',
    '14:00:04 [用量] 800 / 2000000',
    '14:00:09 [退出] 完成，用时 8s',
    '',
  ].join('\n')
  writeFileSync(logPath, first, 'utf8')
  const offsetA = Buffer.byteLength(first, 'utf8')

  // 第二段：当前运行
  appendFileSync(
    logPath,
    [
      '14:01:00 [思考] 现在审同步链路',
      '14:01:01 [工具] grep: delete',
      '14:01:02 [工具] read: sync.mjs',
      '14:01:03 [状态] read → completed',
      '14:01:04 [用量] 3400 / 2000000',
      '',
    ].join('\n'),
    'utf8',
  )

  const { createStatusTool, STATUS_TOOL_NAME } = await import('../lib/status.mjs')

  const makeRuns = (list) => ({
    list(sid) {
      const all = Array.isArray(list) ? list : []
      return typeof sid === 'string' && sid !== '' ? all.filter((one) => one.sid === sid) : all
    },
  })

  const runA = {
    id: 'child-1',
    name: 'ext_subagent',
    engine: 'antigravity',
    startedAt: Date.now() - 120_000,
    sid: 'sess-a',
    callId: 'call-1',
    title: '审查 A',
    mode: 'async',
    liveOffset: 0,
    promptHead: '先读入口',
  }
  const runB = {
    id: 'child-2',
    name: 'ext_subagent',
    engine: 'codex',
    startedAt: Date.now() - 30_000,
    sid: 'sess-a',
    callId: 'call-2',
    title: '审查 B',
    mode: 'async',
    liveOffset: offsetA,
    promptHead: '现在审同步链路',
  }

  const execA = { agent: { session: { id: 'sess-a' } } }
  const execOther = { agent: { session: { id: 'sess-other' } } }

  console.log('ext_subagent_status 自测')

  check('工具定义完整', () => {
    const tool = createStatusTool({ runs: makeRuns([]), log: {} })
    assert.equal(tool.name, 'ext_subagent_status')
    assert.equal(STATUS_TOOL_NAME, 'ext_subagent_status')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.presentationMeta({}, { ok: true, summary: 'x' }), null)
  })

  await checkAsync('没有运行时给出空结果而不是报错', async () => {
    const tool = createStatusTool({ runs: makeRuns([]), log: {} })
    const out = await tool.execute({}, execA)
    assert.equal(out.ok, true)
    assert.equal(out.kind, 'empty')
    assert.deepEqual(out.runs, [])
    assert.match(out.summary, /没有正在运行/)
  })

  await checkAsync('两个运行按偏移各看各的', async () => {
    const tool = createStatusTool({ runs: makeRuns([runA, runB]), log: {} })
    const out = await tool.execute({}, execA)
    assert.equal(out.ok, true)
    assert.equal(out.kind, 'runs')
    assert.equal(out.runs.length, 2)

    const a = out.runs.find((one) => one.id === 'child-1')
    const b = out.runs.find((one) => one.id === 'child-2')
    assert.ok(a && b, '两个运行都应出现在结果里')
    assert.match(out.summary, /Codex/)
    assert.ok(!out.summary.includes('Antigravity 正在运行'))
    assert.equal(a.engine, 'antigravity')
    assert.equal(b.engine, 'codex')

    // A 只看第一段：1 次真实工具调用、累计用量 1200 + 800 = 2000。
    assert.equal(a.toolCalls, 1, `A 的工具次数应为 1，实际 ${a.toolCalls}`)
    assert.equal(a.tokens, 2000)
    assert.ok(a.events.some((line) => line.includes('index.js')))
    assert.ok(!a.events.some((line) => line.includes('sync.mjs')), 'A 不该看到 B 的事件')

    // B 只看第二段：2 次真实工具调用（状态行不算）、累计用量 3400。
    assert.equal(b.toolCalls, 2, `B 的工具次数应为 2，实际 ${b.toolCalls}`)
    assert.equal(b.tokens, 3400)
    assert.ok(b.events.some((line) => line.includes('sync.mjs')))
    assert.ok(!b.events.some((line) => line.includes('index.js')), 'B 不该看到 A 的事件')

    // 标题在输出里，主会话据此认出是哪个任务。
    assert.match(out.summary, /「审查 A」/)
    assert.match(out.summary, /「审查 B」/)
    assert.match(out.summary, /已跑 2m/)
  })

  await checkAsync('按标题/名字过滤', async () => {
    const tool = createStatusTool({ runs: makeRuns([runA, runB]), log: {} })
    const out = await tool.execute({ run: '审查 B' }, execA)
    assert.equal(out.runs.length, 1)
    assert.equal(out.runs[0].id, 'child-2')
  })

  await checkAsync('按 id 过滤', async () => {
    const tool = createStatusTool({ runs: makeRuns([runA, runB]), log: {} })
    const out = await tool.execute({ run: 'child-1' }, execA)
    assert.equal(out.runs.length, 1)
    assert.equal(out.runs[0].id, 'child-1')
  })

  await checkAsync('按 conversation_id 过滤', async () => {
    const runC = { ...runB, id: 'child-conv', title: '审查 C', conversationId: 'conv-1234567890abcdef' }
    const tool = createStatusTool({ runs: makeRuns([runA, runB, runC]), log: {} })
    const out = await tool.execute({ run: 'conv-1234567890abcdef' }, execA)
    assert.equal(out.runs.length, 1)
    assert.equal(out.runs[0].id, 'child-conv')
    assert.match(out.summary, /conversation_id=conv-1234567890abcdef/)
    const partial = await tool.execute({ run: '1234567890' }, execA)
    assert.equal(partial.runs.length, 1)
    assert.equal(partial.runs[0].id, 'child-conv')
  })

  await checkAsync('找不到匹配时说明当前有几个在跑', async () => {
    const tool = createStatusTool({ runs: makeRuns([runA, runB]), log: {} })
    const out = await tool.execute({ run: '不存在' }, execA)
    assert.equal(out.ok, true)
    assert.equal(out.kind, 'empty')
    assert.match(out.summary, /本会话没有匹配/)
  })

  await checkAsync('别的会话在跑时不泄露给本会话', async () => {
    const tool = createStatusTool({ runs: makeRuns([runA, runB]), log: {} })
    const out = await tool.execute({}, execOther)
    assert.equal(out.ok, true)
    assert.equal(out.kind, 'empty')
    assert.equal(out.runs.length, 0)
    assert.ok(!out.summary.includes('审查 A'))
    assert.ok(!out.summary.includes('审查 B'))
    const byName = await tool.execute({ run: '审查 A' }, execOther)
    assert.equal(byName.runs.length, 0)
  })

  await checkAsync('按单个任务过滤时仍用全部运行偏移定上界，不串读后启动任务的日志', async () => {
    const other = { ...runB, id: 'child-other', sid: 'sess-other', title: '审查 Z', liveOffset: offsetA }
    const tool = createStatusTool({ runs: makeRuns([runA, other]), log: {} })
    const out = await tool.execute({ run: '审查 A' }, execA)
    assert.equal(out.runs.length, 1)
    assert.equal(out.runs[0].id, 'child-1')
    assert.ok(!out.summary.includes('sync.mjs'), 'A 的日志窗口不能读到后启动任务写入的日志')
    assert.equal(out.runs[0].toolCalls, 1)
  })

  await checkAsync('本会话有任务时只显示本会话的', async () => {
    const other = { ...runB, id: 'child-3', sid: 'sess-other', title: '审查 C', liveOffset: offsetA }
    const tool = createStatusTool({ runs: makeRuns([runA, other]), log: {} })
    const out = await tool.execute({}, execA)
    assert.equal(out.runs.length, 1)
    assert.equal(out.runs[0].id, 'child-1')
    assert.match(out.summary, /本会话/)
  })

  await checkAsync('lines 有上限', async () => {
    const tool = createStatusTool({ runs: makeRuns([runB]), log: {} })
    const capped = await tool.execute({ lines: 100000 }, execA)
    assert.ok(capped.runs[0].events.length <= 300, 'lines 应被截到上限内')
  })

  await checkAsync('日志文件不存在时降级而不抛错', async () => {
    process.env.ANTIGRAVITY_LIVE_LOG = join(dir, 'nope.log')
    try {
      const tool = createStatusTool({ runs: makeRuns([runA]), log: {} })
      const out = await tool.execute({}, execA)
      assert.equal(out.ok, true)
      assert.equal(out.runs[0].events.length, 0)
      assert.ok(out.runs[0].toolCalls === 0)
      assert.match(out.summary, /还没有事件/)
    } finally {
      process.env.ANTIGRAVITY_LIVE_LOG = logPath
    }
  })

  await checkAsync('runs 服务缺失时也能返回', async () => {
    const tool = createStatusTool({ runs: undefined, log: {} })
    const out = await tool.execute({}, execA)
    assert.equal(out.ok, true)
    assert.equal(out.kind, 'empty')
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exitCode = 1
} else {
  console.log('\n全部通过')
}
