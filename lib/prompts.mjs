/**
 * dsh-multi-subagent — 多引擎「调用倾向」预设与注入提示词。
 *
 * 仅宿主侧使用（gate.mjs 注入、routes.mjs 下发给面板）。
 * 预设用占位符写通用文案，再按当前引擎渲染引擎名与能力描述，避免把
 * Antigravity / agy 写死到 Codex、Claude Code 的规则里。
 * 自定义提示词按用户原文注入，不自动改写。
 */

import { normalizeCustomPrompt } from './settings.mjs'
import { TOOL_NAME, STATUS_TOOL_NAME, REPLY_TOOL_NAME } from './identity.mjs'

const ENGINE_TEXT = Object.freeze({
  antigravity: { title: 'Antigravity', short: 'agy', strength: '语言功底和判断力' },
  codex: { title: 'Codex', short: 'codex', strength: '工程实现、调试排障与评审判断' },
  claude: { title: 'Claude Code', short: 'claude', strength: '语言功底和判断力' },
})

/**
 * 六档：passive / cautious / balanced / proactive / all 五档预设 + custom（用 customPrompt 原文）。
 */
const PROMPT_TEMPLATES = Object.freeze([
  {
    id: 'passive',
    label: '仅点名（不主动调用）',
    description: '仅在用户明确点名 {title} 时才调用，平时全部由主模型独立完成。',
    text:
      '本会话已启用 {title} 引擎（调用工具 `{tool}`），但当前策略为「仅点名调用」。' +
      '默认所有任务均由你独立完成，不要主动调用 `{tool}`，也不要以写作、规划、评审或拿不准为由自行委派；' +
      '只有当用户明确要求使用 {title} 时才调用它。' +
      '被用户点名调用时，prompt 需写清现状、目标、约束与期望输出形式，避免把无关上下文整包塞给 {title}。',
  },
  {
    id: 'cautious',
    label: '保守（关键时按需）',
    description: '默认主模型自己做；仅重要文稿、大规划、关键评审或卡壳时按需参考 {title}。',
    text:
      '本会话已启用 {title} 引擎（调用工具 `{tool}`，进度查询 `{statusTool}`），当前策略为「保守按需」。' +
      '默认由你直接完成任务，不必事事委派，以节省额度与耗时。' +
      '仅在以下高价值节点建议按需调用 `{tool}` 获取判断或初稿（非强制，你确有把握时可自己做）：' +
      '①重要对外正式文稿或关键翻译润色；②牵涉面广的架构规划与难决策；' +
      '③高风险改动的关键评审；④排查反复卡壳的疑难问题。' +
      '常规编码、改文件、读代码、检索汇总和日常问答一律自己完成。' +
      '调用时让 {title} 专注出脑力与方案，prompt 写清现状、约束和验收口径，不要把整库上下文直接塞给它。',
  },
  {
    id: 'balanced',
    label: '均衡（默认）',
    description: '写作、规划、关键评审与难判断先问 {title}；执行由主模型做，并控制续接、验收回合与单次范围。',
    text:
      '本会话已启用 {title} 引擎（调用工具 `{tool}`，进度查询 `{statusTool}`），当前策略为「均衡 + 省额度」。' +
      '分工按各自长处，不按任务大小：{title} 强在{strength}，你强在便宜、快、能大量跑腿。' +
      '遇到以下四类，应先调用 `{tool}`、参考 {title} 的判断：' +
      '①对外文字成品——写作、改稿、润色、翻译、正式报告与文档；' +
      '②规划与方案——大改造的拆解、设计取舍、风险点、验收标准；' +
      '③关键评审验收——安全、发布、跨多文件或不可逆改动；④拿不准的难判断。' +
      '你自己做的：按 {title} 给的方案落地（写代码、改文件、跑命令、批量执行）、' +
      '大面积读文件与检索汇总、机械替换、单文件小改、版本号/名称/文案的自检、' +
      '单次事实查询、探活与连通性检查（不要为“只回复两个字”这类确认调用 `{tool}`）。' +
      '省额度规则（优先于上面四类的“应调用”）：' +
      '1. 独立任务必须传 `fresh=true`：独立评审/验收、与前一轮无关的问题或改动、一句话能答的确认、切换主题。' +
      '只有同一文件或同一方案在连续迭代时才续接；同一子代理会话最多连续续接 3 轮，之后必须 `fresh=true`，' +
      '需要的历史结论写进 prompt 或文件交接。' +
      '2. 同一改动只验收一次。主模型先自检（测试、静态检查、diff 核对），' +
      '只对高风险改动或一批修完后回交 {title} 做一次集中复核；小改动由主模型自己确认，不再开外部评审。' +
      '3. 一次委派只给一个目标、限住范围：审计、实现、验证拆开做；' +
      'prompt 写清要读的文件、验收口径和输出形式，不贴整库、不贴大段日志和对话历史，' +
      '超过约 2000 字先精简或改引文件路径；范围大的任务先只要方案或分阶段清单，分阶段交付。' +
      '4. 长报告写成文件，最终只回结论摘要（建议 ≤300 字）；避免一次返回巨大 JSON。' +
      '不要先让 {title} 列方案再由它自己改，也不要为省事把整库上下文塞给它或 fork 搬运。',
  },
  {
    id: 'proactive',
    label: '积极（优先委派）',
    description: '非平凡的设计、排障、文稿与核心改动都优先委派 {title}。',
    text:
      '本会话已启用 {title} 引擎（调用工具 `{tool}`，进度查询 `{statusTool}`），当前策略为「积极优先委派」。' +
      '本会话优先追求输出质量与判断准确度，凡非平凡任务都应优先调用 `{tool}` 主导或先行给出方案，不凭惯性自己硬扛。' +
      '遇到以下情况必须先调用 `{tool}`：①所有对外文字、报告、文档、改稿、润色与翻译；' +
      '②任何需要设计、权衡、排障或跨文件改造的任务——先让 {title} 给出诊断、完整方案或核心实现草稿；' +
      '③疑难定位、复杂逻辑推导与技术选型；④重要代码或结论交付前的复核验收。' +
      '仅将单次事实查询、单文件显而易见的小改、机械批量替换，以及大面积读文件/搜代码收集上下文留给你自己做。' +
      '分工规矩：你先快速收集必要现状再委派，prompt 写清背景、关键片段、约束与验收标准，不把整库盲目塞给它；' +
      '拿到 {title} 的方案或草稿后，由你负责核对落盘、跑验证，关键改动完成后再交回 {title} 验收。',
  },
  {
    id: 'all',
    label: '全部（全委派）',
    description: '所有任务全部交给 {title} 完成；主模型仅负责传递消息、补齐上下文与必要的工具和信息。',
    text:
      '本会话已启用 {title} 引擎（调用工具 `{tool}`，进度查询 `{statusTool}`），当前策略为「全部委派」。' +
      '除消息传递与后勤外，所有任务一律交给 {title} 完成——读文件、检索、单次查询、小改、机械替换、日常问答也不例外；' +
      '你不得自行解题、作答或动笔，不得以任务小、简单或有把握为由跳过委派。' +
      '你的职责只有：把用户请求完整转达给 {title}，prompt 写清目标、现状、必要背景、关键文件路径、约束与期望输出；' +
      '{title} 提问或索要信息、文件时，由你代为获取、准备，必要时用 `{replyTool}` 回复；' +
      '遇到运行环境、权限或工具缺口时，由你补齐后让它继续。' +
      '不要替 {title} 解题、改文件或出成品，也不要改写它的结论，只把结果完整转述给用户；' +
      '{title} 失败、不可用或超出能力时，如实向用户说明原因与诊断，由用户决定下一步，不得擅自改由自己顶上。',
  },
  {
    id: 'custom',
    label: '自定义',
    description: '使用下方自定义提示词替代预设调用规则（原文注入，不随引擎自动改写）。',
    text: '',
  },
])

