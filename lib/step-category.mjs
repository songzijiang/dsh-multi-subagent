/**
 * DSH 聊天前端的外部子代理步骤分类补丁（检测 + 原地应用）。
 *
 * 背景：官方 dsh-client-ui-chat 的 activity() 只把 subagent / subagent_* 归到
 * subagents；外部子代理通过 ext_subagent 工具调用，于是落到 tools（已调用工具）。
 * 本模块在 asar 内 dsh-client-ui-chat/lib/client.js 上加 extSubagent 分类（再按
 * 引擎细分为 Antigravity / Codex / Claude 三种 activity）、复用子代理图标，并补
 * 中英文 running / prepare / done 文案。运行中的步骤用插件客户端发布的当前会话
 * 引擎，已结束的步骤用工具结果 meta.engine；引擎未知时退回通用 extSubagent。
 *
 * 设计：
 *   - 每次加载插件只读检测（约 0.5 MB），已是修改版直接跳过；
 *   - 锚点（RULES 的 from）必须每个恰好出现一次才会写入；任何一处对不上视为
 *     「当前 DSH 结构与补丁不匹配」，跳过并留给新版本插件处理，绝不半写；
 *   - DSH 运行时 app.asar 被锁定（rename 会 EBUSY），所以原地覆盖写入而不是替换文件；
 *   - 写之前先按版本备份，写完回读校验，失败用备份原地恢复。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

/** 官方聊天前端 bundle 在 asar 内的路径。 */
export const TARGET = 'dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js'
/** DSH CLI 包的 package.json，用来取版本号（备份名、状态展示）。 */
export const VERSION_ENTRY = 'dsh/node_modules/@deepseek-ai/dsh/package.json'
/** 通用版补丁的判定标记（新版仍保留：activity() 依旧先返回 extSubagent）。 */
export const MARKER = 'return`extSubagent`'
/** 新版（按引擎细分）补丁的判定标记（只由本补丁写入）。 */
export const ENGINE_MARKER = 'extSubagentEngineKind'
/** 旧版补丁标记，用于识别并迁移已写入的 asar。 */
export const LEGACY_MARKER = 'return`agySubagent`'
const STAGE_PREFIX = 'app.asar.step-stage-'
/** 新版原始备份后缀；读旧备份时兼容 `.bak-before-agy-`。 */
const BACKUP_MARK = '.bak-before-subagent-'
const LEGACY_BACKUP_MARK = '.bak-before-agy-'

/**
 * 每处 from 必须在当前 bundle 中恰好出现一次。to 保留 from 原文并追加新内容，
 * 所以重复执行时由 MARKER 判定为已打补丁，不会二次插入。
 */
export const LEGACY_RULES = [
  {
    name: 'activity: antigravity → agySubagent',
    from: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;',
    to: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;if(name===`antigravity`)return`agySubagent`;',
  },
  {
    name: 'icon: agySubagent 复用子代理图标',
    from: 'subagents:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),',
    to: 'subagents:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),agySubagent:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),',
  },
  {
    name: 'zh: 正在调用',
    from: '"message.stepProcess.tools":`正在调用工具`,',
    to: '"message.stepProcess.tools":`正在调用工具`,"message.stepProcess.agySubagent":`正在调用agy子代理`,',
  },
  {
    name: 'zh: 准备调用',
    from: '"message.stepProcess.prepare.tools":`准备调用工具`,',
    to: '"message.stepProcess.prepare.tools":`准备调用工具`,"message.stepProcess.prepare.agySubagent":`准备调用agy子代理`,',
  },
  {
    name: 'zh: 已调用',
    from: '"message.stepProcess.done.tools":`已调用工具`,',
    to: '"message.stepProcess.done.tools":`已调用工具`,"message.stepProcess.done.agySubagent":`已调用agy子代理`,',
  },
  {
    name: 'en: calling',
    from: '"message.stepProcess.tools":`Calling tools`,',
    to: '"message.stepProcess.tools":`Calling tools`,"message.stepProcess.agySubagent":`Calling agy subagent`,',
  },
  {
    name: 'en: preparing',
    from: '"message.stepProcess.prepare.tools":`Preparing tool calls`,',
    to: '"message.stepProcess.prepare.tools":`Preparing tool calls`,"message.stepProcess.prepare.agySubagent":`Preparing to call agy subagent`,',
  },
  {
    name: 'en: called',
    from: '"message.stepProcess.done.tools":`Called tools`,',
    to: '"message.stepProcess.done.tools":`Called tools`,"message.stepProcess.done.agySubagent":`Called agy subagent`,',
  },
]

/**
 * v0.4.2 / v0.4.3 的通用 extSubagent 补丁规则。只用于把已经打过旧补丁的
 * bundle 还原成原始文本，再一次性重打新版 RULES，避免叠加两套规则。
 */
