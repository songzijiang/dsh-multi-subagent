/**
 * 外部子代理首次自动自检（脚本号机制）自测（纯 Node assert，临时 DSH_HOME，不启动真实 CLI）。
 * 跑法：node tools/preflight-selftest.mjs
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const previousHome = process.env.DSH_HOME
const previousAgy = process.env.ANTIGRAVITY_AGY
const previousPath = process.env.PATH
const previousPathWin = process.env.Path

const rootTmp = mkdtempSync(join(tmpdir(), 'dsh-preflight-selftest-'))
process.env.DSH_HOME = join(rootTmp, 'dsh-home')
mkdirSync(process.env.DSH_HOME, { recursive: true })

const { createSubagentTools } = await import('../lib/delegate.mjs')
const {
  PREFLIGHT_SCRIPT_VERSION,
  RUNTIME_FILES,
  cliFixHint,
  createPreflight,
  readPreflightRecord,
} = await import('../lib/preflight.mjs')
const { agyExecutable, clearSessionOverride } = await import('../lib/settings.mjs')

let failures = 0
async function check(name, body) {
  try {
    await body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

function makeEnv(tag) {
  const base = join(rootTmp, tag)
  const home = join(base, 'home')
  const runtimeDir = join(home, 'multi-subagent-runtime')
  const binDir = join(base, 'bin')
  mkdirSync(runtimeDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  for (const name of RUNTIME_FILES) {
    writeFileSync(join(runtimeDir, name), `// ${name}\n`, 'utf8')
  }
  const agyPath = join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
  writeFileSync(agyPath, 'fake-agy-binary', 'utf8')
  if (process.platform !== 'win32') chmodSync(agyPath, 0o755)
  const codexPath = join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex')
  writeFileSync(codexPath, 'fake-codex-binary', 'utf8')
  if (process.platform !== 'win32') chmodSync(codexPath, 0o755)
  return {
    base,
    home,
    statePath: join(home, 'multi-subagent-preflight.json'),
    runtimeDir,
    agyPath,
    codexPath,
  }
}

function fakeAgent(sid) {
  return {
    session: {
      id: sid,
      header: { id: sid },
      snapshotEvents() {
        return []
      },
      append() {},
    },
  }
}

function makeFakeRuns() {
  const entries = new Map()
  return {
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
      return [...entries.values()].filter((r) => !sid || r.sid === sid)
    },
    offsets() {
      return []
    },
    finish() {
      return true
    },
    consumeKilled() {
      return false
    },
  }
}

const healthyQuota = {
  ok: true,
  groups: {
    gemini: {
      name: 'Gemini Models',
      weekly: { remaining: 0.72, resetAt: '', description: '' },
      fiveHour: { remaining: 0.95, resetAt: '', description: '' },
    },
    claude: null,
  },
}

const redQuota = {
  ok: true,
  groups: {
    gemini: {
      name: 'Gemini Models',
      weekly: { remaining: 0.01, resetAt: '', description: '' },
      fiveHour: { remaining: 0.02, resetAt: '', description: '' },
    },
    claude: null,
  },
}

console.log('dsh-multi-subagent 首次自检（脚本号机制）自测')

await check('agyExecutable 不缓存不存在路径：安装 agy 后进程内可立即重解析', async () => {
  const dir = join(rootTmp, 'agy-fresh-bin')
  const fakeHome = join(rootTmp, 'agy-fresh-home')
  const fakeLocal = join(rootTmp, 'agy-fresh-local')
  mkdirSync(dir, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(fakeLocal, { recursive: true })
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const exePath = join(dir, exeName)
  const prevLocal = process.env.LOCALAPPDATA
  const prevProfile = process.env.USERPROFILE
  const prevHomeEnv = process.env.HOME
  try {
    delete process.env.ANTIGRAVITY_AGY
    process.env.PATH = dir
    if (process.platform === 'win32') process.env.Path = dir
    process.env.LOCALAPPDATA = fakeLocal
    process.env.USERPROFILE = fakeHome
    process.env.HOME = fakeHome
    const before = agyExecutable({ fresh: true })
    assert.notEqual(before, exePath, '安装前不应命中尚未创建的 PATH 条目')
    // POSIX 下可能命中宿主机真实安装的 /opt/homebrew/bin/agy 等回退路径（CI runner 没有）；
    // 是否不缓存不存在路径由后面的「安装后立即命中新路径」验证。
    if (process.platform === 'win32') {
      assert.equal(existsSync(before), false, 'Windows 假 HOME/LOCALAPPDATA 下回退路径应不存在')
    }
    writeFileSync(exePath, 'fake-agy', 'utf8')
    if (process.platform !== 'win32') chmodSync(exePath, 0o755)
    const after = agyExecutable()
    assert.equal(after, exePath, '安装后不重启进程应立即找到新装的 agy')
    rmSync(exePath, { force: true })
    const afterRemove = agyExecutable()
    assert.notEqual(afterRemove, exePath, '原路径被删后应重新解析')
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocal
    if (prevProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevProfile
    if (prevHomeEnv === undefined) delete process.env.HOME
    else process.env.HOME = prevHomeEnv
  }
})

await check('cliFixHint 按平台显示对应 agy 路径指引', async () => {
  const winHint = cliFixHint('antigravity', 'win32')
  assert.ok(winHint.includes('agy.exe') && winHint.includes('%LOCALAPPDATA%'))
  for (const plat of ['darwin', 'linux']) {
    const posixHint = cliFixHint('antigravity', plat)
    assert.ok(!posixHint.includes('agy.exe') && !posixHint.includes('%LOCALAPPDATA%'))
    assert.ok(posixHint.includes('~/.gemini/bin/agy') && posixHint.includes('/opt/homebrew/bin/agy'))
  }
})

await check('首次成功写单一记录；之后即使改 engine/model/permission/CLI mtime/runtime 文件也不再自动自检', async () => {
  const env = makeEnv('once-forever')
  let cliCalls = 0
  let quotaCalls = 0
  const preflight = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    resolveEngine: () => ({ command: env.codexPath, args: [], display: env.codexPath }),
    probeCli: async () => {
      cliCalls += 1
      return { ok: true }
    },
    probeQuota: async () => {
      quotaCalls += 1
      return healthyQuota
    },
    now: () => 1766300000123,
  })

  const first = await preflight.ensure({ engine: 'antigravity', state: { enabled: true, model: 'follow' } })
  assert.equal(first.ran, true)
  assert.equal(first.ok, true)
  assert.equal(first.blocking, false)
  assert.equal(first.scriptVersion, PREFLIGHT_SCRIPT_VERSION)
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)

  // 状态文件为单一全局记录 { scriptVersion, checkedAt }
  const saved = readPreflightRecord(env.statePath)
  assert.deepEqual(saved, { scriptVersion: PREFLIGHT_SCRIPT_VERSION, checkedAt: 1766300000123 })

  // 修改 CLI mtime、修改 runtime 文件内容、切 engine、改 model 与 permission，均不触发自检
  const future = new Date(Date.now() + 60_000)
  utimesSync(env.agyPath, future, future)
  writeFileSync(join(env.runtimeDir, 'shim.mjs'), '// shim modified\n', 'utf8')

  const second = await preflight.ensure({
    engine: 'codex',
    state: { enabled: true, model: 'claude-opus-5-5-high', permission: 'reject' },
  })
  assert.equal(second.ran, false, '脚本号一致时切引擎/改文件/改设置都不得重跑自检')
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)

  // 新建实例（模拟重启 DSH，无进程内存缓存）读取磁盘记录同样跳过
  const afterRestart = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      cliCalls += 1
      return { ok: true }
    },
    probeQuota: async () => {
      quotaCalls += 1
      return healthyQuota
    },
  })
  const third = await afterRestart.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(third.ran, false, '重启后磁盘脚本号匹配同样跳过自检')
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)

  // 删除状态文件可重置：成功写盘后不应再用进程内存拦住重检
  rmSync(env.statePath, { force: true })
  const reset = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(reset.ran, true, '删除状态文件后应能重置并重新自检')
  assert.equal(cliCalls, 2)
  assert.equal(quotaCalls, 2)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, PREFLIGHT_SCRIPT_VERSION)
})

await check('阻断失败不写记录，下次仍重试；修好成功后记录，再下一次跳过', async () => {
  const env = makeEnv('block-retry')
  let cliCalls = 0
  let quotaCalls = 0
  const missingAgy = join(env.base, 'bin', 'missing-agy.exe')
  let currentAgy = missingAgy

  const preflight = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => currentAgy,
    probeCli: async () => {
      cliCalls += 1
      return { ok: true }
    },
    probeQuota: async () => {
      quotaCalls += 1
      return healthyQuota
    },
  })

  // 1) 缺失 CLI 阻断 → 不写记录
  const r1 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r1.ran, true)
  assert.equal(r1.blocking, true)
  assert.equal(r1.ok, false)
  assert.equal(existsSync(env.statePath), false, '阻断失败不得写状态文件')

  // 2) 未修复再调 → 仍然重试自检
  const r2 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r2.ran, true, '失败未记录时下次必须继续重试')
  assert.equal(r2.blocking, true)
  assert.equal(existsSync(env.statePath), false)

  // 3) 修复后成功 → 写入脚本号
  currentAgy = env.agyPath
  const r3 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r3.ran, true)
  assert.equal(r3.ok, true)
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, PREFLIGHT_SCRIPT_VERSION)

  // 4) 之后不再重跑
  const r4 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r4.ran, false)
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)
})

await check('告警（WARN，ok=false 且非阻断）视为自检完成：首次完成后写记录，下次跳过', async () => {
  const env = makeEnv('warn-retry')
  let cliCalls = 0
  let quotaCalls = 0
  let quotaHealthy = false

  const preflight = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      cliCalls += 1
      return { ok: true }
    },
    probeQuota: async () => {
      quotaCalls += 1
      return quotaHealthy ? healthyQuota : { ok: false, error: 'ETIMEDOUT' }
    },
  })

  // 额度探活超时 → WARN 不阻断；首调显示告警说明，但本次自检已算完成并写脚本号。
  const r1 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r1.ran, true)
  assert.equal(r1.blocking, false)
  assert.equal(r1.ok, false)
  assert.match(r1.summary, /\[WARN\] 登录与额度/)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, PREFLIGHT_SCRIPT_VERSION)
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)

  // 2) 下次不再重试（哪怕额度后来恢复正常），不会每次调用都起探针进程
  quotaHealthy = true
  const r2 = await preflight.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(r2.ran, false)
  assert.equal(cliCalls, 1)
  assert.equal(quotaCalls, 1)
})

await check('脚本号更新（v1 → v2）后重新自检并覆盖写入新号，之后跳过', async () => {
  const env = makeEnv('version-bump')
  let calls = 0
  const v1 = createPreflight({
    scriptVersion: 1,
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      calls += 1
      return { ok: true }
    },
    probeQuota: async () => healthyQuota,
  })
  assert.equal((await v1.ensure({ engine: 'antigravity', state: { enabled: true } })).ran, true)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, 1)
  assert.equal(calls, 1)

  const v2 = createPreflight({
    scriptVersion: 2,
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      calls += 1
      return { ok: true }
    },
    probeQuota: async () => healthyQuota,
  })
  const bumped = await v2.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(bumped.ran, true, '脚本号升级后必须重新跑一次自检')
  assert.equal(bumped.scriptVersion, 2)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, 2)
  assert.equal(calls, 2)

  assert.equal((await v2.ensure({ engine: 'antigravity', state: { enabled: true } })).ran, false)
  assert.equal(calls, 2)
})

await check('损坏状态文件视同未自检；写盘失败但自检非阻断时本进程兜底跳过，阻断时不兜底', async () => {
  const env = makeEnv('corrupt-and-fallback')
  writeFileSync(env.statePath, '{broken json', 'utf8')
  let calls = 0
  const recover = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      calls += 1
      return { ok: true }
    },
    probeQuota: async () => healthyQuota,
  })
  const recovered = await recover.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(recovered.ran, true)
  assert.equal(calls, 1)
  assert.equal(readPreflightRecord(env.statePath)?.scriptVersion, PREFLIGHT_SCRIPT_VERSION)

  // 写盘失败 + 阻断失败（缺运行时文件）→ 不设内存兜底，下次仍重试
  const envWriteFail = makeEnv('write-fail')
  rmSync(join(envWriteFail.runtimeDir, 'shim.mjs'))
  let failWriteCalls = 0
  const flaky = createPreflight({
    statePath: envWriteFail.statePath,
    runtimeDir: envWriteFail.runtimeDir,
    resolveAgy: () => envWriteFail.agyPath,
    probeCli: async () => {
      failWriteCalls += 1
      return { ok: true }
    },
    probeQuota: async () => healthyQuota,
    writeRecord: () => {
      throw new Error('EACCES: read-only filesystem')
    },
  })

  const w1 = await flaky.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(w1.ran, true)
  assert.equal(w1.ok, false)
  assert.equal(w1.blocking, true)
  assert.equal(failWriteCalls, 1)

  const w2 = await flaky.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(w2.ran, true, '未成功时不设内存兜底，下次仍重试')
  assert.equal(failWriteCalls, 2)

  // 修好运行时文件 → 非阻断即尝试写记录；写盘失败则设内存兜底，同进程后续跳过
  writeFileSync(join(envWriteFail.runtimeDir, 'shim.mjs'), '// shim\n', 'utf8')
  const okButRo = await flaky.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(okButRo.ran, true)
  assert.equal(okButRo.ok, true)
  assert.equal(failWriteCalls, 3)

  const afterMemFallback = await flaky.ensure({ engine: 'antigravity', state: { enabled: true } })
  assert.equal(afterMemFallback.ran, false, '非阻断但写盘失败时，本进程内存兜底也应跳过后续自检')
  assert.equal(failWriteCalls, 3)
})

await check('并发首调用复用同一 inflight 只跑一次探针，成功后跳过', async () => {
  const env = makeEnv('concurrent')
  let cliCalls = 0
  let quotaCalls = 0
  const preflight = createPreflight({
    statePath: env.statePath,
    runtimeDir: env.runtimeDir,
    resolveAgy: () => env.agyPath,
    probeCli: async () => {
      cliCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return { ok: true }
    },
    probeQuota: async () => {
      quotaCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return healthyQuota
    },
  })

  const state = { enabled: true, engine: 'antigravity', permission: 'allow', model: 'follow' }
  const [r1, r2] = await Promise.all([
    preflight.ensure({ engine: 'antigravity', state }),
    preflight.ensure({ engine: 'antigravity', state }),
  ])
  assert.equal(r1.ran, true)
  assert.equal(r2.ran, true)
  assert.equal(cliCalls, 1, '并发首调必须复用同一 CLI 探针')
  assert.equal(quotaCalls, 1, '并发首调必须复用同一额度探针')
  const parsed = JSON.parse(readFileSync(env.statePath, 'utf8'))
  assert.equal(parsed.scriptVersion, PREFLIGHT_SCRIPT_VERSION)

  assert.equal((await preflight.ensure({ engine: 'antigravity', state })).ran, false)
  assert.equal(cliCalls, 1)
})

await check('delegate 集成：阻断 handoff 不起 ACP 且不落盘；成功首调带摘要（同步+后台）且复用额度；次调不自检', async () => {
  // 场景 A：阻断
  const envBlock = makeEnv('delegate-block')
  rmSync(join(envBlock.runtimeDir, 'shim.mjs'))
  let startedBlock = 0
  const preflightBlock = createPreflight({
    statePath: envBlock.statePath,
    runtimeDir: envBlock.runtimeDir,
    resolveAgy: () => envBlock.agyPath,
    probeCli: async () => ({ ok: true }),
    probeQuota: async () => healthyQuota,
  })
  const stateAgy = {
    enabled: true,
    engine: 'antigravity',
    permission: 'allow',
    model: 'follow',
    codexModel: 'follow',
    codexEffort: 'follow',
    claudeModel: 'follow',
    claudeEffort: 'follow',
    promptPreset: 'balanced',
    customPrompt: '',
  }
  const toolsBlock = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => ({ name: 'antigravity' }),
      startActivation: async () => {
        startedBlock += 1
        throw new Error('should not start')
      },
    }),
    store: { forSession: () => stateAgy, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: preflightBlock,
  })
  const blockedRes = await toolsBlock.tool.execute(
    { title: '首次阻断', prompt: '执行任务' },
    { agent: fakeAgent('sid-blk'), callId: 'c1', signal: new AbortController().signal },
  )
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.route, 'handoff')
  assert.equal(blockedRes.kind, 'handoff')
  assert.equal(startedBlock, 0)
  assert.equal(existsSync(envBlock.statePath), false, '阻断时不落盘状态文件')
  assert.match(blockedRes.summary, /插件运行时/)
  assert.match(blockedRes.summary, /建议：/)

  // 场景 B：antigravity 红点复用 preflight.quota 拦下（且 WARN 不落盘）
  const envRed = makeEnv('delegate-red')
  let startedRed = 0
  const preflightRed = createPreflight({
    statePath: envRed.statePath,
    runtimeDir: envRed.runtimeDir,
    resolveAgy: () => envRed.agyPath,
    probeCli: async () => ({ ok: true }),
    probeQuota: async () => redQuota,
  })
  const toolsRed = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => ({ name: 'antigravity' }),
      startActivation: async () => {
        startedRed += 1
        throw new Error('should not start')
      },
    }),
    store: { forSession: () => stateAgy, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: preflightRed,
  })
  const redRes = await toolsRed.tool.execute(
    { title: '首调红点', prompt: '执行任务' },
    { agent: fakeAgent('sid-red'), callId: 'c-red', signal: new AbortController().signal },
  )
  assert.equal(redRes.ok, false)
  assert.equal(redRes.kind, 'handoff')
  assert.equal(startedRed, 0, '复用自检红点结果直接拦下，不起 ACP')
  assert.match(redRes.reason, /额度不足/)
  assert.match(redRes.summary, /\[首次环境自检\]/)
  assert.equal(readPreflightRecord(envRed.statePath)?.scriptVersion, PREFLIGHT_SCRIPT_VERSION, '红点是告警不阻断，本次自检完成也记脚本号')

  // 场景 C：通过（同步路径 + 次调不跑自检）
  const envOk = makeEnv('delegate-ok')
  let probeCliCount = 0
  let probeQuotaCount = 0
  const preflightOk = createPreflight({
    statePath: envOk.statePath,
    runtimeDir: envOk.runtimeDir,
    resolveEngine: () => ({ command: envOk.codexPath, args: [], display: envOk.codexPath }),
    probeCli: async () => {
      probeCliCount += 1
      return { ok: true }
    },
    probeQuota: async () => {
      probeQuotaCount += 1
      return { ok: true, mode: 'buckets', level: 'green', note: '官方套餐' }
    },
  })
  const stateCodex = { ...stateAgy, engine: 'codex' }
  const toolsOk = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => ({ name: 'antigravity-codex' }),
      startActivation: async (opts) => ({
        childId: `child-${opts.label}`,
        name: opts.name ?? 'codex-run',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '任务完成内容' }] }),
        dispose: async () => {},
      }),
    }),
    store: { forSession: () => stateCodex, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: preflightOk,
  })

  const syncFirst = await toolsOk.tool.execute(
    { title: '首次同步', prompt: '跑一次' },
    { agent: fakeAgent('sid-sync'), callId: 'c-sync-1', signal: new AbortController().signal },
  )
  assert.equal(syncFirst.ok, true)
  assert.equal(syncFirst.kind, 'activation')
  assert.equal(Object.hasOwn(syncFirst, 'stats'), false, '无实时日志时不得把 stats: undefined 放进返回值')
  assert.deepEqual(JSON.parse(JSON.stringify(syncFirst)), syncFirst, '工具返回值必须是无损 JSON')
  assert.equal(syncFirst.preflight, undefined, '成功后不再附带结构化检查清单')
  assert.equal(syncFirst.checks, undefined)
  assert.match(syncFirst.summary, /\[首次环境自检\]/)
  assert.match(syncFirst.summary, /^\[首次环境自检\] Codex 环境正常，可正常使用。\n/)
  assert.ok(!syncFirst.summary.includes('- [OK]'), '成功时不得把完整检查清单塞进上下文')
  assert.match(syncFirst.summary, /任务完成内容/)
  assert.equal(probeCliCount, 1)
  assert.equal(probeQuotaCount, 1)

  const syncSecond = await toolsOk.tool.execute(
    { title: '二次同步', prompt: '再跑一次' },
    { agent: fakeAgent('sid-sync'), callId: 'c-sync-2', signal: new AbortController().signal },
  )
  assert.equal(syncSecond.ok, true)
  assert.equal(syncSecond.preflight, undefined)
  assert.ok(!syncSecond.summary.includes('[首次环境自检]'))
  assert.equal(probeCliCount, 1)
  assert.equal(probeQuotaCount, 1)

  // 场景 D：后台（async）路径首次也带自检摘要
  const envAsync = makeEnv('delegate-async')
  const preflightAsync = createPreflight({
    statePath: envAsync.statePath,
    runtimeDir: envAsync.runtimeDir,
    resolveEngine: () => ({ command: envAsync.codexPath, args: [], display: envAsync.codexPath }),
    probeCli: async () => ({ ok: true }),
    probeQuota: async () => ({ ok: true, mode: 'buckets', level: 'green', note: '官方套餐' }),
  })
  const toolsAsync = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => ({ name: 'antigravity-codex' }),
      startActivation: async (opts) => ({
        childId: 'child-async',
        name: opts.name ?? 'codex-async',
        result: new Promise(() => {}),
        dispose: async () => {},
      }),
    }),
    store: { forSession: () => stateCodex, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: preflightAsync,
  })
  const asyncFirst = await toolsAsync.tool.execute(
    { title: '首次后台', prompt: '后台跑一次', background: true },
    { agent: fakeAgent('sid-async'), callId: 'c-async-1', signal: new AbortController().signal },
  )
  assert.equal(asyncFirst.ok, true)
  assert.equal(asyncFirst.kind, 'activation')
  assert.equal(asyncFirst.preflight, undefined)
  assert.match(asyncFirst.summary, /^\[首次环境自检\] Codex 环境正常，可正常使用。\n/)
  assert.match(asyncFirst.summary, /在后台执行/)
  clearSessionOverride()

  // 场景 E：返回边界把意外混入的 undefined 归一化掉（如激活对象缺 name），不能整单判失败
  const toolsSanitize = createSubagentTools({
    getSubagents: () => ({
      getProvider: () => ({ name: 'antigravity-codex' }),
      startActivation: async () => ({
        childId: 'child-noname',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '无名字也成功' }] }),
        dispose: async () => {},
      }),
    }),
    store: { forSession: () => stateCodex, addUsage() {} },
    runs: makeFakeRuns(),
    log: {},
    refreshQuota: false,
    preflight: false,
  })
  const sanitized = await toolsSanitize.tool.execute(
    { title: '边界归一化', prompt: '跑一次' },
    { agent: fakeAgent('sid-sanitize'), callId: 'c-sanitize', signal: new AbortController().signal },
  )
  assert.equal(sanitized.ok, true)
  assert.equal(sanitized.kind, 'activation')
  assert.equal(Object.hasOwn(sanitized, 'name'), false)
  assert.deepEqual(JSON.parse(JSON.stringify(sanitized)), sanitized, '归一化后的返回值必须是无损 JSON')
})

try {
  rmSync(rootTmp, { recursive: true, force: true })
} catch {
  /* ignore */
}
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome
if (previousAgy === undefined) delete process.env.ANTIGRAVITY_AGY
else process.env.ANTIGRAVITY_AGY = previousAgy
if (previousPath === undefined) delete process.env.PATH
else process.env.PATH = previousPath
if (previousPathWin === undefined) delete process.env.Path
else process.env.Path = previousPathWin

if (failures > 0) {
  console.error(`\n失败 ${failures} 项`)
  process.exit(1)
}
console.log('\n全部通过')
