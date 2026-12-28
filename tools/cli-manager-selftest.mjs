/**
 * CLI 安装/升级管理自测：全部使用注入的 execFile / fetch / 解析器，不启动真实 CLI、不访问网络。
 * 跑法：node tools/cli-manager-selftest.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'

import {
  AGY_CHANGELOG_URL,
  AGY_UPDATER_URL,
  NPM_LATEST_URLS,
  compareVersions,
  createCliManager,
  localDateKey,
  parseVersion,
} from '../lib/cli-manager.mjs'
import { resolveClaudeCommand } from '../lib/engines.mjs'

let failures = 0
function check(name, body) {
  try {
    body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL - ${name}`)
    console.error(error)
  }
}
async function checkAsync(name, body) {
  try {
    await body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL - ${name}`)
    console.error(error)
  }
}

const noopLog = { info() {}, warn() {} }
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await tick()
  }
}

function makeFetch({ versions = {}, failures = {}, counter }) {
  return async (url) => {
    counter.push(url)
    if (failures[url]) throw new Error(failures[url])
    if (url === AGY_CHANGELOG_URL) {
      return {
        ok: true,
        status: 200,
        text: async () => `# Antigravity CLI Changelog\n\n<!-- x -->\n\n## ${versions.antigravity}\n- note\n`,
      }
    }
    for (const [engine, target] of Object.entries(NPM_LATEST_URLS)) {
      if (url === target) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ version: versions[engine] }) }
      }
    }
    throw new Error(`unexpected url ${url}`)
  }
}

function makeExec({ outputs = {}, calls, onCall }) {
  return (command, args, options, callback) => {
    calls.push({ command, args: [...args], env: options?.env })
    if (typeof onCall === 'function' && onCall(command, args, options, callback) === true) return
    if (args[args.length - 1] === '--version') {
      const output = outputs[command]
      if (output === undefined) {
        callback(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', '')
        return
      }
      if (typeof output === 'function') {
        output(callback)
        return
      }
      callback(null, `${output}\n`, '')
      return
    }
    callback(null, '', '')
  }
}

function entriesOf(map) {
  return (engine) => (map[engine] === undefined || map[engine] === null ? null : { command: map[engine], args: [] })
}

check('版本解析与语义化比较', () => {
  assert.equal(parseVersion('1.5.29\n'), '1.5.29')
  assert.equal(parseVersion('2.1.318 (Claude Code)'), '2.1.318')
  assert.equal(parseVersion('codex-cli 0.180.0'), '0.180.0')
  assert.equal(parseVersion('v1.2.3-beta.1'), '1.2.3-beta.1')
  assert.equal(parseVersion('no version here'), null)
  assert.ok(compareVersions('1.6.4', '1.5.29') > 0)
  assert.ok(compareVersions('2.1.358', '2.1.318') > 0)
  assert.equal(compareVersions('0.180.0', '0.180.0'), 0)
  assert.ok(compareVersions('1.0.0-alpha.1', '1.0.0') < 0)
  assert.ok(compareVersions('2.0.0', '1.9.9') > 0)
  assert.equal(localDateKey(new Date(2026, 11, 28, 0, 5).getTime()), '2026-12-28')
})

check('Windows 原生安装的 Claude 可被解析器找到', () => {
  const target = 'C:\\Users\\U\\.local\\bin\\claude.exe'
  const resolved = resolveClaudeCommand({
    platform: 'win32',
    env: { PATH: '' },
    home: 'C:\\Users\\U',
    separator: ';',
    fileExists: () => false,
    isExecutable: (candidate) => candidate.toLowerCase() === target.toLowerCase(),
    realpath: (candidate) => candidate,
  })
  assert.ok(resolved !== null)
  assert.equal(resolved.command, target)
})

await checkAsync('每日首次查询才真正检查，当天复用缓存、跨天重查、可强制刷新', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const stateFile = join(dir, 'check.json')
  let clock = new Date(2026, 11, 28, 9, 0, 0).getTime()
  const fetchCalls = []
  const execCalls = []
  const entries = entriesOf({ antigravity: 'fake-agy', codex: 'fake-codex', claude: 'fake-claude' })
  const options = () => ({
    stateFile,
    now: () => clock,
    log: noopLog,
    detectProxy: () => null,
    resolveEntry: entries,
    resolveNpm: () => null,
    execFile: makeExec({
      calls: execCalls,
      outputs: { 'fake-agy': '1.5.29', 'fake-codex': 'codex-cli 0.180.0', 'fake-claude': '2.1.318 (Claude Code)' },
    }),
    fetch: makeFetch({ counter: fetchCalls, versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
  })
  try {
    const manager = createCliManager(options())
    const first = await manager.status()
    assert.equal(fetchCalls.length, 3)
    assert.equal(execCalls.length, 3)
    assert.equal(first.date, '2026-12-28')
    assert.equal(first.checkedAt, clock)
    assert.equal(first.stale, false)
    const byId = Object.fromEntries(first.engines.map((item) => [item.id, item]))
    assert.equal(byId.antigravity.status, 'installed')
    assert.equal(byId.antigravity.version, '1.5.29')
    assert.equal(byId.antigravity.latest, '1.6.4')
    assert.equal(byId.antigravity.upgradeAvailable, true)
    assert.equal(byId.antigravity.action, 'upgrade')
    assert.equal(byId.codex.upgradeAvailable, false)
    assert.equal(byId.codex.action, null)
    assert.equal(byId.claude.upgradeAvailable, true)
    assert.equal(byId.claude.action, 'upgrade')
    assert.equal(byId.claude.error, null)

    const second = await manager.status()
    assert.equal(second.checkedAt, first.checkedAt)
    assert.equal(fetchCalls.length, 3, '同一天再次打开不重复检查')
    assert.equal(execCalls.length, 3)
    assert.ok(existsSync(stateFile))

    // 另一个宿主实例（重启/多窗口）读到当天缓存，同样不重复检查。
    const other = createCliManager(options())
    const fromDisk = await other.status()
    assert.equal(fromDisk.date, '2026-12-28')
    assert.equal(fetchCalls.length, 3)
    assert.equal(execCalls.length, 3)

    clock += 24 * 60 * 60 * 1000
    const nextDay = await manager.status()
    assert.equal(fetchCalls.length, 6)
    assert.equal(execCalls.length, 6)
    assert.equal(nextDay.date, '2026-12-29')

    const forced = await manager.status({ force: true })
    assert.equal(fetchCalls.length, 9)
    assert.equal(execCalls.length, 9)
    assert.equal(forced.date, '2026-12-29')

    // 跨到第三天但 cacheOnly：不检查，标 stale。
    clock += 24 * 60 * 60 * 1000
    const cached = await manager.status({ cacheOnly: true })
    assert.equal(fetchCalls.length, 9)
    assert.equal(cached.stale, true)
    assert.equal(cached.date, '2026-12-29')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).date, '2026-12-29')

    // 缓存损坏时不崩溃，重新检查并覆盖。
    writeFileSync(stateFile, '{ broken json')
    const repaired = createCliManager(options())
    const repairedStatus = await repaired.status()
    assert.equal(repairedStatus.date, '2026-12-30')
    assert.equal(fetchCalls.length, 12)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).date, '2026-12-30')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('未安装 / 安装损坏 / 无法查询最新版本的状态判定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const fetchCalls = []
  const execCalls = []
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      now: () => new Date(2026, 11, 28, 10, 0, 0).getTime(),
      resolveEntry: entriesOf({ codex: 'fake-codex', claude: 'fake-claude' }),
      resolveNpm: () => null,
      execFile: makeExec({
        calls: execCalls,
        outputs: {
          'fake-codex': (callback) =>
            callback(
              Object.assign(new Error('Command failed'), {
                code: 1,
                stderr: 'Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest',
              }),
              '',
              'Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest',
            ),
          'fake-claude': '2.1.318 (Claude Code)',
        },
      }),
      fetch: makeFetch({
        counter: fetchCalls,
        versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' },
        failures: { [NPM_LATEST_URLS.claude]: 'offline' },
      }),
    })
    const result = await manager.status()
    const byId = Object.fromEntries(result.engines.map((item) => [item.id, item]))
    assert.equal(byId.antigravity.status, 'missing')
    assert.equal(byId.antigravity.version, null)
    assert.equal(byId.antigravity.latest, '1.6.4')
    assert.equal(byId.antigravity.action, 'install')
    assert.equal(byId.codex.status, 'broken')
    assert.equal(byId.codex.action, 'install')
    assert.ok(byId.codex.error.includes('Missing optional dependency'))
    assert.equal(byId.claude.status, 'installed')
    assert.equal(byId.claude.version, '2.1.318')
    assert.equal(byId.claude.latest, null)
    assert.equal(byId.claude.upgradeAvailable, null)
    assert.equal(byId.claude.action, null)
    assert.ok(byId.claude.latestError.startsWith('查询最新版本失败'))
    assert.equal(execCalls.length, 2, '未找到入口的引擎不跑 --version')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('安装任务：npm 命令白名单、单任务并发限制、完成后刷新缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const fetchCalls = []
  const execCalls = []
  let installed = false
  let pendingInstall = null
  const stateFile = join(dir, 'check.json')
  try {
    const manager = createCliManager({
      stateFile,
      log: noopLog,
      detectProxy: () => null,
      now: () => new Date(2026, 11, 28, 11, 0, 0).getTime(),
      resolveEntry: (engine) => {
        if (engine === 'codex') return installed ? { command: 'fake-codex', args: [] } : null
        if (engine === 'claude') return { command: 'fake-claude', args: [] }
        return null
      },
      resolveNpm: () => ({
        command: 'fake-node',
        args: ['npm-cli.js', 'install', '-g', '@openai/codex@latest'],
        display: 'npm install -g @openai/codex@latest',
      }),
      execFile: makeExec({
        calls: execCalls,
        outputs: {
          'fake-codex': 'codex-cli 0.180.0',
          'fake-claude': '2.1.318 (Claude Code)',
        },
        onCall: (command, args, _options, callback) => {
          if (command === 'fake-node') {
            pendingInstall = () => {
              installed = true
              callback(null, 'added 1 package', '')
            }
            return true
          }
          return false
        },
      }),
      fetch: makeFetch({ counter: fetchCalls, versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
    })
    const initial = await manager.status()
    assert.equal(initial.engines.find((item) => item.id === 'codex').status, 'missing')
    assert.equal(initial.engines.find((item) => item.id === 'codex').action, 'install')

    const started = manager.startJob('codex', 'install')
    assert.equal(started.ok, true)
    assert.equal(started.job.state, 'running')
    assert.equal(manager.job().state, 'running')
    await waitFor(() => pendingInstall !== null)
    assert.equal(execCalls.at(-1).command, 'fake-node')
    assert.deepEqual(execCalls.at(-1).args, ['npm-cli.js', 'install', '-g', '@openai/codex@latest'])

    // 别的引擎在跑时，新任务排队等它结束，不再直接拒绝（Codex 重装不会被正在升级的 Claude 卡死）。
    const queued = manager.startJob('claude', 'upgrade')
    assert.equal(queued.ok, true)
    assert.equal(queued.queued, true)
    assert.equal(queued.job.engine, 'codex')
    const mid = await manager.status()
    assert.deepEqual(mid.queue, [{ engine: 'claude', action: 'upgrade' }])
    // 同一引擎已有运行中或排队中任务时仍返回 busy。
    assert.equal(manager.startJob('codex', 'install').error, 'busy')
    assert.equal(manager.startJob('claude', 'upgrade').error, 'busy')
    assert.equal(manager.startJob('codex', 'remove').error, 'invalid-request')
    assert.equal(manager.startJob('nope', 'install').error, 'invalid-request')

    pendingInstall()
    await waitFor(() => manager.job().state === 'done' && manager.job().engine === 'claude')
    const after = await manager.status()
    const codex = after.engines.find((item) => item.id === 'codex')
    assert.equal(codex.status, 'installed')
    assert.equal(codex.version, '0.180.0')
    assert.equal(codex.action, null)
    assert.equal(manager.job().state, 'done')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).engines.find((item) => item.id === 'codex').status, 'installed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('升级失败保留错误信息与脱敏输出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const fetchCalls = []
  const execCalls = []
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      now: () => new Date(2026, 11, 28, 12, 0, 0).getTime(),
      resolveEntry: entriesOf({ claude: 'fake-claude' }),
      resolveNpm: () => null,
      execFile: makeExec({
        calls: execCalls,
        outputs: { 'fake-claude': '2.1.318 (Claude Code)' },
        onCall: (command, args, _options, callback) => {
          if (command === 'fake-claude' && args[0] === 'update') {
            setTimeout(() => {
              callback(
                Object.assign(new Error('Command failed'), { code: 1 }),
                '',
                'upgrade failed: TOKEN=abc123secretvalue\nsecond line',
              )
            }, 1)
            return true
          }
          return false
        },
      }),
      fetch: makeFetch({ counter: fetchCalls, versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
    })
    const started = manager.startJob('claude', 'upgrade')
    assert.equal(started.ok, true)
    await waitFor(() => manager.job().state === 'failed')
    const failed = manager.job()
    assert.equal(failed.error, 'upgrade failed: TOKEN=****')
    assert.ok(!failed.output.includes('abc123secretvalue'), '任务输出必须脱敏')
    assert.equal(execCalls.at(-1).command, 'fake-claude')
    assert.deepEqual(execCalls.at(-1).args, ['update'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('缺少 npm 时拒绝启动 Codex 安装并给出原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const execCalls = []
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      resolveEntry: () => null,
      resolveNpm: () => null,
      execFile: makeExec({ calls: execCalls, outputs: {} }),
      fetch: makeFetch({ counter: [], versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
    })
    const result = manager.startJob('codex', 'install')
    assert.equal(result.ok, false)
    assert.equal(result.error, 'unavailable')
    assert.ok(result.message.includes('npm'))
    assert.equal(execCalls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('官方安装脚本命令按平台固定构造', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  try {
    for (const [platform, expected] of [
      ['win32', 'install.ps1'],
      ['linux', 'install.sh'],
    ]) {
      for (const engine of ['antigravity', 'claude']) {
        const execCalls = []
        const fetchCalls = []
        const manager = createCliManager({
          platform,
          // 不支持的架构会走官方安装脚本兜底（Claude 支持的自定义下载路径另有用例）。
          arch: engine === 'claude' ? 'ia32' : 'x64',
          stateFile: join(dir, `${platform}-${engine}.json`),
          log: noopLog,
          detectProxy: () => null,
          now: () => new Date(2026, 11, 28, 13, 0, 0).getTime(),
          resolveEntry: () => null,
          resolveNpm: () => null,
          execFile: makeExec({ calls: execCalls, outputs: {} }),
          fetch: makeFetch({ counter: fetchCalls, versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
        })
        const started = manager.startJob(engine, 'install')
        assert.equal(started.ok, true)
        await waitFor(() => manager.job().state === 'done')
        const call = execCalls.at(-1)
        assert.ok(call.args.join(' ').includes(expected), `${platform}/${engine} 应使用 ${expected}`)
        if (platform === 'win32') assert.equal(call.command, 'powershell.exe')
        else assert.equal(call.command, '/bin/sh')
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('系统代理开启：版本查询走代理，安装/升级子进程注入代理环境', async () => {
  const { createServer } = await import('node:http')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const hits = []
  const proxy = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    res.statusCode = 502
    res.end('proxy refused')
  })
  proxy.on('connect', (req, socket) => {
    hits.push(`CONNECT ${req.url}`)
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const execCalls = []
  const fetchCalls = []
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      now: () => new Date(2026, 11, 28, 14, 0, 0).getTime(),
      detectProxy: () => ({ http: proxyUrl, https: proxyUrl, noProxy: [] }),
      resolveEntry: entriesOf({ antigravity: 'fake-agy', claude: 'fake-claude' }),
      resolveNpm: () => ({
        command: 'fake-node',
        args: ['npm-cli.js', 'install', '-g', '@openai/codex@latest'],
        display: 'npm install -g @openai/codex@latest',
      }),
      execFile: makeExec({
        calls: execCalls,
        outputs: {
          'fake-agy': '1.5.29',
          'fake-claude': '2.1.318 (Claude Code)',
          'fake-node': '1.0.0',
        },
      }),
      fetch: async () => {
        fetchCalls.push('fetch')
        throw new Error('fetchImpl 不应在系统代理开启时被调用')
      },
    })
    const status = await manager.status()
    assert.equal(fetchCalls.length, 0, '版本查询应走系统代理而不是直连 fetch')
    assert.ok(
      hits.filter((entry) => entry.startsWith('CONNECT ')).length >= 3,
      `三个引擎的版本查询都应经代理，实际：${hits.join(' | ')}`,
    )
    assert.ok(
      status.engines.every((item) => item.latest === null && item.latestError.startsWith('查询最新版本失败')),
    )

    const install = manager.startJob('antigravity', 'install')
    assert.equal(install.ok, true)
    await waitFor(() => manager.job().state === 'done')
    const expectedCommand = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
    const installCall = execCalls.find((call) => call.command === expectedCommand)
    assert.ok(installCall, '应执行官方安装脚本')
    assert.equal(installCall.env.HTTP_PROXY, proxyUrl)
    assert.equal(installCall.env.HTTPS_PROXY, proxyUrl)
    assert.equal(installCall.env.http_proxy, proxyUrl)
    assert.equal(installCall.env.NODE_USE_ENV_PROXY, '1')
    assert.equal(installCall.env.npm_config_proxy, proxyUrl)

    const npmInstall = manager.startJob('codex', 'install')
    assert.equal(npmInstall.ok, true)
    await waitFor(() => manager.job().state === 'done')
    const npm = execCalls.filter((call) => call.command === 'fake-node').at(-1)
    assert.ok(npm, '应通过 npm 安装 Codex')
    assert.equal(npm.env.HTTPS_PROXY, proxyUrl)
    assert.equal(npm.env.npm_config_https_proxy, proxyUrl)
    assert.equal(npm.env.NODE_USE_ENV_PROXY, '1')
  } finally {
    proxy.closeAllConnections?.()
    await new Promise((resolve) => proxy.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('运行中任务暴露最新输出行（流式子进程输出）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const fetchCalls = []
  let finishUpdate = null
  const execFile = (command, args, _options, callback) => {
    if (command === 'fake-claude' && args[0] === 'update') {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      finishUpdate = () => callback(null, '', '')
      setTimeout(() => child.stderr.emit('data', '⟳ Checking for updates...\r'), 30)
      return child
    }
    if (args[args.length - 1] === '--version') {
      callback(null, '2.1.318 (Claude Code)\n', '')
      return undefined
    }
    callback(null, '', '')
    return undefined
  }
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      now: () => new Date(2026, 11, 28, 15, 0, 0).getTime(),
      detectProxy: () => null,
      resolveEntry: entriesOf({ claude: 'fake-claude' }),
      resolveNpm: () => null,
      execFile,
      fetch: makeFetch({ counter: fetchCalls, versions: { antigravity: '1.6.4', codex: '0.180.0', claude: '2.1.358' } }),
    })
    const started = manager.startJob('claude', 'upgrade')
    assert.equal(started.ok, true)
    assert.equal(started.job.phase, 'start')
    await waitFor(() => (manager.job().detail || '').includes('Checking for updates'), 1000)
    assert.equal(manager.job().state, 'running')
    assert.ok(manager.job().output.includes('Checking for updates'))
    finishUpdate()
    await waitFor(() => manager.job().state === 'done', 2000)
    assert.equal(manager.job().phase, 'done')
    assert.ok(Number.isFinite(manager.job().endedAt))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function agyManifestFetch(counter, { version = '1.6.4', url, sha512 } = {}) {
  const manifestUrl = `${AGY_UPDATER_URL}manifests/windows_amd64.json`
  return async (target) => {
    counter.push(target)
    if (target === manifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version, url, sha512 }) }
    }
    if (target === AGY_CHANGELOG_URL) {
      return { ok: true, status: 200, text: async () => `# Changelog\n\n## ${version}\n- note\n` }
    }
    if (target === NPM_LATEST_URLS.codex) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '0.180.0' }) }
    }
    if (target === NPM_LATEST_URLS.claude) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '2.1.358' }) }
    }
    throw new Error(`unexpected url ${target}`)
  }
}

await checkAsync('Antigravity 升级：官方清单 + 系统代理下载 + SHA-512 校验 + 进度与原子替换', async () => {
  const { createHash } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const agyPath = join(dir, 'agy.exe')
  const newContent = 'NEW-AGY-1.6.4'
  writeFileSync(agyPath, 'OLD-AGY-1.5.29')
  const sha512 = createHash('sha512').update(newContent).digest('hex')
  const downloadUrl =
    'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-test/windows-x64/cli.exe'
  const fetchCalls = []
  const proxyFetchCalls = []
  let downloadMeta = null
  let releaseDownload = null
  const downloadGate = new Promise((resolve) => {
    releaseDownload = resolve
  })
  const execFile = (command, args, _options, callback) => {
    if (args[args.length - 1] === '--version') {
      let content = ''
      try {
        content = readFileSync(command, 'utf8')
      } catch {
        /* ignore */
      }
      callback(null, content.includes('1.6.4') ? '1.6.4\n' : '1.5.29\n', '')
      return undefined
    }
    callback(null, '', '')
    return undefined
  }
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      now: () => new Date(2026, 11, 28, 16, 0, 0).getTime(),
      detectProxy: () => ({ http: 'http://127.0.0.1:10808', https: 'http://127.0.0.1:10808', noProxy: [] }),
      resolveEntry: entriesOf({ antigravity: agyPath }),
      resolveNpm: () => null,
      execFile,
      downloadFile: async (url, destPath, meta) => {
        downloadMeta = { url, destPath, meta }
        meta.onProgress?.({ downloadedBytes: 4096, totalBytes: 8192 })
        await downloadGate
        writeFileSync(destPath, newContent)
        meta.onProgress?.({ downloadedBytes: newContent.length, totalBytes: newContent.length })
        return { downloadedBytes: newContent.length, totalBytes: newContent.length }
      },
      fetch: async () => {
        throw new Error('系统代理开启时不应直连 fetch')
      },
      proxyFetchText: async (target, proxy) => {
        proxyFetchCalls.push({ target, proxy })
        const response = await agyManifestFetch(fetchCalls, { url: downloadUrl, sha512 })(target)
        return await response.text()
      },
    })
    const started = manager.startJob('antigravity', 'upgrade')
    assert.equal(started.ok, true)
    await waitFor(() => manager.job().downloadedBytes === 4096, 2000)
    assert.equal(manager.job().phase, 'download')
    assert.equal(manager.job().totalBytes, 8192)
    assert.equal(manager.job().percent, 50)
    assert.equal(downloadMeta.url, downloadUrl)
    assert.equal(downloadMeta.meta.proxy.https, 'http://127.0.0.1:10808')
    assert.ok(proxyFetchCalls.some((item) => item.target === `${AGY_UPDATER_URL}manifests/windows_amd64.json`))
    assert.equal(proxyFetchCalls[0].proxy.https, 'http://127.0.0.1:10808')
    assert.ok(manager.job().detail.includes('下载 1.6.4'))
    releaseDownload()
    await waitFor(() => manager.job().state === 'done', 3000)
    assert.equal(manager.job().phase, 'done')
    assert.equal(manager.job().percent, 100)
    assert.equal(readFileSync(agyPath, 'utf8'), newContent)
    assert.equal(existsSync(`${agyPath}.bak`), false, '成功后备份应删除')
    assert.ok(!existsSync(downloadMeta.destPath), '临时下载文件应已改名')
    const cached = JSON.parse(readFileSync(join(dir, 'check.json'), 'utf8'))
    const agy = cached.engines.find((item) => item.id === 'antigravity')
    assert.equal(agy.version, '1.6.4')
    assert.equal(agy.action, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('Antigravity 升级：SHA-512 不匹配时报错且不改动旧版本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const agyPath = join(dir, 'agy.exe')
  writeFileSync(agyPath, 'OLD-AGY-1.5.29')
  const downloadUrl =
    'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-test/windows-x64/cli.exe'
  const fetchCalls = []
  let stagingPath = ''
  const execFile = (command, args, _options, callback) => {
    if (args[args.length - 1] === '--version') {
      let content = ''
      try {
        content = readFileSync(command, 'utf8')
      } catch {
        /* ignore */
      }
      callback(null, content.includes('1.6.4') ? '1.6.4\n' : '1.5.29\n', '')
      return undefined
    }
    callback(null, '', '')
    return undefined
  }
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      now: () => new Date(2026, 11, 28, 17, 0, 0).getTime(),
      detectProxy: () => null,
      resolveEntry: entriesOf({ antigravity: agyPath }),
      resolveNpm: () => null,
      execFile,
      downloadFile: async (_url, destPath, meta) => {
        stagingPath = destPath
        writeFileSync(destPath, 'TAMPERED-BYTES')
        meta.onProgress?.({ downloadedBytes: 14, totalBytes: 14 })
        return { downloadedBytes: 14, totalBytes: 14 }
      },
      fetch: agyManifestFetch(fetchCalls, { url: downloadUrl, sha512: '0'.repeat(128) }),
    })
    manager.startJob('antigravity', 'upgrade')
    await waitFor(() => manager.job().state === 'failed', 2000)
    assert.ok(manager.job().error.includes('SHA-512 校验失败'))
    assert.equal(readFileSync(agyPath, 'utf8'), 'OLD-AGY-1.5.29', '旧版本必须保留')
    assert.equal(existsSync(`${agyPath}.bak`), false)
    assert.ok(stagingPath !== '' && !existsSync(stagingPath), '校验失败后临时文件应清理')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('Antigravity 升级：拒绝官方清单以外的下载地址', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const agyPath = join(dir, 'agy.exe')
  writeFileSync(agyPath, 'OLD-AGY-1.5.29')
  const fetchCalls = []
  const execFile = (_command, args, _options, callback) => {
    if (args[args.length - 1] === '--version') callback(null, '1.5.29\n', '')
    else callback(null, '', '')
  }
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      now: () => new Date(2026, 11, 28, 18, 0, 0).getTime(),
      detectProxy: () => null,
      resolveEntry: entriesOf({ antigravity: agyPath }),
      resolveNpm: () => null,
      execFile,
      downloadFile: async () => {
        throw new Error('不应下载不受信任的地址')
      },
      fetch: agyManifestFetch(fetchCalls, {
        url: 'https://evil.example.com/antigravity-public/antigravity-cli/x.exe',
        sha512: 'a'.repeat(128),
      }),
    })
    manager.startJob('antigravity', 'upgrade')
    await waitFor(() => manager.job().state === 'failed', 2000)
    assert.ok(manager.job().error.includes('不受信任'))
    assert.equal(readFileSync(agyPath, 'utf8'), 'OLD-AGY-1.5.29')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('Antigravity 版本查询：CHANGELOG 失败回退更新端点，失败结果不占当天缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const fetchCalls = []
  let failClaude = true
  const fetchImpl = async (url) => {
    fetchCalls.push(url)
    if (url === AGY_CHANGELOG_URL) throw new Error('raw.githubusercontent unreachable')
    if (url === AGY_UPDATER_URL) {
      return {
        ok: true,
        status: 200,
        text: async () => 'Antigravity CLI auto updater is running! Stable Version: 1.6.5. Rolled out to 100%',
      }
    }
    if (url === NPM_LATEST_URLS.codex) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '0.180.0' }) }
    }
    if (url === NPM_LATEST_URLS.claude) {
      if (failClaude) throw new Error('offline')
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '2.1.358' }) }
    }
    throw new Error(`unexpected url ${url}`)
  }
  try {
    const manager = createCliManager({
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      now: () => new Date(2026, 11, 28, 19, 0, 0).getTime(),
      resolveEntry: entriesOf({ antigravity: 'fake-agy', codex: 'fake-codex', claude: 'fake-claude' }),
      resolveNpm: () => null,
      execFile: makeExec({
        calls: [],
        outputs: { 'fake-agy': '1.6.4', 'fake-codex': 'codex-cli 0.180.0', 'fake-claude': '2.1.318 (Claude Code)' },
      }),
      fetch: fetchImpl,
    })
    const first = await manager.status()
    const agy = first.engines.find((item) => item.id === 'antigravity')
    assert.equal(agy.latest, '1.6.5', 'CHANGELOG 取不到时应回退到官方更新端点')
    assert.equal(agy.latestError, null)
    const claude = first.engines.find((item) => item.id === 'claude')
    assert.equal(claude.latest, null)
    assert.ok(claude.latestError.startsWith('查询最新版本失败：offline'))
    assert.ok(fetchCalls.includes(AGY_UPDATER_URL), '应实际请求更新端点')

    const callsAfterFirst = fetchCalls.length
    failClaude = false
    const second = await manager.status()
    assert.ok(fetchCalls.length > callsAfterFirst, '上次版本查询失败后再次打开应重试')
    const claudeAgain = second.engines.find((item) => item.id === 'claude')
    assert.equal(claudeAgain.latest, '2.1.358')
    assert.equal(claudeAgain.latestError, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('版本查询卡死时按 fetchTimeoutMs 返回失败，不无限挂起', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const started = Date.now()
  const manager = createCliManager({
    stateFile: join(dir, 'check.json'),
    log: noopLog,
    detectProxy: () => null,
    fetchTimeoutMs: 30,
    resolveEntry: entriesOf({ antigravity: 'fake-agy', codex: 'fake-codex', claude: 'fake-claude' }),
    resolveNpm: () => null,
    execFile: makeExec({
      calls: [],
      outputs: { 'fake-agy': '1.6.4', 'fake-codex': 'codex-cli 0.180.0', 'fake-claude': '2.1.318 (Claude Code)' },
    }),
    fetch: () => new Promise(() => {}),
  })
  try {
    const result = await manager.status({ force: true })
    assert.ok(Date.now() - started < 5000, '不应被卡死的 fetch 无限拖住')
    for (const item of result.engines) {
      assert.equal(item.latest, null)
      assert.ok(item.latestError.includes('timeout'), item.latestError)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('Claude Code 升级：npm 平台包流式下载带百分比、校验并原子替换', async () => {
  const { createHash } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const root = join(dir, 'node_modules', '@anthropic-ai', 'claude-code')
  mkdirSync(join(root, 'bin'), { recursive: true })
  const claudeExe = join(root, 'bin', 'claude.exe')
  writeFileSync(claudeExe, 'OLD-CLAUDE-2.1.318')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.318' }))
  const platformName = '@anthropic-ai/claude-code-win32-x64'
  const tarballUrl =
    'https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/claude-code-win32-x64-2.1.358.tgz'
  const wrapperTarballUrl = 'https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.358.tgz'
  const platformTgzBody = 'FAKE-PLATFORM-TGZ'
  const integrity = `sha512-${createHash('sha512').update(platformTgzBody).digest('base64')}`
  let releaseDownload = null
  const downloadGate = new Promise((resolve) => {
    releaseDownload = resolve
  })
  const downloads = []
  const execFile = (command, args, _options, callback) => {
    if (args[args.length - 1] === '--version') {
      let content = ''
      try {
        content = readFileSync(String(command), 'utf8')
      } catch {
        /* ignore */
      }
      if (content.includes('NEW-CLAUDE-2.1.358')) callback(null, '2.1.358 (Claude Code)\n', '')
      else if (content.includes('OLD-CLAUDE-2.1.318')) callback(null, '2.1.318 (Claude Code)\n', '')
      else callback(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', '')
      return undefined
    }
    if (command === 'tar') {
      const dest = args[args.indexOf('-C') + 1]
      const pattern = args[args.length - 1]
      mkdirSync(join(dest, 'package'), { recursive: true })
      if (pattern === 'package/claude.exe') {
        writeFileSync(join(dest, 'package', 'claude.exe'), 'NEW-CLAUDE-2.1.358')
      } else if (pattern === 'package/package.json') {
        writeFileSync(
          join(dest, 'package', 'package.json'),
          JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.358' }),
        )
      }
      callback(null, '', '')
      return undefined
    }
    callback(null, '', '')
    return undefined
  }
  const fetchImpl = async (url) => {
    if (url === NPM_LATEST_URLS.claude) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ version: '2.1.358', dist: { tarball: wrapperTarballUrl } }),
      }
    }
    if (url === `https://registry.npmjs.org/${encodeURIComponent(platformName)}/2.1.358`) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            version: '2.1.358',
            dist: { tarball: tarballUrl, integrity, shasum: '0'.repeat(40) },
          }),
      }
    }
    if (url === NPM_LATEST_URLS.codex) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '0.180.0' }) }
    }
    throw new Error(`unexpected url ${url}`)
  }
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => ({ http: 'http://127.0.0.1:10808', https: 'http://127.0.0.1:10808', noProxy: [] }),
      resolveEntry: (engine) => (engine === 'claude' ? { command: claudeExe, args: [] } : null),
      resolveNpm: () => null,
      execFile,
      downloadFile: async (url, destPath, meta) => {
        downloads.push({ url, destPath, proxy: meta?.proxy?.https })
        if (url === tarballUrl) {
          meta.onProgress?.({ downloadedBytes: 5, totalBytes: 10 })
          await downloadGate
          writeFileSync(destPath, platformTgzBody)
          meta.onProgress?.({ downloadedBytes: platformTgzBody.length, totalBytes: platformTgzBody.length })
          return { downloadedBytes: platformTgzBody.length, totalBytes: platformTgzBody.length }
        }
        if (url === wrapperTarballUrl) {
          writeFileSync(destPath, 'FAKE-WRAPPER-TGZ')
          return { downloadedBytes: 15, totalBytes: 15 }
        }
        throw new Error(`unexpected download ${url}`)
      },
      fetch: async () => {
        throw new Error('系统代理开启时不应直连 fetch')
      },
      proxyFetchText: async (url) => (await fetchImpl(url)).text(),
    })
    const started = manager.startJob('claude', 'upgrade')
    assert.equal(started.ok, true)
    await waitFor(() => manager.job().downloadedBytes === 5, 2000)
    assert.equal(manager.job().engine, 'claude')
    assert.equal(manager.job().phase, 'download')
    assert.equal(manager.job().totalBytes, 10)
    assert.equal(manager.job().percent, 50)
    assert.ok(manager.job().detail.includes('下载 2.1.358'))
    assert.equal(downloads[0].url, tarballUrl)
    assert.equal(downloads[0].proxy, 'http://127.0.0.1:10808')
    releaseDownload()
    await waitFor(() => manager.job().state === 'done', 3000)
    assert.equal(manager.job().percent, 100)
    assert.equal(readFileSync(claudeExe, 'utf8'), 'NEW-CLAUDE-2.1.358')
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '2.1.358')
    assert.equal(existsSync(`${claudeExe}.bak`), false, '成功后备份应删除')
    assert.ok(
      !readdirSync(join(root, 'bin')).some((name) => name.startsWith('.dsh-claude-update-')),
      '临时下载目录应清理',
    )
    const cached = JSON.parse(readFileSync(join(dir, 'check.json'), 'utf8'))
    assert.equal(cached.engines.find((item) => item.id === 'claude').version, '2.1.358')
  } finally {
    releaseDownload()
    rmSync(dir, { recursive: true, force: true })
  }
})

