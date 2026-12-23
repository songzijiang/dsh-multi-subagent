/**
 * 出错诊断、旧状态迁移、按会话存储与失败链路集成的自测。
 * 不访问网络、不调用真实 CLI；唯一会起子进程的用例使用假 Codex CLI，并在沙箱禁止管道时跳过。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSubagentTools } from '../lib/delegate.mjs'
import {
  cleanupRunDiagnostics,
  compactDiagnosis,
  diagnoseFailure,
  diagnosticFilePath,
  formatDiagnosisBlock,
  readRunDiagnostic,
  writeRunDiagnostic,
} from '../lib/diagnostics.mjs'
import { forgetSession, readSavedSession, saveSession } from '../lib/session-store.mjs'
import { migrateLegacyState } from '../lib/state-migration.mjs'
import { loadSettings, stateDirFromModuleUrl } from '../lib/settings.mjs'
import { createWelcomeStore } from '../lib/welcome.mjs'
import { pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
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

console.log('dsh-multi-subagent 诊断与迁移自测')

/** 等待 shim 对指定 JSON-RPC id 的响应（shim 在 stdin 结束前不会自行退出）。 */
function waitForPromptResponse(shim, id, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      shim.stdout.off('data', onData)
      shim.off('error', onError)
      shim.off('close', onClose)
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error('等待 shim 响应超时')), timeoutMs)
    const onData = (chunk) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message && message.id === id) finish(resolve, message)
      }
    }
    const onError = (error) => finish(reject, error)
    const onClose = () => finish(reject, new Error('shim 提前退出，未收到 prompt 响应'))
    shim.stdout.setEncoding('utf8')
    shim.stdout.on('data', onData)
    shim.once('error', onError)
    shim.once('close', onClose)
  })
}

function waitForExit(shim, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (shim.exitCode !== null || shim.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        shim.kill()
      } catch {
        /* ignore */
      }
      resolve()
    }, timeoutMs)
    shim.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

