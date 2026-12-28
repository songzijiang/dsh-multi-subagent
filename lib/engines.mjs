/**
 * 外部子代理引擎元数据与 CLI 入口解析（宿主 / shim 共用）。
 * Antigravity 保留既有 provider 名 `antigravity`；Codex / Claude Code 各用独立 ACP provider。
 */

import { createRequire } from 'node:module'
import { readdirSync as defaultReaddirSync } from 'node:fs'
import { homedir } from 'node:os'

import {
  collectSearchDirs,
  isExecutableFile,
  isRegularFile,
  pathOpsFor,
  safeRealpath,
  unquotePath,
} from './platform.mjs'
import { ENGINE_EFFORT_OPTIONS, agyExecutable, envCompat, isValidEngine } from './settings.mjs'

export const ENGINES = Object.freeze([
  {
    id: 'antigravity',
    label: 'AGY',
    title: 'Antigravity',
    short: 'agy',
    description: 'Antigravity CLI（agy）',
  },
  { id: 'codex', label: 'Codex', title: 'Codex', short: 'codex', description: 'OpenAI Codex CLI' },
  {
    id: 'claude',
    label: 'Claude',
    title: 'Claude Code',
    short: 'claude',
    description: 'Claude Code CLI',
  },
])

export function engineMeta(engine) {
  const id = isValidEngine(engine) ? engine : 'antigravity'
  return ENGINES.find((item) => item.id === id) ?? ENGINES[0]
}

export function engineTitle(engine) {
  return engineMeta(engine).title
}

export function engineShort(engine) {
  return engineMeta(engine).short
}

/** DSH 子代理 provider 名：agy 沿用旧名，codex/claude 用独立 provider。 */
export function providerForEngine(engine) {
  if (engine === 'codex') return 'antigravity-codex'
  if (engine === 'claude') return 'antigravity-claude'
  return 'antigravity'
}

/** 给前端的引擎元数据（含各引擎可选的思考强度）。 */
export function engineInfo() {
  return ENGINES.map((item) => ({
    ...item,
    effortOptions: (ENGINE_EFFORT_OPTIONS[item.id] ?? ['follow']).map((value) => ({
      value,
      label:
        value === 'follow'
          ? '跟随引擎默认'
          : { minimal: '极低 (minimal)', low: '低 (low)', medium: '中 (medium)', high: '高 (high)', xhigh: '极高 (xhigh)', max: '最高 (max)' }[value] ??
            value,
    })),
  }))
}

/** 当前引擎在设置里的模型 / 强度字段。 */
export function modelFieldForEngine(engine) {
  if (engine === 'codex') return 'codexModel'
  if (engine === 'claude') return 'claudeModel'
  return 'model'
}

export function effortFieldForEngine(engine) {
  if (engine === 'codex') return 'codexEffort'
  if (engine === 'claude') return 'claudeEffort'
  return ''
}

export function engineModelOf(settings, engine) {
  const id = isValidEngine(engine) ? engine : 'antigravity'
  const field = modelFieldForEngine(id)
  const raw = settings && typeof settings[field] === 'string' ? settings[field].trim() : ''
  return raw === '' ? 'follow' : raw
}

export function engineEffortOf(settings, engine) {
  if (engine === 'codex') return settings?.codexEffort === 'follow' ? 'follow' : settings?.codexEffort || 'follow'
  if (engine === 'claude') return settings?.claudeEffort === 'follow' ? 'follow' : settings?.claudeEffort || 'follow'
  return 'follow'
}

const JS_SCRIPT_RE = /\.(?:cjs|mjs|js)$/i

function asScript(filePath, execPath = process.execPath) {
  if (JS_SCRIPT_RE.test(filePath)) return { command: execPath, args: [filePath], display: filePath }
  return { command: filePath, args: [], display: filePath }
}

/**
 * Codex 原生二进制的平台包与 target triple（与 @openai/codex/bin/codex.js 的映射一致）。
 * 平台包缺失时由 codex.js 启动器兜底（它只负责找原生二进制再 spawn）。
 */
