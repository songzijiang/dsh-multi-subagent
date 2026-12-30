/**
 * dsh-multi-subagent 多引擎自测（不启动任何 CLI、不碰真实 ~/.dsh）。
 * 跑法：node tools/multi-subagent-selftest.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { createAntigravityTool } from '../lib/delegate.mjs'
import { TOOL_NAME, STATUS_TOOL_NAME } from '../lib/identity.mjs'
import { parseCodexProviderConfig } from '../lib/cli-config.mjs'
import { mergeClaudeModels, normalizeCodexDebugModels } from '../lib/cli-models.mjs'
import {
  claudeUsageCacheProblem,
  codexQuotaSource,
  isOfficialOpenAiBase,
  normalizeClaudeCachedUsage,
  normalizeCodexRateLimits,
  normalizeDeepSeekBalance,
  handleCodexQuotaRpcMessage,
} from '../lib/cli-quota.mjs'
import {
  CODEX_PLATFORM_TARGETS,
  buildChildEnv,
  resolveClaudeCommand,
  resolveCodexCommand,
  resolveCommandFromOverride,
} from '../lib/engines.mjs'
import { loadOfficialAcp } from '../lib/acp-loader.mjs'
import { verifyLocalRequest } from '../lib/http-utils.mjs'
import { isExecutableFile, posixFallbackDirs, terminateProcessTree } from '../lib/platform.mjs'
import { RUNTIME_FILES } from '../lib/preflight.mjs'
import { hintTextFor, promptPresetInfo, PROMPT_PRESETS } from '../lib/prompts.mjs'
import { TASK_LINE_LIMIT, createLiveLog, promptTextOf, readLiveTail, sanitize, summarizeEvents } from '../lib/live-log.mjs'
import { createOutcomeStore } from '../lib/outcomes.mjs'
import {
  DEFAULTS,
  ENGINE_EFFORT_OPTIONS,
  clearSessionOverride,
  isValidEngineEffort,
  isValidModelId,
  isValidPermissionSetting,
  loadSettings,
  normalizeSettings,
  readSessionOverride,
  resolveAgyExecutable,
  saveSettings,
  writeSessionOverride,
} from '../lib/settings.mjs'
import { createStatusTool } from '../lib/status.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
// Git 在 Windows runner 上通常按 CRLF 检出；多行片段断言统一成 LF，避免行尾差异误报。
const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8').replace(/\r\n/g, '\n')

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

console.log('dsh-multi-subagent 自测')

check('包名/版本/元数据与发布文件清单', () => {
  assert.equal(pkg.name, 'dsh-multi-subagent')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, '版本号必须是合法 semver，不写死具体版本')
  assert.equal(pkg.engines?.dsh, '^0.4.0-rc.1')
  const cliQuotaSource = readFileSync(join(root, 'lib', 'cli-quota.mjs'), 'utf8')
  assert.ok(cliQuotaSource.includes("clientInfo: { name: 'dsh-multi-subagent', title: 'DSH multi-subagent', version: pluginVersion() }"))
  assert.ok(cliQuotaSource.includes("('../package.json')"), '版本号必须来自 package.json，不能硬编码')
  assert.equal(pkg.meta.title, '多引擎子代理')
  assert.equal(pkg.repository.url, 'git+https://github.com/songzijiang/dsh-multi-subagent.git')
  assert.equal(pkg.dependencies?.['@deepseek-ai/dsh-subagent-acp'], '>=0.4.0-rc.1 <0.5.0-0')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-subagent-acp'], undefined, 'DSH Desktop 不自动安装 peer，必须改为普通依赖')
  assert.ok(pkg.files.includes('lib/identity.mjs'))
  assert.ok(pkg.files.includes('lib/platform.mjs'))
  assert.ok(RUNTIME_FILES.includes('platform.mjs'))
  for (const file of pkg.files) {
    if (file.includes('*')) continue
    assert.ok(existsSync(join(root, file)), `包清单文件不存在: ${file}`)
  }
})

check('工具名改为通用名且描述不再诱导 agy', () => {
  assert.equal(TOOL_NAME, 'ext_subagent')
  assert.equal(STATUS_TOOL_NAME, 'ext_subagent_status')
  const delegate = createAntigravityTool({ getSubagents: () => undefined, store: { forSession: () => ({}) }, runs: {}, log: {} })
  const status = createStatusTool({ runs: {}, log: {} })
  assert.equal(delegate.name, 'ext_subagent')
  assert.equal(status.name, 'ext_subagent_status')
  assert.ok(!delegate.description.includes('antigravity_status'))
  assert.ok(!delegate.description.includes('agy调用中'))
  assert.ok(delegate.description.includes('ext_subagent_status'))
  assert.ok(!status.description.includes('antigravity 调用'))
  assert.ok(status.description.includes('ext_subagent 调用'))
  assert.ok(!status.description.includes('ext_subagent_status 调用'))
})

check('预设提示词按引擎渲染且保留工具名', () => {
  for (const preset of ['passive', 'cautious', 'balanced', 'proactive', 'all']) {
    for (const [engine, title] of [['antigravity', 'Antigravity'], ['codex', 'Codex'], ['claude', 'Claude Code']]) {
      const text = hintTextFor({ engine, promptPreset: preset })
      assert.ok(text.includes(title), `${preset}/${engine} 缺少引擎名 ${title}`)
      assert.ok(text.includes('ext_subagent'), `${preset}/${engine} 缺少 ext_subagent`)
      if (preset !== 'passive') {
        assert.ok(text.includes('ext_subagent_status'), `${preset}/${engine} 缺少 ext_subagent_status`)
      }
      assert.ok(!text.includes('{title}') && !text.includes('{tool}') && !text.includes('{statusTool}'))
    }
    const claude = hintTextFor({ engine: 'claude', promptPreset: preset })
    const codex = hintTextFor({ engine: 'codex', promptPreset: preset })
    assert.ok(!claude.includes('Antigravity') && !claude.includes('agy'), `${preset}/claude 仍有旧引擎名`)
    assert.ok(!codex.includes('Antigravity') && !codex.includes('agy'), `${preset}/codex 仍有旧引擎名`)
    assert.notEqual(claude, codex)
  }
  const codexInfo = promptPresetInfo('codex')
  assert.equal(codexInfo.length, 6)
  assert.ok(codexInfo.find((item) => item.id === 'balanced').description.includes('Codex'))
  assert.ok(PROMPT_PRESETS.find((item) => item.id === 'balanced').text.includes('Antigravity'))
  assert.equal(hintTextFor({ engine: 'codex', promptPreset: 'custom', customPrompt: '原始自定义规则' }), '原始自定义规则')
  const customHint = hintTextFor({ engine: 'codex', promptPreset: 'custom', customPrompt: '原始自定义规则', permission: 'unspecified' })
  assert.equal(customHint, '原始自定义规则', '自定义档必须按原文注入，不改写用户提示词')
  const unspecifiedHint = hintTextFor({ engine: 'codex', promptPreset: 'balanced', permission: 'unspecified' })
  assert.ok(unspecifiedHint.includes('permission="allow"'), 'unspecified 必须提示需写操作的调用显式传 allow')
  assert.ok(hintTextFor({ engine: 'codex', permission: 'reject' }).includes('不能传 permission="allow"'), 'reject 应告知不可提权')
  const allowHint = hintTextFor({ engine: 'codex', promptPreset: 'balanced', permission: 'allow' })
  assert.ok(allowHint.includes('文件操作（allow）'), 'allow 必须正向覆盖此前只读禁令')
  assert.ok(allowHint.includes('覆盖此前'), '切回 allow 应明确旧限制失效')
  const all = hintTextFor({ engine: 'codex', promptPreset: 'all' })
  assert.ok(all.includes('全部委派'), 'all 档缺少策略名')
  assert.ok(all.includes('ext_subagent_reply'), 'all 档缺少 ext_subagent_reply')
  assert.ok(all.includes('Codex'), 'all 档缺少引擎名')
  assert.ok(!all.includes('Antigravity'), 'all/codex 仍有旧引擎名')
  assert.ok(all.includes('消息传递'), 'all 档缺少主代理仅传递消息的职责限定')
  assert.ok(client.includes("SLIDER_PRESET_IDS = ['passive', 'cautious', 'balanced', 'proactive', 'all']"), '前端滑块未包含 all 档')
  assert.ok(!client.includes('/ 3) * 100'), '前端滑块进度不应写死 / 3')
})

check('前端按引擎切换图标并使用新 API/模块 ID', () => {
  assert.ok(client.includes("id: 'dsh-multi-subagent'"))
  assert.ok(client.includes("const STATE_URL = '/api/dsh-multi-subagent/state'"))
  assert.ok(client.includes('iconSrcForEngine(engine)'))
  assert.ok(client.includes('const CLAUDE_ICON_SRC = svgDataUrl('), 'Claude 图标常量不能少')
  assert.ok(client.includes('fill="#d97757"'), 'Claude 图标应为暖橙星芒')
  assert.ok(client.includes("key: 'ext_subagent'"))
  assert.ok(client.includes("key: 'antigravity'"))
  assert.ok(client.includes("setLiveEngine(hit.engine)"))
  assert.ok(client.includes('__ModuleLoader__'))
  assert.ok(client.includes('function publishStepEngine(engine)'))
  assert.ok(client.includes('window.__dshMultiSubagentStepEngine ='))
  assert.ok(client.includes('publishStepEngine(engine)'))
  assert.ok(client.includes('const measureAnchor = React.useCallback('))
  assert.ok(client.includes('maxHeight: anchor.maxHeight'))
})

check('权限用仅审阅/不指定/文件操作表述，提示词折叠只留三角箭头', () => {
  assert.ok(client.includes("label: '仅审阅'"))
  assert.ok(client.includes("label: '不指定'"))
  assert.ok(client.includes("label: '文件操作'"))
  assert.ok(!client.includes("label: '拒绝'") && !client.includes("label: '允许'"))
  assert.ok(!client.includes('放行后子代理可以在无确认的情况下执行命令与写文件'))
  assert.ok(!client.includes('sliderDescription'))
  assert.ok(!client.includes("h('span', null, '注入的提示词')"))
  assert.ok(client.includes("'aria-controls': 'dsh-subagent-prompt-collapsible'"))
  assert.ok(client.includes("'aria-expanded': promptExpanded"))
})

check('面板锚点始终留在视口内', () => {
  const start = client.indexOf('      const measureAnchor = React.useCallback(')
  const endMark = '}, [])'
  const end = client.indexOf(endMark, start)
  assert.ok(start >= 0 && end > start, '未找到 measureAnchor')
  const source = `${client.slice(start, end + endMark.length)}; return measureAnchor`
  const react = { useCallback: (fn) => fn }
  for (let vh = 300; vh <= 1100; vh += 50) {
    for (let top = 20; top <= vh - 34; top += 15) {
      const rect = { top, bottom: top + 34, left: 30 }
      const triggerRef = { current: { getBoundingClientRect: () => rect } }
      const fakeWindow = { innerWidth: 800, innerHeight: vh, visualViewport: null }
      const measureAnchor = new Function('React', 'window', 'document', 'triggerRef', source)(
        react,
        fakeWindow,
        { documentElement: { clientWidth: 800, clientHeight: vh } },
        triggerRef,
      )
      const anchor = measureAnchor()
      const panelTop = typeof anchor.top === 'number' ? anchor.top : vh - anchor.bottom - anchor.maxHeight
      const panelBottom = panelTop + anchor.maxHeight
      assert.ok(panelTop >= 8 - 0.01, `top=${panelTop} vh=${vh} triggerTop=${top}`)
      assert.ok(panelBottom <= vh - 8 + 0.01, `bottom=${panelBottom} vh=${vh} triggerTop=${top}`)
      assert.ok(anchor.left >= 8 && anchor.left + anchor.width <= 792, '横向越界')
    }
  }
})

check('右侧子智能体分栏：运行态图标、终止槽（priority 优先于原生）与任务标题显示', () => {
  assert.ok(client.includes('const SUBAGENT_ACTIVITY_ID = \'subagents\''))
  assert.ok(client.includes("conversation.session.panel.activity.item.status"))
  assert.ok(client.includes("conversation.session.panel.activity.item.actions"))
  assert.ok(client.includes('priority: -10'), 'DSH 的 slot 是数值越小越优先：遮盖原生 priority 0 必须用负数')
  assert.ok(client.includes('key: SUBAGENT_ACTIVITY_ID'))
  assert.equal((client.match(/key: SUBAGENT_ACTIVITY_ID, priority: -10/g) || []).length, 2, 'status 与 actions 两个槽都要显式压过原生默认优先级')
  assert.ok(client.includes('dsh-subagent-run'))
  assert.ok(client.includes('data-subagent-run-indicator'))
  assert.ok(client.includes('data-subagent-status'))
  const statusBaseStart = client.indexOf('      const base = {')
  const statusBaseEnd = client.indexOf('      }', statusBaseStart)
  assert.ok(statusBaseStart > 0 && statusBaseEnd > statusBaseStart, '未找到状态图标的 SVG 公共属性')
  assert.ok(client.slice(statusBaseStart, statusBaseEnd).includes("fill: 'none'"), '非运行态 SVG 必须 fill=false，否则圆会被默认黑色填满')
  assert.ok(client.includes('dsh-subagent-stop'))
  assert.ok(client.includes('pointer-events: none;'), '悬停前隐藏的终止按钮不能拦截点击')
  assert.ok(client.includes('确认终止'))
  assert.ok(client.includes("body: JSON.stringify({ action: 'kill', id: run.id, sid: typeof run.sid === 'string' ? run.sid : '' })"))
  assert.ok(client.includes('run.title || run.name || run.id'), '输入框运行列表应优先显示任务标题')
  assert.ok(client.includes("inject: ['slots']"), '顶层 inject 仍只依赖 slots，其他服务惰性读取')
  assert.ok(client.includes("ctx.get('sessions', false)"))
  assert.ok(client.includes("ctx.get('sidebarRight', false)"))
  assert.ok(client.includes('prefers-reduced-motion'))
  assert.ok(client.includes('dsh-resource://subagentchat/session/'))
  assert.ok(client.includes('sameOutcomes'))
  assert.ok(client.includes('outcome?.status ?? status'))
  assert.ok(client.includes("'data-subagent-status': shownStatus"))
  assert.ok(client.includes('Array.isArray(value.outcomes) ? value.outcomes : liveRunsSnapshot.outcomes'))
  assert.ok(!client.includes("color: var(--dsw-alias-state-business-primary, #4d6bfe)"), '运行环应与后台任务图标同色（tertiary）')
})

check('同步任务补写 subagent/catalog，终态结果持久化并随 /runs 下发', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8')
  const delegateSource = readFileSync(join(root, 'lib', 'delegate.mjs'), 'utf8')
  const routesSource = readFileSync(join(root, 'lib', 'routes.mjs'), 'utf8')
  assert.ok(delegateSource.includes('ensureBlockingCatalogEntry'))
  assert.ok(delegateSource.includes("session.append('subagent/catalog', {"))
  assert.ok(delegateSource.includes('version: 3,'))
  assert.ok(delegateSource.includes("mode: 'external',"))
  assert.ok(delegateSource.includes('await ensureBlockingCatalogEntry('))
  assert.ok(delegateSource.includes('runs?.finish?.(id, status,'))
  assert.ok(delegateSource.includes("finishRunOutcome(dshRun, 'done', undefined, { reply: outputText(result) })"))
  assert.match(delegateSource, /finishRunOutcome\(dshRun, 'failed'(?:,|\))/)
  assert.ok(delegateSource.includes("finishRunOutcome(dshRun, 'canceled')"))
  assert.ok(host.includes('createOutcomeStore'))
  assert.ok(host.includes('finish(id, status, meta = {})'))
  assert.ok(host.includes('listOutcomes(sid = \'\')'))
  assert.ok(host.includes("recordCanceled(run)"))
  assert.ok(routesSource.includes('listOutcomes'))
  assert.ok(routesSource.includes('outcomes,'))
  assert.ok(pkg.files.includes('lib/outcomes.mjs'), '新模块必须进 npm 发布文件清单')
})

check('首次实际写入分类补丁后，客户端收到重启标志并明确提示', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8')
  assert.ok(host.includes("Symbol.for('dsh-multi-subagent.uiPatchRestartRequired')"))
  assert.ok(host.includes("uiPatch.status === 'applied'"))
  assert.ok(host.includes('globalThis[UI_PATCH_RESTART_KEY] = true'))
  assert.ok(host.includes('globalThis[UI_PATCH_RESTART_KEY] === true'))
  assert.ok(host.includes('mountStateRoutes(ctx, { store, runs, welcome, log, uiPatchRestartRequired, cliManager })'))
  assert.ok(client.includes('state.uiPatchRestartRequired === true'))
  assert.ok(client.includes('子代理分类补丁已写入，需要完全重启 DSH 才生效。'))
  assert.ok(client.includes('uiPatchNoticeAcknowledged'))
  assert.ok(client.includes("ReactDOM.createPortal(restartNotice, document.body)"))
  assert.ok(client.includes("top: 'max(16px, var(--dsh-frame-overlay-top, 16px))'"))
  assert.ok(client.includes("WebkitAppRegion: 'no-drag'"))
})

check('CLI 模型 ID 支持 [1M] 后缀，effort 允许 Codex 的 max/minimal', () => {
  assert.ok(isValidModelId('deepseek-flash[1M]'))
  assert.ok(isValidModelId('claude-opus-4-6[1m]'))
  assert.ok(isValidModelId('anthropic/claude-sonnet-4.5'))
  assert.ok(isValidModelId('us.anthropic.claude-3-7-sonnet-20250219-v1:0'))
  assert.ok(isValidModelId('claude-sonnet-4-5@20250929'))
  assert.ok(!isValidModelId('bad model'))
  assert.ok(!isValidModelId('x;rm -rf'))
  assert.ok(isValidEngineEffort('codex', 'max'))
  assert.ok(isValidEngineEffort('codex', 'minimal'))
  assert.ok(ENGINE_EFFORT_OPTIONS.codex.includes('max'))
})

check('Codex debug models 过滤隐藏项并按 priority 排序，保留 effort', () => {
  const models = normalizeCodexDebugModels({
    models: [
      { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', priority: 0 },
      {
        slug: 'second',
        display_name: 'Second Model',
        priority: 20,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }, { effort: 'low' }],
        default_reasoning_level: 'max',
      },
      {
        slug: 'first',
        display_name: 'First Model',
        priority: 10,
        supported_reasoning_levels: [{ effort: 'high' }],
        default_reasoning_level: 'high',
      },
    ],
  })
  assert.deepEqual(models.map((item) => item.id), ['first', 'second'])
  assert.equal(models[0].label, 'First Model')
  assert.equal(models[0].defaultEffort, 'high')
  assert.deepEqual(models[1].efforts, ['low', 'max'])
  assert.equal(models[1].defaultEffort, 'max')
})

check('Claude 模型合并 settings 模型值与 DeepSeek 目录并去重', () => {
  const models = mergeClaudeModels(
    {
      ANTHROPIC_MODEL: 'deepseek-flash[1M]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash',
    },
    [
      { id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek Pro' },
    ],
    { fallbackAliases: false },
  )
  assert.deepEqual(models.map((item) => item.id), ['deepseek-flash[1M]', 'deepseek-flash', 'deepseek-v4-pro'])
  assert.equal(models[2].label, 'DeepSeek Pro')
  const aliases = mergeClaudeModels({}, [], { fallbackAliases: true })
  assert.deepEqual(aliases.map((item) => item.id), ['sonnet', 'opus', 'haiku'])
})

check('DeepSeek 余额归一与等级', () => {
  const balance = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '4100.77', granted_balance: '0.00', topped_up_balance: '4100.77' }],
  })
  assert.equal(balance.ok, true)
  assert.equal(balance.mode, 'balance')
  assert.equal(balance.provider, 'DeepSeek')
  assert.equal(balance.total, 4100.77)
  assert.equal(balance.level, 'green')
  assert.equal(balance.shared, undefined)
  assert.equal(balance.note, '当前引擎经 DeepSeek API 接入')
  const low = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '5.00', granted_balance: '0', topped_up_balance: '5.00' }],
  })
  assert.equal(low.level, 'yellow')
  const empty = normalizeDeepSeekBalance({ is_available: false, balance_infos: [] })
  assert.equal(empty.ok, false)
})

check('Codex 官方 rateLimits 归一为 5h/周 剩余比例', () => {
  const quota = normalizeCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1760000000 },
      secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1760200000 },
    },
  })
  assert.equal(quota.ok, true)
  assert.equal(quota.mode, 'buckets')
  assert.equal(quota.provider, 'OpenAI')
  const group = quota.groups[0]
  assert.equal(group.label, 'Codex')
  assert.deepEqual(group.buckets.map((bucket) => bucket.label), ['5h', '周'])
  assert.equal(group.buckets[0].usedPercent, 42)
  assert.equal(group.buckets[0].remaining, 0.58)
  assert.ok(group.buckets[0].resetAt.startsWith('2025-'))
  assert.equal(quota.level, 'green')
  const multi = normalizeCodexRateLimits({
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 97, windowDurationMins: 300 } },
      other: { limitName: 'Other', primary: { usedPercent: 20, windowDurationMins: 1440 } },
    },
  })
  assert.equal(multi.groups.length, 2)
  assert.equal(multi.level, 'red')
})

check('Claude cachedUsageUtilization 兼容旧版五小时/周与新版 limits[]', () => {
  const legacy = normalizeClaudeCachedUsage({
    fetchedAtMs: 1789933772292,
    utilization: {
      five_hour: { utilization: 62, resets_at: '2026-09-20T22:20:00.095287+00:00' },
      seven_day: { utilization: 30, resets_at: '2026-09-27T00:00:00+00:00' },
    },
  })
  assert.equal(legacy.ok, true)
  assert.deepEqual(legacy.groups[0].buckets.map((bucket) => bucket.label), ['5h', '周'])
  assert.equal(legacy.groups[0].buckets[0].remaining, 0.38)
  assert.equal(legacy.cachedAt, 1789933772292)
  const newer = normalizeClaudeCachedUsage({
    utilization: {
      limits: [
        { kind: 'session', percent: 50, resets_at: '2026-09-20T22:20:00+00:00' },
        { kind: 'weekly_all', percent: 85, resets_at: '2026-09-27T00:00:00+00:00' },
        {
          kind: 'weekly_scoped',
          percent: 10,
          scope: { model: { display_name: 'Fable' } },
          resets_at: '2026-09-27T00:00:00+00:00',
        },
      ],
    },
  })
  assert.equal(newer.groups[0].buckets.length, 3)
  assert.equal(newer.groups[0].buckets[2].label, 'Fable · 周')
  assert.equal(newer.level, 'yellow')
  assert.equal(normalizeClaudeCachedUsage(null).ok, false)
})

check('前端/路由已接入模型下拉与多引擎额度', () => {
  assert.ok(client.includes("const MODELS_URL = '/api/dsh-multi-subagent/models'"))
  assert.ok(client.includes('const loadUniqueModels = React.useCallback('))
  assert.ok(client.includes('function GenericQuotaCard(props)'))
  assert.ok(client.includes('h(CustomSelect, {\n                      id: \'model\''))
  assert.ok(!client.includes('当前引擎不提供额度预检'))
  const routes = readFileSync(join(root, 'lib', 'routes.mjs'), 'utf8')
  assert.ok(routes.includes("export const MODELS_PATH = '/api/dsh-multi-subagent/models'"))
  assert.ok(routes.includes('const modelsHandler = async'))
  assert.ok(routes.includes('readEngineQuota(effective.engine'))
})

check('Codex provider TOML 解析不被行尾注释干扰', () => {
  const config = parseCodexProviderConfig(
    [
      'model = "deepseek-flash"',
      'model_provider = "deepseek" # "prod"',
      '[model_providers.deepseek] # "quoted comment"',
      'name = "deepseek" # "alt name"',
      'base_url = "https://api.deepseek.com" # "prod endpoint"',
      'env_key = "TEST_CODEX_KEY" # "fallback"',
      'requires_openai_auth = false',
      '',
    ].join('\n'),
    { TEST_CODEX_KEY: 'sk-test-only' },
  )
  assert.equal(config.providerId, 'deepseek')
  assert.equal(config.name, 'deepseek')
  assert.equal(config.baseUrl, 'https://api.deepseek.com')
  assert.equal(config.envKey, 'TEST_CODEX_KEY')
  assert.equal(config.token, 'sk-test-only')
  assert.equal(config.requiresOpenaiAuth, false)
})

check('修复审阅问题：follow 不按列表首项裁剪 effort；RPC 临时失败不写成功缓存', () => {
  assert.ok(client.includes('const activeCliModel = engineModel === \'follow\' ? null : selectedCliModel'))
  assert.ok(client.includes('const item = next === \'follow\' ? null : cliModelList.find'))
  const quotaSource = readFileSync(join(root, 'lib', 'cli-quota.mjs'), 'utf8')
  assert.ok(quotaSource.includes("return { ok: false, error: reason || 'Codex 官方额度查询失败' }"))
  assert.ok(!quotaSource.includes('Codex 官方额度暂不可用'))
})

check('三个 ACP 条目用独立子路径与本地化名称', () => {
  for (const [engine, title] of [
    ['antigravity', 'Antigravity ACP 后端'],
    ['codex', 'Codex ACP 后端'],
    ['claude', 'Claude Code ACP 后端'],
  ]) {
    assert.equal(pkg.exports[`./acp-${engine}`], './lib/acp-engine.mjs')
    assert.equal(pkg.exports[`./acp-${engine}/locale/*.json`], `./locale/acp-${engine}/*.json`)
    const zh = JSON.parse(readFileSync(join(root, 'locale', `acp-${engine}`, 'zh.json'), 'utf8'))
    const en = JSON.parse(readFileSync(join(root, 'locale', `acp-${engine}`, 'en.json'), 'utf8'))
    assert.equal(zh.meta.title, title)
    assert.ok(zh.meta.description.length > 0 && en.meta.title.length > 0 && en.meta.description.length > 0)
  }
  assert.ok(pkg.files.includes('lib/acp-engine.mjs'))
  assert.ok(pkg.files.includes('lib/acp-loader.mjs'))
  assert.ok(pkg.files.includes('locale/acp-*/*.json'))
  const wrapper = readFileSync(join(root, 'lib', 'acp-engine.mjs'), 'utf8')
  assert.ok(wrapper.includes("from './acp-loader.mjs'"))
  assert.ok(wrapper.includes('await loadOfficialAcp()'))
  for (const symbol of ['name', 'inject', 'apply', 'Config']) {
    assert.ok(wrapper.includes(`export const ${symbol} = acp.${symbol}`))
  }
  assert.ok(!/\bexport\s+default\b/.test(wrapper))
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  const entries = {
    antigravity: { id: 'subagent-acp-antigravity', provider: 'antigravity' },
    codex: { id: 'subagent-acp-codex', provider: 'antigravity-codex' },
    claude: { id: 'subagent-acp-claude', provider: 'antigravity-claude' },
  }
  for (const engine of ['antigravity', 'codex', 'claude']) {
    const row = new RegExp(
      `- id: ${entries[engine].id}\\r?\\n\\s+name: dsh-multi-subagent/acp-${engine}\\r?\\n\\s+config:\\r?\\n\\s+providerName: ${entries[engine].provider}\\b`,
    )
    assert.match(patch, row)
  }
  assert.ok(!patch.includes('id: subagent-acp-antigravity-codex'))
  assert.ok(!patch.includes('id: subagent-acp-antigravity-claude'))
})