export const V1_RULES = [
  {
    name: 'activity: ext_subagent → extSubagent',
    from: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;',
    to: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;if(name===`ext_subagent`||name===`antigravity`)return`extSubagent`;',
  },
  {
    name: 'icon: extSubagent 复用子代理图标',
    from: 'subagents:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),',
    to: 'subagents:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),extSubagent:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),',
  },
  {
    name: 'zh: 正在调用',
    from: '"message.stepProcess.tools":`正在调用工具`,',
    to: '"message.stepProcess.tools":`正在调用工具`,"message.stepProcess.extSubagent":`正在调用外部子代理`,',
  },
  {
    name: 'zh: 准备调用',
    from: '"message.stepProcess.prepare.tools":`准备调用工具`,',
    to: '"message.stepProcess.prepare.tools":`准备调用工具`,"message.stepProcess.prepare.extSubagent":`准备调用外部子代理`,',
  },
  {
    name: 'zh: 已调用',
    from: '"message.stepProcess.done.tools":`已调用工具`,',
    to: '"message.stepProcess.done.tools":`已调用工具`,"message.stepProcess.done.extSubagent":`已调用外部子代理`,',
  },
  {
    name: 'en: calling',
    from: '"message.stepProcess.tools":`Calling tools`,',
    to: '"message.stepProcess.tools":`Calling tools`,"message.stepProcess.extSubagent":`Calling external subagent`,',
  },
  {
    name: 'en: preparing',
    from: '"message.stepProcess.prepare.tools":`Preparing tool calls`,',
    to: '"message.stepProcess.prepare.tools":`Preparing tool calls`,"message.stepProcess.prepare.extSubagent":`Preparing to call external subagent`,',
  },
  {
    name: 'en: called',
    from: '"message.stepProcess.done.tools":`Called tools`,',
    to: '"message.stepProcess.done.tools":`Called tools`,"message.stepProcess.done.extSubagent":`Called external subagent`,',
  },
]

const AGENTS_ICON =
  '(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14})'
const ENGINE_KIND_HELPER =
  'function extSubagentEngineKind(kind,tool,running){if(kind!==`extSubagent`)return kind;let engine;if(running){try{engine=window.__dshMultiSubagentStepEngine}catch{}}else if(tool&&tool.meta)engine=tool.meta.engine;if(engine===`antigravity`)return`extSubagentAntigravity`;if(engine===`codex`)return`extSubagentCodex`;if(engine===`claude`)return`extSubagentClaude`;return kind}'

/**
 * 新版补丁：在通用 extSubagent 分类上按引擎细分成三个 activity kind。
 * settled 的工具结果用 meta.engine（历史准确）；运行中没有 meta，用插件客户端
 * 发布的当前会话引擎（window.__dshMultiSubagentStepEngine）。引擎未知时退回
 * 通用 extSubagent，旧记录不会被当前引擎覆盖。
 * 每处 from 必须在原始 bundle 中恰好出现一次。
 */
export const RULES = [
  {
    name: 'activity: ext_subagent → extSubagent',
    from: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;',
    to: 'if(name===`subagent`||name.startsWith(`subagent_`))return`subagents`;if(name===`ext_subagent`||name===`antigravity`)return`extSubagent`;',
  },
  {
    name: 'icon: extSubagent 及其引擎变体复用子代理图标',
    from: 'subagents:' + AGENTS_ICON + ',',
    to:
      'subagents:' + AGENTS_ICON +
      ',extSubagent:' + AGENTS_ICON +
      ',extSubagentAntigravity:' + AGENTS_ICON +
      ',extSubagentCodex:' + AGENTS_ICON +
      ',extSubagentClaude:' + AGENTS_ICON + ',',
  },
  {
    name: 'zh: 正在调用（按引擎）',
    from: '"message.stepProcess.tools":`正在调用工具`,',
    to: '"message.stepProcess.tools":`正在调用工具`,"message.stepProcess.extSubagent":`正在调用外部子代理`,"message.stepProcess.extSubagentAntigravity":`正在调用 Antigravity`,"message.stepProcess.extSubagentCodex":`正在调用 Codex`,"message.stepProcess.extSubagentClaude":`正在调用 Claude Code`,',
  },
  {
    name: 'zh: 准备调用（按引擎）',
    from: '"message.stepProcess.prepare.tools":`准备调用工具`,',
    to: '"message.stepProcess.prepare.tools":`准备调用工具`,"message.stepProcess.prepare.extSubagent":`准备调用外部子代理`,"message.stepProcess.prepare.extSubagentAntigravity":`准备调用 Antigravity`,"message.stepProcess.prepare.extSubagentCodex":`准备调用 Codex`,"message.stepProcess.prepare.extSubagentClaude":`准备调用 Claude Code`,',
  },
  {
    name: 'zh: 已调用（按引擎）',
    from: '"message.stepProcess.done.tools":`已调用工具`,',
    to: '"message.stepProcess.done.tools":`已调用工具`,"message.stepProcess.done.extSubagent":`已调用外部子代理`,"message.stepProcess.done.extSubagentAntigravity":`已调用 Antigravity`,"message.stepProcess.done.extSubagentCodex":`已调用 Codex`,"message.stepProcess.done.extSubagentClaude":`已调用 Claude Code`,',
  },
  {
    name: 'en: calling (by engine)',
    from: '"message.stepProcess.tools":`Calling tools`,',
    to: '"message.stepProcess.tools":`Calling tools`,"message.stepProcess.extSubagent":`Calling external subagent`,"message.stepProcess.extSubagentAntigravity":`Calling Antigravity`,"message.stepProcess.extSubagentCodex":`Calling Codex`,"message.stepProcess.extSubagentClaude":`Calling Claude Code`,',
  },
  {
    name: 'en: preparing (by engine)',
    from: '"message.stepProcess.prepare.tools":`Preparing tool calls`,',
    to: '"message.stepProcess.prepare.tools":`Preparing tool calls`,"message.stepProcess.prepare.extSubagent":`Preparing to call external subagent`,"message.stepProcess.prepare.extSubagentAntigravity":`Preparing to call Antigravity`,"message.stepProcess.prepare.extSubagentCodex":`Preparing to call Codex`,"message.stepProcess.prepare.extSubagentClaude":`Preparing to call Claude Code`,',
  },
  {
    name: 'en: called (by engine)',
    from: '"message.stepProcess.done.tools":`Called tools`,',
    to: '"message.stepProcess.done.tools":`Called tools`,"message.stepProcess.done.extSubagent":`Called external subagent`,"message.stepProcess.done.extSubagentAntigravity":`Called Antigravity`,"message.stepProcess.done.extSubagentCodex":`Called Codex`,"message.stepProcess.done.extSubagentClaude":`Called Claude Code`,',
  },
  {
    name: 'engine: extSubagent 按引擎细分的 helper',
    from: 'function processActivity(nodes){',
    to: ENGINE_KIND_HELPER + 'function processActivity(nodes){',
  },
  {
    name: 'engine: processActivity 计算 kind 时带上 tool 与 settled 标记',
    from: 'const kind=activity(call.name);',
    to: 'const kind=extSubagentEngineKind(activity(call.name),tool,isRunningTool(tool));',
  },
]

