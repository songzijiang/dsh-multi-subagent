/**
 * 外部子代理环境自检（宿主侧专用，不随 shim 展开到 antigravity-runtime）。
 *
 * 触发语义：
 *   - 自动自检（ensure）：仅在「尚无完成记录」或「已记录的脚本号 !== PREFLIGHT_SCRIPT_VERSION」时运行。
 *     只有没有被阻断（report.blocking !== true）才把当前脚本号写入 $DSH_HOME/antigravity-preflight.json；
 *     仅告警（WARN）说明环境可用但值得提示，视为本次自检已完成：首调会显示告警说明，但不再反复重检。
 *     阻断失败不写记录，下次调用继续重试。
 *     一旦写入当前脚本号，后续任何调用（无论切引擎、改模型/权限、升级文件或时间推移）都不再自动自检；
 *     仅当开发修改自检内容并递增 PREFLIGHT_SCRIPT_VERSION，或用户手动删除状态文件时才会再次触发。
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { readEngineQuota } from './cli-quota.mjs'
import { buildChildEnv, engineTitle, resolveEngineCommand } from './engines.mjs'
import { sanitize } from './live-log.mjs'
import { describeGroup, GROUP_LABEL, quotaGroupOf, quotaLevel, readQuota } from './quota.mjs'
import { agyExecutable, isValidEngine, messageOf, settingsPath, suppressAgyUpdateCheck } from './settings.mjs'

/**
 * 自检脚本号：修改自检项或探针逻辑后手动 +1，用户下次调用才会重新执行一次自动自检。
 */
export const PREFLIGHT_SCRIPT_VERSION = 1

export const RUNTIME_FILES = Object.freeze([
  'shim.mjs',
  'shim-cli.mjs',
  'engines.mjs',
  'platform.mjs',
  'settings.mjs',
  'live-log.mjs',
  'ask-inject.mjs',
  'identity.mjs',
])

const PROBE_TIMEOUT_MS = 5000
const PROBE_MAX_BUFFER = 256 * 1024

export function preflightStatePath() {
  return join(dirname(settingsPath()), 'antigravity-preflight.json')
}

export function runtimeDirPath() {
  return join(dirname(settingsPath()), 'antigravity-runtime')
}

function isValidScriptVersion(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/**
 * 读取单一全局自检成功记录：{ scriptVersion, checkedAt }。
 * 文件缺失、损坏或字段无效时返回 null（视同尚未自检）。
 */
export function readPreflightRecord(filePath = preflightStatePath()) {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    if (!isValidScriptVersion(raw.scriptVersion)) return null
    return {
      scriptVersion: raw.scriptVersion,
      checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
    }
  } catch {
    return null
  }
}

/** 原子写入单一全局成功记录（临时文件 + rename，POSIX 0600）。 */
export function writePreflightRecord(record, filePath = preflightStatePath()) {
  const version = isValidScriptVersion(record?.scriptVersion) ? record.scriptVersion : PREFLIGHT_SCRIPT_VERSION
  const payload = {
    scriptVersion: version,
    checkedAt: Number.isFinite(record?.checkedAt) ? record.checkedAt : Date.now(),
  }
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, filePath)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  try {
    chmodSync(filePath, 0o600)
  } catch {
    /* Windows / 权限不允许时忽略 */
  }
  return payload
}

export function inspectRuntimeFiles(runtimeDir = runtimeDirPath(), { files = RUNTIME_FILES, fileExists = existsSync } = {}) {
  const missing = []
  for (const name of files) {
    if (!fileExists(join(runtimeDir, name))) missing.push(name)
  }
  return {
    dir: runtimeDir,
    ready: missing.length === 0,
    missing,
  }
}

export function resolveCliTarget(engine, { resolveAgy, resolveEngine, fileExists = existsSync } = {}) {
  const id = isValidEngine(engine) ? engine : 'antigravity'
  if (id === 'antigravity') {
    const path = typeof resolveAgy === 'function' ? resolveAgy() : agyExecutable({ fresh: true })
    const display = typeof path === 'string' ? path.trim() : ''
    return {
      engine: id,
      display,
      command: display,
      args: ['--help'],
      resolved: null,
      exists: display !== '' && fileExists(display),
    }
  }
  const resolved = typeof resolveEngine === 'function' ? resolveEngine(id) : resolveEngineCommand(id)
  if (!resolved || typeof resolved !== 'object') {
    return {
      engine: id,
      display: '',
      command: '',
      args: [],
      resolved: null,
      exists: false,
    }
  }
  const display = typeof resolved.display === 'string' && resolved.display.trim() !== ''
    ? resolved.display.trim()
    : String(resolved.command ?? '').trim()
  return {
    engine: id,
    display,
    command: String(resolved.command ?? ''),
    args: [...(Array.isArray(resolved.args) ? resolved.args : []), '--version'],
    resolved,
    exists: display !== '' && fileExists(display),
  }
}