await checkAsync('link 安装回退：bare import 失败时从 DSH profile 解析官方 ACP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-link-'))
  try {
    const profileDir = join(dir, 'profiles', 'alpha')
    const pkgDir = join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-subagent-acp')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({ name: 'fake-profile', private: true, dependencies: { '@deepseek-ai/dsh-subagent-acp': '0.0.0' } }),
    )
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-subagent-acp',
        version: '0.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
    )
    writeFileSync(
      join(pkgDir, 'index.js'),
      "export const name = 'fake-acp'\nexport const inject = ['subagents', 'subprocess']\nexport function apply() {}\nexport const Config = { marker: true }\n",
    )
    const missing = () => {
      const error = new Error('Cannot find package @deepseek-ai/dsh-subagent-acp')
      error.code = 'ERR_MODULE_NOT_FOUND'
      return error
    }
    const importWithBareFailure = (specifier) => {
      if (specifier === '@deepseek-ai/dsh-subagent-acp') throw missing()
      return import(specifier)
    }
    const fromProfileDir = await loadOfficialAcp({
      env: { DSH_PROFILE_DIR: profileDir },
      importModule: importWithBareFailure,
    })
    assert.equal(fromProfileDir.name, 'fake-acp')
    assert.equal(typeof fromProfileDir.apply, 'function')
    assert.deepEqual(fromProfileDir.inject, ['subagents', 'subprocess'])
    assert.deepEqual(fromProfileDir.Config, { marker: true })
    const fromHome = await loadOfficialAcp({ env: { DSH_HOME: dir }, importModule: importWithBareFailure })
    assert.equal(fromHome.name, 'fake-acp')

    // 非“模块不存在”的错误要原样抛出，不能偷偷回退掩盖官方包内部加载失败。
    await assert.rejects(
      () =>
        loadOfficialAcp({
          env: { DSH_PROFILE_DIR: profileDir },
          importModule: () => {
            const error = new Error('official package syntax error')
            error.code = 'ERR_INVALID_MODULE_SPECIFIER'
            throw error
          },
        }),
      /official package syntax error/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('Codex 图标为内嵌的 ChatGPT SVG（48×48，白底圆角）', () => {
  const iconMatch = client.match(/const CODEX_ICON_SRC = svgDataUrl\(\s*'([^']+)',?\s*\)/)
  assert.ok(iconMatch, 'CODEX_ICON_SRC 应通过 svgDataUrl 内嵌 SVG')
  const svg = iconMatch[1]
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">'))
  assert.ok(svg.includes('rx="11"') && svg.includes('fill="#ffffff"'), '应有白色圆角底，深色主题下可见')
  assert.ok(svg.includes('m297.06 130.97'), '应内嵌 ChatGPT 六瓣结的标志 path')
  assert.equal(svg.trim(), readFileSync(join(root, 'assets', 'chatgpt-icon.svg'), 'utf8').trim())
  assert.ok(readFileSync(join(root, 'assets', 'SOURCES.md'), 'utf8').includes('ChatGPT-Logo.svg'))
  assert.ok(!existsSync(join(root, 'assets', 'codex-icon.png')), '旧的 Codex 桌面应用图标应已移除')
  assert.ok(!client.includes('#0f766e'), '不应再保留旧的绿底终端图标')
})

check('Codex 原生二进制优先于 codex.js，子进程环境按入口设置', () => {
  const target = CODEX_PLATFORM_TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) return
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-codex-'))
  const savedPath = process.env.PATH
  const savedOverride = process.env.ANTIGRAVITY_CODEX
  const savedClaudeOverride = process.env.ANTIGRAVITY_CLAUDE
  const savedElectron = process.env.ELECTRON_RUN_AS_NODE
  try {
    const js = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    mkdirSync(dirname(js), { recursive: true })
    writeFileSync(js, '// fake launcher\n')
    delete process.env.ANTIGRAVITY_CODEX
    process.env.PATH = dir
    let resolved = resolveCodexCommand({ home: dir })
    assert.ok(resolved !== null)
    assert.equal(resolved.command, process.execPath)
    assert.deepEqual(resolved.args, [js])

    const pkgDir = join(dir, 'node_modules', '@openai', 'codex', 'node_modules', target.packageName)
    const binary = join(pkgDir, 'vendor', target.triple, 'bin', target.executable)
    mkdirSync(dirname(binary), { recursive: true })
    writeFileSync(binary, '')
    if (process.platform !== 'win32') chmodSync(binary, 0o755)
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: target.packageName, version: '0.0.0' }))
    resolved = resolveCodexCommand({ home: dir })
    assert.ok(resolved !== null)
    // macOS 的 /var 是指向 /private/var 的符号链接：Node 的 require.resolve 会给出 realpath，
    // 所以按真实路径比较，不能要求字符串与 mkdtemp 返回的 /var/... 完全一致。
    assert.equal(realpathSync(resolved.command), realpathSync(binary))
    assert.deepEqual(resolved.args, [])

    process.env.ELECTRON_RUN_AS_NODE = '1'
    assert.equal(buildChildEnv(resolved).ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(buildChildEnv({ command: process.execPath, args: [js] }).ELECTRON_RUN_AS_NODE, '1')

    const claudeDir = join(dir, 'claude-native')
    mkdirSync(claudeDir, { recursive: true })
    const claudeExe = join(claudeDir, process.platform === 'win32' ? 'claude.exe' : 'claude')
    writeFileSync(claudeExe, '')
    if (process.platform !== 'win32') chmodSync(claudeExe, 0o755)
    delete process.env.ANTIGRAVITY_CLAUDE
    process.env.PATH = claudeDir
    const claude = resolveClaudeCommand()
    assert.ok(claude !== null)
    assert.equal(claude.command, claudeExe)
    assert.deepEqual(claude.args, [])
  } finally {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    if (savedOverride === undefined) delete process.env.ANTIGRAVITY_CODEX
    else process.env.ANTIGRAVITY_CODEX = savedOverride
    if (savedClaudeOverride === undefined) delete process.env.ANTIGRAVITY_CLAUDE
    else process.env.ANTIGRAVITY_CLAUDE = savedClaudeOverride
    if (savedElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = savedElectron
    rmSync(dir, { recursive: true, force: true })
  }
})

