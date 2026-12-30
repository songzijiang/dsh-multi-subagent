/**
 * 运行详情归档自测：临时目录、纯 Node 断言，不启动 CLI。
 * 跑法：node tools/run-archive-selftest.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRunArchive, RUN_ARCHIVE_LIMIT } from '../lib/run-archive.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dsh-run-archive-'))
let failures = 0
function check(name, body) {
  try {
    body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.stack ?? error}`)
  }
}

function entry(overrides = {}) {
  return {
    id: 'run-1',
    sid: 's1',
    status: 'done',
    title: '任务一',
    name: 'agy-1',
    engine: 'antigravity',
    mode: 'blocking',
    conversationId: 'conv-a',
    permission: 'allow',
    model: 'gemini-4-neon-low',
    effort: 'follow',
    prompt: '做一件事',
    reply: '完成',
    startedAt: 100,
    endedAt: 200,
    events: ['[启动] agy', '[退出] code=0'],
    ...overrides,
  }
}

check('记录、查询、按 sid 隔离与 conversation 聚合', () => {
  const file = join(dir, 'basic.json')
  const archive = createRunArchive({ file, now: () => 999 })
  assert.equal(archive.record(entry()), true)
  assert.equal(archive.record(entry()), false, '同一 run id 首次写入后忽略')
  assert.equal(archive.record(entry({ id: 'run-2', title: '任务二', startedAt: 300, endedAt: 400 })), true)
  assert.equal(archive.record(entry({ id: 'run-3', conversationId: 'conv-b', startedAt: 500, endedAt: 600 })), true)
  assert.equal(archive.record(entry({ id: 'run-4', sid: 's2', conversationId: 'conv-a' })), true)
  assert.equal(archive.record(entry({ id: 'run-5', sid: '', title: '无会话' })), false, '缺少 sid 不落盘')
  const one = archive.get('run-1', 's1')
  assert.equal(one.title, '任务一')
  assert.equal(one.permission, 'allow')
  assert.equal(one.model, 'gemini-4-neon-low')
  assert.deepEqual(one.events, ['[启动] agy', '[退出] code=0'])
  assert.equal(archive.get('run-1', 's2'), undefined, '跨 sid 不可读')
  one.events.push('被污染')
  assert.deepEqual(archive.get('run-1', 's1').events, ['[启动] agy', '[退出] code=0'], '返回副本')
  assert.deepEqual(archive.list({ sid: 's1', conversationId: 'conv-a' }).map((item) => item.id), ['run-1', 'run-2'])
  assert.deepEqual(archive.list({ sid: 's1', conversationId: 'conv-b' }).map((item) => item.id), ['run-3'])
  assert.deepEqual(archive.list({ sid: 's2' }).map((item) => item.id), ['run-4'])
  assert.deepEqual(archive.list({}).map((item) => item.id), [], '缺少 sid 不返回任何记录')
})

check('脱敏与体积/事件上限', () => {
  const archive = createRunArchive({ file: join(dir, 'limits.json') })
  const events = Array.from({ length: 240 }, (_, index) => `[工具] 第 ${index} 行 sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345` + 'x'.repeat(900))
  assert.equal(archive.record(entry({
    id: 'big',
    prompt: 'p'.repeat(9000) + ' sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345',
    reply: 'r'.repeat(13000),
    events,
    endedAt: 1000,
  })), true)
  const got = archive.get('big', 's1')
  assert.equal(got.events.length, 200)
  assert.equal(got.eventsTruncated, true)
  assert.ok(got.events[0].length <= 600)
  assert.ok(got.events[0].includes('第 0 行'), '超限时保留头部 [启动]/[任务] 一侧')
  assert.ok(got.events[19].includes('第 19 行'))
  assert.ok(got.events[20].includes('第 60 行'), '超限时保留尾部 180 行（含最后事件）')
  assert.ok(got.events[199].includes('第 239 行'), '最后事件不得丢失')
  assert.equal(got.prompt.length, 8000)
  assert.equal(got.reply.length, 12000)
  assert.ok(!got.events[0].includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345'), '过程日志脱敏')
  assert.equal(archive.record(entry({ id: 'hint', events: ['a', 'b'], eventsTruncated: true })), true)
  assert.equal(archive.get('hint', 's1').eventsTruncated, true, '上游窗口截断标记必须保留')
  assert.equal(archive.record(entry({ id: 'spaces', prompt: ' '.repeat(5000) + '正文' })), true)
  assert.equal(archive.get('spaces', 's1').prompt, '正文', '前置空白不得挤占有效字符窗口')
  assert.equal(archive.record(entry({ id: 'cancel-reply', status: 'canceled', reply: '', endedAt: 500 })), true)
  assert.equal(archive.fillReply('cancel-reply', 's1', '已产出的部分回复'), true)
  assert.equal(archive.get('cancel-reply', 's1').reply, '已产出的部分回复')
  assert.equal(archive.fillReply('cancel-reply', 's1', '再次覆盖'), false, '部分回复只补填一次')
  assert.equal(archive.record(entry({
    id: 'truncated-pem',
    prompt: '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(300000),
  })), true)
  const pem = archive.get('truncated-pem', 's1').prompt
  assert.ok(!pem.includes('AAAA'), '硬上限截断后的 PEM 正文不得明文落盘')
  assert.ok(pem.startsWith('[redacted private key]'))
})

check('持久化重载、损坏原文件备份与容量淘汰', () => {
  const file = join(dir, 'persist.json')
  const warnings = []
  const first = createRunArchive({ file, limit: 2, log: { warn: (message) => warnings.push(message) } })
  assert.equal(first.record(entry({ id: 'old', endedAt: 100 })), true)
  assert.equal(first.record(entry({ id: 'mid', endedAt: 200 })), true)
  assert.equal(first.record(entry({ id: 'new', endedAt: 300 })), true)
  assert.equal(first.size, 2)
  const reloaded = createRunArchive({ file, limit: 2 })
  assert.deepEqual(reloaded.list({ sid: 's1' }).map((item) => item.id), ['mid', 'new'])
  const corrupt = join(dir, 'corrupt.json')
  writeFileSync(corrupt, '{bad json', 'utf8')
  const corruptArchive = createRunArchive({ file: corrupt, log: { warn: (message) => warnings.push(message) } })
  assert.ok(warnings.length >= 1, '损坏读取应告警')
  assert.equal(corruptArchive.record(entry({ id: 'after-corrupt' })), true)
  assert.ok(existsSync(corrupt))
  assert.ok(readdirSync(dir).some((name) => name.startsWith('corrupt.json.corrupt-')), '覆盖前备份损坏原文件')
  assert.doesNotThrow(() => JSON.parse(readFileSync(corrupt, 'utf8')))
  for (const [name, body] of [['shape.json', '{"nonsense":true}']]) {
    const shapeFile = join(dir, name)
    writeFileSync(shapeFile, body, 'utf8')
    const shapeArchive = createRunArchive({ file: shapeFile, log: { warn: (message) => warnings.push(message) } })
    assert.equal(shapeArchive.record(entry({ id: 'recovered-' + name })), true)
    assert.ok(readdirSync(dir).some((entry) => entry.startsWith(name + '.corrupt-')), `${name} 覆盖前必须备份`)
    assert.doesNotThrow(() => JSON.parse(readFileSync(shapeFile, 'utf8')))
  }
  const futureFile = join(dir, 'future.json')
  const futureBody = '{"version":999,"entries":[]}'
  writeFileSync(futureFile, futureBody, 'utf8')
  const futureArchive = createRunArchive({ file: futureFile, log: { warn: (message) => warnings.push(message) } })
  assert.equal(futureArchive.record(entry({ id: 'memory-only' })), true, '高版本仍可内存归档')
  assert.equal(readFileSync(futureFile, 'utf8'), futureBody, '高版本原文件不得被降级覆盖')
  assert.ok(futureArchive.get('memory-only', 's1'), '内存归档应可查询')
  const blockedDir = join(dir, 'blocked-as-dir')
  mkdirSync(blockedDir)
  const blockedArchive = createRunArchive({ file: blockedDir, log: { warn: (message) => warnings.push(message) } })
  assert.equal(blockedArchive.record(entry({ id: 'io-blocked' })), true)
  assert.ok(statSync(blockedDir).isDirectory(), '读取失败时不得移动或覆盖原路径')
  const floorArchive = createRunArchive({ limit: 21 })
  for (let i = 0; i < 30; i += 1) floorArchive.record(entry({ id: 's1-' + i, sid: 's1', endedAt: i + 1 }))
  floorArchive.record(entry({ id: 's2-0', sid: 's2', endedAt: 100 }))
  assert.equal(floorArchive.size, 21)
  assert.equal(floorArchive.list({ sid: 's2' }).length, 1, '单会话刷屏不得挤掉其他会话的全部归档')
  assert.equal(RUN_ARCHIVE_LIMIT, 300)
})

try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  /* ignore */
}
if (failures > 0) {
  console.log(`失败 ${failures} 项`)
  process.exit(1)
}
console.log('全部通过')
