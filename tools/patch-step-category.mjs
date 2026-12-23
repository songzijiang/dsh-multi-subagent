#!/usr/bin/env node
/**
 * 外部子代理步骤分类补丁的命令行入口。核心逻辑在 ../lib/step-category.mjs，
 * 插件加载时也会调用同一份核心逻辑自动检测/应用。
 *
 * 用法（Node 20+）：
 *   node patch-step-category.mjs --status [app.asar]
 *   node patch-step-category.mjs --build  [app.asar] [out.asar]
 *   node patch-step-category.mjs --apply  [app.asar]
 *   node patch-step-category.mjs --revert [app.asar]
 *
 * app.asar 省略时自动定位当前 DSH 安装（DSH_INSTALL_DIR / 可执行文件旁的 resources）。
 * --apply 现在是原地写入，DSH 运行中也能用；写入前按版本备份，失败自动回滚。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  buildPatchedAsar,
  inspectStepCategory,
  applyStepCategoryInPlace,
  resolveDshAsar,
  revertStepCategoryInPlace,
  verifyPatchedAsar,
} from '../lib/step-category.mjs'

function fail(message) {
  console.error('patch-step-category: ' + message)
  process.exit(1)
}

const args = process.argv.slice(2)
const flags = new Set(args.filter(a => a.startsWith('--')))
const positional = args.filter(a => !a.startsWith('--'))
const mode = ['--status', '--build', '--apply', '--revert'].find(f => flags.has(f))

if (!mode) fail('用法: --status | --build | --apply | --revert [app.asar] [out.asar]')

const asarPath = positional[0] ? path.resolve(positional[0]) : resolveDshAsar()
if (!asarPath) fail('找不到 app.asar（可用显式路径参数指定）')
if (!fs.existsSync(asarPath)) fail('找不到 app.asar: ' + asarPath)

try {
  if (mode === '--status') {
    const state = inspectStepCategory(asarPath)
    console.log(JSON.stringify({
      asar: asarPath,
      dshVersion: state.version ?? 'unknown',
      patched: state.state === 'patched',
      state: state.state,
      targetSize: state.size,
      ...(state.reason ? { reason: state.reason } : {}),
    }, null, 2))
  } else if (mode === '--build') {
    const current = inspectStepCategory(asarPath)
    if (current.state === 'patched') fail('这份 app.asar 已经打过补丁: ' + asarPath)
    if (current.state === 'incompatible') fail('当前 DSH 聊天前端与补丁锚点不匹配: ' + current.reason)
    const outPath = positional[1] ? path.resolve(positional[1]) : asarPath + '.step-patch.new'
    const info = buildPatchedAsar(asarPath, outPath)
    verifyPatchedAsar(outPath)
    console.log(JSON.stringify({ built: outPath, ...info }, null, 2))
  } else if (mode === '--apply') {
    const result = applyStepCategoryInPlace(asarPath)
    console.log(JSON.stringify({ asar: asarPath, ...result }, null, 2))
    if (result.status === 'incompatible') {
      console.error('当前 DSH 聊天前端与补丁锚点不匹配，已跳过；等待插件新版本适配。')
      process.exitCode = 2
    }
  } else if (mode === '--revert') {
    const result = revertStepCategoryInPlace(asarPath)
    console.log(JSON.stringify({ asar: asarPath, ...result }, null, 2))
  }
} catch (error) {
  fail(error?.message ?? String(error))
}