check('失败分类矩阵：未登录 / API Key / 配额 / 限流 / 模型 / 网络 / CLI / 权限 / 空输出', () => {
  const login = diagnoseFailure({ engine: 'codex', error: new Error('Error: not logged in. Please run codex login.') })
  assert.equal(login.code, 'AUTH_NOT_LOGGED_IN')
  assert.equal(login.category, 'auth')
  assert.equal(login.action, 'login')
  assert.equal(login.retryable, false)
  assert.ok(login.fixes.some((fix) => fix.includes('codex login')))

  const key = diagnoseFailure({ engine: 'claude', error: new Error('Invalid API key · Please run /login') })
  assert.equal(key.code, 'AUTH_API_KEY_INVALID')
  assert.ok(key.fixes.some((fix) => fix.includes('ANTHROPIC_API_KEY')))
  assert.ok(key.fixes.some((fix) => fix.includes('/login')))

  assert.equal(diagnoseFailure({ engine: 'agy', error: '请先登录 agy' }).code, 'AUTH_NOT_LOGGED_IN')
  assert.equal(
    diagnoseFailure({ engine: 'claude', error: 'Error: Insufficient quota. Please check your plan and billing details.' }).code,
    'QUOTA_EXHAUSTED',
  )
  const quota = diagnoseFailure({ engine: 'codex', message: 'insufficient_quota' })
  assert.equal(quota.code, 'QUOTA_EXHAUSTED')
  assert.equal(quota.retryable, false)
  const rate = diagnoseFailure({ engine: 'codex', message: 'HTTP 429 Too Many Requests (rate limit)' })
  assert.equal(rate.code, 'RATE_LIMITED')
  assert.equal(rate.retryable, true)
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'model_not_found: gpt-99 does not exist' }).code, 'MODEL_UNAVAILABLE')
  const network = diagnoseFailure({ engine: 'claude', message: 'Network error: connect ECONNREFUSED 127.0.0.1:443' })
  assert.equal(network.code, 'NETWORK_ERROR')
  assert.equal(network.retryable, true)

  const missing = diagnoseFailure({ engine: 'antigravity', error: 'spawn /usr/bin/agy ENOENT', phase: 'startup' })
  assert.equal(missing.code, 'CLI_NOT_FOUND')
  assert.ok(missing.fixes.some((fix) => fix.includes('MULTI_SUBAGENT_AGY')))
  assert.ok(missing.fixes.some((fix) => fix.includes('ANTIGRAVITY_AGY')))
  assert.equal(diagnoseFailure({ engine: 'codex', error: 'spawn /bin/codex EACCES', phase: 'startup' }).code, 'CLI_NOT_EXECUTABLE')
  assert.equal(diagnoseFailure({ engine: 'claude', message: 'permission denied: cannot write output file' }).code, 'PERMISSION_DENIED')
  assert.equal(
    diagnoseFailure({ engine: 'claude', message: 'cwd does not exist: C:\\missing' }).code,
    'WORKDIR_INVALID',
  )

  const empty = diagnoseFailure({ engine: 'claude', permission: 'reject', stopReason: 'completed', hasText: false })
  assert.equal(empty.code, 'EMPTY_OUTPUT')
  assert.ok(empty.fixes.some((fix) => fix.includes('仅审阅')))
  const emptyAllow = diagnoseFailure({ engine: 'claude', permission: 'allow', stopReason: 'completed', hasText: false })
  assert.equal(emptyAllow.code, 'EMPTY_OUTPUT')
  assert.ok(emptyAllow.fixes.every((fix) => !fix.includes('仅审阅')))

  const exited = diagnoseFailure({ engine: 'codex', message: 'boom', exitCode: 7 })
  assert.equal(exited.code, 'PROCESS_EXIT')
  assert.match(exited.summary, /7/)
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'anything', rawDiag: { code: 'TIMEOUT_STALL' } }).code, 'TIMEOUT_STALL')
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'x', rawDiag: { code: 'PROTOCOL_ERROR' } }).code, 'PROTOCOL_ERROR')
  assert.equal(
    diagnoseFailure({ engine: 'codex', rawDiag: { code: 'AUTH_NOT_LOGGED_IN' }, message: 'weird' }).code,
    'UNKNOWN_FAILURE',
    'shim 不能借旁路文件注入非结构性错误码',
  )
  const unknown = diagnoseFailure({ engine: 'codex', message: 'something odd happened' })
  assert.equal(unknown.code, 'UNKNOWN_FAILURE')
  assert.equal(unknown.retryable, false)

  // 复核回归：网络/认证/协议/业务错误的优先级与错误 cause 链
  assert.equal(diagnoseFailure({ engine: 'claude', message: 'connect ETIMEDOUT 104.18.0.1:443' }).code, 'NETWORK_ERROR')
  assert.equal(diagnoseFailure({ engine: 'claude', message: 'request failed: connect timeout' }).code, 'NETWORK_ERROR')
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'TLS protocol error while connecting' }).code, 'NETWORK_ERROR')
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'JSON-RPC error: not logged in' }).code, 'AUTH_NOT_LOGGED_IN')
  assert.equal(diagnoseFailure({ engine: 'codex', message: 'authentication_error: OAuth token expired' }).code, 'AUTH_NOT_LOGGED_IN')
  const caused = new Error('subagent-acp: Subagent failure (category: configuration)', {
    cause: new Error(String.raw`ENOENT: no such file or directory, chdir 'C:\missing'`),
  })
  assert.equal(diagnoseFailure({ engine: 'codex', error: caused }).code, 'WORKDIR_INVALID')
  const fromDiagnostic = diagnoseFailure({
    engine: 'codex',
    message: 'Subagent failure (exit code: 7)',
    rawDiag: { error: '', errors: [], stderrTail: '' },
  })
  assert.equal(fromDiagnostic.code, 'PROCESS_EXIT')
  assert.match(fromDiagnostic.summary, /7/)
  const rawErrorsEvidence = diagnoseFailure({
    engine: 'codex',
    diagnostic: 'stop reason: refusal',
    rawDiag: { error: '', errors: ['not logged in: run codex login'], stderrTail: '' },
  })
  assert.equal(rawErrorsEvidence.code, 'AUTH_NOT_LOGGED_IN')
  assert.match(rawErrorsEvidence.evidence, /not logged in/)
})