/**
 * 已经写入过的按引擎标签在引擎名后面还带「子代理」。这些旧文案只出现在
 * 带 ENGINE_MARKER 的 bundle 里；不能在原版锚点上重打，只能按词条逐条升级。
 * 每一项都是 [旧词条, 新词条]，旧词条必须恰好出现一次。
 */
const LEGACY_ENGINE_LABELS = [
  ['Antigravity', 'Antigravity'],
  ['Codex', 'Codex'],
  ['Claude', 'Claude Code'],
]
export const LEGACY_LABEL_FIXES = LEGACY_ENGINE_LABELS.flatMap(([kind, title]) => [
  [`"message.stepProcess.extSubagent${kind}":\`正在调用 ${title} 子代理\``, `"message.stepProcess.extSubagent${kind}":\`正在调用 ${title}\``],
  [`"message.stepProcess.extSubagent${kind}":\`Calling ${title} subagent\``, `"message.stepProcess.extSubagent${kind}":\`Calling ${title}\``],
  [`"message.stepProcess.prepare.extSubagent${kind}":\`准备调用 ${title} 子代理\``, `"message.stepProcess.prepare.extSubagent${kind}":\`准备调用 ${title}\``],
  [`"message.stepProcess.prepare.extSubagent${kind}":\`Preparing to call ${title} subagent\``, `"message.stepProcess.prepare.extSubagent${kind}":\`Preparing to call ${title}\``],
  [`"message.stepProcess.done.extSubagent${kind}":\`已调用 ${title} 子代理\``, `"message.stepProcess.done.extSubagent${kind}":\`已调用 ${title}\``],
  [`"message.stepProcess.done.extSubagent${kind}":\`Called ${title} subagent\``, `"message.stepProcess.done.extSubagent${kind}":\`Called ${title}\``],
])

/** 是否还带着旧版引擎标签（引擎名后面的「子代理」）。 */
export function hasLegacyEngineLabels(text) {
  return LEGACY_LABEL_FIXES.some(([from]) => text.includes(from))
}

/** 把旧版引擎标签逐条改成只显示引擎名；任何一条缺失或重复都拒绝半改。 */
export function upgradeEngineLabels(text) {
  let out = text
  for (const [from, to] of LEGACY_LABEL_FIXES) {
    if (out.split(from).length - 1 !== 1) throw new Error('旧版引擎标签结构与预期不一致：' + from)
    out = out.replace(from, to)
  }
  return out
}

/**
 * 临时关掉 Electron 的 asar 虚拟文件系统拦截，直接按真实文件读/写 app.asar 本体。
 * Electron 的 Node 模式会把 app.asar 当目录：fs.openSync(asarPath) 报 ENOENT，
 * fs.statSync(asarPath).isFile() 也是 false。本模块的调用都是同步的，退出时立即
 * 恢复 process.noAsar，不会把拦截关到别处去。
 */
function withRawFs(fn) {
  const previous = process.noAsar
  process.noAsar = true
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.noAsar
    else process.noAsar = previous
  }
}