check('Claude 用量缓存校验：新鲜、过期、换号、窗口重置与 surface 标签', () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0)
  const fresh = {
    fetchedAtMs: now - 60_000,
    accountUuid: 'acct-a',
    utilization: {
      limits: [
        { kind: 'session', percent: 20, resets_at: new Date(now + 3_600_000).toISOString() },
        {
          kind: 'weekly_scoped',
          percent: 15,
          scope: { surface: { display_name: 'Claude Code' } },
          resets_at: new Date(now + 86_400_000).toISOString(),
        },
      ],
    },
  }
  assert.equal(claudeUsageCacheProblem(fresh, { now, accountUuid: 'acct-a' }), null)
  assert.equal(claudeUsageCacheProblem(null), 'missing')
  assert.equal(claudeUsageCacheProblem({ ...fresh, fetchedAtMs: undefined }, { now }), 'missing-timestamp')
  assert.equal(claudeUsageCacheProblem({ ...fresh, fetchedAtMs: now - 25 * 3_600_000 }, { now }), 'expired')
  assert.equal(claudeUsageCacheProblem({ ...fresh, fetchedAtMs: now + 10 * 60_000 }, { now }), 'bad-timestamp')
  assert.equal(claudeUsageCacheProblem(fresh, { now, accountUuid: 'acct-b' }), 'account-changed')
  assert.equal(claudeUsageCacheProblem({ ...fresh, accountUuid: undefined }, { now, accountUuid: 'acct-b' }), null)
  assert.equal(
    claudeUsageCacheProblem(
      { ...fresh, utilization: { limits: [{ kind: 'session', percent: 20, resets_at: new Date(now - 1000).toISOString() }] } },
      { now },
    ),
    'windows-passed',
  )
  const normalized = normalizeClaudeCachedUsage(fresh)
  assert.equal(normalized.ok, true)
  assert.equal(normalized.groups[0].buckets[1].label, 'Claude Code · 周')
})

check('Codex 额度来源区分 DeepSeek、官方与第三方', () => {
  assert.equal(codexQuotaSource({ baseUrl: 'https://api.deepseek.com', requiresOpenaiAuth: false }), 'deepseek')
  assert.equal(codexQuotaSource({ baseUrl: '', requiresOpenaiAuth: true }), 'official')
  assert.equal(codexQuotaSource({ baseUrl: 'https://api.openai.com/v1', requiresOpenaiAuth: true }), 'official')
  assert.equal(codexQuotaSource({ baseUrl: 'https://openrouter.ai/api/v1', requiresOpenaiAuth: false }), 'third-party')
  assert.equal(codexQuotaSource({ baseUrl: 'https://openrouter.ai/api/v1', requiresOpenaiAuth: true }), 'official')
  assert.equal(isOfficialOpenAiBase('https://chatgpt.com'), true)
  assert.equal(isOfficialOpenAiBase('https://example.com'), false)
})

check('DeepSeek 余额不再声称 Codex / Claude 共享账户', () => {
  assert.ok(!client.includes('共用该账户'))
  assert.ok(!client.includes("'共享'"))
  assert.ok(client.includes("quota.provider || 'DeepSeek'"))
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  assert.ok(!readme.includes('共享余额'))
})

check('日志脱敏覆盖环境变量、Header/Cookie、URL token、裸密钥与 PEM', () => {
  const cases = [
    ['DEEPSEEK_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'DEEPSEEK_API_KEY=****'],
    ['ANTHROPIC_AUTH_TOKEN=abcdefghijklmnopqrstuvwxyz', 'ANTHROPIC_AUTH_TOKEN=****'],
    ['Cookie: sessionid=abcdef123456; csrf=zzzz', 'Cookie: ****'],
    ['https://example.com/cb?access_token=abcdefghijklmnop&x=1', 'https://example.com/cb?access_token=****&x=1'],
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: ****'],
    ['cli --token mysecret123', 'cli --token ****'],
    ['cli --api-key abcd123456', 'cli --api-key ****'],
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', '****'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', '****'],
    ['password = hunter2hunter2', 'password = ****'],
    ['https://glpat-abcdefghijklmnopqrstuvwxyz@gitlab.com/x', 'https://****@gitlab.com/x'],
    ['https://:glpat-abcdefghijklmnopqrstuvwxyz@example.com/org/repo.git', 'https://****@example.com/org/repo.git'],
    ['https://api.example.com/v1/chat?key=9f8e7d6c5b4a3210&x=1', 'https://api.example.com/v1/chat?key=****&x=1'],
    [
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----',
      '[redacted private key]',
    ],
  ]
  for (const [input, expected] of cases) assert.equal(sanitize(input), expected)
  assert.equal(
    sanitize('Regarding authorization:\nThe middleware checks workspace ownership.'),
    'Regarding authorization:\nThe middleware checks workspace ownership.',
    '说明文字中的冒号换行不得把下一行正文当作凭据值抹掉',
  )
  assert.equal(sanitize('cli --token\nnext line'), 'cli --token\nnext line')
  assert.equal(
    sanitize('-----BEGIN PRIVATE KEY-----\nAAAA'.repeat(1)),
    '[redacted private key]',
    '缺少 END 行的截断 PEM 也必须整段折叠',
  )
  const json = sanitize('{"api_key":"abc\\"defghij"}')
  assert.ok(json.includes('"api_key"'))
  assert.ok(!json.includes('defghij'))
  const escapedJson = sanitize('{\\"api_key\\":\\"mysecret123\\",\\"model\\":\\"gpt-5\\"}')
  assert.ok(!escapedJson.includes('mysecret123'))
  assert.ok(escapedJson.includes('model'), '转义 JSON 中后续字段不应被整行吞掉')
  assert.equal(sanitize('monkey = banana'), 'monkey = banana')
  assert.equal(sanitize('token count: 12'), 'token count: 12')
})

check('默认启用且默认 permission 为 allow，显式 reject 保留只读', () => {
  assert.equal(DEFAULTS.enabled, true)
  assert.equal(DEFAULTS.permission, 'allow')
  assert.equal(normalizeSettings({}).enabled, true)
  assert.equal(normalizeSettings({ enabled: false }).enabled, false)
  assert.equal(normalizeSettings({ enabled: 'bogus' }).enabled, false, '显式非布尔 enabled 按关闭处理')
  assert.equal(normalizeSettings({}).permission, 'allow')
  assert.equal(normalizeSettings({ permission: 'bogus' }).permission, 'reject', '非法 permission 必须 fail-closed')
  assert.equal(normalizeSettings({ permission: 'allow' }).permission, 'allow')
  assert.equal(normalizeSettings({ permission: 'reject' }).permission, 'reject')
  assert.equal(normalizeSettings({ permission: 'unspecified' }).permission, 'unspecified')
  assert.equal(isValidPermissionSetting('unspecified'), true)
  assert.equal(isValidPermissionSetting('bogus'), false)
  assert.equal(normalizeSettings({ enabled: null }).enabled, false)
  assert.equal(normalizeSettings({ permission: null }).permission, 'reject')
})