export function cliFixHint(engine, platform = process.platform) {
  if (engine === 'codex') {
    return '安装 OpenAI Codex CLI 并加入 PATH，或设置环境变量 ANTIGRAVITY_CODEX 指向可执行文件路径。'
  }
  if (engine === 'claude') {
    return '安装 Claude Code CLI 并加入 PATH，或设置环境变量 ANTIGRAVITY_CLAUDE 指向可执行文件路径。'
  }
  if (platform === 'win32') {
    return '安装 Antigravity CLI（agy）并加入 PATH，或设置环境变量 ANTIGRAVITY_AGY 指向 agy.exe 绝对路径（默认会查 ANTIGRAVITY_AGY、PATH、%LOCALAPPDATA%\\agy\\bin\\agy.exe 与 ~/.gemini/bin/agy.exe）。'
  }
  return '安装 Antigravity CLI（agy）并加入 PATH，或设置环境变量 ANTIGRAVITY_AGY 指向 agy 绝对路径（默认会查 ANTIGRAVITY_AGY、PATH、~/.gemini/bin/agy 以及 /opt/homebrew/bin/agy、/usr/local/bin/agy、~/.local/bin/agy 等常见目录）。'
}

function authFixHint(engine) {
  if (engine === 'codex') {
    return '在终端运行 codex login（或确认当前 API Key / 网络代理可用）后重试。'
  }
  if (engine === 'claude') {
    return '在终端运行 claude 完成登录（或运行 /usage 刷新额度缓存，并确认网络代理可用）。'
  }
  return '在终端执行 agy login 完成登录，并检查网络或代理设置后重试。'
}

/**
 * 本地 CLI 可启动探针：
 * - agy：跑 `agy --help`（该命令输出走 stderr，只按退出码判断）
 * - codex / claude：跑各自 `--version`
 */
export function defaultProbeCli({ engine, cliInfo, timeoutMs = PROBE_TIMEOUT_MS }) {
  if (!cliInfo?.exists || !cliInfo.command) {
    return Promise.resolve({ ok: false, error: '未找到可执行文件' })
  }
  return new Promise((resolve) => {
    if (engine === 'antigravity') suppressAgyUpdateCheck()
    const env = engine === 'antigravity'
      ? buildChildEnv(null, { NO_COLOR: '1' })
      : buildChildEnv(cliInfo.resolved, { NO_COLOR: '1' })
    execFile(
      cliInfo.command,
      cliInfo.args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: PROBE_MAX_BUFFER,
        cwd: homedir(),
        env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true })
          return
        }
        const stderrText = sanitize(String(stderr ?? '').trim().slice(0, 240))
        const stdoutText = sanitize(String(stdout ?? '').trim().slice(0, 120))
        const extra = stderrText || stdoutText
        const base = sanitize(messageOf(error))
        resolve({
          ok: false,
          error: extra !== '' && !base.includes(extra) ? `${base} | ${extra}` : base,
        })
      },
    )
  })
}

export async function defaultProbeQuota({ engine }) {
  if (engine === 'antigravity') {
    return await readQuota({ force: true })
  }
  return await readEngineQuota(engine, { force: true })
}