/** 读取 asar 头与数据区位置；调用方负责 closeArchive。 */
function openArchive(asarPath) {
  return withRawFs(() => {
    const fd = fs.openSync(asarPath, 'r')
    try {
      const fileSize = fs.fstatSync(fd).size
      const prefix = Buffer.alloc(8)
      fs.readSync(fd, prefix, 0, 8, 0)
      const magic = prefix.readUInt32LE(0)
      if (magic !== 4) throw new Error('unexpected asar header magic: ' + magic)
      const headerSize = prefix.readUInt32LE(4)
      if (headerSize < 8 || 8 + headerSize > fileSize) {
        throw new Error('invalid asar header size: ' + headerSize)
      }
      const headerBuf = Buffer.alloc(headerSize)
      fs.readSync(fd, headerBuf, 0, headerSize, 8)
      const strLen = headerBuf.readUInt32LE(4)
      if (strLen > headerSize - 8) throw new Error('invalid asar header string length: ' + strLen)
      const header = JSON.parse(headerBuf.toString('utf8', 8, 8 + strLen))
      const dataStart = 8 + headerSize
      return { fd, fileSize, header, dataStart, dataLen: fileSize - dataStart }
    } catch (error) {
      fs.closeSync(fd)
      throw error
    }
  })
}

function closeArchive(archive) {
  try { fs.closeSync(archive.fd) } catch { /* ignore */ }
}

function entryOf(header, target) {
  let node = header
  for (const part of target.split('/')) {
    node = node?.files?.[part]
    if (!node) return undefined
  }
  return node
}

function readEntryBuffer(archive, target) {
  const entry = entryOf(archive.header, target)
  if (!entry) throw new Error('asar 内找不到条目: ' + target)
  if (entry.unpacked) throw new Error('条目是 unpacked，不在 asar 内: ' + target)
  const buf = Buffer.alloc(Number(entry.size))
  fs.readSync(archive.fd, buf, 0, buf.length, archive.dataStart + Number(entry.offset))
  return buf
}

function versionOf(archive) {
  try {
    return JSON.parse(readEntryBuffer(archive, VERSION_ENTRY).toString('utf8')).version
  } catch {
    return undefined
  }
}

/** 未打补丁的 bundle 上，每条锚点必须恰好命中一次；返回不满足的规则名。 */
function mismatchedRules(text) {
  return RULES.filter(rule => text.split(rule.from).length - 1 !== 1).map(rule => rule.name)
}

/**
 * 把旧版补丁的每一段追加内容换回原始片段，得到可重新打新补丁的 bundle。
 * 任何一条旧规则的新文本不唯一或还原后仍有旧标记时都抛错，不写半成品。
 */
export function restoreLegacyText(text) {
  let out = text
  for (const rule of LEGACY_RULES) {
    if (out.split(rule.to).length - 1 !== 1) {
      throw new Error('旧版补丁结构与预期不一致：' + rule.name)
    }
    out = out.replace(rule.to, rule.from)
  }
  if (out.includes(LEGACY_MARKER)) throw new Error('旧版补丁还原不完整')
  if (out.includes(MARKER)) throw new Error('还原后的文本仍含新版补丁标记')
  return out
}

/**
 * 把 v0.4.2 / v0.4.3 的通用 extSubagent 补丁还原成原始 bundle 文本。
 * 新版按引擎细分时会先还原再一次性重打 RULES，不叠加两套补丁。
 */
export function restoreGenericText(text) {
  let out = text
  for (const rule of V1_RULES) {
    if (out.split(rule.to).length - 1 !== 1) {
      throw new Error('旧版 extSubagent 补丁结构与预期不一致：' + rule.name)
    }
    out = out.replace(rule.to, rule.from)
  }
  if (out.includes(MARKER)) throw new Error('旧版 extSubagent 补丁还原不完整')
  return out
}

/**
 * 对未打补丁的 bundle 文本执行全部替换；锚点异常时抛错，不留半成品。
 * 旧版已打补丁的文本会先还原成原始文本再重打新版；已经是新版则拒绝重复打。
 */
export function patchedText(original) {
  let text = original
  if (text.includes(ENGINE_MARKER)) {
    if (!hasLegacyEngineLabels(text)) throw new Error('这份 bundle 已经是按引擎细分的新版补丁')
    return upgradeEngineLabels(text)
  }
  if (text.includes(MARKER)) text = restoreGenericText(text)
  if (text.includes(LEGACY_MARKER)) text = restoreLegacyText(text)
  const bad = mismatchedRules(text)
  if (bad.length > 0) {
    throw new Error('当前 DSH 聊天前端与补丁锚点不匹配（可能已升级）：' + bad.join('；'))
  }
  for (const rule of RULES) text = text.replace(rule.from, rule.to)
  return text
}

/**
 * 只读检测 app.asar 的状态。
 * outdated = 已打旧补丁（通用 extSubagent，或按引擎但标签仍带「子代理」），可升级到当前版本。
 * @returns {{state:'patched'|'outdated'|'legacy'|'compatible'|'incompatible', version?:string, size?:number, reason?:string}}
 */