check('证据脱敏、限长与展示格式', () => {
  const secret = 'sk-ant-abcdefghijklmnopqrstuvwxyz123456'
  const diagnosis = diagnoseFailure({
    engine: 'claude',
    error: `Invalid API key: ${secret} Authorization: Bearer ${secret}\n${'x'.repeat(2000)}`,
  })
  assert.equal(diagnosis.code, 'AUTH_API_KEY_INVALID')
  assert.ok(!diagnosis.evidence.includes(secret), '证据不得泄露密钥')
  assert.ok(!diagnosis.evidence.includes('\n'), '证据应折成单行')
  assert.ok(diagnosis.evidence.length <= 361)
  const block = formatDiagnosisBlock(diagnosis)
  assert.match(block, /诊断：AUTH_API_KEY_INVALID/)
  assert.match(block, /证据：/)
  assert.match(block, /建议：/)
  assert.match(block, /不要原样重试/)
  const compact = compactDiagnosis(diagnosis)
  assert.equal(compact.code, 'AUTH_API_KEY_INVALID')
  assert.ok(Array.isArray(compact.fixes))
  assert.ok(compact.fixes.length <= 4)
  const retryable = diagnoseFailure({ engine: 'codex', message: 'HTTP 429 rate limit' })
  assert.match(formatDiagnosisBlock(retryable), /可以再调用/)
})

check('旁路诊断文件：写入、读取即删、脱敏限长与过期清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-store-'))
  try {
    const runtimeDir = join(dir, 'multi-subagent-runtime')
    const tag = 'abc123def456'
    assert.equal(writeRunDiagnostic('bad', { engine: 'codex' }, { dir: runtimeDir }), false)
    assert.equal(diagnosticFilePath('../evil', { dir: runtimeDir }), '')
    assert.equal(
      writeRunDiagnostic(tag, {
        engine: 'codex',
        phase: 'exit',
        error: `Invalid API key: sk-ant-${'z'.repeat(40)} ${'长'.repeat(1000)}`,
        errors: ['not logged in: run codex login'],
        stderrTail: 'stderr-secret Authorization: Bearer abcdefghijklmnop',
        exitCode: 1,
        signal: null,
        stopReason: 'refusal',
      }, { dir: runtimeDir }),
      true,
    )
    assert.ok(existsSync(join(runtimeDir, `diag-${tag}.json`)))
    const read = readRunDiagnostic(tag, { dir: runtimeDir })
    assert.equal(read.engine, 'codex')
    assert.equal(read.exitCode, 1)
    assert.equal(read.stopReason, 'refusal')
    assert.ok(read.errors.includes('not logged in: run codex login'))
    assert.ok(!read.error.includes('z'.repeat(40)), '写盘前必须脱敏')
    assert.ok(!read.stderrTail.includes('abcdefghijklmnop'), 'stderr 必须脱敏')
    assert.ok(read.error.length <= 601)
    assert.equal(existsSync(join(runtimeDir, `diag-${tag}.json`)), false, '读取后应删除')
    assert.equal(readRunDiagnostic(tag, { dir: runtimeDir }), undefined)

    const oldTag = 'old123old123'
    const newTag = 'new123new456'
    writeRunDiagnostic(oldTag, { engine: 'claude', error: 'old' }, { dir: runtimeDir })
    writeRunDiagnostic(newTag, { engine: 'claude', error: 'new' }, { dir: runtimeDir })
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    utimesSync(join(runtimeDir, `diag-${oldTag}.json`), oldTime, oldTime)
    assert.equal(cleanupRunDiagnostics({ dir: runtimeDir }), 1)
    assert.equal(existsSync(join(runtimeDir, `diag-${oldTag}.json`)), false)
    assert.ok(existsSync(join(runtimeDir, `diag-${newTag}.json`)))
    assert.equal(readRunDiagnostic(newTag, { dir: runtimeDir })?.error, 'new')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('会话续接存储：按会话分文件、sID 为空不共享、旧映射回退与删除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-session-store-'))
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = dir
    assert.equal(saveSession('codex', '', 'x'), false)
    assert.equal(readSavedSession('codex', ''), undefined)
    for (let i = 0; i < 20; i += 1) assert.equal(saveSession('codex', `sid-${i}`, `session-${i}`), true)
    for (let i = 0; i < 20; i += 1) assert.equal(readSavedSession('codex', `sid-${i}`)?.sessionId, `session-${i}`)
    assert.equal(readSavedSession('claude', 'sid-0'), undefined, '不同引擎不能共享会话 id')
    assert.equal(saveSession('codex', 'sid-x', 'new-id'), true)
    assert.equal(readSavedSession('codex', 'sid-x')?.legacy, false)

    writeFileSync(
      join(dir, 'antigravity-sessions.json'),
      JSON.stringify({
        'legacy-agy': { sessionId: 'from-legacy-agy', at: 1 },
        'legacy-claude::claude': { sessionId: 'from-legacy-claude', at: 2 },
      }),
      'utf8',
    )
    assert.equal(readSavedSession('antigravity', 'legacy-agy')?.sessionId, 'from-legacy-agy')
    assert.equal(readSavedSession('claude', 'legacy-claude')?.sessionId, 'from-legacy-claude')
    assert.equal(readSavedSession('codex', 'legacy-agy'), undefined)
    forgetSession('antigravity', 'legacy-agy')
    assert.equal(readSavedSession('antigravity', 'legacy-agy'), undefined)
    assert.equal(readSavedSession('claude', 'legacy-claude')?.sessionId, 'from-legacy-claude', '删除不得误伤其他会话')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