check('设置文件损坏/不可读时 fail-closed，缺失文件才用新装默认', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-load-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    assert.equal(loadSettings().enabled, true, '没有文件时按新装默认开启')
    assert.equal(loadSettings().permission, 'allow')
    writeFileSync(join(dir, 'multi-subagent.json'), '{broken json', 'utf8')
    const broken = loadSettings()
    assert.equal(broken.enabled, false, '损坏文件不能静默开启')
    assert.equal(broken.permission, 'reject', '损坏文件不能保留文件操作权限')
    saveSettings({ enabled: true })
    assert.ok(readdirSync(dir).some((name) => name.startsWith('multi-subagent.json.corrupt-')), '覆盖损坏设置前必须备份原文件')
    assert.equal(JSON.parse(readFileSync(join(dir, 'multi-subagent.json'), 'utf8')).enabled, true)
    writeFileSync(join(dir, 'multi-subagent.json'), '{"enabled":false,"permission":"reject"}', 'utf8')
    const saved = loadSettings()
    assert.equal(saved.enabled, false)
    assert.equal(saved.permission, 'reject')
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

check('CLI 额度 / 模型失败日志回调签名一致（不能静默吞掉）', () => {
  const quotaSource = readFileSync(join(root, 'lib', 'cli-quota.mjs'), 'utf8')
  const modelsSource = readFileSync(join(root, 'lib', 'cli-models.mjs'), 'utf8')
  assert.ok(!quotaSource.includes('logger?.warn?.'), 'cli-quota 的 logger 是普通函数，不能调 .warn')
  assert.ok(!modelsSource.includes('logger?.warn?.'), 'cli-models 的 logger 是普通函数，不能调 .warn')
  assert.ok(quotaSource.includes('logger?.('), 'cli-quota 必须直接调用回调')
  assert.ok(modelsSource.includes('logger?.('), 'cli-models 必须直接调用回调')
})

check('会话覆盖保留合法 runTag，非法 runTag 归空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-settings-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    writeSessionOverride({ enabled: true, engine: 'codex', permission: 'allow', sid: 's1', runTag: 'abc123def456' })
    assert.equal(readSessionOverride().runTag, 'abc123def456')
    writeSessionOverride({ runTag: '../../evil tag' })
    assert.equal(readSessionOverride().runTag, '')
  } finally {
    clearSessionOverride()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

check('agy 入口优先使用 PATH（支持带引号目录），Windows 再回退常见安装目录', () => {
  const home = join(tmpdir(), 'dsh-multi-agy-home')
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const bin = join(home, 'agy bin')
  const exe = join(bin, exeName)
  const viaPath = resolveAgyExecutable({
    env: { PATH: `"${bin}"` },
    home,
    fileExists: (candidate) => candidate === exe,
  })
  assert.equal(viaPath, exe, 'PATH 中的带引号目录也应被正确解析')
  if (process.platform === 'win32') {
    const localAppData = join(home, 'local-appdata')
    const fallback = join(localAppData, 'agy', 'bin', 'agy.exe')
    const resolved = resolveAgyExecutable({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      home,
      fileExists: (candidate) => candidate === fallback,
    })
    assert.equal(resolved, fallback, 'PATH 找不到时应回退 %LOCALAPPDATA%\\agy\\bin')
  }
})

check('会话覆盖传递宿主解析的绝对 agyPath / codexPath / claudePath，拒绝相对路径与 NUL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-agy-override-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const absolute = join(dir, 'custom', 'agy.exe')
    const codexAbs = join(dir, 'custom', 'codex.js')
    const claudeAbs = join(dir, 'custom', 'claude')
    writeSessionOverride({
      enabled: true,
      engine: 'antigravity',
      agyPath: absolute,
      codexPath: codexAbs,
      claudePath: claudeAbs,
    })
    const got = readSessionOverride()
    assert.equal(got.agyPath, absolute)
    assert.equal(got.codexPath, codexAbs)
    assert.equal(got.claudePath, claudeAbs)
    writeSessionOverride({ enabled: true, engine: 'antigravity', agyPath: 'agy.exe', codexPath: 'codex', claudePath: 'claude' })
    assert.equal(readSessionOverride().agyPath, undefined)
    assert.equal(readSessionOverride().codexPath, undefined)
    assert.equal(readSessionOverride().claudePath, undefined)
    writeSessionOverride({
      enabled: true,
      engine: 'antigravity',
      agyPath: `${absolute}\0x`,
      codexPath: `${codexAbs}\0x`,
      claudePath: `${claudeAbs}\0x`,
    })
    assert.equal(readSessionOverride().agyPath, undefined)
    assert.equal(readSessionOverride().codexPath, undefined)
    assert.equal(readSessionOverride().claudePath, undefined)
  } finally {
    clearSessionOverride()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

check('跨平台 CLI 解析：macOS / Linux 的 Codex（symlink → codex.js → 原生包 / 回退）与 Claude / agy', () => {
  // 1) macOS arm64：/opt/homebrew/bin/codex symlink → ../lib/node_modules/@openai/codex/bin/codex.js → 命中原生 darwin-arm64
  const brewBin = '/opt/homebrew/bin/codex'
  const brewJs = '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'
  const darwinArmNative = '/opt/homebrew/lib/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
  const codexArm = resolveCodexCommand({
    platform: 'darwin',
    arch: 'arm64',
    home: '/Users/dev',
    env: { PATH: '' },
    isExecutable: (p) => p === brewBin || p === darwinArmNative,
    fileExists: (p) => p === brewJs,
    realpath: (p) => (p === brewBin ? brewJs : p),
    execPath: '/Applications/DSH.app/Contents/MacOS/DSH',
  })
  assert.deepEqual(codexArm, { command: darwinArmNative, args: [], display: darwinArmNative })

  // 2) macOS x64：无原生包时回退 asScript(codex.js)
  const intelBin = '/usr/local/bin/codex'
  const intelJs = '/usr/local/lib/node_modules/@openai/codex/bin/codex.js'
  const codexX64Fallback = resolveCodexCommand({
    platform: 'darwin',
    arch: 'x64',
    home: '/Users/dev',
    env: { PATH: '/usr/local/bin' },
    isExecutable: (p) => p === intelBin,
    fileExists: (p) => p === intelJs,
    realpath: (p) => (p === intelBin ? intelJs : p),
    execPath: '/usr/local/bin/node',
  })
  assert.deepEqual(codexX64Fallback, { command: '/usr/local/bin/node', args: [intelJs], display: intelJs })

  // 3) macOS x64：有原生包时命中 darwin-x64
  const darwinX64Native = '/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex'
  const codexX64Native = resolveCodexCommand({
    platform: 'darwin',
    arch: 'x64',
    home: '/Users/dev',
    env: { PATH: '/usr/local/bin' },
    isExecutable: (p) => p === intelBin || p === darwinX64Native,
    fileExists: (p) => p === intelJs,
    realpath: (p) => (p === intelBin ? intelJs : p),
  })
  assert.deepEqual(codexX64Native, { command: darwinX64Native, args: [], display: darwinX64Native })

  // 4) Linux x64：PATH 为空时命中 ~/.local/share/pnpm/codex 原生或 ../lib/node_modules 回退
  const linuxNative = '/home/u/.local/share/pnpm/codex'
  const codexLinuxDirect = resolveCodexCommand({
    platform: 'linux',
    arch: 'x64',
    home: '/home/u',
    env: { PATH: '' },
    isExecutable: (p) => p === linuxNative,
    fileExists: () => false,
    realpath: (p) => p,
  })
  assert.deepEqual(codexLinuxDirect, { command: linuxNative, args: [], display: linuxNative })

  const linuxJs = '/home/u/.npm-global/lib/node_modules/@openai/codex/bin/codex.js'
  const linuxX64Bin = '/home/u/.npm-global/lib/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'
  const codexLinuxPkg = resolveCodexCommand({
    platform: 'linux',
    arch: 'x64',
    home: '/home/u',
    env: { PATH: '' },
    isExecutable: (p) => p === linuxX64Bin,
    fileExists: (p) => p === linuxJs,
    realpath: (p) => p,
  })
  assert.deepEqual(codexLinuxPkg, { command: linuxX64Bin, args: [], display: linuxX64Bin })

  // 5) Claude macOS：原生 ~/.local/bin/claude 直连；npm symlink → cli.js 走 asScript
  const claudeNative = '/Users/dev/.local/bin/claude'
  assert.deepEqual(
    resolveClaudeCommand({
      platform: 'darwin',
      home: '/Users/dev',
      env: { PATH: '' },
      isExecutable: (p) => p === claudeNative,
      fileExists: () => false,
      realpath: (p) => p,
    }),
    { command: claudeNative, args: [], display: claudeNative },
  )
  const claudeLink = '/opt/homebrew/bin/claude'
  const claudeJs = '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js'
  assert.deepEqual(
    resolveClaudeCommand({
      platform: 'darwin',
      home: '/Users/dev',
      env: { PATH: '' },
      isExecutable: (p) => p === claudeLink,
      fileExists: (p) => p === claudeJs,
      realpath: (p) => (p === claudeLink ? claudeJs : p),
      execPath: '/opt/dsh/node',
    }),
    { command: '/opt/dsh/node', args: [claudeJs], display: claudeJs },
  )

  // 6) resolveCommandFromOverride：.js 走 asScript，原生直接返回，缺失返回 null
  assert.deepEqual(
    resolveCommandFromOverride('claude', claudeJs, {
      platform: 'darwin',
      fileExists: (p) => p === claudeJs,
      execPath: '/opt/dsh/node',
    }),
    { command: '/opt/dsh/node', args: [claudeJs], display: claudeJs },
  )
  assert.deepEqual(
    resolveCommandFromOverride('codex', brewJs, {
      platform: 'darwin',
      arch: 'arm64',
      fileExists: (p) => p === brewJs,
      isExecutable: (p) => p === darwinArmNative,
      execPath: '/opt/dsh/node',
    }),
    { command: darwinArmNative, args: [], display: darwinArmNative },
  )
  assert.equal(
    resolveCommandFromOverride('claude', '/missing/claude', {
      platform: 'darwin',
      isExecutable: () => false,
      fileExists: () => false,
    }),
    null,
  )

  // 7) agy 非 Windows：先 ~/.gemini/bin/agy，再回退 macOS/Linux 常见目录
  assert.equal(
    resolveAgyExecutable({
      platform: 'darwin',
      home: '/Users/dev',
      env: { PATH: '' },
      isExecutable: (p) => p === '/opt/homebrew/bin/agy',
    }),
    '/opt/homebrew/bin/agy',
  )
  assert.equal(
    resolveAgyExecutable({
      platform: 'linux',
      home: '/home/u',
      env: { PATH: '' },
      isExecutable: () => false,
    }),
    '/home/u/.gemini/bin/agy',
  )

  // 8) 目录与无执行位文件在 POSIX 下必须被排除
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-exec-check-'))
  try {
    const subDir = join(tmpDir, 'codex')
    mkdirSync(subDir)
    assert.equal(isExecutableFile(subDir), false, '同名目录不能当作可执行文件')
    if (process.platform !== 'win32') {
      const noExec = join(tmpDir, 'agy')
      writeFileSync(noExec, '#!/bin/sh\n', { mode: 0o644 })
      assert.equal(isExecutableFile(noExec), false, 'POSIX 下无 +x 权限的文件不能命中')
      chmodSync(noExec, 0o755)
      assert.equal(isExecutableFile(noExec), true, 'POSIX 下有 +x 权限的普通文件应命中')
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

check('Codex 解析：npm 全局包装缺平台包时，回退到 ~/.codex/packages 里可用的 daemon 二进制', () => {
  const js = 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'
  const daemon = 'C:\\Users\\u\\.codex\\packages\\app-server-daemon\\releases\\0.180.0-x86_64-pc-windows-msvc\\bin\\codex.exe'
  const releasesDir = 'C:\\Users\\u\\.codex\\packages\\app-server-daemon\\releases'
  const resolved = resolveCodexCommand({
    platform: 'win32',
    arch: 'x64',
    home: 'C:\\Users\\u',
    env: { PATH: 'C:\\npm' },
    separator: ';',
    execPath: 'C:\\node\\node.exe',
    fileExists: (candidate) => candidate.toLowerCase() === js.toLowerCase(),
    isExecutable: (candidate) => candidate.toLowerCase() === daemon.toLowerCase(),
    realpath: (candidate) => candidate,
    readdirSync: (dir) => (dir.toLowerCase() === releasesDir.toLowerCase() ? ['0.180.0-x86_64-pc-windows-msvc'] : []),
  })
  assert.deepEqual(resolved, { command: daemon, args: [], display: daemon })
})

check('cordis.patch.yml 改用宿主运行时启动 shim 且剥离原生 CLI 的 ELECTRON_RUN_AS_NODE', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  assert.equal(
    (patch.match(/command:\s*!!js\s*"process\.env\.DSH_NODE_EXECUTABLE \|\| process\.execPath"/g) || []).length,
    3,
    '三个 ACP provider 都应通过 !!js 指向宿主 Node/Electron',
  )
  assert.equal(
    (patch.match(/ELECTRON_RUN_AS_NODE:\s*"1"/g) || []).length,
    3,
    '三个 ACP provider 都应注入 ELECTRON_RUN_AS_NODE="1"',
  )
  assert.ok(!/^\s*command:\s*node\s*$/m.test(patch), '不应再硬编码依赖 PATH 里的 node')
  const shimSource = readFileSync(join(root, 'lib', 'shim.mjs'), 'utf8')
  const quotaSource = readFileSync(join(root, 'lib', 'quota.mjs'), 'utf8')
  const routesSource = readFileSync(join(root, 'lib', 'routes.mjs'), 'utf8')
  assert.ok(shimSource.includes('buildChildEnv(null)'))
  assert.ok(quotaSource.includes("buildChildEnv(null, { NO_COLOR: '1' })"))
  assert.ok(routesSource.includes("buildChildEnv(null, { NO_COLOR: '1' })"))
  assert.ok(routesSource.includes('cwd: homedir()'))
})

check('POSIX 回退目录：macOS pnpm / bun 与 nvm / fnm 版本目录（新版本优先）', () => {
  const dirent = (name, kind = 'dir') => ({
    name,
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  })
  const dirs = posixFallbackDirs('darwin', '/Users/dev', {
    readdirSync: (root) => {
      if (root === '/Users/dev/.nvm/versions/node') {
        return [dirent('v18.20.0'), dirent('v22.3.1'), dirent('v9.11.2'), dirent('v22.0.0-rc.1')]
      }
      if (root === '/Users/dev/.fnm/node-versions') return [dirent('v20.10.0', 'symlink')]
      if (root === '/Users/dev/Library/Application Support/fnm/node-versions') return [dirent('v21.0.0')]
      throw new Error('ENOENT')
    },
  })
  assert.ok(dirs.includes('/Users/dev/Library/pnpm'), 'macOS pnpm 全局 bin 目录')
  assert.ok(dirs.includes('/Users/dev/.bun/bin'), 'bun 全局 bin 目录')
  const newest = dirs.indexOf('/Users/dev/.nvm/versions/node/v22.3.1/bin')
  const older = dirs.indexOf('/Users/dev/.nvm/versions/node/v18.20.0/bin')
  assert.ok(newest !== -1 && older !== -1, 'nvm 各版本 bin 目录应被发现')
  assert.ok(newest < older, '新版本应排在旧版本之前')
  assert.ok(dirs.indexOf('/Users/dev/.nvm/versions/node/v9.11.2/bin') > older, '版本号按数值而不是字符串排序')
  const prerelease = dirs.indexOf('/Users/dev/.nvm/versions/node/v22.0.0-rc.1/bin')
  assert.ok(newest < prerelease && prerelease < older, '同版本号预发布排在正式版之后、旧大版本之前')
  assert.ok(dirs.includes('/Users/dev/.fnm/node-versions/v20.10.0/installation/bin'), 'fnm 安装目录（symlink 版本目录）')
  assert.ok(
    dirs.includes('/Users/dev/Library/Application Support/fnm/node-versions/v21.0.0/installation/bin'),
    'macOS 新版 fnm 默认目录',
  )
  // Windows 不产生 POSIX 回退目录
  assert.deepEqual(posixFallbackDirs('win32', 'C:\\Users\\dev'), [])
})

await checkAsync('terminateProcessTree：Windows 走 taskkill，POSIX 走 -pid TERM → 升级 SIGKILL 与同步 KILL', async () => {
  // Windows 路径
  const winCalls = []
  let winKilled = false
  await terminateProcessTree(
    { pid: 4321, kill: () => { winKilled = true } },
    {
      platform: 'win32',
      spawnSync: (cmd, args) => { winCalls.push([cmd, args]) },
    },
  )
  assert.deepEqual(winCalls, [['taskkill', ['/PID', '4321', '/T', '/F']]])
  assert.equal(winKilled, true)

  // POSIX 同步路径（process.on('exit')）直接发 SIGKILL 给 -pid
  const syncSignals = []
  await terminateProcessTree(
    { pid: 999, kill: () => {} },
    {
      platform: 'darwin',
      sync: true,
      kill: (pid, sig) => { syncSignals.push([pid, sig]) },
    },
  )
  assert.deepEqual(syncSignals, [[-999, 'SIGKILL']])

  // POSIX 异步路径：先 SIGTERM，不退则在 graceMs 后升级 SIGKILL
  const asyncSignals = []
  let alive = true
  const fakeChild = {
    pid: 777,
    exitCode: null,
    signalCode: null,
    on() {},
    off() {},
    kill() {},
  }
  await terminateProcessTree(fakeChild, {
    platform: 'linux',
    graceMs: 60,
    hardTimeoutMs: 60,
    kill: (pid, sig) => {
      if (sig === 0) {
        if (!alive) {
          const err = new Error('ESRCH')
          err.code = 'ESRCH'
          throw err
        }
        return
      }
      asyncSignals.push([pid, sig])
      if (sig === 'SIGKILL') alive = false
    },
  })
  assert.deepEqual(asyncSignals, [[-777, 'SIGTERM'], [-777, 'SIGKILL']])
})

check('本地 HTTP 验权：空 Host 拒绝，Origin/Referer 必须同 host:port', () => {
  const verify = (headers, method = 'GET') =>
    verifyLocalRequest(
      {
        method,
        headers: { host: '127.0.0.1:56458', 'sec-fetch-site': 'same-origin', ...headers },
        socket: { remoteAddress: '127.0.0.1' },
      },
      { requireJson: true },
    )
  assert.equal(verify({}).ok, true)
  assert.equal(verify({ host: '' }).ok, false)
  assert.equal(verify({ host: 'evil.example' }).ok, false)
  assert.equal(verify({ origin: 'http://localhost:3000' }).ok, false)
  assert.equal(verify({ referer: 'http://127.0.0.1:9999/x' }).ok, false)
  assert.equal(verify({ origin: 'http://127.0.0.1:56458' }).ok, true)
  assert.equal(verify({ referer: 'http://127.0.0.1:56458/x' }).ok, true)
  assert.equal(verify({ 'sec-fetch-site': 'cross-site' }).ok, false)
  assert.equal(verify({ 'content-type': 'application/json' }, 'POST').ok, true)
  assert.equal(verify({ 'content-type': 'application/json', origin: 'http://localhost:3000' }, 'POST').ok, false)
  assert.equal(verify({}, 'POST').ok, false)
})

check('Codex app-server RPC 状态机：初始化错误、握手与额度响应', () => {
  const sent = []
  let final = null
  const send = (value) => {
    sent.push(value)
  }
  const finish = (value) => {
    final = value
  }
  handleCodexQuotaRpcMessage({ id: 1, error: { message: 'boom init' } }, { send, finish })
  assert.deepEqual(final, { ok: false, error: 'boom init' })
  assert.equal(sent.length, 0)

  final = null
  handleCodexQuotaRpcMessage({ id: 1, result: {} }, { send, finish })
  assert.equal(final, null)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].method, 'initialized')
  assert.equal(sent[1].id, 2)
  assert.equal(sent[1].method, 'account/rateLimits/read')

  handleCodexQuotaRpcMessage({ method: 'account/rateLimits/updated', params: {} }, { send, finish })
  assert.equal(final, null)
  handleCodexQuotaRpcMessage({ id: 2, error: { message: 'authentication required' } }, { send, finish })
  assert.deepEqual(final, { ok: false, error: 'authentication required' })

  final = null
  const result = { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } }
  handleCodexQuotaRpcMessage({ id: 2, result }, { send, finish })
  assert.deepEqual(final, { ok: true, result })
  const normalized = normalizeCodexRateLimits(final.result)
  assert.equal(normalized.ok, true)
  assert.equal(normalized.groups[0].buckets[0].label, '5h')
})

await checkAsync('HTTP 路由：/events 按 callId 窗口隔离，/runs 不出 promptHead，/state 不泄全量 usage', async () => {
  const { mountStateRoutes, STATE_PATH, RUNS_PATH, EVENTS_PATH, ARCHIVE_PATH } = await import('../lib/routes.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-routes-'))
  const logFile = join(dir, 'live.log')
  const a1 = '10:00:00 [启动] agy pid=1'
  const a2 = '10:00:01 [工具] task-A'
  const b1 = '10:00:02 [启动] codex pid=2'
  const b2 = '10:00:03 [工具] task-B'
  const a3 = '10:00:04 [工具] task-A-late'
  writeFileSync(logFile, [a1, a2, b1, b2, a3].join('\n') + '\n')
  const startB = Buffer.byteLength([a1, a2].join('\n') + '\n')
  const runs = [
    {
      id: 'run-a', callId: 'call-a', sid: 'sess-a', liveOffset: 0, promptHead: 'secret prompt a',
      title: 'A', name: 'agy', engine: 'antigravity', startedAt: 1, mode: 'blocking',
    },
    {
      id: 'run-b', callId: 'call-b', sid: 'sess-b', liveOffset: startB, promptHead: 'secret prompt b',
      title: 'B', name: 'codex', engine: 'codex', startedAt: 2, mode: 'blocking',
    },
  ]
  const lookupRuns = [...runs]
  const fakeRuns = {
    // 模拟 active 只剩 run-a，run-b 已结束但在 recent 保留期（只通过 offsets()/locate() 可见）。
    list: (sid) => runs.filter((run) => run.id === 'run-a' && (sid === '' || run.sid === sid)),
    locate: (callId, sid) => lookupRuns.find((run) => run.callId === callId && run.sid === sid),
    offsets: () => lookupRuns.map((run) => run.liveOffset),
    listOutcomes: (sid) => (sid === '' || sid === 'sess-a'
      ? [{
          id: 'run-done', sid: 'sess-a', status: 'done', title: '已完成', name: 'agy-done',
          engine: 'codex', mode: 'blocking', conversationId: 'conv-done', endedAt: 99, promptHead: 'must-not-leak',
        }]
      : []),
    archiveDetail: ({ sid, childId }) => sid === 'sess-a' && childId === 'run-a'
      ? {
          sid,
          conversationId: 'conv-a',
          runs: [{ id: 'run-a', sid, status: 'done', title: 'A', engine: 'antigravity', conversationId: 'conv-a', prompt: '任务 A', reply: '结果 A', events: [] }],
        }
      : undefined,
  }
  const global = {
    enabled: true, engine: 'codex', permission: 'allow', models: [],
    usage: { 'sess-a': { runs: 2 }, 'sess-other': { runs: 9 } },
  }
  const store = {
    global: () => global,
    forSession: () => ({ enabled: true, engine: 'codex', permission: 'allow' }),
    usage: (sid) => ({ runs: sid === 'sess-a' ? 2 : 0 }),
  }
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
  const dispose = mountStateRoutes(ctx, {
    store,
    runs: fakeRuns,
    log: { warn() {}, info() {} },
    uiPatchRestartRequired: true,
  })
  const savedLogPath = process.env.ANTIGRAVITY_LIVE_LOG
  process.env.ANTIGRAVITY_LIVE_LOG = logFile
  try {
    const call = (handler, url) =>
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
        const req = {
          method: 'GET',
          url,
          headers: { host: '127.0.0.1:56458', 'sec-fetch-site': 'same-origin' },
          socket: { remoteAddress: '127.0.0.1' },
        }
        try {
          Promise.resolve(handler(req, res)).catch(reject)
        } catch (error) {
          reject(error)
        }
      })
    const scoped = await call(handlers[EVENTS_PATH], `/api/dsh-multi-subagent/events?sid=sess-a&callId=call-a&limit=100`)
    assert.equal(scoped.body.ok, true)
    assert.deepEqual(scoped.body.events, [a1, a2])
    assert.ok(!scoped.body.events.join('\n').includes('task-B'))
    const again = await call(
      handlers[EVENTS_PATH],
      `/api/dsh-multi-subagent/events?sid=sess-a&callId=call-a&offset=${scoped.body.offset}&limit=100`,
    )
    assert.deepEqual(again.body.events, [])
    const wrongSid = await call(handlers[EVENTS_PATH], `/api/dsh-multi-subagent/events?sid=sess-b&callId=call-a&limit=100`)
    assert.deepEqual(wrongSid.body.events, [])
    assert.equal(wrongSid.body.notReady, true)

    const list = await call(handlers[RUNS_PATH], '/api/dsh-multi-subagent/runs?sid=sess-a')
    assert.equal(list.body.ok, true)
    assert.equal(list.body.runs.length, 1)
    assert.equal(list.body.runs[0].id, 'run-a')
    assert.equal(list.body.runs[0].promptHead, undefined)
    assert.equal(list.body.outcomes.length, 1)
    assert.equal(list.body.outcomes[0].id, 'run-done')
    assert.equal(list.body.outcomes[0].status, 'done')
    assert.equal(list.body.outcomes[0].promptHead, undefined, 'outcomes 也要白名单裁剪')
    assert.equal(list.body.outcomes[0].conversationId, 'conv-done', 'outcomes 必须透传 conversationId')

    const archive = await call(handlers[ARCHIVE_PATH], `/api/dsh-multi-subagent/archive?sid=sess-a&childId=run-a`)
    assert.equal(archive.status, 200)
    assert.equal(archive.body.ok, true)
    assert.equal(archive.body.conversationId, 'conv-a')
    assert.equal(archive.body.runs.length, 1)
    assert.equal(archive.body.runs[0].id, 'run-a')
    const archiveWrongSid = await call(handlers[ARCHIVE_PATH], `/api/dsh-multi-subagent/archive?sid=sess-b&childId=run-a`)
    assert.equal(archiveWrongSid.status, 404, '归档按 sid 隔离')
    const archiveMissing = await call(handlers[ARCHIVE_PATH], `/api/dsh-multi-subagent/archive?sid=sess-a`)
    assert.equal(archiveMissing.status, 400, '缺少 childId 必须拒绝')

    const state = await call(handlers[STATE_PATH], '/api/dsh-multi-subagent/state?sid=sess-a')
    assert.equal(state.body.ok, true)
    assert.equal(state.body.global.usage, undefined)
    assert.equal(state.body.usage.runs, 2)
    assert.equal(state.body.uiPatchRestartRequired, true)

    // runTag 精确隔离并发交错的日志（即使偏移窗口无法区分先后写入）。
    writeFileSync(
      logFile,
      [
        '10:01:00 [启动] A1 [run:aaaaaa]',
        '10:01:01 [工具] B1 [run:bbbbbb]',
        '10:01:02 [工具] A2 [run:aaaaaa]',
        '10:01:03 [工具] B2 [run:bbbbbb]',
        '10:01:04 [工具] A3 [run:aaaaaa]',
        '',
      ].join('\n'),
    )
    fakeRuns.locate = (callId, sid) =>
      callId === 'tag-a' && sid === 'sess-a'
        ? { id: 'tag-run', callId: 'tag-a', sid: 'sess-a', runTag: 'aaaaaa', liveOffset: 0 }
        : undefined
    const tagged = await call(handlers[EVENTS_PATH], '/api/dsh-multi-subagent/events?sid=sess-a&callId=tag-a&limit=100')
    assert.deepEqual(tagged.body.events, ['10:01:00 [启动] A1', '10:01:02 [工具] A2', '10:01:04 [工具] A3'])
    assert.ok(!tagged.body.events.join('\n').includes('[run:'))
    const afterFirst = readFileSync(logFile, 'utf8') + '10:01:05 [工具] A4 [run:aaaaaa]\n'
    writeFileSync(logFile, afterFirst)
    const incremental = await call(
      handlers[EVENTS_PATH],
      `/api/dsh-multi-subagent/events?sid=sess-a&callId=tag-a&limit=100&offset=${tagged.body.offset}`,
    )
    assert.deepEqual(incremental.body.events, ['10:01:05 [工具] A4'], '增量轮询只返回新增行且不得被回退重扫污染')
    assert.equal(incremental.body.reset, false, '增量轮询不得触发 reset 全文重传')
    const unscoped = await call(handlers[EVENTS_PATH], '/api/dsh-multi-subagent/events?limit=100')
    assert.deepEqual(unscoped.body.events, [])
    assert.equal(unscoped.body.notReady, true)
  } finally {
    if (savedLogPath === undefined) delete process.env.ANTIGRAVITY_LIVE_LOG
    else process.env.ANTIGRAVITY_LIVE_LOG = savedLogPath
    dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('权限不指定：设置存储接受 unspecified，HTTP 路由接受并拒绝非法值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-perm-unspecified-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { createStore } = await import('../index.js')
    const store = createStore({ warn() {}, info() {} })
    const updated = store.update({ permission: 'unspecified' }, 'sess-perm')
    assert.equal(updated.permission, 'unspecified')
    assert.equal(store.forSession('sess-perm').permission, 'unspecified')
    assert.equal(loadSettings().permission, 'unspecified')
    const afterInvalid = store.update({ permission: 'bogus' }, 'sess-perm')
    assert.equal(afterInvalid.permission, 'unspecified', '非法 permission 不得写回或改变 unspecified')
    assert.equal(loadSettings().permission, 'unspecified')

    const { mountStateRoutes, STATE_PATH } = await import('../lib/routes.mjs')
    const recorded = []
    const current = {
      enabled: true,
      engine: 'antigravity',
      permission: 'allow',
      model: 'follow',
      promptPreset: 'balanced',
      customPrompt: '',
      models: [],
    }
    const fakeStore = {
      global: () => current,
      forSession: () => current,
      usage: () => ({ runs: 0, toolCalls: 0, tokens: 0, seconds: 0 }),
      update: (patch, sid) => {
        recorded.push({ patch, sid })
        return { ...current, ...patch }
      },
    }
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
    const dispose = mountStateRoutes(ctx, {
      store: fakeStore,
      runs: { list: () => [], offsets: () => [] },
      log: { warn() {}, info() {} },
    })
    const post = (payload) =>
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
        const req = Readable.from([Buffer.from(JSON.stringify(payload))])
        req.method = 'POST'
        req.url = STATE_PATH
        req.headers = {
          host: '127.0.0.1:56458',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        }
        req.socket = { remoteAddress: '127.0.0.1' }
        try {
          Promise.resolve(handlers[STATE_PATH](req, res)).catch(reject)
        } catch (error) {
          reject(error)
        }
      })
    try {
      const accepted = await post({ sid: 'sess-perm', permission: 'unspecified' })
      assert.equal(accepted.status, 200)
      assert.equal(accepted.body.ok, true)
      assert.deepEqual(recorded, [{ patch: { permission: 'unspecified' }, sid: 'sess-perm' }])
      const rejected = await post({ sid: 'sess-perm', permission: 'bogus' })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.error, 'invalid-permission')
      assert.equal(recorded.length, 1)
    } finally {
      dispose?.()
    }
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('HTTP 路由：未实际写入分类补丁时不提示重启', async () => {
  const { mountStateRoutes, STATE_PATH } = await import('../lib/routes.mjs')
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
  const dispose = mountStateRoutes(ctx, {
    store: { global: () => ({ enabled: true, usage: {} }), usage: () => null },
    runs: {},
    log: { warn() {}, info() {} },
  })
  try {
    const body = await new Promise((resolve, reject) => {
      const res = {
        statusCode: 0,
        setHeader() {},
        end(chunk) {
          try {
            resolve(JSON.parse(String(chunk)))
          } catch (error) {
            reject(error)
          }
        },
      }
      const req = {
        method: 'GET',
        url: '/api/dsh-multi-subagent/state',
        headers: { host: '127.0.0.1:56458', 'sec-fetch-site': 'same-origin' },
        socket: { remoteAddress: '127.0.0.1' },
      }
      Promise.resolve(handlers[STATE_PATH](req, res)).catch(reject)
    })
    assert.equal(body.ok, true)
    assert.equal(body.uiPatchRestartRequired, false)
  } finally {
    dispose?.()
  }
})

await checkAsync('首次安装欢迎状态：确认后持久化，写盘失败保持待确认', async () => {
  const { WELCOME_VERSION, createWelcomeStore, readWelcomeStatus } = await import('../lib/welcome.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-welcome-'))
  const warnings = []
  const log = { warn: (message) => warnings.push(String(message)) }
  try {
    const file = join(dir, 'welcome.json')
    assert.equal(readWelcomeStatus(file).pending, true, '没有标记文件的新装应弹出欢迎窗')
    let now = 1700000000000
    const store = createWelcomeStore({ file, log, now: () => now })
    assert.equal(store.status().pending, true)
    const first = store.acknowledge()
    assert.deepEqual(first, { pending: false, changed: true, acknowledgedAt: now })
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.version, WELCOME_VERSION)
    assert.equal(record.seen, true)
    assert.equal(record.acknowledgedAt, now)
    now += 5000
    assert.deepEqual(
      store.acknowledge(),
      { pending: false, changed: false, acknowledgedAt: 1700000000000 },
      '重复确认应幂等，不改写 acknowledgedAt',
    )
    assert.equal(createWelcomeStore({ file, log }).status().pending, false, '重启后从磁盘读到已读')
    assert.equal(readWelcomeStatus(file, { log }).pending, false)

    writeFileSync(file, JSON.stringify({ version: 1, seen: false }))
    assert.equal(readWelcomeStatus(file, { log }).pending, true, '显式重置后重新提示')
    writeFileSync(file, '{broken')
    const before = warnings.length
    assert.equal(readWelcomeStatus(file, { log }).pending, false, '损坏文件按已读处理，避免每次启动弹窗')
    assert.ok(warnings.length > before)
    rmSync(file)
    assert.equal(readWelcomeStatus(file).pending, true, '删除标记文件可重新触发')

    // 写盘失败不能把内存态标成已读，也不能把用户锁在一个关不掉的窗口里。
    const blockedDir = join(dir, 'blocked')
    mkdirSync(blockedDir)
    const pending = createWelcomeStore({ file: join(blockedDir, 'welcome.json'), log })
    assert.equal(pending.status().pending, true)
    rmSync(blockedDir, { recursive: true, force: true })
    writeFileSync(blockedDir, 'not a directory')
    assert.throws(() => pending.acknowledge())
    assert.equal(pending.status().pending, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('HTTP 路由：/welcome 仅限本机同源 JSON 请求，确认后重启仍为已读', async () => {
  const { mountStateRoutes, WELCOME_PATH } = await import('../lib/routes.mjs')
  const { createWelcomeStore } = await import('../lib/welcome.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-welcome-routes-'))
  const file = join(dir, 'welcome.json')
  const warnings = []
  const disposers = []
  const mount = (welcome) => {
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
    const dispose = mountStateRoutes(ctx, {
      store: { global: () => ({ enabled: true }), usage: () => null, forSession: () => ({}) },
      runs: {},
      welcome,
      log: { warn: (message) => warnings.push(String(message)), info() {} },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    return handlers
  }
  const request = (handler, { method = 'GET', body, headers = {}, remoteAddress = '127.0.0.1' } = {}) =>
    new Promise((resolve, reject) => {
      const res = {
        statusCode: 0,
        headers: {},
        setHeader(name, value) {
          this.headers[String(name).toLowerCase()] = value
        },
        end(chunk) {
          try {
            const raw = chunk === undefined ? '' : String(chunk)
            resolve({ status: this.statusCode, body: raw === '' ? null : JSON.parse(raw), raw, headers: this.headers })
          } catch (error) {
            reject(error)
          }
        },
      }
      const req = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')])
      Object.assign(req, {
        method,
        url: WELCOME_PATH,
        headers: {
          host: '127.0.0.1:56458',
          'sec-fetch-site': 'same-origin',
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        socket: { remoteAddress },
      })
      try {
        Promise.resolve(handler(req, res)).catch(reject)
      } catch (error) {
        reject(error)
      }
    })
  try {
    const first = mount(createWelcomeStore({ file, log: { warn() {} } }))
    const initial = await request(first[WELCOME_PATH])
    assert.equal(initial.status, 200)
    assert.deepEqual(initial.body, { ok: true, pending: true, acknowledgedAt: 0 })
    assert.equal(initial.headers['cache-control'], 'no-store')

    const forbidden = await request(first[WELCOME_PATH], { remoteAddress: '10.0.0.8' })
    assert.equal(forbidden.status, 403)
    const crossOrigin = await request(first[WELCOME_PATH], { headers: { origin: 'http://evil.example' } })
    assert.equal(crossOrigin.status, 403)
    const notJson = await request(first[WELCOME_PATH], { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } })
    assert.equal(notJson.status, 415)
    const nullOrigin = await request(first[WELCOME_PATH], { method: 'POST', body: '{}', headers: { origin: 'null' } })
    assert.equal(nullOrigin.status, 403)
    const wrongMethod = await request(first[WELCOME_PATH], { method: 'DELETE' })
    assert.equal(wrongMethod.status, 405)
    const badJson = await request(first[WELCOME_PATH], { method: 'POST', body: '{' })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.body.error, 'bad-json')
    const notObject = await request(first[WELCOME_PATH], { method: 'POST', body: '[]' })
    assert.equal(notObject.status, 400)
    assert.equal(notObject.body.error, 'not-an-object')

    const ack = await request(first[WELCOME_PATH], { method: 'POST', body: '{}' })
    assert.equal(ack.status, 200)
    assert.equal(ack.body.ok, true)
    assert.equal(ack.body.pending, false)
    assert.equal(ack.body.changed, true)
    assert.ok(Number.isInteger(ack.body.acknowledgedAt) && ack.body.acknowledgedAt > 0)
    const after = await request(first[WELCOME_PATH])
    assert.equal(after.body.pending, false)

    // 重新挂载并从磁盘重建 store = 重启 DSH 后仍不再弹。
    const restarted = mount(createWelcomeStore({ file, log: { warn() {} } }))
    const reloaded = await request(restarted[WELCOME_PATH])
    assert.equal(reloaded.status, 200)
    assert.equal(reloaded.body.pending, false)
    const repeat = await request(restarted[WELCOME_PATH], { method: 'POST', body: '{}' })
    assert.equal(repeat.body.ok, true)
    assert.equal(repeat.body.pending, false)
    assert.equal(repeat.body.changed, false)

    const failing = mount({
      status: () => ({ pending: true, acknowledgedAt: 0 }),
      acknowledge() {
        throw new Error('disk full at C:\\secret\\welcome.json')
      },
    })
    const failed = await request(failing[WELCOME_PATH], { method: 'POST', body: '{}' })
    assert.equal(failed.status, 500)
    assert.deepEqual(failed.body, { ok: false, error: 'persist-failed' })
    assert.ok(!failed.raw.includes('secret'), '错误响应不得泄露本机路径')
    assert.equal(warnings.length > 0, true)

    // 旧调用方未传 welcome 时安全降级为已读，不误弹。
    const fallback = mount(undefined)
    const fallbackStatus = await request(fallback[WELCOME_PATH])
    assert.equal(fallbackStatus.status, 200)
    assert.equal(fallbackStatus.body.pending, false)
  } finally {
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
        /* ignore */
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

check('欢迎弹窗：root 浮层注册、仓库/Issue 链接、可访问性与服务端接线', () => {
  assert.ok(pkg.files.includes('lib/welcome.mjs'), '新模块必须进 npm 发布文件清单')
  assert.ok(client.includes("const WELCOME_URL = '/api/dsh-multi-subagent/welcome'"))
  assert.ok(client.includes("const WELCOME_REPO_URL = 'https://github.com/songzijiang/dsh-multi-subagent'"))
  assert.ok(client.includes("const WELCOME_ISSUES_URL = 'https://github.com/songzijiang/dsh-multi-subagent/issues'"))
  assert.ok(client.includes("ctx.slots.inject('shell.overlay'"))
  assert.ok(client.includes("id: 'multi-subagent-welcome'"))
  assert.ok(client.includes("role: 'dialog'"))
  assert.ok(client.includes("'aria-modal': true"))
  assert.ok(client.includes("'aria-labelledby': 'dsh-subagent-welcome-title'"))
  assert.ok(client.includes("'aria-describedby': 'dsh-subagent-welcome-desc'"))
  assert.ok(client.includes("WebkitAppRegion: 'no-drag'"))
  assert.ok(client.includes("pointerEvents: 'auto'"))
  assert.ok(client.includes('document.addEventListener(\'keydown\', onKeyDown, true)'))
  assert.ok(client.includes("event.key === 'Escape'"))
  assert.ok(client.includes('welcomeDoneInPage = true'))
  assert.ok(client.includes('event.button === 0'))
  assert.ok(client.includes("maxHeight: 'min(660px, 100%)'"))
  assert.ok(client.includes('关闭后不再自动弹出'))
  assert.ok(!client.includes('--dsw-alias-label-on-brand'), '不得依赖 DSH 未公开的 --dsw-alias-label-on-brand')
  const primaryStart = client.indexOf('primaryBtn: {')
  const primaryEnd = client.indexOf('},', primaryStart)
  assert.ok(primaryStart > 0 && primaryEnd > primaryStart, '未找到欢迎弹窗主按钮样式')
  const primaryBlock = client.slice(primaryStart, primaryEnd)
  assert.ok(!primaryBlock.includes('background: tokens.accent'), '主按钮不得用实心 brand-primary 背景叠固定白字')
  assert.ok(
    primaryBlock.includes('color: tokens.accent') && primaryBlock.includes('color-mix('),
    '主按钮应使用 accent 淡底 + accent 文字保证深浅主题可读',
  )
  const host = readFileSync(join(root, 'index.js'), 'utf8')
  assert.ok(host.includes("import { createWelcomeStore } from './lib/welcome.mjs'"))
  assert.ok(host.includes('const welcome = createWelcomeStore({ log })'))
  assert.ok(host.includes('mountStateRoutes(ctx, { store, runs, welcome, log, uiPatchRestartRequired, cliManager })'))
  const routes = readFileSync(join(root, 'lib', 'routes.mjs'), 'utf8')
  assert.ok(routes.includes("export const WELCOME_PATH = '/api/dsh-multi-subagent/welcome'"))
  assert.ok(routes.includes('welcomeStore.acknowledge()'))
})

check('欢迎弹窗：client apply 冒烟注册到 shell.overlay', () => {
  let definition = null
  const savedWindow = globalThis.window
  const savedFetch = globalThis.fetch
  globalThis.window = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  }
  globalThis.fetch = async () => {
    throw new Error('offline smoke')
  }
  try {
    new Function(client)()
    assert.equal(definition?.id, 'dsh-multi-subagent')
    const React = {
      createElement() {},
      useEffect() {},
      useState(value) {
        return [value, () => {}]
      },
      useRef(value) {
        return { current: value }
      },
      useCallback(fn) {
        return fn
      },
      Fragment: 'Fragment',
    }
    const api = definition.factory((id) => (id === 'react' ? React : undefined))
    const registrations = []
    const resourceProviders = []
    const tabDefinitions = []
    const ctx = {
      get(name) {
        if (name === 'resources') {
          return { register(provider) { resourceProviders.push(provider); return () => {} } }
        }
        if (name === 'sidebarRightTabs') {
          return { register(definition) { tabDefinitions.push(definition); return () => {} } }
        }
        return undefined
      },
      effect(callback) {
        return callback()
      },
      slots: {
        inject(name, callback) {
          return callback()
        },
        register(options, Component) {
          registrations.push({ options, Component })
          return () => {}
        },
      },
    }
    api.apply(ctx)
    const welcome = registrations.find(
      (entry) => entry.options?.name === 'shell.overlay' && entry.options?.id === 'multi-subagent-welcome',
    )
    assert.ok(welcome, 'client apply 必须把欢迎弹窗注册到 shell.overlay')
    assert.equal(typeof welcome.Component, 'function')
    assert.equal(resourceProviders.length, 1)
    assert.equal(resourceProviders[0].protocol, 'extsubagent')
    assert.equal(tabDefinitions.length, 1)
    assert.equal(tabDefinitions[0].kind, 'dsh-multi-subagent-extsubagent')
    assert.deepEqual(tabDefinitions[0].patterns, ['dsh-resource://extsubagent/**'])
    assert.equal(tabDefinitions[0].canOpen('dsh-resource://extsubagent/run/child-1?sid=s1'), true)
    assert.equal(tabDefinitions[0].canOpen('dsh-resource://subagentchat/session/x'), false)
    assert.ok(registrations.some((entry) =>
      entry.options?.name === 'sidebar.right.pane.tab' && entry.options?.key === 'dsh-multi-subagent.extsubagent'))
    assert.ok(registrations.some((entry) =>
      entry.options?.name === 'sidebar.right.pane.tab.title' && entry.options?.key === 'dsh-multi-subagent.extsubagent'))
    assert.ok(client.includes("'data-subagent-open-viewer'") || client.includes("'data-subagent-open-viewer': ''"))
    assert.ok(client.includes('extSubagentContinuePrompt'))
  } finally {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  }
})

await checkAsync('outcome store：持久化、损坏容错、首次终局锁定与上限淘汰', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-outcomes-'))
  try {
    const file = join(dir, 'outcomes.json')
    const store = createOutcomeStore({ file, log: { warn() {} }, limit: 3, now: () => 1000 })
    assert.equal(store.finish('a', 'done', { sid: 's1', title: 'A', name: 'agy-a', engine: 'codex', mode: 'blocking', endedAt: 1 }), true)
    assert.equal(store.finish('a', 'failed', { sid: 's1' }), false, '首次终局锁定')
    store.finish('b', 'failed', { sid: 's1', title: 'B', endedAt: 2 })
    store.finish('c', 'canceled', { sid: 's2', title: 'C', endedAt: 3 })
    store.finish('d', 'done', { sid: 's2', title: 'D', endedAt: 4 })
    assert.equal(store.size, 3)
    assert.deepEqual(store.list().map((entry) => entry.id).sort(), ['b', 'c', 'd'])
    assert.equal(store.get('a'), undefined, '超上限时淘汰最早的终局')
    assert.equal(store.list('s2').length, 2)

    const floorFile = join(dir, 'floor.json')
    const floorStore = createOutcomeStore({ file: floorFile, limit: 21 })
    for (let i = 0; i < 30; i += 1) {
      floorStore.finish('s1-' + i, 'done', { sid: 's1', title: 'S1', endedAt: i + 1 })
    }
    floorStore.finish('s2-0', 'done', { sid: 's2', title: 'S2', endedAt: 100 })
    assert.equal(floorStore.size, 21)
    assert.equal(floorStore.list('s2').length, 1, '单会话刷屏不得淘汰其他会话的全部摘要')

    const loaded = createOutcomeStore({ file })
    assert.equal(loaded.size, 3)
    assert.deepEqual(loaded.list('s1').map((entry) => entry.id), ['b'])
    assert.equal(loaded.get('b').status, 'failed')

    writeFileSync(file, '{not json')
    const broken = createOutcomeStore({ file, log: { warn() {} } })
    assert.equal(broken.size, 0, '损坏文件不应抛错或带入脏记录')
    assert.equal(broken.finish('x', 'canceled', { sid: 's' }), true)
    assert.ok(readFileSync(file, 'utf8').includes('"x"'))
    assert.ok(readdirSync(dir).some((name) => name.startsWith('outcomes.json.corrupt-')), '覆盖损坏文件前必须备份')
    const futureFile = join(dir, 'future-outcomes.json')
    const futureBody = '{"version":9,"entries":[]}'
    writeFileSync(futureFile, futureBody, 'utf8')
    const futureStore = createOutcomeStore({ file: futureFile, log: { warn() {} } })
    assert.equal(futureStore.finish('future-x', 'done', { sid: 's' }), true)
    assert.equal(readFileSync(futureFile, 'utf8'), futureBody, '高版本 outcomes 不得被降级覆盖')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('createRuns：终态跨重启、手动终止立即记录且幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-runs-outcomes-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { createRuns } = await import('../index.js')
    const runs = createRuns({ warn() {}, info() {} })
    const activation = (id) => ({ childId: id, name: `agy-${id}`, dispose: async () => {}, result: new Promise(() => {}) })

    runs.add(activation('done-1'), 's1', 'call-1', { title: '完成一', engine: 'codex', mode: 'blocking' })
    assert.equal(runs.finish('done-1', 'done'), true)
    assert.equal(runs.finish('done-1', 'failed'), false)
    assert.equal(runs.list('s1').length, 0)
    assert.equal(runs.listOutcomes('s1')[0].status, 'done')
    assert.equal(runs.listOutcomes('s1')[0].title, '完成一')
    assert.equal(runs.listOutcomes('other').length, 0)

    runs.add(activation('kill-1'), 's1', 'call-2', { title: '终止一', engine: 'codex', mode: 'blocking' })
    assert.equal(runs.killById('kill-1', 's1').found, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(runs.listOutcomes('s1').find((entry) => entry.id === 'kill-1').status, 'canceled')
    assert.equal(runs.finish('kill-1', 'done'), false, '手动终止后晚到的 done 不能覆盖')

    runs.add(activation('clear-1'), 's1', 'call-3', { title: '卸载时仍在跑', engine: 'codex', mode: 'async' })
    await runs.clear()
    assert.equal(runs.listOutcomes('s1').find((entry) => entry.id === 'clear-1').status, 'canceled')

    const reloaded = createRuns({ warn() {}, info() {} })
    assert.deepEqual(reloaded.listOutcomes('s1').map((entry) => entry.id).sort(), ['clear-1', 'done-1', 'kill-1'])
    assert.equal(reloaded.listOutcomes('s1').find((entry) => entry.id === 'done-1').status, 'done')

    let leaseReleased = 0
    let leaseFinished = 0
    let cancelledRun
    runs.add(activation('lease-early'), 's1', 'call-lease', {
      title: '启动期租约', engine: 'codex', mode: 'blocking', conversationId: 'conv-lease-early',
      releaseConversationLease: () => { leaseReleased += 1 },
      finishConversation: async (run) => {
        leaseFinished += 1
        cancelledRun = run
        if (run) run.conversationId = ''
      },
      finishConversationSync: () => { leaseFinished += 1 },
    })
    assert.equal(typeof runs.get('lease-early').finishConversation, 'function', '绑定必须随 runs.add 立即生效')
    assert.equal(runs.killById('lease-early', 's1').found, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(leaseFinished >= 1, '取消路径不得在回滚绑定前空跑')
    assert.equal(cancelledRun && cancelledRun.id, 'lease-early', '清理闭包必须收到当前运行对象以清除失效会话 ID')
    assert.equal(runs.archiveDetail({ sid: 's1', childId: 'lease-early' }).runs[0].conversationId, undefined)
    assert.equal(runs.get('lease-early'), undefined)

    const deleteOutcomes = join(dir, 'multi-subagent-outcomes.json')
    rmSync(deleteOutcomes, { force: true })
    const archiveMerged = createRuns({ warn() {}, info() {} })
    assert.ok(archiveMerged.listOutcomes('s1').some((entry) => entry.id === 'done-1'), 'outcomes 丢失时仍由归档补齐查看入口')
    runs.add(activation('perm-1'), 's1', 'call-perm', {
      title: '权限继承',
      engine: 'codex',
      mode: 'blocking',
      permission: 'allow',
    })
    assert.equal(runs.get('perm-1').permission, 'allow')
    runs.remove('perm-1')

    // A1：运行归档与按 conversation_id 聚合（含活跃运行合并）。
    runs.add(activation('arch-1'), 's1', 'call-arch-1', {
      title: '归档一',
      engine: 'codex',
      mode: 'blocking',
      conversationId: 'conv-arch',
      permission: 'allow',
      model: 'gpt-5-codex',
      effort: 'high',
      prompt: '任务一',
    })
    runs.add(activation('arch-2'), 's1', 'call-arch-2', {
      title: '归档二',
      engine: 'codex',
      mode: 'blocking',
      conversationId: 'conv-arch',
      permission: 'reject',
      model: 'gpt-5-codex',
      effort: 'low',
      prompt: '任务二',
    })
    assert.equal(runs.finish('arch-1', 'done', { reply: '回复一' }), true)
    assert.equal(runs.finish('arch-2', 'failed', {
      reply: '部分输出',
      diagnosis: { code: 'EMPTY_OUTPUT', summary: '没有输出', fixes: ['重试'] },
    }), true)
    runs.add(activation('arch-3'), 's1', 'call-arch-3', {
      title: '进行中',
      engine: 'codex',
      mode: 'blocking',
      conversationId: 'conv-arch',
      permission: 'reject',
      prompt: '任务三',
    })
    const detail = runs.archiveDetail({ sid: 's1', childId: 'arch-1' })
    assert.ok(detail, '归档详情应可查')
    assert.equal(detail.conversationId, 'conv-arch')
    assert.deepEqual(detail.runs.map((item) => item.id).sort(), ['arch-1', 'arch-2', 'arch-3'])
    const archivedOne = detail.runs.find((item) => item.id === 'arch-1')
    assert.equal(archivedOne.prompt, '任务一')
    assert.equal(archivedOne.reply, '回复一')
    assert.equal(archivedOne.model, 'gpt-5-codex')
    assert.equal(archivedOne.effort, 'high')
    assert.equal(archivedOne.permission, 'allow')
    assert.equal(archivedOne.status, 'done')
    const archivedTwo = detail.runs.find((item) => item.id === 'arch-2')
    assert.equal(archivedTwo.reply, '部分输出')
    assert.equal(archivedTwo.diagnosis.code, 'EMPTY_OUTPUT')
    assert.equal(detail.runs.find((item) => item.id === 'arch-3').status, 'running', '活跃运行合并到同一会话时间线')
    assert.equal(runs.archiveDetail({ sid: 'other', childId: 'arch-1' }), undefined, '归档按 sid 隔离')
    assert.equal(runs.archiveDetail({ sid: 's1', childId: 'missing' }), undefined)
    runs.remove('arch-3')

    // 生产时序：delegate 先 runs.remove，再把元数据随 meta 交给 finish；归档仍须完整。
    runs.add(activation('removed-1'), 's1', 'call-removed', {
      title: '移除后完成', engine: 'codex', mode: 'blocking', conversationId: 'conv-removed',
      permission: 'allow', model: 'gpt-5-codex', effort: 'low', prompt: '先移除再完成',
    })
    runs.remove('removed-1')
    assert.equal(runs.finish('removed-1', 'done', {
      sid: 's1', title: '移除后完成', name: 'agy-removed-1', engine: 'codex', mode: 'blocking',
      conversationId: 'conv-removed', permission: 'allow', model: 'gpt-5-codex', effort: 'low',
      prompt: '先移除再完成', reply: '迟到但已归档', startedAt: 1234, runTag: 'abc123', liveOffset: -1,
    }), true)
    const removed = runs.archiveDetail({ sid: 's1', childId: 'removed-1' })
    assert.ok(removed, '先 remove 再 finish 仍须归档')
    assert.equal(removed.runs[0].prompt, '先移除再完成')
    assert.equal(removed.runs[0].reply, '迟到但已归档')
    assert.equal(removed.runs[0].model, 'gpt-5-codex')
    assert.equal(removed.runs[0].startedAt, 1234)

    // 手动终止路径：dispose/recordCanceled 必须先写归档，且后续终态不能覆盖。
    runs.add(activation('kill-arch'), 's1', 'call-kill', {
      title: '终止归档', engine: 'codex', mode: 'blocking', conversationId: 'conv-kill',
      permission: 'allow', model: 'gpt-5-codex', effort: 'low', prompt: '终止前的任务',
    })
    assert.equal(runs.killById('kill-arch', 's1').found, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const killed = runs.archiveDetail({ sid: 's1', childId: 'kill-arch' })
    assert.ok(killed, '手动终止后仍应可查归档')
    assert.equal(killed.runs[0].status, 'canceled')
    assert.equal(killed.runs[0].prompt, '终止前的任务')
    assert.equal(killed.runs[0].model, 'gpt-5-codex')
    assert.equal(runs.finish('kill-arch', 'done', { sid: 's1' }), false, '手动终止后晚到的 done 不能覆盖归档')
    const killedAfter = runs.archiveDetail({ sid: 's1', childId: 'kill-arch' })
    assert.equal(killedAfter.runs[0].status, 'canceled')
    assert.equal(killedAfter.runs[0].prompt, '终止前的任务', '晚到终态不得清空归档详情')

    // 终态 outcomes 与归档聚合：同一 conversation 中只有 outcomes、没有归档的旧轮次也要出现。
    const outcomesPath = join(dir, 'multi-subagent-outcomes.json')
    const outcomesRaw = JSON.parse(readFileSync(outcomesPath, 'utf8'))
    outcomesRaw.outcomes.push({
      id: 'legacy-in-conv', sid: 's1', status: 'done', title: '旧历史', name: 'old', engine: 'codex',
      mode: 'blocking', conversationId: 'conv-arch', endedAt: 50,
    })
    writeFileSync(outcomesPath, JSON.stringify(outcomesRaw), 'utf8')
    const mergedRuns = createRuns({ warn() {}, info() {} })
    const mergedDetail = mergedRuns.archiveDetail({ sid: 's1', childId: 'arch-1' })
    assert.ok(mergedDetail.runs.some((item) => item.id === 'legacy-in-conv'), '同会话的 outcomes 旧记录应补入聚合')

    // 过程事件按 runTag 过滤并写入归档。
    const savedLiveEnv = process.env.MULTI_SUBAGENT_LIVE_LOG
    process.env.MULTI_SUBAGENT_LIVE_LOG = join(dir, 'events.log')
    try {
      const beforeRun = '10:00:00 [启动] other-task [run:bbbbbb]\n10:00:00 [工具] othering [run:bbbbbb]\n'
      const runOffset = Buffer.byteLength(beforeRun)
      writeFileSync(
        process.env.MULTI_SUBAGENT_LIVE_LOG,
        beforeRun + [
          '10:00:01 [启动] ours [run:cccccc]',
          '10:00:02 [退出] code=0 [run:cccccc]',
          '',
        ].join('\n'),
        'utf8',
      )
      runs.add(activation('ev-1'), 's1', 'call-ev', {
        title: '事件归档', engine: 'codex', mode: 'blocking', conversationId: 'conv-ev',
        permission: 'reject', prompt: '事件任务', runTag: 'cccccc', liveOffset: runOffset,
      })
      assert.equal(runs.finish('ev-1', 'done', { reply: '完成' }), true)
      const evDetail = runs.archiveDetail({ sid: 's1', childId: 'ev-1' })
      const evEvents = evDetail.runs[0].events || []
      assert.ok(evEvents.some((line) => line.includes('ours')), '归档应包含本次运行的事件')
      assert.ok(evEvents.every((line) => !line.includes('other-task')), '归档不得混入其他 runTag 的事件')
      assert.equal(evDetail.runs[0].eventsTruncated, false, '从非零运行起点读取不应误报截断')

      // 模拟滚动后旧 offset 仍小于新文件长度（size 判据失效）：必须按 runTag 回退全文件扫描。
      const rotatedOffset = Buffer.byteLength('10:00:00 [启动] old [run:eeeeee]\n' + 'x'.repeat(128) + '\n')
      const oursStart = '10:00:01 [启动] ours-rot [run:dddddd]\n'
      runs.add(activation('ev-rot'), 's1', 'call-ev-rot', {
        title: '滚动归档', engine: 'codex', mode: 'blocking', conversationId: 'conv-ev-rot',
        permission: 'reject', prompt: '滚动任务', runTag: 'dddddd', liveOffset: rotatedOffset,
      })
      writeFileSync(
        process.env.MULTI_SUBAGENT_LIVE_LOG,
        oursStart + 'y'.repeat(rotatedOffset + 64) + '\n10:00:02 [退出] code=0 [run:dddddd]\n',
        'utf8',
      )
      assert.equal(runs.finish('ev-rot', 'done', { reply: '完成' }), true)
      const rotDetail = runs.archiveDetail({ sid: 's1', childId: 'ev-rot' })
      const rotEvents = rotDetail.runs[0].events || []
      assert.ok(rotEvents.some((line) => line.includes('ours-rot')), '滚动后应找回被前移的启动行')
      assert.ok(rotEvents.some((line) => line.includes('[退出]')), '滚动后应包含退出行')
      assert.equal(rotDetail.runs[0].eventsTruncated, false, '找回启动行后不得误报截断')
    } finally {
      if (savedLiveEnv === undefined) delete process.env.MULTI_SUBAGENT_LIVE_LOG
      else process.env.MULTI_SUBAGENT_LIVE_LOG = savedLiveEnv
    }

    assert.equal(runs.finish('start-failed-test', 'failed', {
      sid: 's1', title: '启动失败', engine: 'codex', mode: 'blocking',
      conversationId: 'conv-start-fail', archiveOnly: true,
    }), true)
    assert.ok(!runs.listOutcomes('s1').some((entry) => entry.id === 'start-failed-test'), 'archiveOnly 记录不得泄漏进 outcomes')
    assert.ok(runs.archiveDetail({ sid: 's1', childId: 'start-failed-test' }), 'archiveOnly 记录仍可供归档查看器使用')

    // 卸载清理：clear() 里通过 recordCanceled 写归档。
    runs.add(activation('clear-arch'), 's1', 'call-clear', {
      title: '卸载归档', engine: 'codex', mode: 'blocking', conversationId: 'conv-clear',
      permission: 'allow', prompt: '卸载前任务', model: 'gpt-5-codex',
    })
    await runs.clear()
    const cleared = runs.archiveDetail({ sid: 's1', childId: 'clear-arch' })
    assert.ok(cleared, 'clear() 后应可查归档')
    assert.equal(cleared.runs[0].status, 'canceled')
    assert.equal(cleared.runs[0].prompt, '卸载前任务')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

check('live-log 任务事件：TASK_LINE_LIMIT=20000 完整保留，思考仍按 2000 截断，summarizeEvents 跳过任务行', () => {
  assert.equal(TASK_LINE_LIMIT, 20000)
  // promptTextOf：纯函数提取 ACP prompt 文本块
  assert.equal(
    promptTextOf([
      { type: 'text', text: '第一段任务' },
      { type: 'image', data: 'ignored' },
      { type: 'text', text: '' },
      { type: 'text', text: '第二段任务' },
      null,
    ]),
    '第一段任务\n第二段任务',
  )
  assert.equal(promptTextOf([]), '')
  assert.equal(promptTextOf(null), '')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-live-'))
  try {
    const logFile = join(dir, 'live.log')
    const live = createLiveLog({ path: logFile, enabled: true })
    const longTaskBody = `${'甲'.repeat(4500)} 包含伪装 [工具] fake [用量] 999 / 1000 [退出] 用时 88s 密钥 sk-ant-api03-abcdefghijklmnopqrstuvwxyz 结尾`
    live.event('任务', longTaskBody)
    live.event('任务', '乙'.repeat(25000))
    live.event('思考', '丙'.repeat(3000))
    live.event('工具', 'read: a.js')

    const { events } = readLiveTail(logFile, 20)
    assert.equal(events.length, 4)
    assert.match(events[0], /^\d{2}:\d{2}:\d{2} \[任务\] /)
    assert.ok(events[0].includes('甲'.repeat(4500)), '超 2000 且 <20000 的任务正文不应被截断')
    assert.ok(events[0].includes('结尾'), '任务正文尾部应完整保留')
    assert.ok(!events[0].includes('sk-ant-api03'), '任务正文必须经过脱敏')

    const overTaskText = events[1].replace(/^\d{2}:\d{2}:\d{2} \[任务\] /, '')
    assert.equal(overTaskText.length, TASK_LINE_LIMIT + 1, '超 20000 的任务正文应截断到 20000 + 省略号')
    assert.ok(overTaskText.endsWith('…'))

    const thoughtText = events[2].replace(/^\d{2}:\d{2}:\d{2} \[思考\] /, '')
    assert.equal(thoughtText.length, 2001, '思考事件仍按 LINE_LIMIT=2000 截断')
    assert.ok(thoughtText.endsWith('…'))

    const stats = summarizeEvents(events)
    assert.equal(stats.toolCalls, 1, '任务行内的 [工具] 字样不得计入工具调用')
    assert.equal(stats.tokens, 0, '任务行内的 [用量] 字样不得污染用量统计')
    assert.equal(stats.seconds, 0, '任务行内的 [退出] 字样不得污染耗时统计')
    const summed = summarizeEvents([
      '10:00:01 [用量] 1200 / 2000000',
      '10:00:02 [工具] read: a.js',
      '10:00:03 [用量] 3400 / 2000000',
      '10:00:05 [工具] update_steps',
      '10:00:09 [退出] 完成，用时 8s',
    ])
    assert.equal(summed.toolCalls, 1, 'update_steps 不计入工具调用')
    assert.equal(summed.tokens, 4600, 'tokens 应为各步 [用量] 之和，而非最后一条')
    assert.equal(summed.seconds, 8)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 客户端与 agy shim 对应接线核对
  assert.ok(client.includes('const TASK_ROW_CHARS = 20000'))
  assert.ok(client.includes('任务: tokens.'))
  assert.ok(client.includes("const rowLimit = parsed.tag === '任务' ? TASK_ROW_CHARS : LIVE_ROW_CHARS"))
  assert.ok(client.includes("if (/^(?:\\d{2}:\\d{2}:\\d{2} )?\\[任务\\] /.test(line)) continue"))
  const shimSource = readFileSync(join(root, 'lib', 'shim.mjs'), 'utf8')
  assert.ok(shimSource.includes('promptTextOf(parsed.params?.prompt)'))
  assert.ok(shimSource.includes("live.event('任务', taskText)"))
})

await checkAsync('shim-cli 真实运行：启动假 CLI 后在 [启动] 之后写入 [任务] 行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-shim-task-'))
  const dshHome = join(dir, 'dsh-home')
  const liveFile = join(dshHome, 'multi-subagent-live.log')
  const readyFile = join(dir, 'ready.txt')
  const fakeCli = join(dir, 'fake-claude.js')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(
    join(dshHome, 'multi-subagent.json'),
    JSON.stringify({ enabled: true, permission: 'allow', liveLog: true, acpLog: false }),
    'utf8',
  )
  writeFileSync(
    fakeCli,
    [
      "const { writeFileSync } = require('node:fs');",
      "process.on('SIGTERM', () => process.exit(0));",
      `writeFileSync(${JSON.stringify(readyFile)}, String(process.pid), 'utf8');`,
      'setInterval(() => {}, 10000);',
      '',
    ].join('\n'),
    'utf8',
  )

  let shim = null
  let spawnError = null
  let fakePid = 0
  try {
    try {
      shim = spawn(process.execPath, [join(root, 'lib', 'shim-cli.mjs'), 'claude'], {
        cwd: dir,
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          ANTIGRAVITY_CLAUDE: fakeCli,
          ANTIGRAVITY_LIVE_LOG: liveFile,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      // Windows workspace-write 沙箱内不能创建带管道的子进程（uv_spawn EPERM）。
      // 这是测试宿主的限制，不是插件逻辑；无沙箱的本机终端与 CI 会真正执行此用例。
      if (error?.code === 'EPERM') {
        console.log('       skip 当前沙箱禁止带管道子进程（EPERM），该集成用例交由无沙箱环境 / CI 运行')
        return
      }
      throw error
    }
    shim.on('error', (error) => {
      spawnError = error
    })
    const promptBody = '请检查模块边界\n第二行包含 [工具] 文本与 [启动] 文本'
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`)
    shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } })}\n`)
    shim.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 's', prompt: [{ type: 'text', text: promptBody }] },
      })}\n`,
    )
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && spawnError === null && !existsSync(readyFile)) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    if (spawnError !== null) {
      if (spawnError.code === 'EPERM') {
        console.log('       skip 当前沙箱禁止带管道子进程（EPERM），该集成用例交由无沙箱环境 / CI 运行')
        return
      }
      throw spawnError
    }
    assert.ok(existsSync(readyFile), '假 CLI 应被 shim-cli 成功启动并写出就绪文件')
    fakePid = Number.parseInt(readFileSync(readyFile, 'utf8').trim(), 10) || 0

    const { events } = readLiveTail(liveFile, 50)
    const startIdx = events.findIndex((line) => /^\d{2}:\d{2}:\d{2} \[启动\] /.test(line))
    const taskIdx = events.findIndex((line) => /^\d{2}:\d{2}:\d{2} \[任务\] /.test(line))
    assert.ok(startIdx >= 0, `应记录 [启动] 行，实际：${JSON.stringify(events)}`)
    assert.ok(taskIdx > startIdx, `[任务] 行必须位于 [启动] 之后，startIdx=${startIdx} taskIdx=${taskIdx}`)
    assert.ok(events[taskIdx].includes('请检查模块边界 第二行包含 [工具] 文本与 [启动] 文本'))
    assert.equal(summarizeEvents(events).toolCalls, 0)

    shim.stdin.end()
    await new Promise((resolve) => {
      if (shim.exitCode !== null || shim.signalCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 3000)
      shim.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    const afterExit = readLiveTail(liveFile, 50).events
    assert.ok(afterExit.some((line) => /\[退出\]/.test(line)), 'shim 退出前必须刷出 [退出] 行，不能被子进程回收抢杀')
  } finally {
    try { shim?.kill('SIGKILL') } catch { /* ignore */ }
    if (fakePid > 0) {
      try { process.kill(fakePid, 'SIGKILL') } catch { /* ignore */ }
    }
    // Windows 上进程释放文件句柄可能有几十毫秒延迟，做短暂重试清理临时目录
    for (let i = 0; i < 10; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }
})

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