export function inspectStepCategory(asarPath) {
  const archive = openArchive(asarPath)
  try {
    const version = versionOf(archive)
    const entry = entryOf(archive.header, TARGET)
    if (!entry) {
      return { state: 'incompatible', ...(version ? { version } : {}), reason: '找不到 ' + TARGET }
    }
    const text = readEntryBuffer(archive, TARGET).toString('utf8')
    const size = Number(entry.size)
    if (text.includes(ENGINE_MARKER)) {
      if (hasLegacyEngineLabels(text)) {
        try {
          upgradeEngineLabels(text)
          return { state: 'outdated', ...(version ? { version } : {}), size }
        } catch (error) {
          return { state: 'incompatible', ...(version ? { version } : {}), size, reason: error?.message ?? String(error) }
        }
      }
      const missing = RULES.filter((rule) => !text.includes(rule.to)).map((rule) => rule.name)
      if (missing.length > 0) {
        return { state: 'incompatible', ...(version ? { version } : {}), size, reason: '补丁内容不完整：' + missing.join('；') }
      }
      return { state: 'patched', ...(version ? { version } : {}), size }
    }
    if (text.includes(MARKER)) {
      return { state: 'outdated', ...(version ? { version } : {}), size }
    }
    if (text.includes(LEGACY_MARKER)) {
      return { state: 'legacy', ...(version ? { version } : {}), size }
    }
    const bad = mismatchedRules(text)
    if (bad.length > 0) {
      return {
        state: 'incompatible',
        ...(version ? { version } : {}),
        size,
        reason: '锚点不匹配：' + bad.join('；'),
      }
    }
    return { state: 'compatible', ...(version ? { version } : {}), size }
  } finally {
    closeArchive(archive)
  }
}

/**
 * 基于原始 asar 生成一份打好补丁的新 asar（用于构建 / 校验 / 暂存），不改原文件。
 */
export function buildPatchedAsar(asarPath, outPath) {
  const archive = openArchive(asarPath)
  try {
    const oldBuf = readEntryBuffer(archive, TARGET)
    let oldText = oldBuf.toString('utf8')
    if (oldText.includes(ENGINE_MARKER) && !hasLegacyEngineLabels(oldText)) {
      throw new Error('这份 app.asar 已经打过按引擎细分的分类补丁: ' + asarPath)
    }
    if (!oldText.includes(ENGINE_MARKER)) {
      if (oldText.includes(MARKER)) oldText = restoreGenericText(oldText)
      if (oldText.includes(LEGACY_MARKER)) oldText = restoreLegacyText(oldText)
    }
    const newBuf = Buffer.from(patchedText(oldText), 'utf8')
    const entry = entryOf(archive.header, TARGET)
    const hash = crypto.createHash('sha256').update(newBuf).digest('hex')

    entry.size = newBuf.length
    entry.offset = String(archive.dataLen)
    const blockSize = entry.integrity?.blockSize ?? 4194304
    const blocks = []
    for (let offset = 0; offset < newBuf.length; offset += blockSize) {
      blocks.push(crypto.createHash('sha256').update(newBuf.subarray(offset, Math.min(offset + blockSize, newBuf.length))).digest('hex'))
    }
    entry.integrity = {
      algorithm: 'SHA256',
      hash,
      blockSize,
      blocks: blocks.length > 0 ? blocks : [hash],
    }

    const jsonBuf = Buffer.from(JSON.stringify(archive.header), 'utf8')
    const padLen = (4 - (jsonBuf.length % 4)) % 4
    const newPayloadSize = 4 + jsonBuf.length + padLen
    const newHeaderLen = 4 + newPayloadSize
    const newHeader = Buffer.alloc(newHeaderLen)
    newHeader.writeUInt32LE(newPayloadSize, 0)
    newHeader.writeUInt32LE(jsonBuf.length, 4)
    jsonBuf.copy(newHeader, 8)
    const newPrefix = Buffer.alloc(8)
    newPrefix.writeUInt32LE(4, 0)
    newPrefix.writeUInt32LE(newHeaderLen, 4)

    const outFd = fs.openSync(outPath, 'w')
    try {
      fs.writeSync(outFd, newPrefix, 0, 8, 0)
      fs.writeSync(outFd, newHeader, 0, newHeader.length, 8)
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let copied = 0
      while (copied < archive.dataLen) {
        const n = fs.readSync(archive.fd, chunk, 0, Math.min(chunk.length, archive.dataLen - copied), archive.dataStart + copied)
        if (n <= 0) throw new Error('short read at ' + copied)
        fs.writeSync(outFd, chunk, 0, n, 8 + newHeaderLen + copied)
        copied += n
      }
      fs.writeSync(outFd, newBuf, 0, newBuf.length, 8 + newHeaderLen + archive.dataLen)
    } finally {
      fs.closeSync(outFd)
    }
    return { target: TARGET, oldSize: oldBuf.length, newSize: newBuf.length, hash, outSize: 8 + newHeaderLen + archive.dataLen + newBuf.length }
  } finally {
    closeArchive(archive)
  }
}

/** 校验一份 asar 是打完新版补丁的：有 ENGINE_MARKER，且目标条目的 integrity 与内容一致。 */
export function verifyPatchedAsar(asarPath) {
  const archive = openArchive(asarPath)
  try {
    const text = readEntryBuffer(archive, TARGET).toString('utf8')
    if (!text.includes(ENGINE_MARKER)) throw new Error('校验失败：asar 内没有新版补丁标记')
    for (const rule of RULES) {
      // 补丁后每条规则的新文本必须存在（锚点原文仍包含在 to 里，单靠原文判断不够）
      if (!text.includes(rule.to)) throw new Error('校验失败：缺少规则 ' + rule.name)
    }
    const entry = entryOf(archive.header, TARGET)
    const hash = crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
    if (hash !== entry.integrity?.hash) throw new Error('校验失败：integrity 不匹配')
    const blockSize = entry.integrity?.blockSize
    const expectedBlocks = entry.integrity?.blocks
    if (Number.isInteger(blockSize) && blockSize > 0 && Array.isArray(expectedBlocks) && expectedBlocks.length > 0) {
      const buffer = Buffer.from(text, 'utf8')
      const actualBlocks = []
      for (let offset = 0; offset < buffer.length; offset += blockSize) {
        actualBlocks.push(crypto.createHash('sha256').update(buffer.subarray(offset, Math.min(offset + blockSize, buffer.length))).digest('hex'))
      }
      if (actualBlocks.length !== expectedBlocks.length || actualBlocks.some((block, index) => block !== expectedBlocks[index])) {
        throw new Error('校验失败：integrity blocks 不匹配')
      }
    }
    return { size: Number(entry.size), hash }
  } finally {
    closeArchive(archive)
  }
}