check('旧状态迁移：缺失时复制新命名、不覆盖、不删除旧文件；新设置优先且损坏 fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-state-migration-'))
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = dir
    writeFileSync(join(dir, 'antigravity-subagent.json'), JSON.stringify({ enabled: false, permission: 'reject', model: 'm-old' }), 'utf8')
    writeFileSync(join(dir, 'antigravity-subagent-welcome.json'), JSON.stringify({ version: 1, seen: true, acknowledgedAt: 123 }), 'utf8')
    writeFileSync(join(dir, 'antigravity-subagent-outcomes.json'), JSON.stringify({ version: 1, outcomes: [] }), 'utf8')
    const moved = migrateLegacyState({ dir })
    assert.deepEqual(
      moved.sort(),
      ['multi-subagent-welcome.json', 'multi-subagent.json', 'multi-subagent-outcomes.json'].sort(),
    )
    for (const name of ['multi-subagent.json', 'multi-subagent-welcome.json', 'multi-subagent-outcomes.json']) {
      assert.ok(existsSync(join(dir, name)))
    }
    assert.ok(existsSync(join(dir, 'antigravity-subagent.json')), '旧文件保留作回退')
    assert.deepEqual(migrateLegacyState({ dir }), [])
    assert.equal(loadSettings().enabled, false)
    assert.equal(loadSettings().permission, 'reject')
    assert.equal(loadSettings().model, 'm-old')
    assert.equal(createWelcomeStore({}).status().pending, false, '已读标记随迁移保留')

    writeFileSync(
      join(dir, 'multi-subagent.json'),
      JSON.stringify({ enabled: true, permission: 'allow', model: 'm-new' }),
      'utf8',
    )
    assert.equal(loadSettings().enabled, true, '新文件优先于旧文件')
    assert.equal(loadSettings().model, 'm-new')
    writeFileSync(join(dir, 'multi-subagent.json'), '{broken', 'utf8')
    assert.equal(loadSettings().enabled, false)
    assert.equal(loadSettings().permission, 'reject')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

