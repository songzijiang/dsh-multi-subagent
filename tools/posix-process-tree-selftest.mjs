/**
 * POSIX 进程组清理集成测试（仅在 macOS / Linux 运行；Windows 自动跳过）。
 *
 * 验证：
 *   1. lib/shim.mjs 启动忽略 SIGTERM 并派生孙进程的假 agy，收到 SIGTERM 后在 2.5s 内
 *      升级 SIGKILL 清理整棵进程组，假 agy 与孙进程均退出；
 *   2. lib/shim-cli.mjs codex 启动忽略 SIGTERM 并派生孙进程的假 codex，收到 SIGTERM 后
 *      在 2.5s 内升级 SIGKILL 清理整棵进程组，假 codex 与孙进程均退出。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  console.log('SKIP: POSIX 进程组回收集成测试仅在 macOS / Linux 运行')
  process.exit(0)
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const workDir = mkdtempSync(join(tmpdir(), 'dsh-posix-pgid-'))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim()
      if (content !== '') return content
    }
    await sleep(30)
  }
  throw new Error(`等待文件超时：${filePath}`)
}

async function waitForExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待子进程 ${child.pid} 退出超时`)), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function waitForDead(pid, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return
    await sleep(30)
  }
  throw new Error(`进程 ${pid} 在终止后仍然存活（进程组清理漏网）`)
}

function writeFakeCli(filePath, pidFile) {
  const script = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
process.on('SIGTERM', () => { /* 刻意忽略 SIGTERM，验证升级 SIGKILL */ });
const grand = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
  stdio: 'ignore',
});
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }));
setInterval(() => {}, 10000);
`
  writeFileSync(filePath, script, { encoding: 'utf8', mode: 0o755 })
  chmodSync(filePath, 0o755)
}

async function verifyShimTeardown(label, shimFile, shimArgs, setupEnv, sendTrigger, { afterReady, timeoutMs = 2600 } = {}) {
  const caseDir = join(workDir, label)
  const dshHome = join(caseDir, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(
    join(dshHome, 'antigravity-subagent.json'),
    JSON.stringify({ enabled: true, permission: 'allow', liveLog: false, acpLog: false }),
    'utf8',
  )
  const pidFile = join(caseDir, 'pids.json')
  const fakeCli = join(caseDir, `fake-${label}`)
  writeFakeCli(fakeCli, pidFile)

  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    ...setupEnv(fakeCli),
  }
  const shim = spawn(process.execPath, [shimFile, ...shimArgs], {
    cwd: caseDir,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let pids = null
  try {
    if (typeof sendTrigger === 'function') sendTrigger(shim)
    pids = JSON.parse(await waitForFile(pidFile, 5000))
    assert.ok(isAlive(pids.parentPid), `${label}: 假 CLI 应正在运行`)
    assert.ok(isAlive(pids.grandPid), `${label}: 孙进程应正在运行`)

    const started = Date.now()
    if (typeof afterReady === 'function') await afterReady(shim, pids)
    else shim.kill('SIGTERM')
    await waitForExit(shim, timeoutMs)
    const elapsed = Date.now() - started
    assert.ok(elapsed < timeoutMs, `${label}: shim 应在 DSH 3s disposeGraceMs 内退出，实际 ${elapsed}ms`)

    await waitForDead(pids.parentPid, 800)
    await waitForDead(pids.grandPid, 800)
    console.log(`  ok   ${label} 进程组升级 SIGKILL 清理完成（${elapsed}ms）`)
  } finally {
    if (pids) {
      for (const pid of [pids.grandPid, pids.parentPid]) {
        try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
      }
    }
    try { shim.kill('SIGKILL') } catch { /* ignore */ }
  }
}

console.log('dsh-multi-subagent POSIX 进程组清理集成测试')

try {
  await verifyShimTeardown(
    'shim-agy',
    join(repo, 'lib', 'shim.mjs'),
    [],
    (fakeCli) => ({ ANTIGRAVITY_AGY: fakeCli }),
    null,
  )

  const startCodexPrompt = (shim) => {
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: repo, mcpServers: [] } })}\n`)
    shim.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 's', prompt: [{ type: 'text', text: 'hi' }] },
      })}\n`,
    )
  }

  await verifyShimTeardown(
    'shim-cli-codex',
    join(repo, 'lib', 'shim-cli.mjs'),
    ['codex'],
    (fakeCli) => ({ ANTIGRAVITY_CODEX: fakeCli }),
    startCodexPrompt,
  )

  // 真实取消时序：上游先发 session/cancel，几乎没有间隔就关闭 stdin；
  // shutdown 必须等待已经开始的 TERM → SIGKILL 升级结束再退出，不能因 activeChild 已置空而立即退出。
  await verifyShimTeardown(
    'shim-cli-cancel-then-eof',
    join(repo, 'lib', 'shim-cli.mjs'),
    ['codex'],
    (fakeCli) => ({ ANTIGRAVITY_CODEX: fakeCli }),
    startCodexPrompt,
    {
      timeoutMs: 3000,
      afterReady: async (shim) => {
        shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } })}\n`)
        shim.stdin.end()
      },
    },
  )

  console.log('\n全部通过')
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