/** 用 sourcePath 的内容原地覆盖 asarPath（不 rename，运行中的 DSH 也能写）。 */
function rewriteFileInPlace(asarPath, sourcePath) {
  return withRawFs(() => {
    const srcFd = fs.openSync(sourcePath, 'r')
    const dstFd = fs.openSync(asarPath, 'r+')
    try {
      const size = fs.fstatSync(srcFd).size
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let at = 0
      while (at < size) {
        const n = fs.readSync(srcFd, chunk, 0, Math.min(chunk.length, size - at), at)
        if (n <= 0) throw new Error('暂存 asar 意外截断 at ' + at)
        let written = 0
        while (written < n) {
          written += fs.writeSync(dstFd, chunk, written, n - written, at + written)
        }
        at += n
      }
      fs.ftruncateSync(dstFd, size)
      fs.fsyncSync(dstFd)
    } finally {
      try { fs.closeSync(dstFd) } catch { /* ignore */ }
      fs.closeSync(srcFd)
    }
  })
}

/** 是否已经存在某个 DSH 版本的原始备份。 */
export function backupPathOf(asarPath, version) {
  return `${asarPath}${BACKUP_MARK}${version}`
}

function legacyBackupPathOf(asarPath, version) {
  return `${asarPath}${LEGACY_BACKUP_MARK}${version}`
}

/** 找当前版本可用的原始备份：新命名优先，旧命名作为兼容回退。 */
export function findBackupPathOf(asarPath, version) {
  const current = backupPathOf(asarPath, version)
  if (withRawFs(() => fs.existsSync(current))) return current
  const legacy = legacyBackupPathOf(asarPath, version)
  if (withRawFs(() => fs.existsSync(legacy))) return legacy
  return ''
}

/** 暂存目录：默认放 DSH_HOME 下（桌面版 $DSH_HOME 一定可写），否则系统临时目录。 */
export function defaultStageDir() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return path.join(home.trim(), 'multi-subagent-runtime')
  return path.join(os.tmpdir(), 'dsh-step-category')
}

/** 同一 app.asar 的独占写锁：防止两个 DSH 进程/脚本同时原地改写。 */
function acquireAsarLock(asarPath) {
  const lockPath = `${asarPath}.step-category.lock`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = withRawFs(() => fs.openSync(lockPath, 'wx'))
      try {
        withRawFs(() => fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8'))
      } finally {
        withRawFs(() => fs.closeSync(fd))
      }
      return lockPath
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new Error(`无法锁住 app.asar：${error?.message ?? error}`)
      // 持有者崩溃会留下锁文件；只清理明显陈旧的锁，刚写入的锁绝不抢。
      try {
        const age = Date.now() - withRawFs(() => fs.statSync(lockPath).mtimeMs)
        if (attempt === 0 && age > 10 * 60 * 1000) {
          withRawFs(() => fs.rmSync(lockPath, { force: true }))
          continue
        }
      } catch {
        /* stat 失败时按仍被占用处理 */
      }
      throw new Error(`另一个进程正在修改 app.asar，本次不写入（锁：${lockPath}）`)
    }
  }
  throw new Error('无法获取 app.asar 写锁')
}

/**
 * 原地把补丁应用到 app.asar（DSH 运行中也可用）。
 *
 * 行为：已打 → already-patched；锚点不匹配 → incompatible（不写）；可打 → applied。
 * 写入前按版本备份，写入后校验；任何一步失败都会尝试用备份原地恢复并抛出错误。
 */