function claudePlatformStub({
  version = '2.1.358',
  tgzBody = 'FAKE-PLATFORM-TGZ',
  newContent = 'NEW-CLAUDE-2.1.358',
  oldContent = 'OLD-CLAUDE-2.1.318',
} = {}) {
  const platformName = '@anthropic-ai/claude-code-win32-x64'
  const tarballUrl = `https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/claude-code-win32-x64-${version}.tgz`
  const integrity = `sha512-${createHash('sha512').update(tgzBody).digest('base64')}`
  let releaseDownload = null
  const downloadGate = new Promise((resolve) => {
    releaseDownload = resolve
  })
  const fetchStub = async (url) => {
    if (url === NPM_LATEST_URLS.claude) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            version,
            dist: { tarball: `https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-${version}.tgz` },
          }),
      }
    }
    if (url === `https://registry.npmjs.org/${encodeURIComponent(platformName)}/${version}`) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ version, dist: { tarball: tarballUrl, integrity, shasum: '0'.repeat(40) } }),
      }
    }
    if (url === NPM_LATEST_URLS.codex) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: '0.180.0' }) }
    }
    if (url === AGY_CHANGELOG_URL) {
      return { ok: true, status: 200, text: async () => '# Changelog\n\n## 1.6.4\n- note\n' }
    }
    throw new Error(`unexpected url ${url}`)
  }
  const downloadFile = async (url, destPath, meta) => {
    if (url !== tarballUrl) throw new Error(`unexpected download ${url}`)
    meta.onProgress?.({ downloadedBytes: 5, totalBytes: 10 })
    await downloadGate
    writeFileSync(destPath, tgzBody)
    meta.onProgress?.({ downloadedBytes: tgzBody.length, totalBytes: tgzBody.length })
    return { downloadedBytes: tgzBody.length, totalBytes: tgzBody.length }
  }
  const execFile = (command, args, _options, callback) => {
    if (args[args.length - 1] === '--version') {
      let content = ''
      try {
        content = readFileSync(String(command), 'utf8')
      } catch {
        /* ignore */
      }
      if (content.includes(newContent)) callback(null, `${version} (Claude Code)\n`, '')
      else if (content.includes(oldContent)) callback(null, '2.1.318 (Claude Code)\n', '')
      else callback(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', '')
      return undefined
    }
    if (command === 'tar') {
      const dest = args[args.indexOf('-C') + 1]
      mkdirSync(join(dest, 'package'), { recursive: true })
      writeFileSync(join(dest, 'package', 'claude.exe'), newContent)
      callback(null, '', '')
      return undefined
    }
    callback(null, '', '')
    return undefined
  }
  return { fetch: fetchStub, downloadFile, execFile, releaseDownload, tarballUrl }
}