export const CODEX_PLATFORM_TARGETS = Object.freeze({
  'win32-x64': { packageName: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc', executable: 'codex.exe' },
  'win32-arm64': { packageName: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc', executable: 'codex.exe' },
  'linux-x64': { packageName: '@openai/codex-linux-x64', triple: 'x86_64-unknown-linux-musl', executable: 'codex' },
  'linux-arm64': { packageName: '@openai/codex-linux-arm64', triple: 'aarch64-unknown-linux-musl', executable: 'codex' },
  'darwin-x64': { packageName: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin', executable: 'codex' },
  'darwin-arm64': { packageName: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin', executable: 'codex' },
})

function makeCheckers({ platform, fileExists, isExecutable }) {
  const checkFile =
    typeof fileExists === 'function' ? fileExists : (candidate) => isRegularFile(candidate)
  const checkExec =
    typeof isExecutable === 'function'
      ? isExecutable
      : typeof fileExists === 'function'
        ? fileExists
        : (candidate) => isExecutableFile(candidate, { platform })
  return { checkFile, checkExec }
}

/**
 * codex.js 用 spawn(binary, args, { stdio: 'inherit' }) 起原生 codex 且不传 windowsHide，
 * Windows 上从 GUI 宿主里执行时内层 CUI 子进程会新建控制台窗口（闪黑窗）；
 * POSIX 上直连原生二进制则可绕开 `#!/usr/bin/env node` 的 PATH 依赖并少一层嵌套。
 * 找不到原生平台包时再回退 codex.js（经 process.execPath + ELECTRON_RUN_AS_NODE 执行）。
 */
export function nativeCodexBinary(
  jsPath,
  { platform = process.platform, arch = process.arch, fileExists, isExecutable, resolvePackage } = {},
) {
  const target = CODEX_PLATFORM_TARGETS[`${platform}-${arch}`]
  if (target === undefined) return null
  const p = pathOpsFor(platform)
  const { checkExec } = makeCheckers({ platform, fileExists, isExecutable })
  const packageRoot = p.dirname(p.dirname(jsPath))
  const nodeModulesRoot = p.dirname(p.dirname(packageRoot))
  const candidates = []
  try {
    const manifest =
      typeof resolvePackage === 'function'
        ? resolvePackage(jsPath, `${target.packageName}/package.json`)
        : platform === process.platform
          ? createRequire(jsPath).resolve(`${target.packageName}/package.json`)
          : null
    if (typeof manifest === 'string' && manifest !== '') {
      const pkgDir = p.dirname(manifest)
      candidates.push(p.join(pkgDir, 'vendor', target.triple, 'bin', target.executable))
      candidates.push(p.join(pkgDir, target.executable))
    }
  } catch {
    /* 平台包可能被提升或与启动器并列，下面再找 */
  }
  candidates.push(p.join(packageRoot, 'node_modules', target.packageName, 'vendor', target.triple, 'bin', target.executable))
  candidates.push(p.join(nodeModulesRoot, target.packageName, 'vendor', target.triple, 'bin', target.executable))
  candidates.push(p.join(packageRoot, 'vendor', target.triple, 'bin', target.executable))
  for (const candidate of candidates) {
    if (checkExec(candidate)) return candidate
  }
  return null
}

function resolveCodexFromJs(jsPath, opts) {
  const native = nativeCodexBinary(jsPath, opts)
  return asScript(native !== null ? native : jsPath, opts.execPath)
}

/** 语义化版本降序比较（只用于挑选 daemon 包里的最新版本）。 */
function comparePlainVersions(a, b) {
  const left = String(a ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = String(b ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Codex 桌面/守护进程会把完整的 CLI 二进制落在 `~/.codex/packages/app-server-daemon/releases/<ver>-<triple>/bin/`。
 * npm 全局包装损坏（缺平台包）时，这份二进制仍可正常 `--version` 与 `exec`，作为最后的兜底。
 */
function codexDaemonBinaries({ home, platform, arch, fileExists, isExecutable, readdirSync }) {
  const target = CODEX_PLATFORM_TARGETS[`${platform}-${arch}`]
  if (target === undefined) return []
  const p = pathOpsFor(platform)
  const { checkExec } = makeCheckers({ platform, fileExists, isExecutable })
  const listDir = typeof readdirSync === 'function' ? readdirSync : defaultReaddirSync
  const releasesDir = p.join(home, '.codex', 'packages', 'app-server-daemon', 'releases')
  let entries = []
  try {
    entries = listDir(releasesDir, { withFileTypes: true }) ?? []
  } catch {
    return []
  }
  const candidates = []
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry?.name
    if (typeof name !== 'string' || name === '') continue
    if (typeof entry === 'object' && entry !== null && typeof entry.isDirectory === 'function' && !entry.isDirectory()) {
      continue
    }
    if (!name.includes(target.triple)) continue
    const version = name.match(/^(\d+\.\d+\.\d+)/)?.[1]
    if (version === undefined) continue
    const binary = p.join(releasesDir, name, 'bin', target.executable)
    if (checkExec(binary)) candidates.push({ version, binary })
  }
  candidates.sort((a, b) => comparePlainVersions(a.version, b.version))
  return candidates.map((item) => item.binary)
}

/**
 * 解析本机 Codex CLI 入口（支持 Windows / macOS / Linux）。
 * - Windows：避免直接 spawn codex.cmd，优先解析原生 codex.exe，其次回退 codex.js 交给当前 node 执行。
 * - macOS / Linux：优先查 PATH 与常见目录里的 `codex`（symlink 指向 codex.js 时优先找 darwin/linux 原生包，
 *   找不到原生包再以 process.execPath 跑 codex.js），并兼容 `<prefix>/lib/node_modules/@openai/codex/bin/codex.js`。
 * 可用 MULTI_SUBAGENT_CODEX 覆盖（兼容旧名 ANTIGRAVITY_CODEX）。
 */
export function resolveCodexCommand(opts = {}) {
  const {
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    home = homedir(),
    separator,
    fileExists,
    isExecutable,
    realpath,
    resolvePackage,
    execPath = process.execPath,
    readdirSync,
  } = opts
  const override = unquotePath(envCompat('MULTI_SUBAGENT_CODEX', 'ANTIGRAVITY_CODEX', env))
  if (override !== '') {
    if (JS_SCRIPT_RE.test(override)) {
      return resolveCodexFromJs(override, { platform, arch, fileExists, isExecutable, resolvePackage, execPath })
    }
    return asScript(override, execPath)
  }
  const p = pathOpsFor(platform)
  const { checkFile, checkExec } = makeCheckers({ platform, fileExists, isExecutable })
  const resolveReal = typeof realpath === 'function' ? realpath : (candidate) => safeRealpath(candidate)
  const dirs = collectSearchDirs({ env, platform, home, separator, readdirSync })
  const nativeOpts = { platform, arch, fileExists, isExecutable, resolvePackage, execPath }
  // 找不到原生平台包的 codex.js 一运行就抛 Missing optional dependency，先记下来当最后兜底，
  // 不因为这一份坏掉的 npm 全局安装挡住后面其它可用安装。
  let jsFallback = null
  const offerJs = (jsPath) => {
    const native = nativeCodexBinary(jsPath, nativeOpts)
    if (native !== null) return asScript(native, execPath)
    if (jsFallback === null) jsFallback = asScript(jsPath, execPath)
    return null
  }

  for (const dir of dirs) {
    if (platform === 'win32') {
      const js = p.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      if (checkFile(js)) {
        const resolved = offerJs(js)
        if (resolved !== null) return resolved
      }
      const exe = p.join(dir, 'codex.exe')
      if (checkExec(exe)) return asScript(exe, execPath)
      continue
    }
    const direct = p.join(dir, 'codex')
    if (checkExec(direct)) {
      const real = resolveReal(direct)
      if (JS_SCRIPT_RE.test(real)) {
        const resolved = offerJs(real)
        if (resolved !== null) return resolved
      } else {
        return asScript(direct, execPath)
      }
      continue
    }
    for (const js of [
      p.join(dir, '..', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      p.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    ]) {
      if (checkFile(js)) {
        const resolved = offerJs(js)
        if (resolved !== null) return resolved
      }
    }
  }
  for (const binary of codexDaemonBinaries({ home, platform, arch, fileExists, isExecutable, readdirSync })) {
    return asScript(binary, execPath)
  }
  if (jsFallback !== null) return jsFallback
  return null
}

/**
 * 子进程环境：只有用当前 node/electron 执行 JS 包装脚本时才设置 ELECTRON_RUN_AS_NODE；
 * 启动原生可执行文件时删除它，避免把宿主的 Electron 标志透传给 CLI 及其子进程。
 */
export function buildChildEnv(resolved, extra = {}) {
  const env = { ...process.env, ...extra }
  if (resolved !== null && resolved !== undefined && resolved.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
  else delete env.ELECTRON_RUN_AS_NODE
  return env
}

/**
 * 解析本机 Claude Code CLI 入口（支持 Windows / macOS / Linux；可用 MULTI_SUBAGENT_CLAUDE 覆盖，兼容旧名 ANTIGRAVITY_CLAUDE）。
 * - 原生二进制（claude.exe / claude）直接执行；
 * - POSIX npm 全局安装（symlink 指向 cli.js / cli-wrapper.cjs）或包内 JS 走 asScript。
 */
export function resolveClaudeCommand(opts = {}) {
  const {
    env = process.env,
    platform = process.platform,
    home = homedir(),
    separator,
    fileExists,
    isExecutable,
    realpath,
    execPath = process.execPath,
    readdirSync,
  } = opts
  const override = unquotePath(envCompat('MULTI_SUBAGENT_CLAUDE', 'ANTIGRAVITY_CLAUDE', env))
  if (override !== '') return asScript(override, execPath)

  const p = pathOpsFor(platform)
  const { checkFile, checkExec } = makeCheckers({ platform, fileExists, isExecutable })
  const resolveReal = typeof realpath === 'function' ? realpath : (candidate) => safeRealpath(candidate)
  const dirs = collectSearchDirs({ env, platform, home, separator, readdirSync })

  for (const dir of dirs) {
    if (platform === 'win32') {
      const direct = p.join(dir, 'claude.exe')
      if (checkExec(direct)) return asScript(direct, execPath)
      const exe = p.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
      if (checkExec(exe)) return asScript(exe, execPath)
      const wrapper = p.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli-wrapper.cjs')
      if (checkFile(wrapper)) return asScript(wrapper, execPath)
      continue
    }
    const direct = p.join(dir, 'claude')
    if (checkExec(direct)) {
      const real = resolveReal(direct)
      if (JS_SCRIPT_RE.test(real)) return asScript(real, execPath)
      return asScript(direct, execPath)
    }
    for (const script of [
      p.join(dir, '..', 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
      p.join(dir, '..', 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'cli-wrapper.cjs'),
      p.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
      p.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli-wrapper.cjs'),
    ]) {
      if (checkFile(script)) return asScript(script, execPath)
    }
  }
  // Claude Code 官方原生安装器在 Windows 上装到 ~/.local/bin；GUI 宿主的 PATH
  // 不会随安装脚本刷新，这里像 agy 一样补上默认安装目录。
  if (platform === 'win32') {
    for (const candidate of [
      p.join(home, '.local', 'bin', 'claude.exe'),
      p.join(home, '.claude', 'local', 'claude.exe'),
    ]) {
      if (checkExec(candidate)) return asScript(candidate, execPath)
    }
  }
  return null
}

/**
 * 把宿主经 session-override 透传的绝对路径转为可执行的 { command, args, display }。
 * 若路径不存在/不可执行则返回 null，交回 resolveEngineCommand 兜底。
 */
export function resolveCommandFromOverride(engine, overridePath, opts = {}) {
  if (engine !== 'codex' && engine !== 'claude') return null
  const {
    platform = process.platform,
    arch = process.arch,
    fileExists,
    isExecutable,
    realpath,
    resolvePackage,
    execPath = process.execPath,
  } = opts
  const cleaned = unquotePath(overridePath ?? '')
  if (cleaned === '' || cleaned.includes('\0')) return null
  const p = pathOpsFor(platform)
  if (!p.isAbsolute(cleaned)) return null
  const { checkFile, checkExec } = makeCheckers({ platform, fileExists, isExecutable })
  if (JS_SCRIPT_RE.test(cleaned)) {
    if (!checkFile(cleaned)) return null
    if (engine === 'codex') {
      return resolveCodexFromJs(cleaned, { platform, arch, fileExists, isExecutable, resolvePackage, execPath })
    }
    return asScript(cleaned, execPath)
  }
  if (!checkExec(cleaned)) return null
  if (platform !== 'win32') {
    const resolveReal = typeof realpath === 'function' ? realpath : (candidate) => safeRealpath(candidate)
    const real = resolveReal(cleaned)
    if (JS_SCRIPT_RE.test(real)) {
      if (engine === 'codex') {
        return resolveCodexFromJs(real, { platform, arch, fileExists, isExecutable, resolvePackage, execPath })
      }
      return asScript(real, execPath)
    }
  }
  return asScript(cleaned, execPath)
}

export function resolveEngineCommand(engine, opts) {
  if (engine === 'codex') return resolveCodexCommand(opts)
  if (engine === 'claude') return resolveClaudeCommand(opts)
  return null
}

/** 本机三个引擎的可用性（给面板/状态用，不启动进程）。 */
export function engineAvailability() {
  const agy = agyExecutable()
  return {
    antigravity: typeof agy === 'string' && agy !== '' && isExecutableFile(agy),
    codex: resolveCodexCommand() !== null,
    claude: resolveClaudeCommand() !== null,
  }
}