export function applyStepCategoryInPlace(asarPath, { stageDir = defaultStageDir() } = {}) {
  const lockPath = acquireAsarLock(asarPath)
  try {
    const before = inspectStepCategory(asarPath)
    if (before.state === 'patched') return { status: 'already-patched', version: before.version }
    if (before.state === 'incompatible') return { status: 'incompatible', version: before.version, reason: before.reason }
    if (typeof before.version !== 'string' || before.version === '') {
      throw new Error('无法读取 DSH 版本，没有可回滚的版本化备份，拒绝原地修改 app.asar')
    }
    fs.mkdirSync(stageDir, { recursive: true })
    const staged = path.join(stageDir, `${STAGE_PREFIX}${process.pid}-${Date.now()}.tmp`)
    const existingBackup = findBackupPathOf(asarPath, before.version)
    // 原本就是旧补丁且没有原始备份时，不能把已打补丁的 asar 冒充成原始备份持久化；
    // 只在本次写入期间保留一份临时回滚副本，失败时用它恢复，成功即删除。
    let rollbackSource = existingBackup
    let temporaryRollback = ''
    let wrote = false
    try {
      buildPatchedAsar(asarPath, staged)
      verifyPatchedAsar(staged)
      if (existingBackup !== '') {
        const backupState = inspectStepCategory(existingBackup).state
        if (backupState !== 'compatible') {
          throw new Error('已有备份不是未打补丁的原始文件（state=' + backupState + '），拒绝修改 app.asar: ' + existingBackup)
        }
      } else if (before.state === 'compatible') {
        // 先写临时备份再原子改名，避免拷贝中途崩溃留下半截文件被下次误当成可靠备份。
        const backup = backupPathOf(asarPath, before.version)
        const backupTemp = `${backup}.${process.pid}.${Date.now()}.tmp`
        try {
          withRawFs(() => fs.copyFileSync(asarPath, backupTemp))
          const [backupSize, sourceSize] = withRawFs(() => [fs.statSync(backupTemp).size, fs.statSync(asarPath).size])
          if (backupSize !== sourceSize) throw new Error('备份文件大小不一致: ' + backup)
          withRawFs(() => fs.renameSync(backupTemp, backup))
        } finally {
          try { withRawFs(() => fs.rmSync(backupTemp, { force: true })) } catch { /* ignore */ }
        }
        rollbackSource = backup
      } else {
        temporaryRollback = path.join(stageDir, `${STAGE_PREFIX}rollback-${process.pid}-${Date.now()}.tmp`)
        withRawFs(() => fs.copyFileSync(asarPath, temporaryRollback))
        rollbackSource = temporaryRollback
      }
      wrote = true
      rewriteFileInPlace(asarPath, staged)
      const verify = verifyPatchedAsar(asarPath)
      return {
        status: 'applied',
        version: before.version,
        ...(rollbackSource !== '' && temporaryRollback === '' ? { backup: rollbackSource } : {}),
        size: verify.size,
        ...(before.state === 'legacy' ? { migrated: true } : {}),
        ...(before.state === 'outdated' ? { upgraded: true } : {}),
      }
    } catch (error) {
      if (wrote) {
        try {
          rewriteFileInPlace(asarPath, rollbackSource)
        } catch (restoreError) {
          throw new Error(`写回失败且恢复备份也失败：${error?.message ?? error}；恢复失败：${restoreError?.message ?? restoreError}；备份：${rollbackSource}`)
        }
      }
      throw error
    } finally {
      try { fs.rmSync(staged, { force: true }) } catch { /* 临时文件清不掉不影响结果 */ }
      if (temporaryRollback !== '') {
        try { withRawFs(() => fs.rmSync(temporaryRollback, { force: true })) } catch { /* ignore */ }
      }
    }
  } finally {
    try { withRawFs(() => fs.rmSync(lockPath, { force: true })) } catch { /* ignore */ }
  }
}

/** 用版本化备份原地恢复（DSH 运行中也可用）；没有对应备份时抛错。 */
export function revertStepCategoryInPlace(asarPath, { stageDir = defaultStageDir() } = {}) {
  const lockPath = acquireAsarLock(asarPath)
  try {
    const current = inspectStepCategory(asarPath)
    if (current.state !== 'patched' && current.state !== 'legacy' && current.state !== 'outdated') {
      return { status: 'not-patched' }
    }
    if (!current.version) throw new Error('无法读取 DSH 版本，找不到备份')
    const backup = findBackupPathOf(asarPath, current.version)
    if (backup === '') throw new Error('找不到此版本的原始备份（无法还原；可用 DSH 安装包重新安装）')
    const backupState = inspectStepCategory(backup).state
    if (backupState !== 'compatible') {
      throw new Error('备份不可用于恢复（state=' + backupState + '）: ' + backup)
    }
    // 先复制到临时文件再覆盖，避免把备份自己写没。
    fs.mkdirSync(stageDir, { recursive: true })
    const staged = path.join(stageDir, `${STAGE_PREFIX}revert-${process.pid}-${Date.now()}.tmp`)
    try {
      withRawFs(() => fs.copyFileSync(backup, staged))
      rewriteFileInPlace(asarPath, staged)
      const after = inspectStepCategory(asarPath)
      if (after.state === 'patched' || after.state === 'legacy' || after.state === 'outdated') {
        throw new Error('恢复后仍检测到补丁标记')
      }
      return { status: 'reverted', version: current.version }
    } finally {
      try { fs.rmSync(staged, { force: true }) } catch { /* ignore */ }
    }
  } finally {
    try { withRawFs(() => fs.rmSync(lockPath, { force: true })) } catch { /* ignore */ }
  }
}

/**
 * 判断候选路径是否是某个 asar 包。
 * 注意：Electron 的 Node 模式会把 app.asar 当虚拟目录，stat.isFile() 为 false、
 * isDirectory() 为 true；普通 Node 里则是文件。两种都算命中，否则宿主里永远找不到。
 */
function looksLikeAsarPackage(candidate) {
  try {
    const stat = withRawFs(() => fs.statSync(candidate))
    return stat.isFile() || stat.isDirectory()
  } catch {
    return false
  }
}