function summarizeQuotaCheck(engine, model, quota) {
  if (engine === 'antigravity') {
    if (quota && quota.ok === true) {
      const group = quotaGroupOf(model)
      const level = quotaLevel(quota.groups?.[group])
      const text = describeGroup(quota.groups?.[group])
      if (level === 'red') {
        return {
          id: 'quota',
          status: 'warn',
          label: '登录与额度',
          detail: `${GROUP_LABEL[group]} ${text}（红点：剩余额度低于阈值，正式委派将被额度保护拦截）`,
          fix: '等待额度窗口重置，或切换另一模型组后再调用。',
        }
      }
      const tag = level === 'yellow' ? '偏低' : level === 'green' ? '正常' : '未知'
      return {
        id: 'quota',
        status: 'ok',
        label: '登录与额度',
        detail: `${GROUP_LABEL[group]} ${text}（${tag}）`,
      }
    }
    const reason = sanitize(String(quota?.error ?? '查询失败').slice(0, 200))
    return {
      id: 'quota',
      status: 'warn',
      label: '登录与额度',
      detail: `探活未成功（${reason}），不阻断启动`,
      fix: authFixHint(engine),
    }
  }

  // codex / claude
  if (quota && quota.ok === true && (quota.mode === 'balance' || quota.mode === 'buckets')) {
    const level = typeof quota.level === 'string' ? quota.level : 'unknown'
    const note = typeof quota.note === 'string' && quota.note.trim() !== '' ? `，${sanitize(quota.note.trim())}` : ''
    return {
      id: 'quota',
      status: level === 'red' ? 'warn' : 'ok',
      label: '登录与额度',
      detail: `已连通（等级：${level}${note}）`,
      ...(level === 'red' ? { fix: '当前额度偏低，请注意余额或套餐窗口。' } : {}),
    }
  }
  const detailText = sanitize(String(quota?.note ?? quota?.error ?? '未获取到额度信息').slice(0, 200))
  return {
    id: 'quota',
    status: 'warn',
    label: '登录与额度',
    detail: `${detailText}（不阻断启动）`,
    fix: authFixHint(engine),
  }
}

export function formatPreflightSummary(report) {
  const title = engineTitle(report?.engine)
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const fails = checks.filter((item) => item.status === 'fail')
  const warns = checks.filter((item) => item.status === 'warn')
  const headline = report?.blocking
    ? `${title} 环境自检未通过（${fails.length} 项阻断）`
    : warns.length > 0
      ? `${title} 环境自检完成（存在 ${warns.length} 项告警，不阻断）`
      : `${title} 环境自检通过`

  const lines = [headline]
  for (const item of checks) {
    const tag = item.status === 'ok' ? 'OK' : item.status === 'warn' ? 'WARN' : 'FAIL'
    lines.push(`- [${tag}] ${item.label}：${item.detail}`)
  }
  const fixes = [...new Set(checks.filter((item) => item.status !== 'ok' && item.fix).map((item) => item.fix))]
  if (fixes.length > 0) {
    lines.push('修复建议：')
    fixes.forEach((fix, index) => lines.push(`${index + 1}. ${fix}`))
  }
  return lines.join('\n')
}

export function suggestRuntimeFix(engine, reason) {
  const text = String(reason ?? '')
  if (/not logged|unauthenticated|unauthorized|login required|auth/i.test(text)) {
    return authFixHint(engine)
  }
  if (/ENOENT|spawn .* failed|找不到本机/i.test(text)) {
    return cliFixHint(engine)
  }
  return ''
}

