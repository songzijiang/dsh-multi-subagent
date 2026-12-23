/**
 * step-category 自测。
 *   node tools/step-category-selftest.mjs            纯文本逻辑 + 合成 asar 回滚（不需要 DSH 安装包）
 *   node tools/step-category-selftest.mjs <app.asar> 额外在临时副本上测真实 asar 的检测/应用/幂等/回退
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  RULES, V1_RULES, LEGACY_RULES, MARKER, ENGINE_MARKER, LEGACY_MARKER, patchedText, restoreLegacyText,
  restoreGenericText, inspectStepCategory, applyStepCategoryInPlace, revertStepCategoryInPlace, ensureStepCategory,
  resolveDshAsar, LEGACY_LABEL_FIXES, hasLegacyEngineLabels, upgradeEngineLabels, backupPathOf,
} from '../lib/step-category.mjs'

// Electron-as-Node 会把 .asar 路径当虚拟目录；测试自己复制/清理副本时直接按真实文件走。
if (typeof process.noAsar !== 'undefined') process.noAsar = true

// 1) 未打补丁的合成 bundle：所有锚点都在 → 可以打补丁，且每条规则的新文本出现
const unpatched = RULES.map(r => `x${r.from}y`).join('\n')
const patched = patchedText(unpatched)
assert.ok(patched.includes(MARKER))
assert.ok(!patched.includes(LEGACY_MARKER))
for (const rule of RULES) assert.ok(patched.includes(rule.to), 'missing ' + rule.name)
assert.ok(!patched.includes('agy子代理'), '旧文案不应出现在新补丁中')
assert.ok(!patched.includes('agySubagent'), '旧分类键不应出现在新补丁中')
assert.ok(patched.includes(ENGINE_MARKER), '新补丁应带按引擎细分的标记')
assert.ok(patched.includes('extSubagentEngineKind(activity(call.name),tool,isRunningTool(tool));'))
assert.ok(patched.includes('window.__dshMultiSubagentStepEngine'))
for (const title of ['Antigravity', 'Codex', 'Claude Code']) {
  for (const needle of [
    `正在调用 ${title}`, `准备调用 ${title}`, `已调用 ${title}`,
    `Calling ${title}`, `Preparing to call ${title}`, `Called ${title}`,
  ]) assert.ok(patched.includes(needle), '缺少引擎专属文案: ' + needle)
  for (const needle of [
    `正在调用 ${title} 子代理`, `准备调用 ${title} 子代理`, `已调用 ${title} 子代理`,
    `Calling ${title} subagent`, `Preparing to call ${title} subagent`, `Called ${title} subagent`,
  ]) assert.ok(!patched.includes(needle), '引擎专属文案不应再带子代理后缀: ' + needle)
}
for (const kind of ['extSubagentAntigravity', 'extSubagentCodex', 'extSubagentClaude']) {
  assert.ok(patched.includes(`${kind}:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,{size:14}),`), '缺少图标别名 ' + kind)
}

// 1a) 旧版通用 extSubagent 补丁 → 还原原始文本 → 一次性重打成新版（不叠规则）
const genericPatched = V1_RULES.reduce((text, rule) => text.replace(rule.from, rule.to), unpatched)
assert.ok(genericPatched.includes(MARKER) && !genericPatched.includes(ENGINE_MARKER))
assert.equal(restoreGenericText(genericPatched), unpatched)
assert.equal(patchedText(genericPatched), patched)
assert.throws(() => patchedText(patched), /已经是按引擎细分/)

// 1b) 旧版补丁 → 还原原始 bundle → 重新打新补丁
const legacyPatched = LEGACY_RULES.reduce((text, rule) => text.replace(rule.from, rule.to), unpatched)
assert.ok(legacyPatched.includes(LEGACY_MARKER))
const restored = restoreLegacyText(legacyPatched)
assert.equal(restored, unpatched)
const migrated = patchedText(restored)
assert.ok(migrated.includes(MARKER) && !migrated.includes(LEGACY_MARKER))
assert.ok(migrated.includes('正在调用外部子代理') && migrated.includes('ext_subagent'))
assert.ok(migrated.includes(ENGINE_MARKER) && migrated.includes('正在调用 Codex'))

// 1c) 已是按引擎细分的旧标签（引擎名后仍带「子代理」）→ 逐条升级为只显示引擎名
const oldLabelPatched = LEGACY_LABEL_FIXES.reduce((text, [from, to]) => text.replace(to, from), patched)
assert.ok(hasLegacyEngineLabels(oldLabelPatched))
assert.ok(!hasLegacyEngineLabels(patched))
assert.ok(oldLabelPatched.includes('正在调用 Antigravity 子代理'))
assert.equal(patchedText(oldLabelPatched), patched)
assert.ok(!upgradeEngineLabels(oldLabelPatched).includes('正在调用 Antigravity 子代理'))
assert.throws(() => patchedText(oldLabelPatched.replace(LEGACY_LABEL_FIXES[0][0], '')), /旧版引擎标签结构与预期不一致/)

// 2) 缺一条锚点 → 抛错（不匹配的旧 DSH 不会被半写）
const broken = RULES.slice(0, -1).map(r => r.from).join('\n')
assert.throws(() => patchedText(broken), /锚点不匹配/)
// 一条锚点出现两次 → 同样拒绝
const duplicate = unpatched + '\n' + RULES[0].from
assert.throws(() => patchedText(duplicate), /锚点不匹配/)

// 2b) macOS / Linux 默认跳过自动改写 app.asar，绝不触碰目标文件
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step-category-platform-'))
  try {
    const fakeAsar = path.join(tmpDir, 'app.asar')
    fs.writeFileSync(fakeAsar, 'original-unmodified-bytes', 'utf8')
    for (const plat of ['darwin', 'linux']) {
      const logs = []
      const res = ensureStepCategory({
        asarPath: fakeAsar,
        platform: plat,
        log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      })
      assert.equal(res.status, 'skipped-platform')
      assert.equal(res.platform, plat)
      assert.ok(logs.some((m) => m.includes(plat)))
      assert.equal(fs.readFileSync(fakeAsar, 'utf8'), 'original-unmodified-bytes')
    }
    const macAsar = path.resolve('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
    assert.equal(
      resolveDshAsar(undefined, {
        platform: 'darwin',
        env: {},
        home: '/Users/dev',
        execPath: '/tmp/not-app/node',
        argv: [],
        exists: (candidate) => candidate === macAsar,
      }),
      macAsar,
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

// 2c) 合成 app.asar：验证 apply / revert / outdated 回滚，以及缺少原始备份时不被污染
function writeSyntheticAsar(target, bundleText, version = '9.9.9') {
  const pkg = Buffer.from(JSON.stringify({ name: 'fake-dsh', version }), 'utf8')
  const bundle = Buffer.from(bundleText, 'utf8')
  const header = {
    files: {
      dsh: {
        files: {
          node_modules: {
            files: {
              '@deepseek-ai': {
                files: {
                  dsh: { files: { 'package.json': { size: pkg.length, offset: '0' } } },
                  'dsh-client-ui-chat': {
                    files: { lib: { files: { 'client.js': { size: bundle.length, offset: String(pkg.length) } } } },
                  },
                },
              },
            },
          },
        },
      },
    },
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  const pad = (4 - (json.length % 4)) % 4
  const payloadSize = 4 + json.length + pad
  const headerLen = 4 + payloadSize
  const headerBuf = Buffer.alloc(headerLen)
  headerBuf.writeUInt32LE(payloadSize, 0)
  headerBuf.writeUInt32LE(json.length, 4)
  json.copy(headerBuf, 8)
  const prefix = Buffer.alloc(8)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerLen, 4)
  fs.writeFileSync(target, Buffer.concat([prefix, headerBuf, pkg, bundle]))
}

{
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'step-category-synthetic-'))
  try {
    const originalText = RULES.map((rule) => `x${rule.from}y`).join('\n')
    const newText = patchedText(originalText)
    const oldLabelText = LEGACY_LABEL_FIXES.reduce((text, [from, to]) => text.replace(to, from), newText)
    const step = (label) => console.log(`synthetic asar (${label}): ok`)

    const fresh = path.join(work, 'fresh.asar')
    writeSyntheticAsar(fresh, originalText)
    assert.equal(inspectStepCategory(fresh).state, 'compatible')
    const applied = applyStepCategoryInPlace(fresh, { stageDir: work })
    assert.equal(applied.status, 'applied')
    assert.ok(applied.backup && fs.existsSync(applied.backup), '应从 compatible 状态写出原始备份')
    assert.equal(inspectStepCategory(fresh).state, 'patched')
    assert.equal(applyStepCategoryInPlace(fresh, { stageDir: work }).status, 'already-patched')
    assert.equal(revertStepCategoryInPlace(fresh, { stageDir: work }).status, 'reverted')
    assert.equal(inspectStepCategory(fresh).state, 'compatible')
    step('apply/idempotent/revert')

    // outdated（旧版按引擎标签）且存在原始备份：必须可以回滚
    const outdated = path.join(work, 'outdated.asar')
    writeSyntheticAsar(outdated, oldLabelText)
    assert.equal(inspectStepCategory(outdated).state, 'outdated')
    writeSyntheticAsar(backupPathOf(outdated, '9.9.9'), originalText)
    const revertedOutdated = revertStepCategoryInPlace(outdated, { stageDir: work })
    assert.equal(revertedOutdated.status, 'reverted')
    assert.equal(inspectStepCategory(outdated).state, 'compatible')
    step('outdated revert')

    // outdated 且没有原始备份：可以升级，但不能把已打补丁的 asar 冒充成原始备份
    const dirty = path.join(work, 'dirty.asar')
    writeSyntheticAsar(dirty, oldLabelText)
    const upgradedDirty = applyStepCategoryInPlace(dirty, { stageDir: work })
    assert.equal(upgradedDirty.status, 'applied')
    assert.equal(upgradedDirty.upgraded, true)
    assert.equal(upgradedDirty.backup, undefined)
    assert.equal(fs.existsSync(backupPathOf(dirty, '9.9.9')), false, '不得污染版本化原始备份')
    assert.equal(inspectStepCategory(dirty).state, 'patched')
    assert.throws(() => revertStepCategoryInPlace(dirty, { stageDir: work }), /找不到此版本的原始备份/)
    step('outdated without backup')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

console.log('pure step-category selftest: ok')

// 3) 可选：真实 asar 的副本集成测试
const source = process.argv[2]
if (!source) process.exit(0)
assert.ok(fs.existsSync(source), 'asar 不存在: ' + source)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'step-category-test-'))
const copy = path.join(work, 'app.asar')
try {
  fs.copyFileSync(source, copy)
  const initial = inspectStepCategory(copy)
  assert.ok(['compatible', 'patched', 'outdated', 'legacy'].includes(initial.state), 'unexpected state: ' + initial.state)
  if (initial.state === 'outdated') {
    const upgraded = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(upgraded.status, 'applied')
    assert.equal(upgraded.upgraded, true)
    assert.equal(inspectStepCategory(copy).state, 'patched')
    const again = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(again.status, 'already-patched')
    console.log('asar copy integration (outdated generic → engine-aware): ok')
  } else if (initial.state === 'legacy') {
    const migrated = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(migrated.status, 'applied')
    assert.equal(migrated.migrated, true)
    assert.equal(inspectStepCategory(copy).state, 'patched')
    const again = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(again.status, 'already-patched')
    console.log('asar copy integration (legacy → generic): ok')
  } else if (initial.state === 'compatible') {
    const first = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(first.status, 'applied')
    assert.equal(inspectStepCategory(copy).state, 'patched')
    const second = applyStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(second.status, 'already-patched')
    assert.ok(fs.existsSync(path.join(work, `app.asar.bak-before-subagent-${initial.version}`)) || fs.existsSync(first.backup), 'backup missing')
    const rev = revertStepCategoryInPlace(copy, { stageDir: work })
    assert.equal(rev.status, 'reverted')
    assert.equal(inspectStepCategory(copy).state, 'compatible')

    // ensureStepCategory 是插件加载时调用的入口：第一次 applied，第二次 already-patched，再次 revert 复原
    const logs = []
    const log = { info: m => logs.push('info ' + m), warn: m => logs.push('warn ' + m) }
    const ensured = ensureStepCategory({ asarPath: copy, stageDir: work, log })
    assert.equal(ensured.status, 'applied')
    const skipped = ensureStepCategory({ asarPath: copy, stageDir: work, log })
    assert.equal(skipped.status, 'already-patched')
    assert.ok(logs.some(m => m.startsWith('info ') && m.includes('已自动应用')))
    assert.ok(logs.some(m => m.includes('需要完全重启 DSH 才生效')))
    assert.ok(logs.some(m => m.startsWith('info ') && m.includes('已是修改版')))
    assert.equal(revertStepCategoryInPlace(copy, { stageDir: work }).status, 'reverted')
    console.log('asar copy integration (apply/idempotent/revert/ensure): ok')
  } else {
    console.log('asar copy is already patched; skipped apply/revert integration')
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