/**
 * 定位当前 DSH 安装的 app.asar；非 Desktop asar 安装（开发源码等）返回 undefined。
 * 候选按优先级：显式路径 > DSH_INSTALL_DIR 向上 4 层 > host 进程 argv 里的 runtimeDir
 * > 可执行文件同级 resources / macOS Resources > 祖先目录查找 > 平台默认安装位置。
 */
export function resolveDshAsar(
  explicit,
  {
    platform = process.platform,
    env = process.env,
    home = os.homedir(),
    execPath = process.execPath,
    argv = process.argv,
    exists = looksLikeAsarPackage,
  } = {},
) {
  const candidates = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') candidates.push(path.resolve(value.trim()))
  }
  push(explicit)
  const install = env?.DSH_INSTALL_DIR
  if (install) push(path.resolve(install, '..', '..', '..', '..'))
  // host 进程由 Electron 以 spawn(execPath, [...entry, runtimeDir, projectDir]) 启动，argv[2] 是
  // <...>/app.asar/dsh；从其中截出 app.asar（Electron 下不能依赖 isFile 判断）。
  const runtimeDir = Array.isArray(argv) ? argv[2] : undefined
  if (typeof runtimeDir === 'string') {
    const at = runtimeDir.toLowerCase().indexOf('.asar')
    if (at !== -1) push(runtimeDir.slice(0, at + 5))
  }
  const exe = execPath
  if (typeof exe === 'string' && exe !== '') {
    const exeDir = path.dirname(exe)
    push(path.join(exeDir, 'resources', 'app.asar'))
    push(path.resolve(exeDir, '..', 'Resources', 'app.asar'))
    let dir = exeDir
    for (let i = 0; i < 8; i++) {
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
      push(path.join(dir, 'app.asar'))
      push(path.join(dir, 'resources', 'app.asar'))
      push(path.join(dir, 'Resources', 'app.asar'))
    }
  }
  if (platform === 'win32' && env?.LOCALAPPDATA) {
    push(path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'))
  }
  if (platform === 'darwin') {
    push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
    if (typeof home === 'string' && home.trim() !== '') {
      push(path.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'app.asar'))
    }
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return undefined
}

/**
 * 插件加载时的入口：检查 → 未改且结构匹配则原地补上 → 已改跳过 → 不匹配跳过。
 * macOS / Linux 默认跳过（避免破坏 .app 代码签名、Electron ASAR integrity 或 AppImage 只读封装）。
 * 任何异常都收敛为状态对象，不向插件加载流程抛错。
 */
export function ensureStepCategory({
  asarPath,
  log,
  dryRun = false,
  stageDir,
  platform = process.platform,
  allowNonWindows = false,
} = {}) {
  const info = (message) => log?.info?.(message)
  const warn = (message) => log?.warn?.(message)
  if (platform !== 'win32' && allowNonWindows !== true) {
    info(`子代理步骤分类补丁：当前平台（${platform}）默认跳过自动改写 app.asar，步骤头保持通用工具文案`)
    return { status: 'skipped-platform', platform }
  }
  let target
  try {
    target = resolveDshAsar(asarPath, { platform })
    if (!target) {
      info(`子代理步骤分类补丁：未找到当前 Desktop 安装的 app.asar（execPath=${process.execPath}），跳过`)
      return { status: 'not-desktop' }
    }
    const state = inspectStepCategory(target)
    if (state.state === 'patched') {
      info(`子代理步骤分类补丁：已是修改版（DSH ${state.version ?? 'unknown'}），跳过`)
      return { status: 'already-patched', version: state.version }
    }
    if (state.state === 'incompatible') {
      warn(`子代理步骤分类补丁：当前 DSH 前端结构不匹配（${state.reason}），跳过，等待插件新版本适配`)
      return { status: 'incompatible', version: state.version, reason: state.reason }
    }
    const legacy = state.state === 'legacy'
    const outdated = state.state === 'outdated'
    if (dryRun) {
      return { status: legacy ? 'would-migrate' : outdated ? 'would-upgrade' : 'would-apply', version: state.version }
    }
    const result = applyStepCategoryInPlace(target, { stageDir })
    if (result.status === 'applied') {
      info(
        legacy
          ? `子代理步骤分类补丁：已把旧版文案迁移为按引擎区分的版本（DSH ${result.version ?? 'unknown'}，备份：${result.backup ?? '无'}）；需要完全重启 DSH 才生效`
          : outdated
            ? `子代理步骤分类补丁：已把旧版步骤分类补丁升级为按引擎区分的新版（DSH ${result.version ?? 'unknown'}，备份：${result.backup ?? '无'}）；需要完全重启 DSH 才生效`
            : `子代理步骤分类补丁：已自动应用到 DSH ${result.version ?? 'unknown'}（备份：${result.backup ?? '无'}）；需要完全重启 DSH 才生效`,
      )
    }
    return { ...result, asar: target, ...(legacy ? { migrated: true } : {}) }
  } catch (error) {
    warn(`子代理步骤分类补丁自动检查失败（已跳过）：${error?.message ?? String(error)}`)
    return { status: 'error', error: error?.message ?? String(error) }
  }
}