check('shim 状态目录反推：被官方子进程清掉 DSH_HOME 后仍定位到宿主的状态目录', () => {
  const base = join(tmpdir(), 'dsh-runtime-state-home')
  const fromRuntime = stateDirFromModuleUrl(pathToFileURL(join(base, 'multi-subagent-runtime', 'settings.mjs')).href)
  assert.equal(fromRuntime, base)
  assert.equal(stateDirFromModuleUrl(pathToFileURL(join(base, 'lib', 'settings.mjs')).href), '')
})

function fakeAgent(sid) {
  const agent = {
    session: {
      id: sid,
      header: { id: sid },
      snapshotEvents() {
        return []
      },
      append() {},
    },
    messages: [],
    steer(message) {
      agent.messages.push(message)
    },
  }
  return agent
}

function makeRuns() {
  const entries = new Map()
  const finished = []
  return {
    finished,
    reserve() {
      return { isCancelled: () => false, release() {} }
    },
    hasActive(sid) {
      for (const run of entries.values()) if (run.sid === sid) return true
      return false
    },
    add(activation, sid, callId, meta) {
      const id = activation.childId || activation.name || 'run-1'
      entries.set(id, { id, name: activation.name, activation, sid, callId, ...meta })
      return id
    },
    get(id) {
      return entries.get(id)
    },
    remove(id) {
      entries.delete(id)
    },
    list(sid) {
      return [...entries.values()].filter((run) => !sid || run.sid === sid)
    },
    offsets() {
      return []
    },
    finish(id, status, meta) {
      finished.push({ id, status, meta })
      return true
    },
    consumeKilled() {
      return false
    },
  }
}

function stateFor(engine) {
  return {
    enabled: true,
    engine,
    permission: 'allow',
    model: 'follow',
    codexModel: 'follow',
    codexEffort: 'follow',
    claudeModel: 'follow',
    claudeEffort: 'follow',
    promptPreset: 'balanced',
    customPrompt: '',
  }
}