await checkAsync('Claude Code 全新安装：流式下载带百分比并装到 ~/.local/bin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const home = join(dir, 'home')
  const target = join(home, '.local', 'bin', 'claude.exe')
  const stub = claudePlatformStub({ tgzBody: 'FAKE-PLATFORM-TGZ-FRESH' })
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      home,
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      resolveEntry: () => null,
      resolveNpm: () => null,
      execFile: stub.execFile,
      downloadFile: stub.downloadFile,
      fetch: stub.fetch,
    })
    const started = manager.startJob('claude', 'install')
    assert.equal(started.ok, true)
    assert.equal(started.job.action, 'install')
    await waitFor(() => manager.job().downloadedBytes === 5, 2000)
    assert.equal(manager.job().percent, 50)
    assert.equal(manager.job().phase, 'download')
    assert.ok(manager.job().detail.includes('下载 2.1.358'))
    stub.releaseDownload()
    await waitFor(() => manager.job().state === 'done', 3000)
    assert.equal(manager.job().percent, 100)
    assert.equal(readFileSync(target, 'utf8'), 'NEW-CLAUDE-2.1.358')
    assert.equal(existsSync(`${target}.bak`), false, '全新安装不应留下备份')
    assert.ok(
      !readdirSync(join(home, '.local', 'bin')).some((name) => name.startsWith('.dsh-claude-update-')),
      '临时下载目录应清理',
    )
  } finally {
    stub.releaseDownload()
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('Claude Code 原生安装升级：原地替换 ~/.local/bin 可执行文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-manager-'))
  const home = join(dir, 'home')
  const target = join(home, '.local', 'bin', 'claude.exe')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, 'OLD-CLAUDE-2.1.318')
  const stub = claudePlatformStub({ tgzBody: 'FAKE-PLATFORM-TGZ-NATIVE' })
  try {
    const manager = createCliManager({
      platform: 'win32',
      arch: 'x64',
      home,
      stateFile: join(dir, 'check.json'),
      log: noopLog,
      detectProxy: () => null,
      resolveEntry: (engine) => (engine === 'claude' ? { command: target, args: [] } : null),
      resolveNpm: () => null,
      execFile: stub.execFile,
      downloadFile: stub.downloadFile,
      fetch: stub.fetch,
    })
    const started = manager.startJob('claude', 'upgrade')
    assert.equal(started.ok, true)
    await waitFor(() => manager.job().downloadedBytes === 5, 2000)
    assert.equal(manager.job().percent, 50)
    stub.releaseDownload()
    await waitFor(() => manager.job().state === 'done', 3000)
    assert.equal(manager.job().percent, 100)
    assert.equal(readFileSync(target, 'utf8'), 'NEW-CLAUDE-2.1.358')
    assert.equal(existsSync(`${target}.bak`), false, '成功后备份应删除')
    assert.equal(existsSync(join(dir, 'node_modules')), false, '原生安装不应创建 node_modules')
  } finally {
    stub.releaseDownload()
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('HTTP 接口：GET 状态、POST 启动任务、非法请求与忙状态', async () => {
  const { mountStateRoutes, CLI_PATH } = await import('../lib/routes.mjs')
  const handlers = {}
  const ctx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            handlers[route.path] = route.handler
            return () => {}
          },
        }
      }
      return undefined
    },
    inject() {
      return () => {}
    },
  }
  const calls = []
  let reply = { ok: true, job: { id: 'cli-1', engine: 'claude', action: 'upgrade', state: 'running' } }
  const cliManager = {
    async status({ force }) {
      calls.push(['status', force])
      return { date: '2026-12-28', checkedAt: 1, stale: false, engines: [], job: null }
    },
    startJob(engine, action) {
      calls.push(['startJob', engine, action])
      return reply
    },
  }
  const dispose = mountStateRoutes(ctx, {
    store: { global: () => ({}), forSession: () => ({}) },
    runs: { list: () => [], listOutcomes: () => [], offsets: () => [], locate: () => undefined },
    log: noopLog,
    cliManager,
  })
  const call = (method, url, body) =>
    new Promise((resolve, reject) => {
      const res = {
        statusCode: 0,
        setHeader() {},
        end(chunk) {
          try {
            resolve({ status: this.statusCode, body: JSON.parse(String(chunk)) })
          } catch (error) {
            reject(error)
          }
        },
      }
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      req.method = method
      req.url = url
      req.headers = {
        host: '127.0.0.1:56458',
        'sec-fetch-site': 'same-origin',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }
      req.socket = { remoteAddress: '127.0.0.1' }
      try {
        Promise.resolve(handlers[CLI_PATH](req, res)).catch(reject)
      } catch (error) {
        reject(error)
      }
    })
  try {
    const got = await call('GET', `${CLI_PATH}?force=1`)
    assert.equal(got.status, 200)
    assert.equal(got.body.ok, true)
    assert.equal(got.body.date, '2026-12-28')
    assert.deepEqual(calls.at(-1), ['status', true])

    const posted = await call('POST', CLI_PATH, { engine: 'claude', action: 'upgrade' })
    assert.equal(posted.status, 200)
    assert.equal(posted.body.job.engine, 'claude')
    assert.deepEqual(calls.at(-1), ['startJob', 'claude', 'upgrade'])

    reply = { ok: false, error: 'busy' }
    const busy = await call('POST', CLI_PATH, { engine: 'claude', action: 'upgrade' })
    assert.equal(busy.status, 409)
    assert.equal(busy.body.error, 'busy')

    reply = { ok: false, error: 'invalid-request' }
    const invalid = await call('POST', CLI_PATH, { engine: 'x', action: 'install' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error, 'invalid-request')

    const wrongMethod = await call('DELETE', CLI_PATH)
    assert.equal(wrongMethod.status, 405)
  } finally {
    dispose?.()
  }
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\ncli-manager selftest passed')