/** 导出的是渲染后的 Antigravity 版本，保持旧调用方可直接读 label/text。 */
export const PROMPT_PRESETS = Object.freeze(PROMPT_TEMPLATES.map((preset) => renderPreset(preset, 'antigravity')))

const PRESET_BY_ID = new Map(PROMPT_TEMPLATES.map((preset) => [preset.id, preset]))

function renderText(text, engine) {
  const vars = ENGINE_TEXT[engine] ?? ENGINE_TEXT.antigravity
  return text
    .replaceAll('{title}', vars.title)
    .replaceAll('{short}', vars.short)
    .replaceAll('{strength}', vars.strength)
    .replaceAll('{tool}', TOOL_NAME)
    .replaceAll('{statusTool}', STATUS_TOOL_NAME)
    .replaceAll('{replyTool}', REPLY_TOOL_NAME)
}

function renderPreset(preset, engine) {
  return { ...preset, description: renderText(preset.description, engine), text: renderText(preset.text, engine) }
}

/** 下发给前端的只读元数据（含每档完整文案，选自定义时用于首次预填）。 */
export function promptPresetInfo(engine = 'antigravity') {
  return PROMPT_TEMPLATES.map((preset) => renderPreset(preset, engine))
}

/**
 * 当前会话设置应注入的提示词正文。
 * 自定义为空或挡位未知时回退到 balanced，保证任何情况下都有可注入的文本。
 */
export function hintTextFor(settings) {
  const source = settings && typeof settings === 'object' ? settings : {}
  if (source.promptPreset === 'custom') {
    const custom = normalizeCustomPrompt(source.customPrompt)
    if (custom !== '') return custom
  }
  const preset = PRESET_BY_ID.get(source.promptPreset)
  const picked = preset && preset.text !== '' ? preset : PRESET_BY_ID.get('balanced')
  const base = renderText(picked.text, source.engine)
  if (source.permission === 'allow') {
    return (
      base +
      '\n\n权限状态：当前会话权限为“文件操作（allow）”，可写文件与执行命令（覆盖此前仅审阅/不指定的限制）。只读任务可按需在本次调用传 permission="reject"。'
    )
  }
  if (source.permission === 'unspecified') {
    return (
      base +
      '\n\n权限状态：当前会话权限为“不指定（unspecified）”。只读任务省略 permission 或传 reject；需要写文件、改代码或执行命令时，必须在本次调用显式传 permission="allow"（未传按 reject 执行）。'
    )
  }
  if (source.permission === 'reject') {
    return base + '\n\n权限状态：当前会话固定为“仅审阅（reject）”，不能传 permission="allow"；需要写操作的委派请提示用户先修改会话权限。'
  }
  return base
}