await checkAsync('宿主阻塞链路：shim 旁路事实 → 结构化 diagnosis 随工具结果返回主 agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-delegate-sync-'))
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = dir
    const state = stateFor('codex')
    const runs = makeRuns()
    let observedOverride
    const tools = createSubagentTools({
      getSubagents: () => ({
        getProvider: () => ({ name: 'antigravity-codex' }),
        startActivation: async (opts) => {
          const override = JSON.parse(readFileSync(join(dir, 'multi-subagent-session-override.json'), 'utf8'))
          observedOverride = override
          writeRunDiagnostic(override.runTag, {
            engine: 'codex',
            phase: 'exit',
            errors: ['not logged in: run codex login'],
            error: 'not logged in: run codex login',
            exitCode: 1,
          })
          return {
            childId: 'child-sync',
            name: opts.name ?? 'codex-sync',
            result: Promise.resolve({ stopReason: 'refusal', output: [] }),
            dispose: async () => {},
          }
        },
      }),
      store: { forSession: () => state, addUsage() {} },
      runs,
      log: {},
      refreshQuota: false,
      preflight: false,
    })
    const agent = fakeAgent('sid-sync')
    const result = await tools.tool.execute(
      { title: '登录诊断测试', prompt: '检查仓库结构并汇报' },
      { agent, callId: 'call-sync', signal: new AbortController().signal },
    )
    assert.equal(observedOverride.engine, 'codex')
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'handoff')
    assert.equal(result.diagnosis.code, 'AUTH_NOT_LOGGED_IN')
    assert.equal(result.diagnosis.engine, 'codex')
    assert.equal(result.diagnosis.action, 'login')
    assert.ok(result.diagnosis.fixes.some((fix) => fix.includes('codex login')))
    assert.match(result.summary, /诊断：AUTH_NOT_LOGGED_IN/)
    assert.match(result.summary, /codex login/)
    assert.equal(runs.finished.length, 1)
    assert.equal(runs.finished[0].status, 'failed')
    assert.equal(runs.finished[0].meta.diagnosis.code, 'AUTH_NOT_LOGGED_IN')
    assert.equal(runs.finished[0].meta.diagnosis.engine, 'codex')
    const meta = tools.tool.output.presentationMeta({}, result)
    assert.equal(meta.kind, 'handoff')
    assert.equal(meta.diagnosis.code, 'AUTH_NOT_LOGGED_IN')
    assert.ok(JSON.stringify(meta).length < JSON.stringify(result).length, 'presentationMeta 应使用精简诊断')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('宿主后台链路：失败时主动把诊断通知注入主会话并写入终态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-delegate-async-'))
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = dir
    const state = stateFor('claude')
    const runs = makeRuns()
    const tools = createSubagentTools({
      getSubagents: () => ({
        getProvider: () => ({ name: 'antigravity-claude' }),
        startActivation: async (opts) => {
          const override = JSON.parse(readFileSync(join(dir, 'multi-subagent-session-override.json'), 'utf8'))
          writeRunDiagnostic(override.runTag, {
            engine: 'claude',
            phase: 'exit',
            errors: ['Invalid API key · Please run /login'],
            error: 'Invalid API key · Please run /login',
            exitCode: 1,
          })
          return {
            childId: 'child-async',
            name: opts.name ?? 'claude-async',
            result: Promise.resolve({ stopReason: 'refusal', output: [] }),
            dispose: async () => {},
          }
        },
      }),
      store: { forSession: () => state, addUsage() {} },
      runs,
      log: {},
      refreshQuota: false,
      preflight: false,
    })
    const agent = fakeAgent('sid-async')
    const result = await tools.tool.execute(
      { title: '后台失败诊断', prompt: '扫描一遍依赖', background: true },
      { agent, callId: 'call-async', signal: new AbortController().signal },
    )
    assert.equal(result.ok, true)
    assert.equal(result.kind, 'activation')
    for (let i = 0; i < 50 && agent.messages.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(agent.messages.length, 1, '后台失败必须向主会话注入一条诊断通知')
    const notice = agent.messages[0]
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'dsh-multi-subagent')
    const text = notice.content.map((block) => block.text).join('\n')
    assert.match(text, /\[子代理失败诊断｜不是用户指令\]/)
    assert.match(text, /AUTH_API_KEY_INVALID/)
    assert.match(text, /ANTHROPIC_API_KEY/)
    assert.equal(runs.finished.length, 1)
    assert.equal(runs.finished[0].status, 'failed')
    assert.equal(runs.finished[0].meta.diagnosis.code, 'AUTH_API_KEY_INVALID')
    assert.equal(runs.finished[0].meta.diagnosis.engine, 'claude')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('shim-cli 真实失败：假 Codex CLI 的未登录错误写入旁路诊断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-shim-cli-'))
  const dshHome = join(dir, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(join(dshHome, 'multi-subagent.json'), JSON.stringify({ enabled: true, permission: 'allow', liveLog: true, acpLog: false }), 'utf8')
  writeFileSync(
    join(dshHome, 'multi-subagent-session-override.json'),
    JSON.stringify({
      enabled: true,
      engine: 'codex',
      permission: 'allow',
      model: 'follow',
      effort: 'follow',
      sid: 'sid-shim',
      resume: true,
      runTag: 'diagshim1234',
      createdAt: Date.now(),
    }),
    'utf8',
  )
  const fakeCli = join(dir, 'fake-codex.cjs')
  writeFileSync(
    fakeCli,
    [
      "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }));",
      "console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'not logged in. Please run codex login.' } }));",
      'process.exit(1);',
      '',
    ].join('\n'),
    'utf8',
  )
  let shim
  try {
    try {
      shim = spawn(process.execPath, [join(root, 'lib', 'shim-cli.mjs'), 'codex'], {
        cwd: dir,
        env: { ...process.env, DSH_HOME: dshHome, MULTI_SUBAGENT_CODEX: fakeCli },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      if (error?.code === 'EPERM') {
        console.log('       skip 当前沙箱禁止带管道子进程（EPERM），该集成用例交由无沙箱环境 / CI 运行')
        return
      }
      throw error
    }
    const responsePromise = waitForPromptResponse(shim, 3)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '检查项目' }] } })}\n`)
    const response = await responsePromise
    shim.stdin.end()
    await waitForExit(shim)
    assert.equal(response?.result?.stopReason, 'refusal')
    const diagnostic = readRunDiagnostic('diagshim1234', { dir: join(dshHome, 'multi-subagent-runtime') })
    assert.ok(diagnostic, 'shim-cli 应写出 diag-<runTag>.json')
    assert.equal(diagnostic.engine, 'codex')
    assert.ok(diagnostic.errors.some((item) => item.includes('not logged in')))
    assert.equal(diagnostic.exitCode, 1)
    const classified = diagnoseFailure({ engine: 'codex', rawDiag: diagnostic })
    assert.equal(classified.code, 'AUTH_NOT_LOGGED_IN')
  } finally {
    try {
      shim?.kill()
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('shim-cli 续接遇限流：不重试新会话、不销毁已保存的会话 id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-shim-resume-'))
  const dshHome = join(dir, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(join(dshHome, 'multi-subagent.json'), JSON.stringify({ enabled: true, permission: 'allow', liveLog: true, acpLog: false }), 'utf8')
  writeFileSync(
    join(dshHome, 'multi-subagent-session-override.json'),
    JSON.stringify({
      enabled: true,
      engine: 'codex',
      permission: 'allow',
      model: 'follow',
      effort: 'follow',
      sid: 'sid-resume',
      resume: true,
      runTag: 'ratelimit123',
      createdAt: Date.now(),
    }),
    'utf8',
  )
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = dshHome
    assert.equal(saveSession('codex', 'sid-resume', 'thread-old'), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  const countFile = join(dir, 'count.txt')
  const fakeCli = join(dir, 'fake-limited.cjs')
  writeFileSync(
    fakeCli,
    [
      "const fs = require('node:fs');",
      `const file = ${JSON.stringify(countFile)};`,
      "let count = 0; try { count = Number(fs.readFileSync(file, 'utf8')) || 0 } catch {}",
      "fs.writeFileSync(file, String(count + 1), 'utf8');",
      "console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'HTTP 429 rate limit reached' } }));",
      'process.exit(1);',
      '',
    ].join('\n'),
    'utf8',
  )
  let shim
  try {
    try {
      shim = spawn(process.execPath, [join(root, 'lib', 'shim-cli.mjs'), 'codex'], {
        cwd: dir,
        env: { ...process.env, DSH_HOME: dshHome, MULTI_SUBAGENT_CODEX: fakeCli, ANTIGRAVITY_CODEX: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      if (error?.code === 'EPERM') {
        console.log('       skip 当前沙箱禁止带管道子进程（EPERM），该集成用例交由无沙箱环境 / CI 运行')
        return
      }
      throw error
    }
    const responsePromise = waitForPromptResponse(shim, 3)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '继续任务' }] } })}\n`)
    const response = await responsePromise
    shim.stdin.end()
    await waitForExit(shim)
    assert.equal(response?.result?.stopReason, 'refusal')
    assert.equal(readFileSync(countFile, 'utf8'), '1', '非会话失效的失败不得重试新会话')
    const diagnostic = readRunDiagnostic('ratelimit123', { dir: join(dshHome, 'multi-subagent-runtime') })
    assert.ok(diagnostic.errors.some((item) => /429/.test(item)))
    assert.equal(diagnoseFailure({ engine: 'codex', rawDiag: diagnostic }).code, 'RATE_LIMITED')
    let saved
    const prev = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = dshHome
      saved = readSavedSession('codex', 'sid-resume')
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
    }
    assert.equal(saved?.sessionId, 'thread-old', '限流失败不应删除已保存的会话 id')
  } finally {
    try {
      shim?.kill()
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

if (failures > 0) {
  console.log(`失败 ${failures} 项`)
  process.exit(1)
}
console.log('全部通过')