export function createPreflight({
  scriptVersion = PREFLIGHT_SCRIPT_VERSION,
  statePath,
  runtimeDir,
  runtimeFiles = RUNTIME_FILES,
  resolveAgy,
  resolveEngine,
  fileExists = existsSync,
  probeCli = defaultProbeCli,
  probeQuota = defaultProbeQuota,
  writeRecord = writePreflightRecord,
  now = () => Date.now(),
  log = {},
} = {}) {
  const version = isValidScriptVersion(scriptVersion) ? scriptVersion : PREFLIGHT_SCRIPT_VERSION
  /** 同进程并发首调用去重：键为 `${engine}::${version}`。 */
  const inflight = new Map()
  /** 写状态文件失败时的同进程内存兜底：仅在自检全部通过（ok === true）时记录当前脚本号。 */
  let memoryVerifiedVersion = 0

  const getStatePath = () => (typeof statePath === 'function' ? statePath() : statePath || preflightStatePath())
  const getRuntimeDir = () => (typeof runtimeDir === 'function' ? runtimeDir() : runtimeDir || runtimeDirPath())

  async function executeChecks({ engine, state }) {
    const id = isValidEngine(engine) ? engine : 'antigravity'
    const runtimeInfo = inspectRuntimeFiles(getRuntimeDir(), { files: runtimeFiles, fileExists })
    const cliInfo = resolveCliTarget(id, { resolveAgy, resolveEngine, fileExists })

    const checks = []
    if (runtimeInfo.ready) {
      checks.push({
        id: 'runtime',
        status: 'ok',
        label: '插件运行时',
        detail: `${runtimeInfo.dir} 就绪`,
      })
    } else {
      checks.push({
        id: 'runtime',
        status: 'fail',
        label: '插件运行时',
        detail: `缺少运行时文件：${runtimeInfo.missing.join(', ')}`,
        fix: '检查 $DSH_HOME 目录写权限并完全重启 DSH，让插件重新展开 shim 运行时。',
      })
    }

    let cliOk = false
    if (!cliInfo.exists) {
      checks.push({
        id: 'cli',
        status: 'fail',
        label: 'CLI 可执行',
        detail: cliInfo.display !== '' ? `未找到可执行文件（${cliInfo.display}）` : `未在 PATH 中找到 ${id} CLI`,
        fix: cliFixHint(id),
      })
    } else {
      let probed
      try {
        probed = await probeCli({ engine: id, cliInfo, timeoutMs: PROBE_TIMEOUT_MS })
      } catch (error) {
        probed = { ok: false, error: sanitize(messageOf(error)) }
      }
      if (probed?.ok === true) {
        cliOk = true
        checks.push({
          id: 'cli',
          status: 'ok',
          label: 'CLI 可执行',
          detail: cliInfo.display,
        })
      } else {
        checks.push({
          id: 'cli',
          status: 'fail',
          label: 'CLI 可执行',
          detail: `启动失败（${sanitize(String(probed?.error ?? 'unknown').slice(0, 200))}）`,
          fix: cliFixHint(id),
        })
      }
    }

    let quotaResult
    if (cliOk) {
      try {
        quotaResult = await probeQuota({ engine: id, model: state?.model })
      } catch (error) {
        quotaResult = { ok: false, error: sanitize(messageOf(error)) }
      }
      checks.push(summarizeQuotaCheck(id, state?.model, quotaResult))
    } else {
      checks.push({
        id: 'quota',
        status: 'warn',
        label: '登录与额度',
        detail: 'CLI 未就绪，已跳过探活',
      })
    }

    const blocking = checks.some((item) => item.status === 'fail')
    const hasWarn = checks.some((item) => item.status === 'warn')
    const report = {
      ran: true,
      scriptVersion: version,
      engine: id,
      ok: !blocking && !hasWarn,
      blocking,
      checks,
      ...(quotaResult !== undefined ? { quota: quotaResult } : {}),
    }
    report.summary = formatPreflightSummary(report)
    return report
  }

  /**
   * 自动首调自检：
   * - 已记录的脚本号 === 当前脚本号（或本进程已兜底）→ 立即返回 { ran: false }（零探针）
   * - 无记录 / 记录损坏 / 脚本号不一致 → 运行探针；只要没有被阻断（blocking !== true）就写入记录
   *   （仅告警 WARN 也算本次自检完成；阻断失败不写记录也不记内存兜底，下次继续重试）
   */
  async function ensure({ engine, state } = {}) {
    const id = isValidEngine(engine) ? engine : 'antigravity'
    const filePath = getStatePath()

    if (memoryVerifiedVersion === version) {
      return { ran: false, engine: id, scriptVersion: version }
    }
    const saved = readPreflightRecord(filePath)
    if (saved !== null && saved.scriptVersion === version) {
      return { ran: false, engine: id, scriptVersion: version }
    }

    // antigravity 的额度探活结果按模型组（Gemini / Claude）分别汇总告警，并发首调不同组的
    // 会话不能共用同一份 inflight 报告；codex / claude 只有一套额度口径，沿用引擎键即可。
    const inflightKey = id === 'antigravity' ? `${id}::${quotaGroupOf(state?.model)}::${version}` : `${id}::${version}`
    if (inflight.has(inflightKey)) {
      return await inflight.get(inflightKey)
    }

    const task = (async () => {
      const report = await executeChecks({
        engine: id,
        state,
      })
      if (report.blocking !== true) {
        try {
          writeRecord({ scriptVersion: version, checkedAt: now() }, filePath)
          // 写盘成功时以文件为准：之后删除状态文件即可重置，本进程不再用内存拦截。
          memoryVerifiedVersion = 0
        } catch (error) {
          memoryVerifiedVersion = version
          log?.warn?.(`写入自检状态失败（本进程已记兜底）：${sanitize(messageOf(error))}`)
        }
      }
      return report
    })()

    inflight.set(inflightKey, task)
    try {
      return await task
    } finally {
      inflight.delete(inflightKey)
    }
  }

  return { ensure }
}
