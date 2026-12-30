/**
 * 输入框工具行左侧的多引擎子代理控件。
 *
 * 设置：
 *   启用     关掉后外部子代理工具退出本会话的模型上下文；误调由 guard 拦下并交回主会话接手
 *   权限     reject / unspecified / allow，决定 shim 如何应答 agy 的 session/request_permission；
 *            unspecified 由单次 ext_subagent 的 permission 参数决定（未传时按 reject）
 *   模型     基础模型（Gemini 4 Neon / Carbon / Hydrogen、Orchestrator、Claude…）
 *   思考强度 该基础模型自带的强度变体（低/中/高/极高）
 *   调用倾向 五档预设 + 自定义，决定开关打开时注入给主模型的调用规则提示词
 *
 * 模型与强度在 agy 里本来就是同一个维度：`gemini-4-neon-high` 这类 id 已经带强度。
 * 所以界面上拆成两个下拉，底层只发一个真实存在的 model id，避免 `--effort` 与
 * 模型后缀互相打架。
 *
 * 数据面：GET/POST /api/dsh-multi-subagent/state（宿主半边提供）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-multi-subagent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }
    const STATE_URL = '/api/dsh-multi-subagent/state'
    const RUNS_URL = '/api/dsh-multi-subagent/runs'
    const EVENTS_URL = '/api/dsh-multi-subagent/events'
    const QUOTA_URL = '/api/dsh-multi-subagent/quota'
    const MODELS_URL = '/api/dsh-multi-subagent/models'
    const WELCOME_URL = '/api/dsh-multi-subagent/welcome'
    const CLI_URL = '/api/dsh-multi-subagent/cli'
    const WELCOME_REPO_URL = 'https://github.com/songzijiang/dsh-multi-subagent'
    const WELCOME_ISSUES_URL = 'https://github.com/songzijiang/dsh-multi-subagent/issues'

    const IS_MAC_CLIENT =
      typeof navigator !== 'undefined' &&
      /mac|darwin/i.test(String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || ''))
    const SAVE_SHORTCUT_LABEL = IS_MAC_CLIENT ? '⌘+Enter' : 'Ctrl+Enter'

    /** 三个引擎各自的内联图标（data URL），零外部请求、随 engine 状态即时切换。 */
    const svgDataUrl = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    // ChatGPT 标志（OpenAI 单色六瓣结形，白底圆角方块），用于标识 Codex CLI 引擎。
    // 商标与版权归 OpenAI，来源见 assets/SOURCES.md，不代表官方背书。
    const CODEX_ICON_SRC = svgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#ffffff"/><path transform="translate(8 8) scale(0.1)" fill="#000000" d="m297.06 130.97c7.26-21.79 4.76-45.66-6.85-65.48-17.46-30.4-52.56-46.04-86.84-38.68-15.25-17.18-37.16-26.95-60.13-26.81-35.04-.08-66.13 22.48-76.91 55.82-22.51 4.61-41.94 18.7-53.31 38.67-17.59 30.32-13.58 68.54 9.92 94.54-7.26 21.79-4.76 45.66 6.85 65.48 17.46 30.4 52.56 46.04 86.84 38.68 15.24 17.18 37.16 26.95 60.13 26.8 35.06.09 66.16-22.49 76.94-55.86 22.51-4.61 41.94-18.7 53.31-38.67 17.57-30.32 13.55-68.51-9.94-94.51zm-120.28 168.11c-14.03.02-27.62-4.89-38.39-13.88.49-.26 1.34-.73 1.89-1.07l63.72-36.8c3.26-1.85 5.26-5.32 5.24-9.07v-89.83l26.93 15.55c.29.14.48.42.52.74v74.39c-.04 33.08-26.83 59.9-59.91 59.97zm-128.84-55.03c-7.03-12.14-9.56-26.37-7.15-40.18.47.28 1.3.79 1.89 1.13l63.72 36.8c3.23 1.89 7.23 1.89 10.47 0l77.79-44.92v31.1c.02.32-.13.63-.38.83l-64.41 37.19c-28.69 16.52-65.33 6.7-81.92-21.95zm-16.77-139.09c7-12.16 18.05-21.46 31.21-26.29 0 .55-.03 1.52-.03 2.2v73.61c-.02 3.74 1.98 7.21 5.23 9.06l77.79 44.91-26.93 15.55c-.27.18-.61.21-.91.08l-64.42-37.22c-28.63-16.58-38.45-53.21-21.95-81.89zm221.26 51.49-77.79-44.92 26.93-15.54c.27-.18.61-.21.91-.08l64.42 37.19c28.68 16.57 38.51 53.26 21.94 81.94-7.01 12.14-18.05 21.44-31.2 26.28v-75.81c.03-3.74-1.96-7.2-5.2-9.06zm26.8-40.34c-.47-.29-1.3-.79-1.89-1.13l-63.72-36.8c-3.23-1.89-7.23-1.89-10.47 0l-77.79 44.92v-31.1c-.02-.32.13-.63.38-.83l64.41-37.16c28.69-16.55 65.37-6.7 81.91 22 6.99 12.12 9.52 26.31 7.15 40.1zm-168.51 55.43-26.94-15.55c-.29-.14-.48-.42-.52-.74v-74.39c.02-33.12 26.89-59.96 60.01-59.94 14.01 0 27.57 4.92 38.34 13.88-.49.26-1.33.73-1.89 1.07l-63.72 36.8c-3.26 1.85-5.26 5.31-5.24 9.06l-.04 89.79zm14.63-31.54 34.65-20.01 34.65 20v40.01l-34.65 20-34.65-20z"/></svg>',
    )
    const CLAUDE_ICON_SRC = svgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="1" y="1" width="22" height="22" rx="6" fill="#d97757"/><g fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"><path d="M12 5.2v13.6M5.2 12h13.6M7.2 7.2l9.6 9.6M16.8 7.2l-9.6 9.6"/></g><circle cx="12" cy="12" r="2.1" fill="#fff"/></svg>',
    )
    const iconSrcForEngine = (id) => (id === 'codex' ? CODEX_ICON_SRC : id === 'claude' ? CLAUDE_ICON_SRC : null)

    /** 运行中卡片的实时拉取节奏：先等一会，转后台模式工具立即返回，不会停在这里。 */
    const LIVE_START_DELAY_MS = 1200
    const LIVE_POLL_MS = 1000
    const LIVE_INITIAL_ROWS = 400
    const LIVE_MAX_ROWS = 600
    const LIVE_ROW_CHARS = 400
    const TASK_ROW_CHARS = 20000
    /** 卡片内滚动区：滚动条平时透明，悬停才显形，避免和主对话区那条叠在一起。 */
    const LIVE_SCROLL_CLASS = 'dsh-subagent-live-scroll'
    const LIVE_SCROLL_STYLE = [
      `.${LIVE_SCROLL_CLASS} { scrollbar-width: thin; scrollbar-color: transparent transparent; }`,
      `.${LIVE_SCROLL_CLASS}:hover { scrollbar-color: var(--dsw-alias-scrollbar-hover-l1) transparent; }`,
      `.${LIVE_SCROLL_CLASS}::-webkit-scrollbar { width: 4px; height: 4px; }`,
      `.${LIVE_SCROLL_CLASS}::-webkit-scrollbar-track { background: transparent; }`,
      `.${LIVE_SCROLL_CLASS}::-webkit-scrollbar-thumb { background: transparent; border-radius: 2px; }`,
      `.${LIVE_SCROLL_CLASS}:hover::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-hover-l1); }`,
      '@keyframes dsh-subagent-stat-in { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: none; } }',
      '.dsh-subagent-stat { animation: dsh-subagent-stat-in 220ms ease-out; }',
      '.dsh-subagent-row:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsh-subagent-row:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
    ].join('\n')

    const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']
    const EFFORT_LABEL = {
      minimal: '极低 (minimal)',
      low: '低 (low)',
      medium: '中 (medium)',
      high: '高 (high)',
      xhigh: '极高 (xhigh)',
      max: '最高 (max)',
    }
    const SUFFIX_RE = /^(.*)-(xhigh|high|medium|low)$/
    const SLIDER_PRESET_IDS = ['passive', 'cautious', 'balanced', 'proactive', 'all']
    const SLIDER_SHORT_LABEL = { passive: '仅点名', cautious: '保守', balanced: '均衡', proactive: '积极', all: '全部' }
    const ENGINE_TITLES = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code' }
    const FALLBACK_ENGINES = [
      { id: 'antigravity', label: 'AGY', title: 'Antigravity', short: 'agy', description: 'Antigravity CLI（agy）', effortOptions: [{ value: 'follow', label: '跟随引擎默认' }] },
      {
        id: 'codex',
        label: 'Codex',
        title: 'Codex',
        short: 'codex',
        description: 'OpenAI Codex CLI',
        effortOptions: [
          { value: 'follow', label: '跟随引擎默认' },
          { value: 'minimal', label: '极低 (minimal)' },
          { value: 'low', label: '低 (low)' },
          { value: 'medium', label: '中 (medium)' },
          { value: 'high', label: '高 (high)' },
          { value: 'xhigh', label: '极高 (xhigh)' },
          { value: 'max', label: '最高 (max)' },
        ],
      },
      {
        id: 'claude',
        label: 'Claude',
        title: 'Claude Code',
        short: 'claude',
        description: 'Claude Code CLI',
        effortOptions: [
          { value: 'follow', label: '跟随引擎默认' },
          { value: 'low', label: '低 (low)' },
          { value: 'medium', label: '中 (medium)' },
          { value: 'high', label: '高 (high)' },
          { value: 'xhigh', label: '极高 (xhigh)' },
          { value: 'max', label: '最高 (max)' },
        ],
      },
    ]
    const PANEL_STYLE_ID = 'dsh-subagent-panel-style'
    const PANEL_CSS = [
      '.dsh-subagent-select-btn { transition: background 120ms ease, border-color 120ms ease, box-shadow 120ms ease; }',
      '.dsh-subagent-select-btn:not(:disabled):hover { background-color: var(--dsw-alias-interactive-bg-hover) !important; border-color: var(--dsw-alias-border-l2, rgba(255,255,255,.18)) !important; }',
      '.dsh-subagent-select-btn[aria-expanded="true"], .dsh-subagent-select-btn:focus-visible { border-color: var(--dsw-alias-brand-primary) !important; box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent) !important; outline: none !important; }',
      '.dsh-subagent-ctrl-btn { transition: background 120ms ease, border-color 120ms ease, color 120ms ease; }',
      '.dsh-subagent-ctrl-btn:hover:not(:disabled):not(.dsh-subagent-save-btn) { background-color: var(--dsw-alias-interactive-bg-hover) !important; border-color: var(--dsw-alias-border-l2, rgba(255,255,255,.18)) !important; }',
      '.dsh-subagent-ctrl-btn:focus-visible, .dsh-subagent-textarea:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary) !important; box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }',
      '.dsh-subagent-seg-btn { transition: background 120ms ease, color 120ms ease, border-color 120ms ease; }',
      '.dsh-subagent-seg-btn:not([aria-checked="true"]):hover { background-color: var(--dsw-alias-interactive-bg-hover) !important; color: var(--dsw-alias-label-primary) !important; }',
      '.dsh-subagent-seg-btn:focus-visible { outline: 1.5px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.dsh-subagent-stop-label { transition: color 120ms ease; }',
      '.dsh-subagent-stop-label:hover:not(:disabled) { color: var(--dsw-alias-label-primary) !important; }',
      '.dsh-subagent-stop-label:focus-visible { outline: 1.5px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-radius: 4px; }',
      '.dsh-subagent-custom-pill { transition: background 120ms ease, border-color 120ms ease, color 120ms ease; }',
      '.dsh-subagent-custom-pill[aria-pressed="false"]:not(:disabled):hover { background-color: var(--dsw-alias-interactive-bg-hover) !important; border-color: var(--dsw-alias-border-l2, rgba(255,255,255,.18)) !important; color: var(--dsw-alias-label-primary) !important; }',
      '.dsh-subagent-custom-pill:focus-visible { outline: 1.5px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.dsh-subagent-range { -webkit-appearance: none; appearance: none; position: relative; z-index: 2; width: 100%; height: 24px; margin: 0; background: transparent; cursor: pointer; }',
      '.dsh-subagent-range:disabled { cursor: not-allowed; }',
      '.dsh-subagent-range:focus { outline: none; }',
      '.dsh-subagent-range::-webkit-slider-runnable-track { height: 4px; background: transparent; border: none; }',
      '.dsh-subagent-range::-moz-range-track { height: 4px; background: transparent; border: none; }',
      '.dsh-subagent-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px; box-sizing: border-box; margin-top: -5px; border-radius: 50%; background: var(--dsw-alias-bg-layer-2, #2c2c2e); border: 2px solid var(--dsw-alias-brand-primary); box-shadow: 0 1px 3px rgba(0,0,0,.35); transition: transform 120ms ease, box-shadow 120ms ease, opacity 120ms ease; }',
      '.dsh-subagent-range::-moz-range-thumb { width: 14px; height: 14px; box-sizing: border-box; border-radius: 50%; background: var(--dsw-alias-bg-layer-2, #2c2c2e); border: 2px solid var(--dsw-alias-brand-primary); box-shadow: 0 1px 3px rgba(0,0,0,.35); transition: transform 120ms ease, box-shadow 120ms ease, opacity 120ms ease; }',
      '.dsh-subagent-range:hover:not(:disabled)::-webkit-slider-thumb, .dsh-subagent-range:active:not(:disabled)::-webkit-slider-thumb { transform: scale(1.14); }',
      '.dsh-subagent-range:hover:not(:disabled)::-moz-range-thumb, .dsh-subagent-range:active:not(:disabled)::-moz-range-thumb { transform: scale(1.14); }',
      '.dsh-subagent-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }',
      '.dsh-subagent-range:focus-visible::-moz-range-thumb { box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }',
      '.dsh-subagent-range.is-custom::-webkit-slider-thumb { opacity: 0.38; border-color: var(--dsw-alias-label-tertiary); }',
      '.dsh-subagent-range.is-custom::-moz-range-thumb { opacity: 0.38; border-color: var(--dsw-alias-label-tertiary); }',
      '.dsh-subagent-range.is-custom:hover:not(:disabled)::-webkit-slider-thumb { opacity: 0.9; border-color: var(--dsw-alias-brand-primary); }',
      '.dsh-subagent-range.is-custom:hover:not(:disabled)::-moz-range-thumb { opacity: 0.9; border-color: var(--dsw-alias-brand-primary); }',
      /* 右侧「子智能体」分栏：运行中显示原生后台任务样式的旋转环，区别于空闲的灰色横杠。 */
      '.dsh-subagent-status { display: block; flex: none; }',
      '.dsh-subagent-run { animation: dsh-subagent-spin 1.1s linear infinite; transform-origin: 50% 50%; color: var(--dsw-alias-label-tertiary); }',
      '@keyframes dsh-subagent-spin { to { transform: rotate(360deg); } }',
      '@media (prefers-reduced-motion: reduce) { .dsh-subagent-run { animation: none; } }',
      /* 终止按钮：覆盖原生 .actions :where(button) 的 24px 固定宽度；平时悬停才显现，确认态用警示红色。 */
      '[data-activity-row] .dsh-subagent-stop { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; width: auto; height: 22px; margin: 0; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35)); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; line-height: 1; white-space: nowrap; cursor: pointer; }',
      '[data-activity-row] .dsh-subagent-stop:hover:not(:disabled) { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l1, rgba(127,127,127,.5)); background: var(--dsw-alias-interactive-bg-hover); }',
      '[data-activity-row] .dsh-subagent-stop:focus-visible { color: var(--dsw-alias-label-primary); outline: 1.5px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '[data-activity-row] .dsh-subagent-stop.is-armed, [data-activity-row] .dsh-subagent-stop.is-failed { color: var(--dsw-alias-state-error-primary, #e5484d); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 14%, transparent); }',
      '[data-activity-row] .dsh-subagent-stop.is-busy { opacity: 0.65; cursor: default; }',
      '@media (hover: hover) { [data-activity-row]:not(:hover):not(:focus-within) .dsh-subagent-stop:not(.is-armed):not(.is-busy):not(.is-failed) { position: absolute; right: 0; opacity: 0; pointer-events: none; } }',
      /* 首次安装欢迎弹窗：root 浮层里的遮罩自身接管指针，关闭后由服务端标记保证不再出现。 */
      '@keyframes dsh-subagent-welcome-fade { from { opacity: 0; } to { opacity: 1; } }',
      '@keyframes dsh-subagent-welcome-pop { from { opacity: 0; transform: translateY(6px) scale(0.985); } to { opacity: 1; transform: none; } }',
      '.dsh-subagent-welcome-backdrop { animation: dsh-subagent-welcome-fade 140ms ease-out; }',
      '.dsh-subagent-welcome-card { animation: dsh-subagent-welcome-pop 160ms ease-out; }',
      '.dsh-subagent-welcome-card:focus { outline: none; }',
      '.dsh-subagent-welcome-close:hover:not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover) !important; color: var(--dsw-alias-label-primary) !important; }',
      '.dsh-subagent-welcome-close:focus-visible, .dsh-subagent-welcome-link:focus-visible, .dsh-subagent-welcome-primary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      '.dsh-subagent-welcome-primary:hover:not([aria-disabled="true"]) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent) !important; }',
      '.dsh-subagent-welcome-primary[aria-disabled="true"], .dsh-subagent-welcome-close[aria-disabled="true"] { opacity: 0.6; cursor: default; }',
      '.dsh-subagent-welcome-link:hover { text-decoration: underline !important; }',
      '@media (prefers-reduced-motion: reduce) { .dsh-subagent-welcome-backdrop, .dsh-subagent-welcome-card { animation: none; } }',
      /* CLI 安装/升级进度条：有百分比时显示确定进度，未知总量时用不确定动画。 */
      '.dsh-subagent-cli-progress { position: relative; height: 5px; border-radius: 999px; overflow: hidden; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 18%, transparent); }',
      '.dsh-subagent-cli-progress > span { position: absolute; inset: 0 auto 0 0; width: 0; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 240ms ease; }',
      '@keyframes dsh-subagent-cli-indeterminate { 0% { transform: translateX(-120%); } 100% { transform: translateX(320%); } }',
      '.dsh-subagent-cli-progress.is-indeterminate > span { width: 32% !important; animation: dsh-subagent-cli-indeterminate 1.3s ease-in-out infinite; }',
      '@media (prefers-reduced-motion: reduce) { .dsh-subagent-cli-progress.is-indeterminate > span { animation: none; width: 100% !important; opacity: 0.4; } }',
    ].join('\n')

    function ensurePanelStyle() {
      try {
        if (typeof document === 'undefined' || document.head === null || document.head === undefined) return
        const css = `${LIVE_SCROLL_STYLE}\n${PANEL_CSS}`
        let el = document.getElementById(PANEL_STYLE_ID)
        if (el === null) {
          el = document.createElement('style')
          el.id = PANEL_STYLE_ID
          document.head.appendChild(el)
        }
        if (el.textContent !== css) el.textContent = css
      } catch {
        /* ignore */
      }
    }

    const LEGACY_AGY_TITLE_PREFIX = 'agy调用中：“'
    const LEGACY_TITLE_MAX_CHARS = 24
    const PROCESS_ACTIVITY_SELECTOR = 'button[data-process-activity]'

    /** 旧式 agy 状态标题超过一行时，收成首段 + …” 并补后引号；已规整或非旧式返回 null。 */
    function normalizeLegacyTitleText(text) {
      if (typeof text !== 'string') return null
      const start = text.indexOf(LEGACY_AGY_TITLE_PREFIX)
      if (start < 0) return null
      const before = text.slice(0, start)
      const detail = text.slice(start)
      const body = detail.slice(LEGACY_AGY_TITLE_PREFIX.length)
      const cleanBody = body.trim()
      if (Array.from(detail).length <= LEGACY_TITLE_MAX_CHARS && cleanBody.endsWith('”')) return null
      let trimmed = cleanBody
      if (trimmed.endsWith('”')) trimmed = trimmed.slice(0, -1)
      const room = LEGACY_TITLE_MAX_CHARS - LEGACY_AGY_TITLE_PREFIX.length - 2
      const kept = Array.from(trimmed)
        .slice(0, Math.max(0, room))
        .join('')
        .trimEnd()
        .replace(/(?:…+|\.{2,})$/u, '')
        .trimEnd()
      return `${before}${LEGACY_AGY_TITLE_PREFIX}${kept}…”`
    }

    /**
     * 只改 DSH 聊天状态行的显示文本，不碰工具参数 / 会话记录。
     * 旧会话仍沿用旧式 `agy调用中：“…` 长标题时，把可见标题截到 ≤24 字并以 `…”` 收尾；
     * 新式短标题不含该前缀，直接跳过。React 重渲染写回原字符串时由 MutationObserver 再规整。
     */
    function installStatusTitlePolish() {
      try {
        if (typeof window === 'undefined' || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
        if (typeof window.__dshSubagentStatusTitlePolishCleanup === 'function') {
          try {
            window.__dshSubagentStatusTitlePolishCleanup()
          } catch {
            /* ignore */
          }
        }
        if (window.__dshSubagentStatusTitlePolish === true) return () => {}
        let disposed = false
        if (!document.body) {
          let activeCleanup
          const onReady = () => {
            if (disposed) return
            activeCleanup = installStatusTitlePolish()
          }
          document.addEventListener('DOMContentLoaded', onReady, { once: true })
          return () => {
            disposed = true
            document.removeEventListener('DOMContentLoaded', onReady)
            try {
              if (typeof activeCleanup === 'function') activeCleanup()
            } catch {
              /* ignore */
            }
          }
        }
        window.__dshSubagentStatusTitlePolish = true
        let scheduled = false
        let observer = null
        const scan = () => {
          scheduled = false
          if (disposed) return
          try {
            if (!document.body) return
            const buttons = document.querySelectorAll(PROCESS_ACTIVITY_SELECTOR)
            for (const button of buttons) {
              const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT)
              let node = walker.nextNode()
              while (node !== null) {
                const next = normalizeLegacyTitleText(node.data)
                if (next !== null && next !== node.data) node.data = next
                node = walker.nextNode()
              }
            }
            if (observer !== null) observer.takeRecords()
          } catch {
            /* ignore */
          }
        }
        const schedule = () => {
          if (scheduled) return
          scheduled = true
          if (typeof queueMicrotask === 'function') queueMicrotask(scan)
          else Promise.resolve().then(scan)
        }
        observer = new MutationObserver(schedule)
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          characterData: true,
        })
        const cleanup = () => {
          if (disposed) return
          disposed = true
          try {
            observer.disconnect()
          } catch {
            /* ignore */
          }
          if (window.__dshSubagentStatusTitlePolishCleanup === cleanup) {
            delete window.__dshSubagentStatusTitlePolishCleanup
            window.__dshSubagentStatusTitlePolish = false
          }
        }
        window.__dshSubagentStatusTitlePolishCleanup = cleanup
        schedule()
        return cleanup
      } catch {
        /* ignore */
        return () => {}
      }
    }

    /**
     * 把当前会话选定的引擎发布给已打补丁的 DSH 步骤头。
     * 运行中的工具结果还没有 meta.engine，分类 helper 只在 running 时读这个值；
     * 已结束的步骤一律用各自结果里的 meta.engine，避免历史标题随当前引擎变化。
     */
    function publishStepEngine(engine) {
      try {
        window.__dshMultiSubagentStepEngine =
          engine === 'antigravity' || engine === 'codex' || engine === 'claude' ? engine : ''
      } catch {
        /* ignore */
      }
    }

    /**
     * 全部取 DSH 主题 token，不写死颜色：宿主切浅色/深色时这里自动跟着变。
     * token 名以 dsh-client-ui-theme 的 design-platform.css 为准。
     */
    const tokens = {
      text: 'var(--dsw-alias-label-primary)',
      sub: 'var(--dsw-alias-label-secondary)',
      faint: 'var(--dsw-alias-label-tertiary)',
      line: 'var(--dsw-alias-border-l1)',
      field: 'var(--dsw-alias-bg-layer-1)',
      panel: 'var(--dsw-alias-bg-layer-2, #2c2c2e)',
      // 浮层轮廓：-l1 只有 6% 白，压在深色面板上几乎看不见，用 -l2（12%）
      panelLine: 'var(--dsw-alias-border-l2, rgba(255,255,255,.12))',
      accent: 'var(--dsw-alias-brand-primary)',
      danger: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      thumb: 'var(--dsw-alias-switch-thumb)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
      codeBg: 'var(--dsw-alias-markdown-code-block)',
      inlineCodeBg: 'var(--dsw-alias-markdown-inline-code)',
    }

    const styles = {
      wrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      trigger: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 28,
        padding: '0 6px',
        borderRadius: 8,
        border: 'none',
        background: 'transparent',
        color: tokens.sub,
        font: '12px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
        cursor: 'pointer',
      },
      statsWrap: {
        display: 'inline-block',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        color: tokens.faint,
        fontSize: 10.5,
        transition: 'max-width 180ms ease, opacity 180ms ease, margin-left 180ms ease',
      },
      dot: { width: 6, height: 6, borderRadius: 3, background: 'currentColor', flex: 'none' },
      panel: {
        position: 'fixed',
        zIndex: 2147483000,
        width: 300,
        boxSizing: 'border-box',
        maxHeight: '70vh',
        overflowY: 'auto',
        padding: 14,
        borderRadius: 12,
        border: `1px solid ${tokens.panelLine}`,
        background: tokens.panel,
        boxShadow: 'var(--dsw-elevation-prominent, 0 16px 40px rgba(0,0,0,0.32))',
        color: tokens.text,
        font: '12px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      },
      panelHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      panelTitle: { fontSize: 13, fontWeight: 600, letterSpacing: 0.2 },
      closeBtn: {
        border: 'none',
        background: 'transparent',
        color: tokens.sub,
        cursor: 'pointer',
        fontSize: 15,
        lineHeight: 1,
        padding: '2px 4px',
        borderRadius: 6,
      },
      row: { display: 'grid', gridTemplateColumns: '64px 1fr', alignItems: 'center', gap: 10 },
      label: { color: tokens.sub },
      control: {
        width: '100%',
        height: 28,
        borderRadius: 8,
        border: `1px solid ${tokens.line}`,
        background: tokens.field,
        color: tokens.text,
        fontSize: 12,
        padding: '0 6px',
      },
      switchTrack: {
        justifySelf: 'end',
        width: 36,
        height: 20,
        borderRadius: 10,
        border: `1px solid ${tokens.line}`,
        background: tokens.field,
        position: 'relative',
        cursor: 'pointer',
        padding: 0,
      },
      switchKnob: {
        position: 'absolute',
        top: 2,
        width: 14,
        height: 14,
        borderRadius: 7,
        background: tokens.sub,
        transition: 'left 120ms ease, background 120ms ease',
      },
      foot: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginTop: 2,
        paddingTop: 8,
        borderTop: `1px solid ${tokens.line}`,
      },
      footText: { color: tokens.faint, fontSize: 11 },
      refreshBtn: {
        height: 24,
        padding: '0 10px',
        borderRadius: 7,
        border: `1px solid ${tokens.line}`,
        background: 'transparent',
        color: tokens.text,
        fontSize: 11,
        cursor: 'pointer',
      },
      hint: { color: tokens.faint, fontSize: 11, lineHeight: 1.55 },
      error: { color: tokens.danger, fontSize: 11 },
      toolHead: { display: 'flex', alignItems: 'center', gap: 6, color: tokens.sub, fontSize: 12 },
      stopBtn: {
        height: 20,
        padding: '0 8px',
        borderRadius: 6,
        border: `1px solid ${tokens.line}`,
        background: 'transparent',
        color: tokens.danger,
        fontSize: 10.5,
        lineHeight: 1,
        cursor: 'pointer',
      },
      sectionRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        margin: '1px 0 1px 8px',
        padding: '2px 6px',
        borderRadius: 6,
        color: tokens.faint,
        fontSize: 11.5,
        cursor: 'pointer',
        userSelect: 'none',
      },
      rowChevron: { flex: 'none', width: 10, textAlign: 'center', fontSize: 9, opacity: 0.85 },
      logBody: { margin: '0 0 4px 22px' },
      resultBody: {
        margin: '0 0 6px 22px',
        padding: '8px 10px',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-1)',
        borderLeft: `2px solid ${tokens.accent}`,
        color: tokens.sub,
        fontSize: 12,
        lineHeight: 1.7,
      },
      liveScroll: {
        maxHeight: 200,
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        padding: '2px 0',
        font: '11.5px/1.65 ui-monospace, SFMono-Regular, Consolas, "Cascadia Mono", monospace',
        color: tokens.sub,
      },
      liveRow: {
        display: 'grid',
        gridTemplateColumns: '44px 1fr',
        columnGap: 8,
        alignItems: 'baseline',
        padding: '1px 0',
      },
      liveTag: { textAlign: 'right', fontSize: 10, letterSpacing: 0.2, opacity: 0.9, whiteSpace: 'nowrap' },
      liveText: { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      liveTime: { color: tokens.faint, opacity: 0.6, marginRight: 6, fontSize: 10 },
      mdP: { margin: '3px 0' },
      mdHeading: { margin: '8px 0 4px', fontWeight: 600, color: tokens.text, fontSize: 12.5 },
      mdTable: { borderCollapse: 'collapse', width: '100%', margin: '6px 0' },
      mdTh: {
        border: `1px solid ${tokens.line}`,
        padding: '3px 6px',
        textAlign: 'left',
        color: tokens.text,
        fontSize: 11,
        background: tokens.hover,
      },
      mdTd: { border: `1px solid ${tokens.line}`, padding: '3px 6px', verticalAlign: 'top', fontSize: 11 },
      mdCode: {
        margin: '5px 0',
        padding: '7px 9px',
        borderRadius: 6,
        background: tokens.codeBg,
        overflowX: 'auto',
        fontSize: 11,
        lineHeight: 1.5,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
      },
      mdInlineCode: {
        padding: '0 4px',
        borderRadius: 3,
        background: tokens.inlineCodeBg,
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
      },
      mdList: { margin: '4px 0', paddingLeft: 18 },
      mdLink: { color: tokens.accent, wordBreak: 'break-all' },
      latest: { display: 'inline-flex', alignItems: 'baseline', gap: 6, minWidth: 0, flex: 1, overflow: 'hidden' },
      latestText: {
        color: tokens.faint,
        fontSize: 11,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        minWidth: 0,
      },
      chevron: { color: tokens.faint, fontSize: 10, flex: 'none' },
      statBadge: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        flex: 'none',
        padding: '1px 8px',
        borderRadius: 10,
        border: `1px solid ${tokens.line}`,
        background: tokens.hover,
        color: tokens.faint,
        fontSize: 10.5,
        lineHeight: '16px',
      },
    }

    const DOT_COLOR = {
      green: tokens.success,
      yellow: tokens.warn,
      red: tokens.danger,
      gray: tokens.faint,
    }

    function formatPercent(value) {
      return typeof value === 'number' && Number.isFinite(value) ? `${Math.floor(Math.max(0, value) * 100)}%` : '—'
    }

    function formatResetTime(iso) {
      if (typeof iso !== 'string' || iso === '' || iso.startsWith('1970')) return ''
      const time = Date.parse(iso)
      if (!Number.isFinite(time)) return ''
      const date = new Date(time)
      const mm = String(date.getMonth() + 1).padStart(2, '0')
      const dd = String(date.getDate()).padStart(2, '0')
      const hh = String(date.getHours()).padStart(2, '0')
      const mi = String(date.getMinutes()).padStart(2, '0')
      return `${mm}/${dd} ${hh}:${mi}`
    }

    /** 最近一次成功查询的本机时间（HH:MM）。 */
    function formatClock(ts) {
      const time = Number(ts)
      if (!Number.isFinite(time) || time <= 0) return ''
      const date = new Date(time)
      const hh = String(date.getHours()).padStart(2, '0')
      const mi = String(date.getMinutes()).padStart(2, '0')
      return `${hh}:${mi}`
    }

    /** 5 小时窗口的重置时间只显示时分，避免和小字排不下。 */
    function resetClock(iso) {
      if (typeof iso !== 'string' || iso === '' || iso.startsWith('1970')) return ''
      return formatClock(Date.parse(iso))
    }

    function sessionIdOf(props) {
      const candidates = [
        props && props.sessionId,
        props && props.session && props.session.id,
        props && props.session && props.session.header && props.session.header.id,
      ]
      for (const value of candidates) {
        if (typeof value === 'string' && value !== '') return value
      }
      return ''
    }

    function splitModelId(id) {
      const match = SUFFIX_RE.exec(String(id ?? ''))
      if (match === null) return { base: String(id ?? ''), effort: null }
      return { base: match[1], effort: match[2] }
    }

    function groupModels(models) {
      const groups = []
      const index = new Map()
      for (const entry of models) {
        if (!entry || typeof entry.id !== 'string') continue
        const { base, effort } = splitModelId(entry.id)
        let group = index.get(base)
        if (group === undefined) {
          group = {
            base,
            label: String(entry.label ?? entry.id).replace(/\s*\((?:XHigh|High|Medium|Low)\)\s*$/i, '').trim(),
            efforts: [],
          }
          index.set(base, group)
          groups.push(group)
        }
        if (effort !== null) group.efforts.push({ value: effort, id: entry.id })
      }
      for (const group of groups) {
        group.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a.value) - EFFORT_ORDER.indexOf(b.value))
      }
      return groups
    }

    function SelectCaret(props) {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': true,
          style: {
            flex: 'none',
            color: tokens.faint,
            transform: props.open === true ? 'rotate(180deg)' : 'none',
            transition: 'transform 140ms ease',
          },
        },
        h('path', {
          d: 'M3 4.5L6 7.5L9 4.5',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function SelectCheck() {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': true,
          style: { flex: 'none', color: tokens.accent },
        },
        h('path', {
          d: 'M2.5 6.2L5 8.7L9.5 3.5',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function CustomSelect(props) {
      const {
        id,
        value,
        options,
        placeholder = '',
        disabled = false,
        ariaLabel,
        open,
        onOpenChange,
        onChange,
        minWidth = 200,
      } = props
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const scrollActiveRef = React.useRef(false)
      const onOpenChangeRef = React.useRef(onOpenChange)
      onOpenChangeRef.current = onOpenChange
      const [pos, setPos] = React.useState(null)
      const [activeIndex, setActiveIndex] = React.useState(0)
      const selectedIndex = options.findIndex((option) => option.value === value)
      const selected = selectedIndex >= 0 ? options[selectedIndex] : null
      const label = selected !== null ? selected.label : placeholder
      const listboxId = `dsh-subagent-select-list-${id}`
      const optionCount = options.length
      const separatorCount = options.reduce((count, option) => count + (option.dividerAfter === true ? 1 : 0), 0)

      const place = React.useCallback(() => {
        const el = triggerRef.current
        if (el === null || typeof window === 'undefined') return
        const rect = el.getBoundingClientRect()
        const vw = window.innerWidth
        const vh = window.innerHeight
        const width = Math.min(Math.max(rect.width, minWidth), Math.max(160, vw - 16))
        const left = Math.max(8, Math.min(rect.left, vw - width - 8))
        const rows = optionCount * 30 + separatorCount * 9 + 10
        const below = vh - rect.bottom - 8
        const above = rect.top - 8
        const down = below >= Math.min(rows, 320) || below >= above
        const maxHeight = Math.max(96, Math.min(320, down ? below : above))
        if (down) setPos({ left, top: rect.bottom + 4, width, maxHeight })
        else setPos({ left, bottom: vh - rect.top + 4, width, maxHeight })
      }, [minWidth, optionCount, separatorCount])

      React.useLayoutEffect(() => {
        if (!open) {
          setPos(null)
          return
        }
        scrollActiveRef.current = true
        setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
        place()
      }, [open, place, selectedIndex])

      const positioned = pos !== null
      React.useEffect(() => {
        if (!open || !positioned) return undefined
        const raf = requestAnimationFrame(() => {
          const menu = menuRef.current
          if (menu !== null && typeof menu.focus === 'function') menu.focus()
        })
        return () => cancelAnimationFrame(raf)
      }, [open, positioned])

      React.useEffect(() => {
        if (!open || !positioned) return
        if (scrollActiveRef.current !== true) return
        scrollActiveRef.current = false
        const menu = menuRef.current
        if (menu === null || typeof menu.querySelector !== 'function') return
        const node = menu.querySelector(`[data-option-index="${activeIndex}"]`)
        if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      }, [open, positioned, activeIndex])

      React.useEffect(() => {
        if (!open) return undefined
        const onResize = () => onOpenChangeRef.current(false)
        const onScroll = (event) => {
          const target = event.target
          if (target === document || target === window) {
            onOpenChangeRef.current(false)
            return
          }
          if (typeof Node === 'undefined' || !(target instanceof Node)) return
          if (menuRef.current !== null && menuRef.current.contains(target)) return
          if (triggerRef.current !== null && target.contains(triggerRef.current)) onOpenChangeRef.current(false)
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [open])

      React.useEffect(() => {
        if (open && (disabled || optionCount === 0)) onOpenChangeRef.current(false)
      }, [open, disabled, optionCount])

      const focusTrigger = () => {
        const el = triggerRef.current
        if (el !== null && typeof el.focus === 'function') el.focus()
      }

      const choose = (index) => {
        const option = options[index]
        if (option === undefined) return
        onOpenChange(false)
        if (option.value !== value) onChange(option.value)
        focusTrigger()
      }

      const onMenuKeyDown = (event) => {
        if (optionCount === 0) return
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          scrollActiveRef.current = true
          setActiveIndex((index) => Math.min(optionCount - 1, index + 1))
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          scrollActiveRef.current = true
          setActiveIndex((index) => Math.max(0, index - 1))
          return
        }
        if (event.key === 'Home') {
          event.preventDefault()
          scrollActiveRef.current = true
          setActiveIndex(0)
          return
        }
        if (event.key === 'End') {
          event.preventDefault()
          scrollActiveRef.current = true
          setActiveIndex(Math.max(0, optionCount - 1))
          return
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          choose(activeIndex)
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onOpenChange(false)
          focusTrigger()
          return
        }
        if (event.key === 'Tab') {
          onOpenChange(false)
          focusTrigger()
        }
      }

      const trigger = h(
        'button',
        {
          ref: triggerRef,
          type: 'button',
          disabled,
          className: 'dsh-subagent-select-btn',
          'data-subagent-select-trigger': id,
          'aria-haspopup': 'listbox',
          'aria-expanded': open === true,
          'aria-controls': listboxId,
          'aria-label': ariaLabel,
          onClick: () => {
            if (!disabled) onOpenChange(!open)
          },
          onKeyDown: (event) => {
            if (disabled) return
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open) {
              event.preventDefault()
              onOpenChange(true)
            }
          },
          style: {
            width: '100%',
            height: 28,
            boxSizing: 'border-box',
            padding: '0 8px 0 10px',
            borderRadius: 8,
            border: `1px solid ${open ? tokens.accent : tokens.line}`,
            background: tokens.field,
            color: disabled ? tokens.faint : tokens.text,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            minWidth: 0,
            font: 'inherit',
            fontSize: 12,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.55 : 1,
            textAlign: 'left',
          },
        },
        h(
          'span',
          { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          label,
        ),
        h(SelectCaret, { open }),
      )

      let menu = null
      if (open && !disabled && optionCount > 0 && pos !== null) {
        menu = h(
          'div',
          {
            ref: menuRef,
            id: listboxId,
            role: 'listbox',
            tabIndex: -1,
            'aria-label': ariaLabel,
            'aria-activedescendant':
              activeIndex >= 0 && activeIndex < optionCount ? `${listboxId}-opt-${activeIndex}` : undefined,
            'data-subagent-select-menu': 'true',
            className: LIVE_SCROLL_CLASS,
            onKeyDown: onMenuKeyDown,
            style: {
              position: 'fixed',
              zIndex: 2147483010,
              left: pos.left,
              ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }),
              width: pos.width,
              maxHeight: pos.maxHeight,
              overflowY: 'auto',
              overscrollBehavior: 'contain',
              padding: 4,
              boxSizing: 'border-box',
              borderRadius: 10,
              border: `1px solid ${tokens.panelLine}`,
              background: tokens.panel,
              color: tokens.text,
              boxShadow: 'var(--dsw-elevation-prominent, 0 12px 32px rgba(0,0,0,0.36))',
              outline: 'none',
              font: '12px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
            },
          },
          options.flatMap((option, index) => {
            const active = option.value === value
            const highlighted = index === activeIndex
            const row = h(
              'div',
              {
                key: `option-${option.value}-${index}`,
                id: `${listboxId}-opt-${index}`,
                role: 'option',
                'aria-selected': active,
                'data-option-index': index,
                tabIndex: -1,
                onMouseDown: (event) => event.preventDefault(),
                onMouseEnter: () => {
                  scrollActiveRef.current = false
                  setActiveIndex(index)
                },
                onClick: () => choose(index),
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  minHeight: 28,
                  padding: '4px 8px',
                  boxSizing: 'border-box',
                  borderRadius: 6,
                  fontSize: 12,
                  lineHeight: '18px',
                  cursor: 'pointer',
                  userSelect: 'none',
                  color: active ? tokens.accent : tokens.text,
                  fontWeight: active ? 500 : 400,
                  background: highlighted
                    ? active
                      ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent)'
                      : tokens.hover
                    : active
                      ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent)'
                      : 'transparent',
                },
              },
              h(
                'span',
                { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                option.label,
              ),
              active ? h(SelectCheck) : null,
            )
            if (option.dividerAfter !== true) return [row]
            return [
              row,
              h('div', {
                key: `divider-${index}`,
                role: 'separator',
                style: { height: 1, margin: '4px 4px', background: tokens.line },
              }),
            ]
          }),
        )
      }

      const menuNode =
        menu === null
          ? null
          : ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body
            ? ReactDOM.createPortal(menu, document.body)
            : menu

      return h(React.Fragment, null, trigger, menuNode)
    }

    function PermissionSegmented(props) {
      const value = props.value
      const onChange = props.onChange
      const refs = {
        reject: React.useRef(null),
        unspecified: React.useRef(null),
        allow: React.useRef(null),
      }
      const choose = (next) => {
        if (next === value) return
        onChange(next)
        const el = refs[next] ? refs[next].current : null
        if (el !== null && typeof el.focus === 'function') el.focus()
      }
      const options = [
        { value: 'reject', label: '仅审阅', hint: '仅审阅：子代理只读，不修改文件、不执行命令（reject）' },
        {
          value: 'unspecified',
          label: '不指定',
          hint: '不指定：权限由每次 ext_subagent 调用的 permission 参数决定；调用也不传时按仅审阅（reject）处理',
        },
        { value: 'allow', label: '文件操作', hint: '文件操作：允许子代理修改文件、执行命令（allow）' },
      ]
      const currentIndex = options.findIndex((option) => option.value === value)
      const step = (delta) => {
        const base = currentIndex >= 0 ? currentIndex : delta > 0 ? -1 : 0
        choose(options[(base + delta + options.length) % options.length].value)
      }
      return h(
        'div',
        {
          role: 'radiogroup',
          'aria-label': '工具权限',
          style: {
            display: 'grid',
            gridTemplateColumns: '1fr 1fr 1fr',
            gap: 2,
            height: 28,
            padding: 2,
            boxSizing: 'border-box',
            borderRadius: 8,
            border: `1px solid ${tokens.line}`,
            background: tokens.field,
          },
        },
        options.map((option) => {
          const selected = value === option.value
          const warn = option.value === 'allow'
          return h(
            'button',
            {
              key: option.value,
              ref: refs[option.value],
              type: 'button',
              role: 'radio',
              'aria-checked': selected,
              tabIndex: selected ? 0 : -1,
              title: option.hint,
              className: 'dsh-subagent-seg-btn',
              onClick: () => choose(option.value),
              onKeyDown: (event) => {
                if (
                  event.key === 'ArrowLeft' ||
                  event.key === 'ArrowRight' ||
                  event.key === 'ArrowUp' ||
                  event.key === 'ArrowDown'
                ) {
                  event.preventDefault()
                  step(event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1)
                }
              },
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                height: 22,
                padding: 0,
                borderRadius: 6,
                borderWidth: 1,
                borderStyle: 'solid',
                borderColor: selected
                  ? warn
                    ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent)'
                    : tokens.panelLine
                  : 'transparent',
                background: selected
                  ? warn
                    ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, var(--dsw-alias-bg-layer-2, #2c2c2e))'
                    : tokens.panel
                  : 'transparent',
                color: selected ? (warn ? tokens.warn : tokens.text) : tokens.sub,
                font: 'inherit',
                fontSize: 12,
                fontWeight: selected ? 600 : 400,
                cursor: 'pointer',
                boxShadow: selected && !warn ? '0 1px 2px rgba(0,0,0,0.18)' : 'none',
              },
            },
            warn
              ? h('span', {
                  style: {
                    width: 5,
                    height: 5,
                    borderRadius: 3,
                    background: selected ? tokens.warn : tokens.faint,
                    flex: 'none',
                  },
                })
              : null,
            option.label,
          )
        }),
      )
    }

    /** Codex / Claude 的额度卡片：DeepSeek 余额、官方套餐窗口或不可用说明。 */
    function GenericQuotaCard(props) {
      const quota = props.quota
      const dotColor = DOT_COLOR[quota.level] ?? tokens.faint
      const cardStyle = {
        borderRadius: 8,
        border: `1px solid ${tokens.line}`,
        background: tokens.field,
        overflow: 'hidden',
        minWidth: 0,
      }
      const money = (value) => {
        const number = Number(value)
        if (!Number.isFinite(number)) return typeof value === 'string' && value !== '' ? value : '—'
        try {
          return number.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        } catch {
          return number.toFixed(2)
        }
      }
      const symbol = quota.currency === 'CNY' ? '¥' : quota.currency === 'USD' ? '$' : quota.currency ? `${quota.currency} ` : ''
      let content = null
      if (quota.mode === 'balance') {
        const available = quota.available !== false
        content = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', minWidth: 0 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('span', { style: { width: 6, height: 6, borderRadius: 3, background: dotColor, flex: 'none' } }),
              h('span', { style: { fontSize: 11.5, fontWeight: 500, color: tokens.sub } }, `${quota.provider || 'DeepSeek'} 余额`),
            ),
            h(
              'span',
              {
                style: {
                  fontSize: 16,
                  fontWeight: 600,
                  lineHeight: 1.2,
                  fontVariantNumeric: 'tabular-nums',
                  color: available ? tokens.text : tokens.danger,
                  whiteSpace: 'nowrap',
                },
              },
              `${symbol}${money(quota.totalText !== '' && quota.totalText !== undefined ? quota.totalText : quota.total)}`,
            ),
          ),
          h(
            'span',
            { style: { fontSize: 10, color: tokens.faint, lineHeight: 1.35 } },
            `${available ? '充值' : '余额不足'} ${symbol}${money(quota.toppedUp)} · 赠送 ${symbol}${money(quota.granted)}`,
          ),
        )
      } else if (quota.mode === 'buckets' && Array.isArray(quota.groups) && quota.groups.length > 0) {
        content = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
          quota.groups.map((group, index) => {
            const groupColor = DOT_COLOR[group.level] ?? dotColor
            const buckets = Array.isArray(group.buckets) ? group.buckets : []
            return h(
              'div',
              {
                key: group.id || `group-${index}`,
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '7px 10px',
                  borderTop: index === 0 ? 'none' : `1px solid ${tokens.line}`,
                  minWidth: 0,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                h('span', { style: { width: 6, height: 6, borderRadius: 3, background: groupColor, flex: 'none' } }),
                h('span', { style: { fontSize: 11.5, fontWeight: 500, color: tokens.sub } }, group.label || quota.provider || '额度'),
              ),
              ...buckets.map((bucket, bucketIndex) => {
                const pct =
                  typeof bucket.remaining === 'number' && Number.isFinite(bucket.remaining)
                    ? Math.max(0, Math.min(100, Math.floor(bucket.remaining * 100)))
                    : 0
                const reset = bucket.resetAt
                  ? bucket.windowMinutes && bucket.windowMinutes <= 360
                    ? resetClock(bucket.resetAt)
                    : formatResetTime(bucket.resetAt)
                  : ''
                const used = typeof bucket.usedPercent === 'number' ? Math.round(bucket.usedPercent * 10) / 10 : null
                return h(
                  'div',
                  { key: bucket.id || bucketIndex, style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 6, minWidth: 0 } },
                    h('span', { style: { fontSize: 10.5, color: tokens.faint } }, bucket.label || '额度'),
                    h(
                      'span',
                      { style: { fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: groupColor } },
                      formatPercent(bucket.remaining),
                    ),
                  ),
                  h(
                    'div',
                    { style: { height: 3, borderRadius: 2, background: tokens.line, overflow: 'hidden' } },
                    h('div', { style: { height: '100%', width: `${pct}%`, borderRadius: 2, background: groupColor } }),
                  ),
                  h(
                    'span',
                    { style: { fontSize: 9.5, color: tokens.faint } },
                    `${used === null ? '' : `已用 ${used}%`}${used !== null && reset ? ' · ' : ''}${reset ? `重置 ${reset}` : ''}`,
                  ),
                )
              }),
            )
          }),
        )
      } else {
        content = h(
          'div',
          { style: { padding: '8px 10px', color: tokens.faint, fontSize: 11, lineHeight: 1.45, overflowWrap: 'anywhere' } },
          quota.note || quota.error || '暂无额度数据',
        )
      }
      const footerParts = []
      if (quota.error && (quota.mode === 'balance' || quota.mode === 'buckets')) footerParts.push('上次刷新失败，显示的是旧值')
      if (quota.mode !== 'unavailable' && quota.note) footerParts.push(String(quota.note))
      if (quota.checkedAt) {
        const clock = formatClock(quota.checkedAt)
        if (clock !== '') footerParts.push(`最近刷新 ${clock}`)
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        h('div', { style: cardStyle }, content),
        footerParts.length > 0
          ? h(
              'span',
              {
                style: {
                  ...styles.hint,
                  color: quota.error ? tokens.warn : tokens.faint,
                  overflowWrap: 'anywhere',
                },
              },
              footerParts.join(' · '),
            )
          : null,
      )
    }

    /** 本次宿主写入分类补丁后的重启提示：同一窗口点过「知道了」就不再重复打扰。 */
    let uiPatchNoticeAcknowledged = false

    function Control(props) {
      const sid = sessionIdOf(props)
      const [open, setOpen] = React.useState(false)
      const [state, setState] = React.useState(null)
      const [restartNoticeHidden, setRestartNoticeHidden] = React.useState(uiPatchNoticeAcknowledged)
      const [error, setError] = React.useState('')
      const [refreshing, setRefreshing] = React.useState(false)
      const [runs, setRuns] = React.useState([])
      const [anchor, setAnchor] = React.useState(null)
      const [hovered, setHovered] = React.useState(false)
      const [flash, setFlash] = React.useState(false)
      const [quotaState, setQuota] = React.useState(null)
      const [cliModels, setCliModels] = React.useState({})
      const [cliModelsLoading, setCliModelsLoading] = React.useState(false)
      const [manualModel, setManualModel] = React.useState(false)
      const [quotaLoading, setQuotaLoading] = React.useState(false)
      const [cliTools, setCliTools] = React.useState(null)
      const [cliToolsLoading, setCliToolsLoading] = React.useState(false)
      const [cliToolsStarting, setCliToolsStarting] = React.useState(false)
      const [cliToolsError, setCliToolsError] = React.useState('')
      const [cliTick, setCliTick] = React.useState(0)
      const [promptDraft, setPromptDraft] = React.useState('')
      const [promptDirty, setPromptDirty] = React.useState(false)
      const [pendingCustom, setPendingCustom] = React.useState(false)
      const [savingPrompt, setSavingPrompt] = React.useState(false)
      const [openSelectId, setOpenSelectId] = React.useState(null)
      const [dragIndex, setDragIndex] = React.useState(null)
      const [promptExpanded, setPromptExpanded] = React.useState(false)
      const [cliModelDraft, setCliModelDraft] = React.useState('')
      const triggerRef = React.useRef(null)
      const flashTimerRef = React.useRef(null)
      const quotaTimerRef = React.useRef(null)
      const quotaSeqRef = React.useRef(0)
      const cliToolsSeqRef = React.useRef(0)
      const lastCliJobRef = React.useRef('')
      const modelsSeqRef = React.useRef(0)
      const promptDirtyRef = React.useRef(false)
      const openSelectIdRef = React.useRef(null)
      const dragIndexRef = React.useRef(null)
      const rangePointerRef = React.useRef(false)
      const rangeRef = React.useRef(null)
      const rangeCleanupRef = React.useRef(null)
      const commitSliderIndexRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const lastPresetRef = React.useRef('balanced')

      const effective = state ? state.session || state.global : null
      const usage = state && state.usage && typeof state.usage === 'object' ? state.usage : null
      const restartNoticeVisible =
        state !== null && state.uiPatchRestartRequired === true && !restartNoticeHidden
      promptDirtyRef.current = promptDirty || pendingCustom
      openSelectIdRef.current = openSelectId

      const cancelRangeDrag = () => {
        const cleanup = rangeCleanupRef.current
        rangeCleanupRef.current = null
        if (typeof cleanup === 'function') {
          try {
            cleanup()
          } catch {
            /* ignore */
          }
        }
        rangePointerRef.current = false
        dragIndexRef.current = null
        setDragIndex(null)
      }

      React.useEffect(() => {
        ensurePanelStyle()
      }, [])

      React.useEffect(
        () => () => {
          const cleanup = rangeCleanupRef.current
          rangeCleanupRef.current = null
          if (typeof cleanup === 'function') {
            try {
              cleanup()
            } catch {
              /* ignore */
            }
          }
          rangePointerRef.current = false
          dragIndexRef.current = null
        },
        [],
      )

      React.useEffect(() => {
        if (open) return
        setOpenSelectId(null)
        cancelRangeDrag()
      }, [open])

      const load = React.useCallback(async () => {
        try {
          const response = await fetch(`${STATE_URL}?sid=${encodeURIComponent(sid)}`, {
            headers: { accept: 'application/json' },
          })
          const value = await response.json()
          if (value && value.ok === true) {
            setState(value)
            setError('')
            // 未保存的草稿不被后台刷新（如工具运行结束）覆盖。
            if (promptDirtyRef.current !== true) {
              const fresh = value.session || value.global
              setPromptDraft(fresh && typeof fresh.customPrompt === 'string' ? fresh.customPrompt : '')
            }
          } else {
            setError('读取设置失败')
          }
        } catch {
          setError('读取设置失败')
        }
      }, [sid])

      /**
       * 拉额度。只由三个时机触发：手动刷新（force）、运行结束后读缓存、初次挂载读缓存。
       * cacheOnly=true 只读宿主内存缓存，没有就显示「未检查」，绝不主动起 agy。
       * 失败时服务端会带上一次结果，前端保留旧值，不把面板闪成「未知」。
       */
      const loadQuota = React.useCallback(
        async ({ force = false, maxAgeMs = 10 * 60 * 1000, cacheOnly = false } = {}) => {
          const seq = ++quotaSeqRef.current
          setQuotaLoading(true)
          try {
            const params = new URLSearchParams({ sid })
            if (cacheOnly) params.set('cacheOnly', '1')
            else if (force) params.set('force', '1')
            else params.set('maxAge', String(maxAgeMs))
            const response = await fetch(`${QUOTA_URL}?${params.toString()}`, {
              headers: { accept: 'application/json' },
            })
            const value = await response.json()
            if (seq === quotaSeqRef.current && value && value.ok === true) setQuota(value)
          } catch {
            /* 额度读失败只影响显示，不影响设置 */
          } finally {
            if (seq === quotaSeqRef.current) setQuotaLoading(false)
          }
        },
        [sid],
      )

      const loadUniqueModels = React.useCallback(async (engineId, { force = false } = {}) => {
        if (engineId !== 'codex' && engineId !== 'claude') return
        const seq = ++modelsSeqRef.current
        setCliModelsLoading(true)
        try {
          const params = new URLSearchParams({ engine: engineId })
          if (force) params.set('force', '1')
          const response = await fetch(`${MODELS_URL}?${params.toString()}`, { headers: { accept: 'application/json' } })
          const value = await response.json()
          if (seq === modelsSeqRef.current && value && value.ok === true && value.modelsOk !== false && value.engine === engineId) {
            setCliModels((previous) => ({ ...previous, [engineId]: value }))
          } else if (seq === modelsSeqRef.current) {
            setCliModels((previous) => ({
              ...previous,
              [engineId]: {
                ok: false,
                engine: engineId,
                models: Array.isArray(previous[engineId]?.models) ? previous[engineId].models : [],
                error: value && value.error ? String(value.error) : '读取模型列表失败',
              },
            }))
          }
        } catch {
          if (seq === modelsSeqRef.current) {
            setCliModels((previous) => ({
              ...previous,
              [engineId]: {
                ok: false,
                engine: engineId,
                models: Array.isArray(previous[engineId]?.models) ? previous[engineId].models : [],
                error: '读取模型列表失败',
              },
            }))
          }
        } finally {
          if (seq === modelsSeqRef.current) setCliModelsLoading(false)
        }
      }, [])

      React.useEffect(() => {
        load()
        // 初次挂载只读宿主缓存，不主动查 agy；没有缓存就保持「未检查」，由手动刷新或运行前后触发。
        void loadQuota({ cacheOnly: true })
        const onFinished = () => {
          void load()
          // 运行结束后服务端会异步强制刷新额度；这里读两次缓存更新状态点，全程不阻塞也不主动查询。
          void loadQuota({ cacheOnly: true })
          if (quotaTimerRef.current !== null) clearTimeout(quotaTimerRef.current)
          quotaTimerRef.current = setTimeout(() => {
            void loadQuota({ cacheOnly: true })
          }, 8000)
          setFlash(true)
          if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
          flashTimerRef.current = setTimeout(() => setFlash(false), 5000)
        }
        runBus.addEventListener(RUN_FINISHED, onFinished)
        return () => {
          runBus.removeEventListener(RUN_FINISHED, onFinished)
          if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
          if (quotaTimerRef.current !== null) clearTimeout(quotaTimerRef.current)
        }
      }, [load, loadQuota])

      const loadRuns = React.useCallback(async () => {
        try {
          const query = sid === '' ? '' : `?sid=${encodeURIComponent(sid)}`
          const response = await fetch(`${RUNS_URL}${query}`, { headers: { accept: 'application/json' } })
          const value = await response.json()
          if (value && value.ok === true && Array.isArray(value.runs)) setRuns(value.runs)
        } catch {
          /* 运行列表失败不影响设置 */
        }
      }, [sid])

      React.useEffect(() => {
        if (!open) {
          setRuns([])
          return undefined
        }
        loadRuns()
        const timer = setInterval(loadRuns, 2000)
        return () => clearInterval(timer)
      }, [open, loadRuns])

      /**
       * 每天第一次打开面板时由宿主真正检查一次 CLI（宿主按自然日缓存，后续打开直接返回缓存）。
       * silent=true 用于安装任务的轮询，不闪「检查中」也不把瞬时网络失败写进界面错误。
       */
      const loadCliTools = React.useCallback(async ({ force = false, silent = false } = {}) => {
        const seq = ++cliToolsSeqRef.current
        if (!silent) setCliToolsLoading(true)
        try {
          const response = await fetch(`${CLI_URL}${force ? '?force=1' : ''}`, { headers: { accept: 'application/json' } })
          const value = await response.json()
          if (seq !== cliToolsSeqRef.current) return null
          if (value && value.ok === true) {
            setCliTools(value)
            setCliToolsError('')
            return value
          }
          if (!silent) setCliToolsError('读取 CLI 状态失败')
        } catch {
          if (seq === cliToolsSeqRef.current && !silent) setCliToolsError('读取 CLI 状态失败')
        } finally {
          if (seq === cliToolsSeqRef.current && !silent) setCliToolsLoading(false)
        }
        return null
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        void loadCliTools()
        return undefined
      }, [open, loadCliTools])

      React.useEffect(() => {
        if (!open) return undefined
        const current = cliTools && cliTools.job && typeof cliTools.job === 'object' ? cliTools.job : null
        if (current === null || current.state !== 'running') return undefined
        const timer = setTimeout(() => {
          void loadCliTools({ silent: true })
        }, 1200)
        return () => clearTimeout(timer)
      }, [open, cliTools, loadCliTools])

      // 运行中每 500ms 刷新一次已用时间，轮询接口本身仍按 1.2s 一次。
      const cliJobRunning =
        cliTools !== null &&
        typeof cliTools === 'object' &&
        cliTools.job !== null &&
        typeof cliTools.job === 'object' &&
        cliTools.job.state === 'running'
      React.useEffect(() => {
        if (!open || !cliJobRunning) return undefined
        const timer = setInterval(() => setCliTick((value) => (value + 1) % 1000000), 500)
        return () => clearInterval(timer)
      }, [open, cliJobRunning])

      React.useEffect(() => {
        const current = cliTools && cliTools.job && typeof cliTools.job === 'object' ? cliTools.job : null
        const key = current === null ? '' : `${current.id}:${current.state}`
        if (key === lastCliJobRef.current) return
        const previous = lastCliJobRef.current
        lastCliJobRef.current = key
        // 安装/升级结束后同步刷新引擎可用性与设置面板里的状态点。
        if (current !== null && (current.state === 'done' || current.state === 'failed') && previous === `${current.id}:running`) {
          void load()
          if (current.state === 'done') void loadCliTools({ silent: true })
        }
      }, [cliTools, load, loadCliTools])

      const runCliAction = React.useCallback(
        async (engine, action) => {
          setCliToolsStarting(true)
          setCliToolsError('')
          try {
            const response = await fetch(CLI_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ engine, action }),
            })
            const value = await response.json()
            if (value && value.ok === true && value.job) {
              setCliTools((previous) => (previous === null ? previous : { ...previous, job: value.job }))
              void loadCliTools({ silent: true })
            } else if (value && value.error === 'busy') {
              setCliToolsError('已有安装或升级任务在进行，请稍候')
            } else {
              setCliToolsError(value && value.message ? String(value.message) : '启动安装或升级失败')
            }
          } catch {
            setCliToolsError('启动安装或升级失败')
          } finally {
            setCliToolsStarting(false)
          }
        },
        [loadCliTools],
      )

      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const rawTarget = event.target
          const target = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget
          const closest = target && typeof target.closest === 'function' ? target.closest.bind(target) : null
          if (closest !== null && closest('[data-subagent-select-menu]') !== null) return
          const inPanel = closest !== null ? closest('[data-subagent-panel]') : null
          if (inPanel !== null) {
            if (openSelectIdRef.current !== null) {
              const pickerTrigger = closest('[data-subagent-select-trigger]')
              const triggerId =
                pickerTrigger !== null ? pickerTrigger.getAttribute('data-subagent-select-trigger') : null
              if (triggerId !== openSelectIdRef.current) setOpenSelectId(null)
            }
            return
          }
          if (triggerRef.current && triggerRef.current.contains(target)) {
            setOpenSelectId(null)
            return
          }
          setOpenSelectId(null)
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (openSelectIdRef.current !== null) {
            event.preventDefault()
            event.stopPropagation()
            const openedId = openSelectIdRef.current
            setOpenSelectId(null)
            requestAnimationFrame(() => {
              const panel = panelRef.current
              const el = panel !== null ? panel.querySelector(`[data-subagent-select-trigger="${openedId}"]`) : null
              if (el !== null && typeof el.focus === 'function') el.focus()
            })
            return
          }
          setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      const save = React.useCallback(
        async (patch) => {
          try {
            const response = await fetch(STATE_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sid, ...patch }),
            })
            const value = await response.json()
            if (value && value.ok === true) {
              setState(value)
              setError('')
              return true
            }
            setError(value && value.error ? String(value.error) : '保存失败')
            return false
          } catch {
            setError('保存失败')
            return false
          }
        },
        [sid],
      )

      const killRun = React.useCallback(
        async (id) => {
          try {
            await fetch(RUNS_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'kill', id, sid }),
            })
          } catch {
            /* ignore */
          }
          loadRuns()
        },
        [loadRuns, sid],
      )

      const measureAnchor = React.useCallback(() => {
        const el = triggerRef.current
        if (!el) return null
        const rect = el.getBoundingClientRect()
        const vw = window.innerWidth || document.documentElement.clientWidth || 0
        const vh = window.innerHeight || document.documentElement.clientHeight || 0
        if (vw <= 0 || vh <= 0) return null
        const margin = 8
        const gap = 6
        const width = Math.max(1, Math.min(300, vw - margin * 2))
        const left = Math.max(margin, Math.min(rect.left, Math.max(margin, vw - width - margin)))
        const spaceAbove = Math.max(0, rect.top - gap - margin)
        const spaceBelow = Math.max(0, vh - rect.bottom - gap - margin)
        const openAbove = spaceAbove >= spaceBelow
        const room = openAbove ? spaceAbove : spaceBelow
        // 高度必须同时受空间和 70vh 限制；padding 计入 border-box，不能把顶边顶出视口。
        const maxHeight = Math.max(1, Math.min(Math.floor(vh * 0.7), room))
        return openAbove
          ? { left, width, maxHeight, bottom: Math.max(margin, vh - rect.top + gap) }
          : { left, width, maxHeight, top: Math.max(margin, rect.bottom + gap) }
      }, [])

      const toggle = () => {
        const next = measureAnchor()
        if (next) setAnchor(next)
        setOpen((value) => !value)
        if (!open) {
          load()
          // 点开设置：按 10 分钟缓存取额度。10 分钟内（含运行前后刚查过的）直接用缓存，过期才查 agy。
          void loadQuota({ maxAgeMs: 10 * 60 * 1000 })
        }
      }

      React.useEffect(() => {
        if (!open) return undefined
        const onResize = () => {
          const next = measureAnchor()
          if (next) setAnchor(next)
        }
        window.addEventListener('resize', onResize)
        window.visualViewport?.addEventListener('resize', onResize)
        return () => {
          window.removeEventListener('resize', onResize)
          window.visualViewport?.removeEventListener('resize', onResize)
        }
      }, [open, measureAnchor])

      const enabled = effective ? effective.enabled === true : true
      const engines = state && Array.isArray(state.engines) && state.engines.length > 0 ? state.engines : FALLBACK_ENGINES
      const engineAvailability = state && state.engineAvailability && typeof state.engineAvailability === 'object' ? state.engineAvailability : {}
      const engine = effective && typeof effective.engine === 'string' ? effective.engine : 'antigravity'
      const engineAvailable = engineAvailability[engine] !== false
      const quota = quotaState && (quotaState.engine || 'antigravity') === engine ? quotaState : null
      // 状态点：插件关闭 → 灰；额度未知/查询失败 → 灰；其余按周/5h 剩余比例分级。
      const dotState =
        enabled !== true
          ? 'gray'
          : engine !== 'antigravity'
            ? !engineAvailable
              ? 'red'
              : quota && (quota.mode === 'balance' || quota.mode === 'buckets') && typeof quota.level === 'string'
                ? quota.level
                : 'gray'
            : quota && typeof quota.level === 'string' && quota.level !== 'unknown'
              ? quota.level
              : 'gray'
      const currentQuotaGroup = quota && quota.group && quota.quota ? quota.quota[quota.group] : null
      const fiveHourUsedPct = usedPercentOf(currentQuotaGroup?.fiveHour)
      const permission =
        effective === null || effective === undefined
          ? 'allow'
          : effective.permission === 'allow' || effective.permission === 'unspecified'
            ? effective.permission
            : 'reject'
      const model = effective ? effective.model || 'follow' : 'follow'
      const engineMeta = engines.find((item) => item.id === engine) || engines[0] || FALLBACK_ENGINES[0]
      const engineTitle = engineMeta.title || ENGINE_TITLES[engine] || 'Antigravity'
      const engineShort = engineMeta.short || 'agy'
      const stepEngineReady = state !== null && effective !== null
      React.useEffect(() => {
        if (!stepEngineReady) return
        publishStepEngine(engine)
      }, [stepEngineReady, engine])
      const engineEffort = engine === 'codex' ? effective?.codexEffort || 'follow' : engine === 'claude' ? effective?.claudeEffort || 'follow' : 'follow'
      const engineModel =
        engine === 'codex' ? effective?.codexModel || 'follow' : engine === 'claude' ? effective?.claudeModel || 'follow' : 'follow'
      const engineModelField = engine === 'codex' ? 'codexModel' : 'claudeModel'
      const engineEffortField = engine === 'codex' ? 'codexEffort' : 'claudeEffort'
      const engineEffortOptions = Array.isArray(engineMeta.effortOptions) ? engineMeta.effortOptions : []
      const models = state && state.global && Array.isArray(state.global.models) ? state.global.models : []
      const groups = groupModels(models)
      const cliModelResponse = engine !== 'antigravity' && cliModels ? cliModels[engine] || null : null
      const cliModelList = cliModelResponse && Array.isArray(cliModelResponse.models) ? cliModelResponse.models : []
      const hasCliModelList = cliModelList.length > 0
      const selectedCliModel = cliModelList.find((item) => item && item.id === engineModel) || null
      // follow 的默认模型未必是 priority 列表的第一项；不要用首项裁剪 effort。
      const activeCliModel = engineModel === 'follow' ? null : selectedCliModel
      const activeCliEfforts =
        activeCliModel && Array.isArray(activeCliModel.efforts)
          ? activeCliModel.efforts.filter((value) => typeof value === 'string' && value !== '')
          : []
      const effortSelectBase =
        activeCliEfforts.length > 0
          ? [
              { value: 'follow', label: '跟随引擎默认' },
              ...activeCliEfforts.map((value) => ({ value, label: EFFORT_LABEL[value] ?? value })),
            ]
          : engineEffortOptions.length > 0
            ? engineEffortOptions
            : [{ value: 'follow', label: '跟随引擎默认' }]
      const engineEffortSelectOptions =
        engineEffort !== 'follow' && !effortSelectBase.some((item) => item.value === engineEffort)
          ? [...effortSelectBase, { value: engineEffort, label: EFFORT_LABEL[engineEffort] ?? engineEffort }]
          : effortSelectBase
      const promptPresets =
        state && state.promptPresetsByEngine && Array.isArray(state.promptPresetsByEngine[engine])
          ? state.promptPresetsByEngine[engine]
          : state && Array.isArray(state.promptPresets)
            ? state.promptPresets
            : []
      const maxPromptLength =
        state && Number.isFinite(state.maxCustomPromptLength) && state.maxCustomPromptLength > 0
          ? state.maxCustomPromptLength
          : 2000
      const savedCustomPrompt = effective && typeof effective.customPrompt === 'string' ? effective.customPrompt : ''
      const savedCustomClean = savedCustomPrompt.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
      const serverPromptPreset = effective && typeof effective.promptPreset === 'string' ? effective.promptPreset : 'balanced'
      const shownPromptPreset = pendingCustom ? 'custom' : serverPromptPreset
      const activePromptPreset = promptPresets.find((preset) => preset.id === shownPromptPreset) || null
      const sliderServerIndex = SLIDER_PRESET_IDS.indexOf(serverPromptPreset)
      if (sliderServerIndex >= 0) lastPresetRef.current = serverPromptPreset
      const rememberedPresetIndex = SLIDER_PRESET_IDS.indexOf(lastPresetRef.current)
      const baseSliderIndex = sliderServerIndex >= 0 ? sliderServerIndex : rememberedPresetIndex >= 0 ? rememberedPresetIndex : 2
      const displaySliderIndex = dragIndex !== null ? dragIndex : baseSliderIndex
      const shownIsCustom = shownPromptPreset === 'custom'
      const sliderValueText =
        shownIsCustom && dragIndex === null
          ? '自定义'
          : SLIDER_SHORT_LABEL[SLIDER_PRESET_IDS[displaySliderIndex]] || ''
      const promptReady = promptPresets.length > 0 && effective !== null
      const sliderDimmed = shownIsCustom && dragIndex === null
      const collapsiblePromptText =
        activePromptPreset && typeof activePromptPreset.text === 'string' ? activePromptPreset.text : ''

      React.useEffect(() => {
        setCliModelDraft(engineModel === 'follow' ? '' : engineModel)
      }, [engine, engineModel])

      React.useEffect(() => {
        setManualModel(false)
      }, [engine])

      React.useEffect(() => {
        if (open && (engine === 'codex' || engine === 'claude')) void loadUniqueModels(engine)
      }, [open, engine, loadUniqueModels])

      React.useEffect(() => {
        // 只有自定义档默认展开；切到其余档位（含滑条/标签切换）或关闭重开都回到对应默认。
        setPromptExpanded(shownPromptPreset === 'custom')
      }, [open, shownPromptPreset])
      const promptDraftClean = promptDraft.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
      const promptTooLong = promptDraftClean.length > maxPromptLength
      const promptEmpty = promptDraftClean.length === 0
      // 草稿归一化后和已保存文本一致时不算未保存（改了又改回原值）。
      const promptHasUnsaved = pendingCustom || promptDraftClean !== savedCustomClean
      const canSavePrompt = promptHasUnsaved && !promptEmpty && !promptTooLong && !savingPrompt

      const current = model === 'follow' ? null : splitModelId(model)
      const currentBase = current === null ? '' : current.base
      const currentEffort = current === null ? null : current.effort
      const currentGroup = groups.find((group) => group.base === currentBase)

      const chooseBase = (base) => {
        if (base === 'follow') {
          save({ model: 'follow' })
          return
        }
        const group = groups.find((item) => item.base === base)
        if (group === undefined) return
        if (group.efforts.length === 0) {
          save({ model: group.base })
          return
        }
        const keep = currentEffort !== null && group.efforts.some((item) => item.value === currentEffort)
        const next =
          (keep ? currentEffort : null) ??
          (group.efforts.find((item) => item.value === 'high') ?? group.efforts[group.efforts.length - 1]).value
        save({ model: `${group.base}-${next}` })
      }

      const commitCliModel = () => {
        if (engine !== 'codex' && engine !== 'claude') return
        const raw = cliModelDraft.trim()
        const value = raw === '' ? 'follow' : raw
        if (value !== 'follow' && !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}(?:\[[0-9]+[kKmM]\])?$/.test(value)) {
          setError('模型 ID 需以字母或数字开头，可包含字母、数字、点、下划线、连字符、斜杠、冒号和 @（最长 200 字符），可选 [1M] 后缀')
          return
        }
        if (value === engineModel) {
          setManualModel(false)
          return
        }
        void save({ [engineModelField]: value }).then((ok) => {
          if (ok) setManualModel(false)
        })
      }

      const selectPromptPreset = (id) => {
        if (id === shownPromptPreset) return
        setError('')
        if (id !== 'custom' && pendingCustom && id === serverPromptPreset) {
          // 首次选自定义还没保存就切回原档：本地取消草稿即可，不必发一次幂等 POST。
          promptDirtyRef.current = false
          setPendingCustom(false)
          setPromptDirty(false)
          setPromptDraft(savedCustomPrompt)
          return
        }
        if (id === 'custom') {
          if (savedCustomPrompt !== '') {
            // 已有保存过的自定义文案：直接切到自定义档，编辑框回显已保存文本。
            promptDirtyRef.current = false
            setPendingCustom(false)
            setPromptDirty(false)
            setPromptDraft(savedCustomPrompt)
            void save({ promptPreset: 'custom' })
            return
          }
          // 第一次用自定义：不立刻落盘，先把当前档位文案填进草稿，等用户点保存再生效。
          const source =
            promptPresets.find((preset) => preset.id === serverPromptPreset) ||
            promptPresets.find((preset) => preset.id === 'balanced')
          promptDirtyRef.current = true
          setPendingCustom(true)
          setPromptDirty(false)
          setPromptDraft(source && typeof source.text === 'string' ? source.text : '')
          return
        }
        promptDirtyRef.current = false
        setPendingCustom(false)
        setPromptDirty(false)
        setPromptDraft(savedCustomPrompt)
        void save({ promptPreset: id })
      }

      const fillDefaultPrompt = () => {
        const balanced = promptPresets.find((preset) => preset.id === 'balanced')
        if (!balanced) return
        promptDirtyRef.current = true
        setPromptDraft(typeof balanced.text === 'string' ? balanced.text : '')
        setPromptDirty(true)
        setError('')
      }

      const saveCustomPrompt = async () => {
        if (savingPrompt) return
        if (!promptHasUnsaved) return
        const text = promptDraft.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
        if (text === '') {
          setError('自定义提示词不能为空')
          return
        }
        if (text.length > maxPromptLength) {
          setError(`自定义提示词不能超过 ${maxPromptLength} 字`)
          return
        }
        setSavingPrompt(true)
        try {
          const ok = await save({ promptPreset: 'custom', customPrompt: text })
          if (ok) {
            promptDirtyRef.current = false
            setPromptDraft(text)
            setPromptDirty(false)
            setPendingCustom(false)
          }
        } finally {
          setSavingPrompt(false)
        }
      }

      const toggleCustomPrompt = () => {
        if (shownPromptPreset !== 'custom') {
          selectPromptPreset('custom')
          return
        }
        const fallback = SLIDER_PRESET_IDS.indexOf(lastPresetRef.current) >= 0 ? lastPresetRef.current : 'balanced'
        if (pendingCustom && fallback === serverPromptPreset) {
          promptDirtyRef.current = false
          setPendingCustom(false)
          setPromptDirty(false)
          setPromptDraft(savedCustomPrompt)
          setError('')
          return
        }
        selectPromptPreset(fallback)
      }

      const commitSliderIndex = (raw) => {
        const index = Math.max(0, Math.min(SLIDER_PRESET_IDS.length - 1, Number(raw)))
        if (!Number.isFinite(index)) return
        const id = SLIDER_PRESET_IDS[index]
        if (id !== undefined && shownPromptPreset !== id) selectPromptPreset(id)
      }
      commitSliderIndexRef.current = commitSliderIndex

      const onSliderChange = (event) => {
        const raw = Number(event.target.value)
        if (!Number.isFinite(raw)) return
        const index = Math.max(0, Math.min(SLIDER_PRESET_IDS.length - 1, Math.round(raw)))
        if (rangePointerRef.current) {
          dragIndexRef.current = index
          setDragIndex(index)
          return
        }
        commitSliderIndex(index)
      }

      const onSliderPointerDown = () => {
        if (!promptReady) return
        if (typeof rangeCleanupRef.current === 'function') {
          try {
            rangeCleanupRef.current()
          } catch {
            /* ignore */
          }
          rangeCleanupRef.current = null
        }
        rangePointerRef.current = true
        dragIndexRef.current = null
        const onUp = () => finish(true)
        const onCancel = () => finish(false)
        const remove = () => {
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onCancel)
          if (rangeCleanupRef.current === remove) rangeCleanupRef.current = null
        }
        const finish = (commit) => {
          if (!rangePointerRef.current) return
          remove()
          rangePointerRef.current = false
          let index = dragIndexRef.current
          dragIndexRef.current = null
          setDragIndex(null)
          if (!commit) return
          if (index === null || index === undefined) {
            const raw = rangeRef.current !== null ? Number(rangeRef.current.value) : NaN
            index = Number.isFinite(raw) ? raw : null
          }
          if (index !== null) commitSliderIndexRef.current?.(index)
        }
        rangeCleanupRef.current = remove
        window.addEventListener('pointerup', onUp, { once: true })
        window.addEventListener('pointercancel', onCancel, { once: true })
      }

      // 关掉面板时丢弃未保存的草稿；重新打开后回到服务端已保存的档位。
      React.useEffect(() => {
        if (open) return
        promptDirtyRef.current = false
        setPendingCustom(false)
        setPromptDirty(false)
        setPromptDraft(savedCustomPrompt)
      }, [open])

      // 组件被复用到另一个会话时，丢弃上一个会话的草稿与未保存状态。
      React.useEffect(() => {
        promptDirtyRef.current = false
        setPendingCustom(false)
        setPromptDirty(false)
        setSavingPrompt(false)
        setPromptDraft('')
        setOpenSelectId(null)
        cancelRangeDrag()
      }, [sid])

      const icon = h('img', {
        src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAAEnQAABJ0Ad5mH3gAAAb5SURBVFhH3Zj7c5TVGcdtnbbamV7+gLbTmf5SfuhFpiBLYglVI0wFEqGIWi1KRQqGNvXS0oKlbe7JZpMACZltSDBiqCJRZAIxQRRGhRBRCkGRgCUSyCbmvtnbu+f9dJ5331c3L3uD0B/ab+aZTbLnPOdznnPOcy433PD/IuAL19Ps/q9ZwBfNzysamYpZPu3tpSybo68CM4H7gd8DfwEKgGKgFCiLYyVmmXxgPfA4cA9wC3CT2YYRgKuWVAS+ATyplOoC/EAI0EwLX6VZ9UJKKZ9SqgNYBHwZuNHefkIBXwJmA4dMp7ppRmNqCjJ9WP68gAv4VkqQVsiBNOBfSilxIk7lM4l00KMssSxA8S3WAkxLOidNwG8qpd6IcpJEOroBZAM0zF52sqSeGVVdKbUP+HpcyKjV+oQ5rFIxqaQRXWmE+joIvl1FaJ8LdeIQBHxgtJ2SrDn66+jFeYWAm4ETZqUk/TfoUOEJhj9wcrlpGoPl32Ps6Wn4Vs5A21YKE95UIa1CMtRfuQIwKj/NAIIpwRlDq9H7yXO813orp1+cxXn3bVwumMvw7+bivXcWIbcL/P5U5qRICp0HvntF6okCvM9MA0m7LUM7PHGe/R3L2fva3RzYncWR+sV0ORdzYV0WA6vuZmzpnWj7X7Uq2F1MktnmJcCRCDBX5kIywMiigCMXmtjyxgPU7n+U7btX81JjDgc2P87xv63kXO5D9D2UzejqFaihoaSA5hwcAO6SlDNpmKMAZYdICKibox8M+9l87E+sb/stz+zdQN6ufCoaS3i2tpiW4r/Sse4pzuSs5uLSJfhffz2V9COAg0BWIkDZkoxEbK9tyYremcHTrG3P5TctBTzWvJmcnQ08/ezzFNbuoM5Zx56NFbz15N85+XAOnsoadF2lAjgELE4EKPtmUkCxhlO7WLYnj3t317OkqZlljW0s33aInK2H2ehqpzq/mRfWN9CeW8H7fywn4Bn8rHNxJIDDwC8SAcrGHxfQcv+pb5RVbW4W7NrO/B37uKv+Hea7T7Fo60cs23yWxypOs67kXcryDtKwYQ97ntpO3/vnUgVcmghQTiAJACM/B3vOkvlCI5nPtZFR10nG1rNkbOnl9k0DzK/8lCUuD4+U9fBE8Yfk53dSveEA7732IWFNJYIUwJEpAkZU1tGJo76FOXXvkl59jrQqD2kVI/zU5WWuy8c85wTZZSP8qsTD2uILbMzvornpIybGg0S295i6DoC6zmggyIOvvIPDfYy0mm4cVf04XONML/bzgzyNH+Zp3FoYIrMsQFapl1+WDpNTeokKdw99nsB/N4JK1znSO0xGw3Fm13Qzq7Kfmc5x0suDrGgMU9SqKG/Xydmpk+lS3FGqsbAswAPOcXKrBjnZLYBxF/PUAMVnWOlsOdrHjGqJnMeAu8cdZO9JhTfwearzh+Ctbp1HGnTmFIdZVB7ivnIfTW8GCYR04ozyFAF1HY9XY+XLl5hZ1YfDNcZsZ5DmE8oAkkalXcNM0FO9kF2tM7dEsaBc4w/PhxgalzRl924oJUC5Q8QEFIAjPX7m1XlwVI7yoyI/a18MMxGMPWRSXqzlpI6jUCfTqciuDHO0OwIYo05KeTBmohZnmtLZ1jlO+qYhHOU+flwYovNC3MYMWZBrmiC9SOdnxYrSFkVYRf5vU0qAMbc6+WvAG2bVSyOkV45zS1GQgtZIkXhwIgMe6PgYbnfBHBnqSsUHlyKVbHVT2ur+bD8sWD19+ZSfO2vGcDgDrPlnmAGvGb2oFmJJ6ss0KN4P6SWQVqSTu1Mx4osJKIeFhYkA10QDWhP+TL/GgzvGyKjyc3+9RtflyEpMBmdJfHT3w/IGmFUEt5Xq/OOwjhZ1flBKybG/H7gjEWC2/cDaMxwm9xUvP6/1s9itcbg7MocSDa1dUlTqHPs3zN8EMwthwRadQ2c/X/Hmsb8X+EmiA+t0ICDlhSGg6RS0+chy+1lUG6K1a3Kvr0ZSR6J+4hNYWA3T83VW7dC5OByBN/shR/5vT4qeDVKeI962AH0hne1HNcrawxzvSbxiU5E1LQa8sOkg1LwZ+V2pzy5Nu8yXhtiA5qecaMesm5aVKqYKZ8ma11ZEJRDmlWTUnH/GaNr5DJlfyrVPniOkkmy/Ka3Wq5EBGUlfcmGXQIg9Ezd60TJXkLyVyB3VmN9WNK+zLL9iskHEf1Wwy4T8PtBq5iej02YqkL+v2UwfVhDHzcgJXPLHo2iZw/01YIVSSkA/Bi6bV0NJqJL1ZWsSk00+llnfS1mpI3nuoqxWpVSzOedkWK/5jdBKP+JEbvzyJDfPfNeTLUn2TTl9xDP5XkzKyg4hQPJ68R1rvqU8rPEUBSnPcmIy/FMx8WH5nBpcLEU7vxaz+/uf138AdbPasdalHjQAAAAASUVORK5CYII=',
        width: 14,
        height: 14,
        alt: '',
        'aria-hidden': true,
        style: { borderRadius: 3, flex: 'none', display: 'block' },
      })

      const engineIcon =
        engine === 'codex' || engine === 'claude'
          ? h('img', {
              src: iconSrcForEngine(engine),
              width: 14,
              height: 14,
              alt: '',
              'aria-hidden': true,
              style: { borderRadius: 3, flex: 'none', display: 'block' },
            })
          : icon

      const row = (label, control) => h('div', { style: styles.row }, h('span', { style: styles.label }, label), control)

      const effortDisabled = currentGroup === undefined || currentGroup.efforts.length === 0
      const modelOptions = [
        { value: 'follow', label: `跟随 ${engineTitle} 当前选择`, dividerAfter: true },
        ...groups.map((group) => ({ value: group.base, label: group.label })),
      ]
      const effortOptions = effortDisabled
        ? []
        : [
            ...(currentEffort === null ? [{ value: '', label: '（未指定）' }] : []),
            ...currentGroup.efforts.map((item) => ({
              value: item.value,
              label: EFFORT_LABEL[item.value] ?? item.value,
            })),
          ]
      const effortPlaceholder = model === 'follow' ? `跟随 ${engineTitle} 当前选择` : '该模型无强度变体'
      const cliModelSelectOptions = [
        { value: 'follow', label: `跟随 ${engineTitle} 默认`, dividerAfter: true },
        ...cliModelList.map((item) => ({ value: item.id, label: item.label || item.id })),
      ]
      if (engineModel !== 'follow' && !cliModelList.some((item) => item.id === engineModel)) {
        cliModelSelectOptions.push({ value: engineModel, label: `${engineModel}（当前自定义）` })
      }
      cliModelSelectOptions.push({ value: '__custom__', label: '自定义模型 ID…' })
      const showCliModelSelect = (engine === 'codex' || engine === 'claude') && hasCliModelList && !manualModel
      const quotaNoteStyle = {
        padding: '8px 10px',
        borderRadius: 8,
        border: `1px solid ${tokens.line}`,
        background: tokens.field,
        color: tokens.faint,
        fontSize: 11,
      }
      const chooseCliModel = (next) => {
        if (next === '__custom__') {
          setOpenSelectId(null)
          setCliModelDraft(engineModel === 'follow' ? '' : engineModel)
          setError('')
          setManualModel(true)
          return
        }
        if (next === engineModel) return
        const item = next === 'follow' ? null : cliModelList.find((modelItem) => modelItem.id === next)
        const nextEfforts = item && Array.isArray(item.efforts) ? item.efforts : []
        const patch = { [engineModelField]: next }
        if (engineEffort !== 'follow' && nextEfforts.length > 0 && !nextEfforts.includes(engineEffort)) {
          patch[engineEffortField] = 'follow'
        }
        void save(patch)
      }

      const cliToolsView = (() => {
        const payload = cliTools
        const rows = payload && Array.isArray(payload.engines) ? payload.engines : []
        const job = payload && payload.job && typeof payload.job === 'object' ? payload.job : null
        const jobRunning = job !== null && job.state === 'running'
        const queuedList =
          payload && typeof payload === 'object' && Array.isArray(payload.queue)
            ? payload.queue.filter((entry) => entry && typeof entry.engine === 'string')
            : []
        const jobTitle = (id) =>
          (rows.find((item) => item && item.id === id) || {}).title || ENGINE_TITLES[id] || 'CLI'
        const jobVerb = job !== null && job.action === 'install' ? '安装' : '升级'
        const rowViews = rows.map((item) => {
          if (!item || typeof item !== 'object') return null
          const title = item.title || ENGINE_TITLES[item.id] || String(item.id || '')
          const version = typeof item.version === 'string' ? item.version : ''
          const latest = typeof item.latest === 'string' ? item.latest : ''
          let detail = ''
          let detailColor = tokens.faint
          if (item.status === 'installed') {
            if (item.upgradeAvailable === true && latest !== '') {
              detail = `${version} → ${latest}`
              detailColor = tokens.accent
            } else if (item.upgradeAvailable === false) {
              detail = `${version} · 已是最新`
              detailColor = tokens.sub
            } else {
              detail = version + (item.latestError ? ' · 无法检查更新' : ' · 已安装')
            }
          } else if (item.status === 'missing') {
            detail = '未安装'
            detailColor = tokens.sub
          } else if (item.status === 'broken') {
            detail = version !== '' ? `${version} · 安装异常` : '安装异常'
            detailColor = tokens.danger
          } else {
            detail = item.error ? `检查失败：${item.error}` : '检查失败'
            detailColor = tokens.warn
          }
          const action = item.action === 'upgrade' || item.action === 'install' ? item.action : null
          const runningHere = jobRunning && job !== null && job.engine === item.id
          const queuedHere = queuedList.some((entry) => entry.engine === item.id)
          const disabled = runningHere || queuedHere || cliToolsLoading || cliToolsStarting
          const label = runningHere
            ? action === 'upgrade'
              ? '升级中…'
              : '安装中…'
            : queuedHere
              ? '已排队'
              : action === 'upgrade'
                ? '升级'
                : item.status === 'broken'
                  ? '重新安装'
                  : '安装'
          const button =
            action === null
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-subagent-ctrl-btn',
                    disabled,
                    'aria-label': `${title} ${action === 'upgrade' ? '升级' : '安装'}`,
                    title:
                      queuedHere
                        ? '当前任务完成后自动开始'
                        : jobRunning && !runningHere
                          ? `${jobTitle(job.engine)} 正在${jobVerb}，完成后自动开始`
                          : action === 'upgrade' && latest !== ''
                            ? `升级到 ${latest}`
                            : item.error || item.latestError || undefined,
                    style: {
                      ...styles.refreshBtn,
                      flex: 'none',
                      ...(action === 'upgrade' && !disabled
                        ? {
                            borderColor: tokens.accent,
                            color: tokens.accent,
                            background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)',
                          }
                        : {}),
                      ...(disabled ? { opacity: 0.5, cursor: 'default' } : {}),
                    },
                    onClick: () => void runCliAction(item.id, action),
                  },
                  label,
                )
          return h(
            'div',
            {
              key: item.id,
              'data-cli-engine': item.id,
              style: {
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) auto',
                alignItems: 'center',
                gap: 8,
                padding: '6px 8px',
                borderRadius: 8,
                border: `1px solid ${tokens.line}`,
                background: tokens.field,
              },
            },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
              h('span', { style: { fontSize: 12, fontWeight: 500, color: tokens.text } }, title),
              h(
                'span',
                {
                  title: item.error || item.latestError || detail,
                  style: { fontSize: 10.5, color: detailColor, overflowWrap: 'anywhere' },
                },
                detail,
              ),
            ),
            button,
          )
        })
        const checkedAt =
          payload && Number.isFinite(payload.checkedAt) && payload.checkedAt > 0 ? formatClock(payload.checkedAt) : ''
        // cliTick 每 500ms 触发重渲染，这里用 Date.now() 重新计算运行时长。
        const jobElapsedMs =
          job !== null && Number.isFinite(job.startedAt)
            ? Math.max(
                0,
                (job.state === 'running'
                  ? Date.now()
                  : Number.isFinite(job.endedAt) && job.endedAt > 0
                    ? job.endedAt
                    : Date.now()) - job.startedAt,
              )
            : 0
        const jobElapsedText =
          job === null
            ? ''
            : jobElapsedMs < 60000
              ? `${Math.floor(jobElapsedMs / 1000)} 秒`
              : `${Math.floor(jobElapsedMs / 60000)} 分 ${Math.floor((jobElapsedMs % 60000) / 1000)} 秒`
        const jobPhase = job !== null && typeof job.phase === 'string' ? job.phase : ''
        const jobPhaseLabel =
          jobPhase === 'download'
            ? '正在下载'
            : jobPhase === 'verify'
              ? '正在校验安装结果'
              : job !== null && job.state === 'running'
                ? `正在${jobVerb}`
                : ''
        const jobDownloaded =
          job !== null && Number.isFinite(job.downloadedBytes) && job.downloadedBytes > 0 ? job.downloadedBytes : 0
        const jobTotal = job !== null && Number.isFinite(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : null
        const jobPercent =
          job !== null && Number.isFinite(job.percent) ? Math.max(0, Math.min(100, job.percent)) : null
        const jobDetail = job !== null && typeof job.detail === 'string' ? job.detail : ''
        const queuedLine =
          queuedList.length === 0
            ? null
            : h(
                'div',
                { style: { ...styles.hint, fontSize: 10.5, color: tokens.faint } },
                `已排队：${queuedList
                  .map((entry) => `${entry.action === 'install' ? '安装' : '升级'} ${jobTitle(entry.engine)}`)
                  .join('、')}`,
              )
        const jobLine =
          job === null
            ? null
            : h(
                'div',
                {
                  role: 'status',
                  'aria-live': 'polite',
                  style: {
                    ...styles.hint,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    minWidth: 0,
                    color: job.state === 'failed' ? tokens.warn : job.state === 'done' ? tokens.success : tokens.sub,
                    overflowWrap: 'anywhere',
                  },
                },
                job.state === 'running'
                  ? h(
                      React.Fragment,
                      null,
                      h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            minWidth: 0,
                          },
                        },
                        h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, `正在${jobVerb} ${jobTitle(job.engine)}…`),
                        h(
                          'span',
                          { style: { flex: 'none', color: tokens.faint, fontVariantNumeric: 'tabular-nums' } },
                          jobElapsedText,
                        ),
                      ),
                      h(
                        'div',
                        {
                          className: `dsh-subagent-cli-progress${jobPercent === null ? ' is-indeterminate' : ''}`,
                          role: 'progressbar',
                          'aria-label': `正在${jobVerb} ${jobTitle(job.engine)}`,
                          'aria-valuemin': 0,
                          'aria-valuemax': 100,
                          ...(jobPercent === null ? {} : { 'aria-valuenow': Math.round(jobPercent) }),
                        },
                        h('span', jobPercent === null ? undefined : { style: { width: `${jobPercent}%` } }),
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', flexWrap: 'wrap', gap: '2px 8px', fontSize: 10.5, color: tokens.sub } },
                        h('span', null, jobPhaseLabel),
                        jobDownloaded > 0
                          ? h(
                              'span',
                              null,
                              `已下载 ${(jobDownloaded / 1024 / 1024).toFixed(1)} MB${
                                jobTotal === null ? '' : ` / ${(jobTotal / 1024 / 1024).toFixed(1)} MB`
                              }`,
                            )
                          : null,
                        jobPercent !== null ? h('span', null, `${Math.round(jobPercent)}%`) : null,
                      ),
                      jobDetail === ''
                        ? null
                        : h(
                            'div',
                            {
                              title: jobDetail,
                              style: {
                                fontSize: 10.5,
                                color: tokens.faint,
                                whiteSpace: 'pre-wrap',
                                overflowWrap: 'anywhere',
                              },
                            },
                            jobDetail,
                          ),
                    )
                  : h(
                      'span',
                      null,
                      job.state === 'done'
                        ? `${jobTitle(job.engine)}${jobVerb}完成${jobElapsedText === '' ? '' : `（${jobElapsedText}）`}`
                        : `${jobTitle(job.engine)}${jobVerb}失败${job.error ? `：${job.error}` : ''}`,
                    ),
              )
        return h(
          'div',
          {
            'data-subagent-cli-tools': 'true',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              minWidth: 0,
              paddingTop: 10,
              borderTop: `1px solid ${tokens.line}`,
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('span', { style: styles.label }, '命令行工具'),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-subagent-ctrl-btn',
                disabled: cliToolsLoading || jobRunning,
                title: checkedAt === '' ? '重新检查三个 CLI' : `上次检查 ${checkedAt}，点击可重新检查`,
                style: {
                  ...styles.refreshBtn,
                  height: 22,
                  padding: '0 8px',
                  fontSize: 10.5,
                  ...(cliToolsLoading || jobRunning ? { opacity: 0.5, cursor: 'default' } : {}),
                },
                onClick: () => void loadCliTools({ force: true }),
              },
              cliToolsLoading ? '检查中…' : '刷新',
            ),
          ),
          cliToolsError === '' ? null : h('div', { role: 'alert', style: styles.error }, cliToolsError),
          rowViews.length === 0
            ? h(
                'div',
                { style: styles.hint },
                cliToolsLoading ? '正在检查三个 CLI 的安装与更新…' : cliToolsError === '' ? '暂无检查结果' : '',
              )
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, rowViews),
          jobLine,
          queuedLine,
          h(
            'div',
            { style: { ...styles.hint, fontSize: 10.5 } },
            `每天首次打开时自动检查${checkedAt === '' ? '' : ` · 上次 ${checkedAt}`}`,
          ),
        )
      })()

      const panel = open
        ? h(
            'div',
            {
              ref: panelRef,
              'data-subagent-panel': 'true',
              role: 'dialog',
              'aria-label': `${engineTitle} 子代理设置`,
              className: LIVE_SCROLL_CLASS,
              style: anchor
                ? {
                    ...styles.panel,
                    left: anchor.left,
                    width: anchor.width,
                    maxHeight: anchor.maxHeight,
                    ...(typeof anchor.top === 'number' ? { top: anchor.top } : { bottom: anchor.bottom }),
                  }
                : { ...styles.panel, left: 8, bottom: 120 },
            },
            h(
              'div',
              { style: styles.panelHead },
              h('span', { style: { ...styles.panelTitle, display: 'inline-flex', alignItems: 'center', gap: 6 } }, engineIcon, `${engineTitle} 子代理`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-subagent-ctrl-btn',
                  style: styles.closeBtn,
                  'aria-label': '关闭',
                  onClick: () => setOpen(false),
                },
                '×',
              ),
            ),
            row(
              '启用',
              h(
                'button',
                {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': enabled,
                  'aria-label': `启用 ${engineTitle} 子代理`,
                  style: {
                    ...styles.switchTrack,
                    background: enabled ? tokens.accent : tokens.field,
                    borderColor: enabled ? tokens.accent : tokens.line,
                  },
                  onClick: () => {
                    const next = !enabled
                    void save({ enabled: next }).then((ok) => {
                      // 切换开关也查额度，同样吃 10 分钟缓存（最近一次查询到现在不满 10 分钟就不重查）。
                      if (ok) void loadQuota({ maxAgeMs: 10 * 60 * 1000 })
                    })
                  },
                },
                h('span', {
                  style: {
                    ...styles.switchKnob,
                    left: enabled ? 20 : 2,
                    background: enabled ? tokens.thumb : tokens.sub,
                  },
                }),
              ),
            ),
            row(
              '引擎',
              h(
                'div',
                {
                  role: 'radiogroup',
                  'aria-label': '子代理引擎',
                  style: {
                    display: 'grid',
                    gridTemplateColumns: `repeat(${engines.length}, minmax(0, 1fr))`,
                    gap: 2,
                    height: 28,
                    padding: 2,
                    boxSizing: 'border-box',
                    borderRadius: 8,
                    border: `1px solid ${tokens.line}`,
                    background: tokens.field,
                  },
                },
                engines.map((item) => {
                  const selected = engine === item.id
                  const available = engineAvailability[item.id] !== false
                  return h(
                    'button',
                    {
                      key: item.id,
                      type: 'button',
                      role: 'radio',
                      'aria-checked': selected,
                      tabIndex: selected ? 0 : -1,
                      className: 'dsh-subagent-seg-btn',
                      title: `${item.description}${available ? '' : '（未找到本机 CLI）'}`,
                      onClick: () => {
                        if (!selected) {
                          void save({ engine: item.id }).then((ok) => {
                            if (ok) void loadQuota({ maxAgeMs: 10 * 60 * 1000 })
                          })
                        }
                      },
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 5,
                        height: 22,
                        padding: 0,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderStyle: 'solid',
                        borderColor: selected ? tokens.panelLine : 'transparent',
                        background: selected ? tokens.panel : 'transparent',
                        color: selected ? tokens.text : tokens.sub,
                        font: 'inherit',
                        fontSize: 12,
                        fontWeight: selected ? 600 : 400,
                        cursor: 'pointer',
                        boxShadow: selected ? '0 1px 2px rgba(0,0,0,0.18)' : 'none',
                      },
                    },
                    h('span', {
                      style: {
                        width: 5,
                        height: 5,
                        borderRadius: 3,
                        flex: 'none',
                        background: available ? (selected ? tokens.accent : tokens.faint) : tokens.danger,
                      },
                    }),
                    item.label,
                  )
                }),
              ),
            ),
            row(
              '权限',
              h(PermissionSegmented, {
                value: permission,
                onChange: (next) => void save({ permission: next }),
              }),
            ),
            row(
              '模型',
              engine === 'antigravity'
                ? h(CustomSelect, {
                    id: 'model',
                    value: model === 'follow' ? 'follow' : currentBase,
                    options: modelOptions,
                    placeholder: model === 'follow' ? `跟随 ${engineTitle} 当前选择` : model,
                    ariaLabel: `${engineTitle} 模型`,
                    open: openSelectId === 'model',
                    onOpenChange: (next) => setOpenSelectId(next ? 'model' : null),
                    onChange: chooseBase,
                    minWidth: 218,
                  })
                : showCliModelSelect
                  ? h(CustomSelect, {
                      id: 'model',
                      value: engineModel,
                      options: cliModelSelectOptions,
                      placeholder: engineModel === 'follow' ? `跟随 ${engineTitle} 默认` : engineModel,
                      ariaLabel: `${engineTitle} 模型`,
                      open: openSelectId === 'model',
                      onOpenChange: (next) => setOpenSelectId(next ? 'model' : null),
                      onChange: chooseCliModel,
                      minWidth: 218,
                    })
                  : h('input', {
                      type: 'text',
                      value: cliModelDraft,
                      placeholder: hasCliModelList ? '自定义模型 ID，留空跟随引擎默认' : '留空跟随引擎默认',
                      spellCheck: false,
                      autoFocus: manualModel,
                      'aria-label': `${engineTitle} 模型 ID`,
                      title: cliModelResponse && cliModelResponse.error ? String(cliModelResponse.error) : undefined,
                      className: 'dsh-subagent-textarea',
                      style: {
                        ...styles.control,
                        boxSizing: 'border-box',
                        padding: '0 8px',
                        font: 'inherit',
                        cursor: 'text',
                      },
                      onChange: (event) => {
                        setCliModelDraft(event.target.value)
                        setError('')
                      },
                      onBlur: commitCliModel,
                      onKeyDown: (event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          event.stopPropagation()
                          setManualModel(false)
                          setCliModelDraft(engineModel === 'follow' ? '' : engineModel)
                          return
                        }
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          event.currentTarget.blur()
                        }
                      },
                    }),
            ),
            row(
              '思考强度',
              engine === 'antigravity'
                ? h(CustomSelect, {
                    id: 'effort',
                    value: effortDisabled ? '' : currentEffort ?? '',
                    options: effortOptions,
                    placeholder: effortPlaceholder,
                    disabled: effortDisabled,
                    ariaLabel: `${engineTitle} 思考强度`,
                    open: openSelectId === 'effort',
                    onOpenChange: (next) => setOpenSelectId(next ? 'effort' : null),
                    onChange: (next) => {
                      if (currentGroup === undefined || next === '') return
                      void save({ model: `${currentGroup.base}-${next}` })
                    },
                    minWidth: 208,
                  })
                : h(CustomSelect, {
                    id: 'effort',
                    value: engineEffort,
                    options: engineEffortSelectOptions,
                    ariaLabel: `${engineTitle} 思考强度`,
                    open: openSelectId === 'effort',
                    onOpenChange: (next) => setOpenSelectId(next ? 'effort' : null),
                    onChange: (next) => void save({ [engineEffortField]: next }),
                    minWidth: 208,
                  }),
            ),
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  minWidth: 0,
                  paddingTop: 10,
                  borderTop: `1px solid ${tokens.line}`,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                h('span', { style: styles.label }, '调用倾向'),
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 'none' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: !promptReady,
                      'aria-pressed': shownPromptPreset === 'custom',
                      className: 'dsh-subagent-custom-pill',
                      title:
                        shownPromptPreset === 'custom'
                          ? '切回上一个预设档位'
                          : savedCustomClean !== ''
                            ? '使用已保存的自定义提示词'
                            : '用自定义提示词替代预设文案',
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        height: 22,
                        padding: '0 9px',
                        borderRadius: 999,
                        border: `1px solid ${shownPromptPreset === 'custom' ? tokens.accent : tokens.line}`,
                        background:
                          shownPromptPreset === 'custom'
                            ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent)'
                            : 'transparent',
                        color: shownPromptPreset === 'custom' ? tokens.accent : tokens.sub,
                        fontSize: 11,
                        lineHeight: '20px',
                        fontFamily: 'inherit',
                        cursor: promptReady ? 'pointer' : 'default',
                        opacity: promptReady ? 1 : 0.45,
                        whiteSpace: 'nowrap',
                      },
                      onClick: toggleCustomPrompt,
                    },
                    savedCustomClean !== '' || promptHasUnsaved
                      ? h('span', {
                          style: {
                            width: 5,
                            height: 5,
                            borderRadius: 3,
                            flex: 'none',
                            background: promptHasUnsaved ? tokens.warn : tokens.accent,
                          },
                        })
                      : null,
                    '自定义',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-subagent-ctrl-btn',
                      disabled: !promptReady,
                      'aria-expanded': promptExpanded,
                      'aria-controls': 'dsh-subagent-prompt-collapsible',
                      'aria-label': promptExpanded ? '收起注入的提示词' : '查看注入的提示词',
                      title: promptExpanded ? '收起注入的提示词' : '查看注入的提示词',
                      onClick: () => setPromptExpanded((value) => !value),
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: 22,
                        height: 22,
                        padding: 0,
                        borderRadius: 6,
                        border: '1px solid transparent',
                        background: 'transparent',
                        color: tokens.sub,
                        fontFamily: 'inherit',
                        cursor: promptReady ? 'pointer' : 'default',
                        opacity: promptReady ? 1 : 0.45,
                        flex: 'none',
                      },
                    },
                    h(
                      'span',
                      {
                        'aria-hidden': true,
                        style: {
                          display: 'inline-block',
                          fontSize: 10,
                          lineHeight: 1,
                          transform: promptExpanded ? 'rotate(90deg)' : 'none',
                          transition: 'transform 120ms ease',
                        },
                      },
                      '▸',
                    ),
                  ),
                ),
              ),
              promptReady
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { style: { position: 'relative', display: 'flex', alignItems: 'center', height: 24, marginTop: 2 } },
                      h(
                        'div',
                        {
                          'aria-hidden': true,
                          style: {
                            position: 'absolute',
                            left: 7,
                            right: 7,
                            top: '50%',
                            height: 4,
                            transform: 'translateY(-50%)',
                            borderRadius: 2,
                            background: tokens.line,
                            pointerEvents: 'none',
                          },
                        },
                        h('div', {
                          style: {
                            position: 'absolute',
                            left: 0,
                            top: 0,
                            bottom: 0,
                            width: sliderDimmed ? '0%' : `${(displaySliderIndex / (SLIDER_PRESET_IDS.length - 1)) * 100}%`,
                            borderRadius: 2,
                            background: tokens.accent,
                            opacity: sliderDimmed ? 0 : 1,
                            transition: dragIndex !== null ? 'none' : 'width 140ms ease, opacity 140ms ease',
                          },
                        }),
                        SLIDER_PRESET_IDS.map((id, index) => {
                          const reached = !sliderDimmed && index <= displaySliderIndex
                          return h('span', {
                            key: id,
                            style: {
                              position: 'absolute',
                              left: `${(index / (SLIDER_PRESET_IDS.length - 1)) * 100}%`,
                              top: '50%',
                              width: 6,
                              height: 6,
                              boxSizing: 'border-box',
                              borderRadius: 3,
                              transform: 'translate(-50%, -50%)',
                              background: reached ? tokens.accent : tokens.panel,
                              border: reached ? 'none' : `1.5px solid ${tokens.panelLine}`,
                              opacity: sliderDimmed ? 0.45 : 1,
                              transition: 'background 140ms ease, opacity 140ms ease',
                            },
                          })
                        }),
                      ),
                      h('input', {
                        ref: rangeRef,
                        type: 'range',
                        className: `dsh-subagent-range${sliderDimmed ? ' is-custom' : ''}`,
                        min: 0,
                        max: SLIDER_PRESET_IDS.length - 1,
                        step: 1,
                        value: displaySliderIndex,
                        disabled: !promptReady,
                        'aria-label': `${engineTitle} 调用倾向`,
                        'aria-valuetext': sliderValueText,
                        onChange: onSliderChange,
                        onPointerDown: onSliderPointerDown,
                        style: { width: '100%' },
                      }),
                    ),
                    h(
                      'div',
                      { style: { position: 'relative', height: 18, marginTop: 2 } },
                      SLIDER_PRESET_IDS.map((id, index) => {
                        const isActive = !sliderDimmed && index === displaySliderIndex
                        const labelStyle = {
                          position: 'absolute',
                          top: 0,
                          padding: '2px 0',
                          border: 'none',
                          background: 'transparent',
                          fontFamily: 'inherit',
                          fontSize: 11,
                          lineHeight: '14px',
                          cursor: 'pointer',
                          color: isActive ? tokens.text : tokens.faint,
                          fontWeight: isActive ? 600 : 400,
                          whiteSpace: 'nowrap',
                        }
                        if (index === 0) {
                          labelStyle.left = 0
                          labelStyle.textAlign = 'left'
                        } else if (index === SLIDER_PRESET_IDS.length - 1) {
                          labelStyle.right = 0
                          labelStyle.textAlign = 'right'
                        } else {
                          labelStyle.left = `calc(7px + (100% - 14px) * ${index / (SLIDER_PRESET_IDS.length - 1)})`
                          labelStyle.transform = 'translateX(-50%)'
                        }
                        return h(
                          'button',
                          {
                            key: id,
                            type: 'button',
                            className: 'dsh-subagent-stop-label',
                            disabled: !promptReady,
                            style: labelStyle,
                            onClick: () => {
                              if (shownPromptPreset !== id) selectPromptPreset(id)
                            },
                          },
                          SLIDER_SHORT_LABEL[id] || id,
                        )
                      }),
                    ),
                  )
                : h('div', { style: styles.hint }, '加载中…'),
              promptReady
                ? h(
                    'div',
                    {
                      id: 'dsh-subagent-prompt-collapsible',
                      style: {
                        display: promptExpanded ? 'flex' : 'none',
                        flexDirection: 'column',
                        gap: 6,
                        minWidth: 0,
                      },
                    },
                    shownPromptPreset === 'custom'
                        ? [
                            h('textarea', {
                              key: 'custom-prompt',
                              className: 'dsh-subagent-textarea dsh-subagent-live-scroll',
                              value: promptDraft,
                              rows: 6,
                              spellCheck: false,
                              'aria-label': '自定义调用提示词',
                              placeholder: `写清主模型什么时候应该调用 ${engineTitle}、怎么分工（${SAVE_SHORTCUT_LABEL} 保存）`,
                              style: {
                                boxSizing: 'border-box',
                                width: '100%',
                                minHeight: 96,
                                maxHeight: 220,
                                resize: 'vertical',
                                padding: '6px 8px',
                                borderRadius: 8,
                                border: `1px solid ${promptTooLong ? tokens.danger : tokens.line}`,
                                background: tokens.field,
                                color: tokens.text,
                                font: '11.5px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
                              },
                              onChange: (event) => {
                                promptDirtyRef.current = true
                                setPromptDraft(event.target.value)
                                setPromptDirty(true)
                                setError('')
                              },
                              onKeyDown: (event) => {
                                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                                  event.preventDefault()
                                  void saveCustomPrompt()
                                }
                              },
                            }),
                            h(
                              'div',
                              { key: 'custom-actions', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
                              h(
                                'span',
                                { style: { color: promptTooLong ? tokens.danger : tokens.faint, fontSize: 10.5, fontVariantNumeric: 'tabular-nums' } },
                                `${promptDraftClean.length} / ${maxPromptLength}${promptHasUnsaved ? ' · 未保存' : ' · 已保存'}`,
                              ),
                              h(
                                'div',
                                { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-subagent-ctrl-btn',
                                    style: { ...styles.refreshBtn, height: 22, padding: '0 8px', fontSize: 10.5 },
                                    onClick: fillDefaultPrompt,
                                  },
                                  '填入默认',
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-subagent-ctrl-btn dsh-subagent-save-btn',
                                    disabled: !canSavePrompt,
                                    style: {
                                      ...styles.refreshBtn,
                                      height: 22,
                                      padding: '0 10px',
                                      fontSize: 10.5,
                                      ...(canSavePrompt
                                        ? {
                                            borderColor: tokens.accent,
                                            color: tokens.accent,
                                            background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)',
                                          }
                                        : { opacity: 0.5, cursor: 'default' }),
                                    },
                                    onClick: () => void saveCustomPrompt(),
                                  },
                                  savingPrompt ? '保存中…' : '保存',
                                ),
                              ),
                            ),
                            promptEmpty && promptHasUnsaved
                              ? h('span', { key: 'custom-empty', style: { ...styles.hint, color: tokens.danger } }, '提示词不能为空。')
                              : promptTooLong
                                ? h('span', { key: 'custom-long', style: { ...styles.hint, color: tokens.danger } }, `超过 ${maxPromptLength} 字上限，请精简后再保存。`)
                                : null,
                          ]
                        : h('textarea', {
                            key: 'readonly-prompt',
                            className: 'dsh-subagent-textarea dsh-subagent-live-scroll',
                            value: collapsiblePromptText,
                            rows: 6,
                            readOnly: true,
                            spellCheck: false,
                            'aria-label': '当前档位注入的提示词（只读）',
                            title: '预设档位的提示词只读；切到「自定义」可编辑自己的版本',
                            style: {
                              boxSizing: 'border-box',
                              width: '100%',
                              minHeight: 96,
                              maxHeight: 220,
                              resize: 'vertical',
                              padding: '6px 8px',
                              borderRadius: 8,
                              border: `1px solid ${tokens.line}`,
                              background: tokens.field,
                              color: tokens.text,
                              font: '11.5px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
                              cursor: 'default',
                            },
                          }),
                  )
                : null,
            ),
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  minWidth: 0,
                  paddingTop: 10,
                  borderTop: `1px solid ${tokens.line}`,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                h('span', { style: styles.label }, '额度'),
                enabled
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-subagent-ctrl-btn',
                        style: {
                          ...styles.refreshBtn,
                          height: 20,
                          padding: '0 8px',
                          fontSize: 10.5,
                          color: tokens.sub,
                          opacity: quotaLoading ? 0.55 : 1,
                          cursor: quotaLoading ? 'default' : 'pointer',
                        },
                        disabled: quotaLoading,
                        title: `强制重新查询 ${engineTitle} 额度`,
                        onClick: () => void loadQuota({ force: true }),
                      },
                      quotaLoading ? '刷新中…' : '刷新',
                    )
                  : null,
              ),
              enabled !== true
                ? h('div', { style: quotaNoteStyle }, '插件已关闭，不检查')
                : engine !== 'antigravity'
                  ? quota !== null && quota.mode !== 'unknown' && quota.notChecked !== true
                    ? h(GenericQuotaCard, { quota, engineTitle })
                    : quotaLoading
                      ? h('div', { style: quotaNoteStyle }, '检查中…')
                      : h('div', { style: quotaNoteStyle }, '未检查，点「刷新」')
                : quota !== null && quota.quota !== null
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
                      h(
                        'div',
                        {
                          style: {
                            borderRadius: 8,
                            border: `1px solid ${tokens.line}`,
                            background: tokens.field,
                            overflow: 'hidden',
                          },
                        },
                        ['gemini', 'claude']
                          .filter((key) => Boolean(quota.quota[key]))
                          .map((key, index) => {
                            const group = quota.quota[key]
                            const level = quota.levels ? quota.levels[key] : 'unknown'
                            const active = quota.group === key
                            const dotColor = DOT_COLOR[level] ?? tokens.faint
                            const weeklyVal = group.weekly?.remaining
                            const fiveVal = group.fiveHour?.remaining
                            const weeklyPct =
                              typeof weeklyVal === 'number' && Number.isFinite(weeklyVal)
                                ? Math.max(0, Math.min(100, Math.floor(weeklyVal * 100)))
                                : 0
                            const fivePct =
                              typeof fiveVal === 'number' && Number.isFinite(fiveVal)
                                ? Math.max(0, Math.min(100, Math.floor(fiveVal * 100)))
                                : 0
                            const weeklyReset = formatResetTime(group.weekly?.resetAt)
                            const fiveReset = resetClock(group.fiveHour?.resetAt)
                            const fiveUsedPct = usedPercentOf(group.fiveHour)
                            const metrics = [
                              { id: 'weekly', label: '周', value: weeklyVal, pct: weeklyPct, reset: weeklyReset },
                              {
                                id: 'fiveHour',
                                label: '5h',
                                value: fiveVal,
                                pct: fivePct,
                                reset: fiveReset,
                                used: fiveUsedPct,
                              },
                            ]
                            return h(
                              'div',
                              {
                                key,
                                title: active ? '当前模型所属额度组' : undefined,
                                style: {
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 6,
                                  padding: '7px 10px',
                                  background: active ? tokens.hover : 'transparent',
                                  borderTop: index > 0 ? `1px solid ${tokens.line}` : 'none',
                                  boxShadow: active ? `inset 2px 0 0 ${tokens.accent}` : 'none',
                                },
                              },
                              h(
                                'div',
                                {
                                  style: {
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: 6,
                                  },
                                },
                                h(
                                  'div',
                                  { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                                  h('span', {
                                    style: {
                                      width: 6,
                                      height: 6,
                                      borderRadius: 3,
                                      background: dotColor,
                                      flex: 'none',
                                    },
                                  }),
                                  h(
                                    'span',
                                    {
                                      style: {
                                        fontSize: 11.5,
                                        fontWeight: active ? 600 : 500,
                                        color: active ? tokens.text : tokens.sub,
                                        lineHeight: 1.2,
                                      },
                                    },
                                    key === 'gemini' ? 'Gemini' : 'Claude',
                                  ),
                                ),
                                active
                                  ? h(
                                      'span',
                                      {
                                        style: {
                                          fontSize: 9.5,
                                          lineHeight: '14px',
                                          padding: '0 5px',
                                          borderRadius: 4,
                                          border: `1px solid ${tokens.line}`,
                                          background: tokens.panel,
                                          color: tokens.accent,
                                          flex: 'none',
                                        },
                                      },
                                      '当前',
                                    )
                                  : null,
                              ),
                              h(
                                'div',
                                {
                                  style: {
                                    display: 'grid',
                                    gridTemplateColumns: '1fr 1fr',
                                    minWidth: 0,
                                  },
                                },
                                metrics.map((metric, mIdx) =>
                                  h(
                                    'div',
                                    {
                                      key: metric.id,
                                      style: {
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 3,
                                        minWidth: 0,
                                        paddingRight: mIdx === 0 ? 9 : 0,
                                        paddingLeft: mIdx === 1 ? 9 : 0,
                                        borderLeft: mIdx === 1 ? `1px solid ${tokens.line}` : 'none',
                                      },
                                    },
                                    h(
                                      'div',
                                      {
                                        style: {
                                          display: 'flex',
                                          alignItems: 'baseline',
                                          justifyContent: 'space-between',
                                          gap: 4,
                                        },
                                      },
                                      h(
                                        'span',
                                        { style: { fontSize: 10.5, color: tokens.faint, lineHeight: 1.2 } },
                                        metric.label,
                                      ),
                                      h(
                                        'span',
                                        {
                                          style: {
                                            fontSize: 12.5,
                                            fontWeight: 600,
                                            lineHeight: 1.15,
                                            fontVariantNumeric: 'tabular-nums',
                                            color: active ? tokens.text : tokens.sub,
                                          },
                                        },
                                        formatPercent(metric.value),
                                      ),
                                    ),
                                    h(
                                      'div',
                                      {
                                        style: {
                                          height: 3,
                                          borderRadius: 2,
                                          background: tokens.line,
                                          overflow: 'hidden',
                                        },
                                      },
                                      h('div', {
                                        style: {
                                          height: '100%',
                                          width: `${metric.pct}%`,
                                          borderRadius: 2,
                                          background: dotColor,
                                          opacity: active ? 1 : 0.55,
                                        },
                                      }),
                                    ),
                                    metric.used !== null && metric.used !== undefined
                                      ? h(
                                          'span',
                                          {
                                            style: {
                                              fontSize: 9.5,
                                              lineHeight: 1.2,
                                              color: tokens.faint,
                                              fontVariantNumeric: 'tabular-nums',
                                              whiteSpace: 'nowrap',
                                              overflow: 'hidden',
                                              textOverflow: 'ellipsis',
                                            },
                                          },
                                          `已用 ${metric.used}%${metric.reset !== '' ? ` · 重置 ${metric.reset}` : ''}`,
                                        )
                                      : metric.reset !== ''
                                      ? h(
                                          'span',
                                          {
                                            style: {
                                              fontSize: 9.5,
                                              lineHeight: 1.2,
                                              color: tokens.faint,
                                              fontVariantNumeric: 'tabular-nums',
                                              whiteSpace: 'nowrap',
                                              overflow: 'hidden',
                                              textOverflow: 'ellipsis',
                                            },
                                          },
                                          `重置 ${metric.reset}`,
                                        )
                                      : null,
                                  ),
                                ),
                              ),
                            )
                          }),
                      ),
                      quota.error || quota.checkedAt
                        ? h(
                            'div',
                            {
                              style: {
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                flexWrap: 'wrap',
                                gap: '2px 8px',
                                padding: '0 2px',
                              },
                            },
                            quota.error
                              ? h(
                                  'span',
                                  { style: { color: tokens.warn, fontSize: 10, lineHeight: 1.3 } },
                                  '上次刷新失败，显示的是旧值',
                                )
                              : null,
                            quota.checkedAt
                              ? h(
                                  'span',
                                  {
                                    style: {
                                      color: tokens.faint,
                                      fontSize: 10,
                                      lineHeight: 1.3,
                                      fontVariantNumeric: 'tabular-nums',
                                      marginLeft: 'auto',
                                    },
                                  },
                                  `最近刷新 ${formatClock(quota.checkedAt)}`,
                                )
                              : null,
                          )
                        : null,
                    )
                  : quotaLoading
                    ? h(
                        'div',
                        {
                          style: {
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: `1px solid ${tokens.line}`,
                            background: tokens.field,
                            color: tokens.faint,
                            fontSize: 11,
                          },
                        },
                        '检查中…',
                      )
                    : quota === null || quota.notChecked === true
                      ? h(
                          'div',
                          {
                            style: {
                              padding: '8px 10px',
                              borderRadius: 8,
                              border: `1px solid ${tokens.line}`,
                              background: tokens.field,
                              color: tokens.faint,
                              fontSize: 11,
                            },
                          },
                          '未检查，点「刷新」',
                        )
                      : h(
                          'div',
                          {
                            style: {
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 3,
                              padding: '8px 10px',
                              borderRadius: 8,
                              border: `1px solid ${tokens.line}`,
                              background: tokens.field,
                            },
                          },
                          h('span', { style: { color: tokens.sub, fontSize: 11 } }, '额度未知（查询失败）'),
                          quota.error
                            ? h(
                                'span',
                                {
                                  style: {
                                    color: tokens.warn,
                                    fontSize: 10,
                                    wordBreak: 'break-all',
                                    lineHeight: 1.4,
                                  },
                                  title: String(quota.error),
                                },
                                String(quota.error).slice(0, 160),
                              )
                            : null,
                        ),
            ),
            row(
              '累计',
              h(
                'span',
                { style: { color: tokens.faint, fontSize: 11, textAlign: 'right' } },
                usage !== null && usage.runs > 0
                  ? `${usage.runs} 次运行 · 累计上下文 ${formatTokens(usage.tokens)} token${fiveHourUsedPct === null ? '' : ` · 5h 已用 ${fiveHourUsedPct}%`}`
                  : '还没有运行过',
              ),
            ),
            h(
              'div',
              { style: styles.foot },
              h(
                'span',
                { style: styles.footText },
                engine === 'antigravity'
                  ? `${groups.length} 个模型 · ${models.length} 个变体`
                  : cliModelsLoading
                    ? '正在读取模型列表…'
                    : hasCliModelList
                      ? `${cliModelList.length} 个模型${cliModelResponse && cliModelResponse.error ? ' · 刷新失败，显示旧列表' : ''}`
                      : cliModelResponse && cliModelResponse.error
                        ? '模型列表读取失败，可手动输入模型 ID'
                        : '正在读取模型列表…',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-subagent-ctrl-btn',
                  style: styles.refreshBtn,
                  disabled: engine === 'antigravity' ? refreshing : cliModelsLoading,
                  onClick: async () => {
                    if (engine === 'antigravity') {
                      setRefreshing(true)
                      await save({ refreshModels: true })
                      setRefreshing(false)
                    } else {
                      await loadUniqueModels(engine, { force: true })
                    }
                  },
                },
                engine === 'antigravity'
                  ? refreshing
                    ? '刷新中…'
                    : '从 agy 刷新'
                  : cliModelsLoading
                    ? '刷新中…'
                    : '刷新模型',
              ),
            ),
            runs.length === 0
              ? null
              : h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      paddingTop: 8,
                      borderTop: `1px solid ${tokens.line}`,
                    },
                  },
                  h('span', { style: styles.footText }, `运行中 ${runs.length}`),
                  ...runs.map((run) =>
                    h(
                      'div',
                      {
                        key: run.id,
                        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
                      },
                      h(
                        'span',
                        {
                          title: run.title || run.name || run.id,
                          style: {
                            color: tokens.text,
                            fontSize: 11,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        run.title || run.name || run.id,
                      ),
                      h(
                        'button',
                        { type: 'button', style: styles.refreshBtn, onClick: () => killRun(run.id) },
                        '终止',
                      ),
                    ),
                  ),
                ),
            cliToolsView,
            error === '' ? null : h('div', { style: styles.error }, error),
          )
        : null

      const showStats = hovered || flash
      const statsText = [
        usage === null ? '' : usage.runs > 0 ? `${usage.runs} 次 · 累计上下文 ${formatTokens(usage.tokens)} token` : '还没有运行过',
        fiveHourUsedPct === null ? '' : `5h 已用 ${fiveHourUsedPct}%`,
      ]
        .filter((part) => part !== '')
        .join(' · ')

      const restartNotice = restartNoticeVisible
        ? h(
            'div',
            {
              role: 'status',
              'aria-live': 'polite',
              style: {
                position: 'fixed',
                // Windows 标题栏是 Electron 拖动区：用 DSH 的浮层顶距让开它，
                // 并显式 no-drag，否则「知道了」的点击会被标题栏拖动区吞掉。
                top: 'max(16px, var(--dsh-frame-overlay-top, 16px))',
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 2147483002,
                WebkitAppRegion: 'no-drag',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                boxSizing: 'border-box',
                maxWidth: 'min(560px, calc(100vw - 32px))',
                padding: '10px 12px',
                borderRadius: 10,
                border: `1px solid ${tokens.panelLine}`,
                borderLeft: `3px solid ${tokens.warn}`,
                background: tokens.panel,
                color: tokens.text,
                boxShadow: 'var(--dsw-elevation-prominent, 0 16px 40px rgba(0,0,0,0.32))',
                font: '12.5px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
              },
            },
            h('span', { style: { flex: 1, minWidth: 0 } }, '子代理分类补丁已写入，需要完全重启 DSH 才生效。'),
            h(
              'button',
              {
                type: 'button',
                style: {
                  flex: 'none',
                  padding: '3px 8px',
                  borderRadius: 6,
                  border: `1px solid ${tokens.line}`,
                  background: 'transparent',
                  color: tokens.text,
                  fontSize: 12,
                  cursor: 'pointer',
                },
                onClick: () => {
                  uiPatchNoticeAcknowledged = true
                  setRestartNoticeHidden(true)
                },
              },
              '知道了',
            ),
          )
        : null

      return h(
        'div',
        { style: styles.wrap },
        h(
          'button',
          {
            type: 'button',
            ref: triggerRef,
            style: styles.trigger,
            title:
              (enabled
                ? `${engineTitle} 子代理：已启用${engine !== 'antigravity' && !engineAvailable ? '（未找到本机 CLI）' : ''}`
                : `${engineTitle} 子代理：已关闭（调用会提示未开启并交回主会话）`) +
              (engine === 'antigravity' && currentQuotaGroup !== null
                ? `｜额度 ${quota.group === 'gemini' ? 'Gemini' : 'Claude'} 周剩余 ${formatPercent(currentQuotaGroup.weekly?.remaining)} · 5h 剩余 ${formatPercent(currentQuotaGroup.fiveHour?.remaining)}${fiveHourUsedPct === null ? '' : `（已用 ${fiveHourUsedPct}%）`}`
                : '') +
              (usage !== null && usage.runs > 0
                ? `｜${usage.runs} 次运行 · 累计上下文 ${formatTokens(usage.tokens)} token`
                : ''),
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': `${engineTitle} 子代理`,
            onClick: toggle,
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
          },
          engineIcon,
          h('span', {
            title:
              engine !== 'antigravity'
                ? enabled
                  ? !engineAvailable
                    ? `${engineTitle} CLI 未找到`
                    : quota && (quota.mode === 'balance' || quota.mode === 'buckets') && typeof quota.level === 'string'
                      ? quota.level === 'red'
                        ? '额度不足'
                        : quota.level === 'yellow'
                          ? '额度偏低'
                          : '额度充足'
                      : `${engineTitle} CLI 已就绪`
                  : '已关闭'
                : dotState === 'gray'
                  ? enabled
                    ? '额度未知'
                    : '已关闭'
                  : dotState === 'red'
                    ? '额度不足，运行会被拦下'
                    : dotState === 'yellow'
                      ? '额度偏低'
                      : '额度充足',
            style: {
              ...styles.dot,
              background: DOT_COLOR[dotState] ?? tokens.faint,
              boxShadow:
                dotState === 'red'
                  ? '0 0 6px color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)'
                  : dotState === 'yellow'
                    ? '0 0 6px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, transparent)'
                    : dotState === 'green'
                      ? '0 0 6px color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, transparent)'
                      : 'none',
              opacity: dotState === 'gray' ? 0.55 : 1,
            },
          }),
          h(
            'span',
            {
              style: {
                ...styles.statsWrap,
                maxWidth: showStats && statsText !== '' ? 260 : 0,
                opacity: showStats && statsText !== '' ? 1 : 0,
                marginLeft: showStats && statsText !== '' ? 2 : 0,
              },
              'aria-hidden': !showStats,
            },
            statsText,
          ),
        ),
        panel,
        restartNotice === null
          ? null
          : ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body
            ? ReactDOM.createPortal(restartNotice, document.body)
            : restartNotice,
      )
    }

    function resultTextOf(block) {
      if (!block || !Array.isArray(block.content)) return null
      const parts = []
      for (const item of block.content) {
        if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
        else if (item) parts.push(JSON.stringify(item))
      }
      return parts.join('\n').trim() || null
    }

    /** 运行结束的内部信号：工具卡片发，输入框控件收，用来刷新累计用量。 */
    const runBus = new EventTarget()
    const RUN_FINISHED = 'dsh-multi-subagent:run-finished'

    const LIVE_TAG_COLOR = {
      任务: tokens.sub,
      思考: tokens.faint,
      工具: tokens.accent,
      状态: tokens.sub,
      权限: tokens.warn,
      用量: tokens.faint,
      计划: tokens.sub,
      续接: tokens.sub,
      启动: tokens.sub,
      退出: tokens.faint,
      错误: tokens.danger,
      警告: tokens.danger,
    }

    /** 拆出 `HH:MM:SS [标签] 内容`；格式不符时整行当正文。 */
    function splitLiveLine(line) {
      const match = /^(\d{2}:\d{2}:\d{2}) \[([^\]]+)\] ([\s\S]*)$/.exec(String(line ?? ''))
      if (match === null) return { time: '', tag: '', text: String(line ?? '') }
      return { time: match[1], tag: match[2], text: match[3].replace(/ \[run:[a-z0-9]{6,16}\]$/, '') }
    }

    /**
     * 本次运行的启动时刻（毫秒）：取日志里最后一条 `HH:MM:SS [启动]`。
     *
     * 耗时的基准不能存在组件实例上——宿主重渲染工具卡片时会重建子树，ref 跟着归零，
     * 计时就从 0 重来一遍。日志里的 [启动] 时刻是这轮运行自己的锚点，卡片重建后
     * 重新拉一遍日志就能取回同一个值，计时自然接得上。
     * 日志只有时分秒：解析出的时刻比现在还晚（差 60s 以上）就判成前一天，跨午夜不会跳。
     */
    function startMsFromLines(lines) {
      let clock = ''
      for (const line of lines) {
        const match = /^(\d{2}):(\d{2}):(\d{2}) \[启动\]/.exec(String(line ?? ''))
        if (match !== null) clock = `${match[1]}:${match[2]}:${match[3]}`
      }
      if (clock === '') return null
      const [hour, minute, second] = clock.split(':').map(Number)
      const now = new Date()
      const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, second).getTime()
      return at > Date.now() + 60_000 ? at - 86_400_000 : at
    }

    function formatTokens(value) {
      if (!Number.isFinite(value) || value <= 0) return '0'
      // 四舍五入到 1.00M 的边界也归 M，避免出现「1000.0k」。
      if (value >= 999_950) return `${(value / 1_000_000).toFixed(2)}M`
      if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
      return String(Math.round(value))
    }

    /** 5 小时额度的已用百分比（0–100）：由剩余比例换算，数据缺失时为 null。 */
    function usedPercentOf(bucket) {
      const remaining = bucket?.remaining
      if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null
      return Math.round(Math.max(0, Math.min(1, 1 - remaining)) * 100)
    }

    function splitTableRow(line) {
      return line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim())
    }

    /** 行内元素：粗体、行内代码、链接。链接只显示文字，不跳转。 */
    function renderInline(text, keyPrefix) {
      const source = String(text ?? '')
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
      const parts = []
      let last = 0
      let index = 0
      let match
      while ((match = pattern.exec(source)) !== null) {
        if (match.index > last) parts.push(source.slice(last, match.index))
        const token = match[0]
        if (token.startsWith('**')) {
          parts.push(h('strong', { key: `${keyPrefix}-b${index}` }, token.slice(2, -2)))
        } else if (token.startsWith('`')) {
          parts.push(h('code', { key: `${keyPrefix}-c${index}`, style: styles.mdInlineCode }, token.slice(1, -1)))
        } else {
          const parsed = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          parts.push(
            h(
              'span',
              { key: `${keyPrefix}-a${index}`, style: styles.mdLink, title: parsed === null ? undefined : parsed[2] },
              parsed === null ? token : parsed[1],
            ),
          )
        }
        last = match.index + token.length
        index += 1
      }
      if (last < source.length) parts.push(source.slice(last))
      return parts.length === 0 ? [''] : parts
    }

    /**
     * 够用的 Markdown 子集：标题、表格、列表、围栏代码块、粗体、行内代码、链接。
     * agy 的回复常见表格，按纯文本显示会挤成一团。
     */
    function renderMarkdown(source) {
      const lines = String(source ?? '').split(/\r?\n/)
      const out = []
      let i = 0
      let key = 0

      while (i < lines.length) {
        const trimmed = lines[i].trim()
        if (trimmed === '') {
          i += 1
          continue
        }

        if (trimmed.startsWith('```')) {
          const body = []
          i += 1
          while (i < lines.length && !lines[i].trim().startsWith('```')) {
            body.push(lines[i])
            i += 1
          }
          i += 1
          out.push(h('pre', { key: `code${key++}`, style: styles.mdCode }, body.join('\n')))
          continue
        }

        if (
          trimmed.startsWith('|') &&
          i + 1 < lines.length &&
          /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) &&
          lines[i + 1].includes('-')
        ) {
          const header = splitTableRow(trimmed)
          i += 2
          const rows = []
          while (i < lines.length && lines[i].trim().startsWith('|')) {
            rows.push(splitTableRow(lines[i]))
            i += 1
          }
          out.push(
            h(
              'table',
              { key: `tbl${key++}`, style: styles.mdTable },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  header.map((cell, column) =>
                    h('th', { key: column, style: styles.mdTh }, renderInline(cell, `th${column}`)),
                  ),
                ),
              ),
              h(
                'tbody',
                null,
                rows.map((cells, row) =>
                  h(
                    'tr',
                    { key: row },
                    cells.map((cell, column) =>
                      h('td', { key: column, style: styles.mdTd }, renderInline(cell, `td${row}-${column}`)),
                    ),
                  ),
                ),
              ),
            ),
          )
          continue
        }

        const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
        if (heading !== null) {
          out.push(h('div', { key: `h${key++}`, style: styles.mdHeading }, renderInline(heading[2], 'h')))
          i += 1
          continue
        }

        if (/^[-*+]\s+/.test(trimmed)) {
          const items = []
          while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
            items.push(lines[i].trim().replace(/^[-*+]\s+/, ''))
            i += 1
          }
          out.push(
            h(
              'ul',
              { key: `ul${key++}`, style: styles.mdList },
              items.map((item, index) => h('li', { key: index }, renderInline(item, `li${index}`))),
            ),
          )
          continue
        }

        if (/^\d+[.)]\s+/.test(trimmed)) {
          const items = []
          while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
            items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''))
            i += 1
          }
          out.push(
            h(
              'ol',
              { key: `ol${key++}`, style: styles.mdList },
              items.map((item, index) => h('li', { key: index }, renderInline(item, `oi${index}`))),
            ),
          )
          continue
        }

        const paragraph = []
        while (i < lines.length) {
          const current = lines[i].trim()
          if (
            current === '' ||
            current.startsWith('```') ||
            current.startsWith('|') ||
            /^#{1,6}\s+/.test(current) ||
            /^[-*+]\s+/.test(current) ||
            /^\d+[.)]\s+/.test(current)
          ) {
            break
          }
          paragraph.push(current)
          i += 1
        }
        out.push(h('div', { key: `p${key++}`, style: styles.mdP }, renderInline(paragraph.join(' '), `p${key}`)))
      }
      return out
    }

    function SubagentToolRow(props) {
      const phase = props && props.phase
      const block = props && props.block
      const callId = block && typeof block.callId === 'string' ? block.callId : ''
      const sid = sessionIdOf(props)
      const [liveLines, setLiveLines] = React.useState([])
      const [stopping, setStopping] = React.useState(false)
      const [killing, setKilling] = React.useState(false)
      const [stopError, setStopError] = React.useState('')
      const [showLog, setShowLog] = React.useState(false)
      const [showResult, setShowResult] = React.useState(true)
      const [collapsed, setCollapsed] = React.useState(false)
      const [elapsed, setElapsed] = React.useState(0)
      const startedAtRef = React.useRef(0)
      const liveLinesRef = React.useRef([])
      const offsetRef = React.useRef(-1)
      const scrollRef = React.useRef(null)
      const stickRef = React.useRef(true)
      const [liveEngine, setLiveEngine] = React.useState('')

      // 运行中每秒刷新耗时；结束时停在最后一次 tick，完成态再用日志里的 [退出] 用时校准。
      // 基准优先取日志里的 [启动] 时刻：卡片被重建时实例上的 ref 会归零，靠它把计时接上。
      React.useEffect(() => {
        if (phase !== 'start') return undefined
        const tick = () => {
          const anchor = startMsFromLines(liveLinesRef.current)
          if (anchor === null && startedAtRef.current === 0) startedAtRef.current = Date.now()
          const base = anchor === null ? startedAtRef.current : anchor
          setElapsed(Math.max(0, Math.floor((Date.now() - base) / 1000)))
        }
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
      }, [phase])

      React.useEffect(() => {
        liveLinesRef.current = liveLines
      }, [liveLines])

      // 运行中时结果 metadata 还没生成，block.meta.engine 不存在；按 callId 从运行表取当前引擎。
      React.useEffect(() => {
        if (phase !== 'start' || callId === '') return undefined
        let cancelled = false
        let timer = null
        const poll = async () => {
          try {
            const query = sid !== '' ? `?sid=${encodeURIComponent(sid)}` : ''
            const response = await fetch(`${RUNS_URL}${query}`, { headers: { accept: 'application/json' } })
            const value = await response.json()
            const list = value && value.ok === true && Array.isArray(value.runs) ? value.runs : []
            const hit = list.find((run) => run && run.callId === callId)
            if (hit && typeof hit.engine === 'string' && ENGINE_TITLES[hit.engine]) {
              if (!cancelled) setLiveEngine(hit.engine)
              return
            }
          } catch {
            /* 下一轮再试 */
          }
          if (!cancelled) timer = setTimeout(() => void poll(), LIVE_POLL_MS)
        }
        void poll()
        return () => {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [phase, callId, sid])

      // 从运行中切到完成时通知输入框控件刷新累计用量；历史卡片重建不会触发。
      const previousPhaseRef = React.useRef(phase)
      React.useEffect(() => {
        const previous = previousPhaseRef.current
        previousPhaseRef.current = phase
        if (previous !== 'start' || phase !== 'result') return undefined
        const timer = setTimeout(() => {
          runBus.dispatchEvent(new Event(RUN_FINISHED))
        }, 400)
        return () => clearTimeout(timer)
      }, [phase])

      // 只在运行中拉实时输出。转后台模式下工具立刻返回、卡片很快进入 result，
      // 这里连第一轮都等不到，因此转后台模式天然不显示过程。
      const pull = React.useCallback(async () => {
        const offset = offsetRef.current
        const firstLoad = offset < 0
        const params = new URLSearchParams()
        params.set('limit', String(firstLoad ? LIVE_INITIAL_ROWS : LIVE_MAX_ROWS))
        if (!firstLoad) params.set('offset', String(offset))
        if (sid !== '') params.set('sid', sid)
        if (callId !== '') params.set('callId', callId)
        const query = `?${params.toString()}`
        try {
          const response = await fetch(`${EVENTS_URL}${query}`, { headers: { accept: 'application/json' } })
          const value = await response.json()
          if (value === null || typeof value !== 'object' || value.ok !== true) return
          if (typeof value.offset === 'number') offsetRef.current = value.offset
          const incoming = Array.isArray(value.events) ? value.events : []
          if (firstLoad) {
            // 只留本次运行：从最后一条 [启动] 起，避免混进上一轮的内容。
            let marker = -1
            for (let i = incoming.length - 1; i >= 0; i -= 1) {
              if (/^\d{2}:\d{2}:\d{2} \[启动\] /.test(incoming[i])) {
                marker = i
                break
              }
            }
            // 找不到 [启动] 行（CLI 缺失时只写了 [错误]、或运行输出超过首批行数被裁掉）
            // 时也保留后端按 runTag 隔离好的本次运行内容，不能整段丢弃。
            if (marker >= 0) setLiveLines(incoming.slice(marker))
            else if (incoming.length > 0) setLiveLines(incoming)
            return
          }
          if (incoming.length === 0) return
          setLiveLines((prev) => {
            const base = value.reset === true ? [] : prev
            const next = base.concat(incoming)
            return next.length > LIVE_MAX_ROWS ? next.slice(-LIVE_MAX_ROWS) : next
          })
        } catch {
          // 拉不到就等下一轮，卡片本身的运行状态不受影响。
        }
      }, [callId, sid])

      React.useEffect(() => {
        if (phase !== 'start') return undefined
        let timer = null
        const tick = () => {
          void pull()
          timer = setTimeout(tick, LIVE_POLL_MS)
        }
        timer = setTimeout(tick, LIVE_START_DELAY_MS)
        return () => {
          if (timer !== null) clearTimeout(timer)
        }
      }, [phase, pull])

      // 结束后补拉一次，把最后那条用量行也收进来，统计才准。
      React.useEffect(() => {
        if (phase !== 'result') return undefined
        let cancelled = false
        const timer = setTimeout(() => {
          if (!cancelled) void pull()
        }, 300)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [phase, pull])

      // 贴底时才自动跟随；用户往上翻历史就别抢滚动位置。
      React.useEffect(() => {
        const element = scrollRef.current
        if (element === null) return
        if (stickRef.current) element.scrollTop = element.scrollHeight
      }, [liveLines])

      const onScroll = React.useCallback(() => {
        const element = scrollRef.current
        if (element === null) return
        stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
      }, [])

      const stopRun = React.useCallback(async () => {
        if (stopping || killing) return
        setStopping(true)
        setStopError('')
        try {
          if (callId !== '') {
            // 按本次工具调用的 callId 精准终止，避免多会话或多任务并发时误杀。
            const response = await fetch(RUNS_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'kill', callId, sid }),
            })
            const value = await response.json()
            if (value && value.ok === true && value.requested === true) {
              setKilling(true)
              setStopping(false)
              return
            }
            setStopping(false)
            setStopError('没有进行中的运行')
            return
          }
          if (sid === '') {
            setStopping(false)
            setStopError('请从输入框面板终止')
            return
          }
          const listed = await fetch(`${RUNS_URL}?sid=${encodeURIComponent(sid)}`, {
            headers: { accept: 'application/json' },
          }).then((response) => response.json())
          const runs = listed && listed.ok === true && Array.isArray(listed.runs) ? listed.runs : []
          if (runs.length === 0) {
            setStopping(false)
            setStopError('没有进行中的运行')
            return
          }
          if (runs.length > 1) {
            setStopping(false)
            setStopError('本会话有多个运行，请从输入框面板选择终止')
            return
          }
          await fetch(RUNS_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'kill', id: runs[0].id, sid }),
          })
          setKilling(true)
          setStopping(false)
        } catch {
          setStopping(false)
          setStopError('终止失败')
        }
      }, [callId, killing, sid, stopping])

      const meta = block && typeof block === 'object' && block.meta && typeof block.meta === 'object' ? block.meta : null
      const metaKind = meta && typeof meta.kind === 'string' ? meta.kind : ''
      const metaEngineFromMeta = meta && typeof meta.engine === 'string' && ENGINE_TITLES[meta.engine] ? meta.engine : ''
      const metaEngineFromLive = liveEngine !== '' && ENGINE_TITLES[liveEngine] ? liveEngine : ''
      const metaEngineKnown = metaEngineFromMeta !== '' || metaEngineFromLive !== ''
      const metaEngine = metaEngineFromMeta || metaEngineFromLive || 'antigravity'
      const metaEngineTitle = ENGINE_TITLES[metaEngine] || 'Antigravity'
      const metaEngineShort = metaEngine === 'codex' ? 'codex' : metaEngine === 'claude' ? 'claude' : 'agy'
      const titleSubject = metaEngineKnown ? `${metaEngineTitle} 子代理` : '外部子代理'

      let state = 'preparing'
      let title = titleSubject
      let output = null
      if (phase === 'start') {
        state = 'running'
        title = `${titleSubject} · 运行中`
      } else if (phase === 'result') {
        const failed = (block && (block.isError === true || block.error !== undefined)) || metaKind === 'error'
        if (failed) {
          state = 'error'
          title = `${titleSubject} · 失败`
        } else if (metaKind === 'handoff') {
          state = 'handoff'
          title = `${titleSubject} · 已交回主会话（未完成）`
        } else if (metaKind === 'cancelled') {
          state = 'cancelled'
          title = `${titleSubject} · 已取消`
        } else if (metaKind === 'question') {
          state = 'question'
          title = `${titleSubject} · 等待回答`
        } else {
          state = 'ok'
          title = `${titleSubject} · 完成`
        }
        output = resultTextOf(block)
      }
      const dotColor =
        state === 'running'
          ? tokens.success
          : state === 'error'
            ? tokens.danger
            : state === 'handoff'
              ? tokens.warn
              : state === 'question'
                ? tokens.warn
              : tokens.faint

      const rows = liveLines.map((line, index) => {
        const parsed = splitLiveLine(line)
        // 单行 [用量] 是 agy 上报的单步上下文占用，标清楚免得和 DSH 上下文混淆。
        const tagText = parsed.tag === '用量' ? `${metaEngineShort}用量` : parsed.tag
        const rowLimit = parsed.tag === '任务' ? TASK_ROW_CHARS : LIVE_ROW_CHARS
        const text =
          parsed.text.length > rowLimit ? `${parsed.text.slice(0, rowLimit)}…` : parsed.text
        return h(
          'div',
          { key: `${index}:${line}`, style: styles.liveRow },
          parsed.tag === ''
            ? null
            : h(
                'span',
                { style: { ...styles.liveTag, color: LIVE_TAG_COLOR[parsed.tag] ?? tokens.sub } },
                tagText,
              ),
          h(
            'span',
            { style: styles.liveText },
            parsed.time === '' ? null : h('span', { style: styles.liveTime }, parsed.time),
            text,
          ),
        )
      })

      const logScroll =
        rows.length === 0
          ? null
          : h(
              'div',
              {
                ref: scrollRef,
                onScroll,
                onWheel: (event) => event.stopPropagation(),
                className: LIVE_SCROLL_CLASS,
                style: styles.liveScroll,
                'aria-label': `${metaEngineTitle} 实时输出（不进上下文）`,
              },
              ...rows,
            )

      const latestLine = liveLines.length > 0 ? liveLines[liveLines.length - 1] : ''
      const latestParsed = latestLine === '' ? null : splitLiveLine(latestLine)

      // 本次运行的统计：只数真实动作，agy 内部的 update_steps 不算。
      let toolCalls = 0
      let usedTokens = 0
      let durationSeconds = elapsed
      for (const line of liveLines) {
        if (/^(?:\d{2}:\d{2}:\d{2} )?\[任务\] /.test(line)) continue
        if (line.includes(' [工具] ') && !line.includes('[工具] update_steps')) toolCalls += 1
        const usage = /\[用量\] (\d+)\s*\//.exec(line)
        if (usage !== null) usedTokens += Number(usage[1])
        const ended = /\[退出\].*用时 (\d+)s/.exec(line)
        if (ended !== null) durationSeconds = Number(ended[1])
      }

      // 结果 metadata 里存着宿主统计好的值，刷新或重建后卡片仍能显示。
      const metaStats =
        block && typeof block === 'object' && block.meta && typeof block.meta === 'object' && block.meta.stats
          ? block.meta.stats
          : null
      if (metaStats !== null) {
        toolCalls = Number(metaStats.toolCalls) || toolCalls
        usedTokens = Number(metaStats.tokens) || usedTokens
        durationSeconds = Number(metaStats.seconds) || durationSeconds
      }
      const logLineCount =
        liveLines.length > 0 ? liveLines.length : metaStats !== null ? Number(metaStats.lines) || 0 : 0

      const statsVisible = state !== 'running' && (toolCalls > 0 || usedTokens > 0)

      const runningLog = state === 'running' && !collapsed ? logScroll : null

      // 过程与结果都做成缩进行：箭头表示状态，整行可点，不写「展开」「收起」。
      const sectionRow = (label, expanded, toggle) =>
        h(
          'div',
          {
            className: 'dsh-subagent-row',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': expanded,
            style: styles.sectionRow,
            onClick: toggle,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                toggle()
              }
            },
          },
          h('span', { style: styles.rowChevron }, expanded ? '▾' : '▸'),
          h('span', null, label),
        )

      const finishedLog =
        state !== 'running' && (rows.length > 0 || logLineCount > 0)
          ? h(
              'div',
              null,
              sectionRow('过程', showLog, () => setShowLog((value) => !value)),
              showLog
                ? logScroll !== null
                  ? h('div', { style: styles.logBody }, logScroll)
                  : h(
                      'div',
                      { style: { ...styles.logBody, color: tokens.faint, fontSize: 11 } },
                      '本次日志没有加载到当前页面，可以直接看 multi-subagent-live.log。',
                    )
                : null,
            )
          : null

      const resultLabel =
        state === 'error'
          ? '失败'
          : state === 'handoff'
            ? '已交回主会话'
          : state === 'cancelled'
              ? '已取消'
              : state === 'question'
                ? '提问'
              : '结果'
      const resultBorderColor =
        state === 'error'
          ? tokens.danger
          : state === 'handoff'
            ? tokens.warn
          : state === 'cancelled'
            ? tokens.line
            : state === 'question'
              ? tokens.warn
            : tokens.accent

      const resultBox =
        state !== 'running' && output !== null
          ? h(
              'div',
              null,
              sectionRow(resultLabel, showResult, () => setShowResult((value) => !value)),
              showResult
                ? h(
                    'div',
                    {
                      style: { ...styles.resultBody, borderLeftColor: resultBorderColor },
                    },
                    ...renderMarkdown(output),
                  )
                : null,
            )
          : null

      return h(
        'div',
        {
          style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0' },
          'data-tool': 'ext_subagent',
          'data-state': state,
        },
        h('style', { key: 'dsh-subagent-live-css' }, LIVE_SCROLL_STYLE),
        h(
          'div',
          {
            style: { ...styles.toolHead, cursor: state === 'running' ? 'pointer' : 'default' },
            role: state === 'running' ? 'button' : undefined,
            tabIndex: state === 'running' ? 0 : undefined,
            'aria-expanded': state === 'running' ? !collapsed : undefined,
            title: state === 'running' ? (collapsed ? '展开执行过程' : '收起执行过程') : undefined,
            onClick: state === 'running' ? () => setCollapsed((value) => !value) : undefined,
            onKeyDown:
              state === 'running'
                ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setCollapsed((value) => !value)
                    }
                  }
                : undefined,
          },
          h('span', { style: { width: 6, height: 6, borderRadius: 3, background: dotColor, flex: 'none' } }),
          h('span', { style: { flex: 'none' } }, title),
          state === 'running'
            ? h(
                'span',
                { style: { color: tokens.faint, flex: 'none' } },
                elapsed > 0 ? `· ${elapsed}s` : '···',
              )
            : null,
          state === 'running' && collapsed && latestParsed !== null
            ? h(
                'span',
                { style: styles.latest },
                h(
                  'span',
                  { style: { color: LIVE_TAG_COLOR[latestParsed.tag] ?? tokens.sub, flex: 'none' } },
                  latestParsed.tag === '用量' ? `${metaEngineShort}用量` : latestParsed.tag,
                ),
                h('span', { style: styles.latestText }, latestParsed.text),
              )
            : h('span', { style: { flex: 1 } }),
          state === 'running' ? h('span', { style: styles.chevron }, collapsed ? '▸' : '▾') : null,
          statsVisible
            ? h(
                'span',
                {
                  className: 'dsh-subagent-stat',
                  style: styles.statBadge,
                  title: `本次运行：${metaEngineTitle} 自己上报的工具调用次数与累计上下文 token（各步 [用量] 之和）`,
                },
                h('span', null, `${toolCalls} 次工具调用`),
                h('span', { style: { opacity: 0.5 } }, '·'),
                h('span', null, `${metaEngineShort} 累计 ${formatTokens(usedTokens)} token`),
                h('span', { style: { opacity: 0.5 } }, '·'),
                h('span', null, `${logLineCount} 行`),
                h('span', { style: { opacity: 0.5 } }, '·'),
                h('span', null, `${durationSeconds}s`),
              )
            : null,
          state === 'running'
            ? h(
                'button',
                {
                  type: 'button',
                  style: styles.stopBtn,
                  onClick: (event) => {
                    event.stopPropagation()
                    void stopRun()
                  },
                  disabled: stopping || killing,
                  title: `终止这个 ${metaEngineTitle} 子进程`,
                },
                stopping ? '终止中…' : killing ? '已请求终止' : '终止',
              )
            : null,
          stopError === ''
            ? null
            : h('span', { style: { color: tokens.danger, fontSize: 10.5, flex: 'none' } }, stopError),
        ),
        runningLog,
        finishedLog,
        resultBox,
      )
    }

    // ─────────────────────────────────────────────────────────────────────
    // 右侧会话面板「子智能体」分栏的增强
    //
    // DSH 0.3.0-rc.3 的原生实现把 external 条目（Antigravity / Codex / Claude Code）
    // 一律当作 inactive：运行中也只有灰色横杠、不显示运行时长，也没有终止入口。
    // 这里不改 app.asar：读本插件自己的 /runs 运行表，在原生开放的 keyed slot 上
    //   1) 状态图标：命中的运行显示原生后台任务样式的旋转环；终态按 outcomes 显示
    //      绿✓ / 红× / 灰斜线，其余状态完整复刻原生 7 态图标；
    //   2) 行尾控件：优先于原生（priority 更小）渲染，仅给运行中的外部任务加
    //      「终止」按钮（两段确认）；本地子代理保留原生「在右侧栏打开」箭头。
    // 排序/折叠与顶栏会话岛仍由原生按 inactive 推导，是 slot 方案绕不开的限制。
    // ─────────────────────────────────────────────────────────────────────
    const SUBAGENT_ACTIVITY_ID = 'subagents'
    const SUBAGENT_RUN_POLL_MS = 1200
    const SUBAGENT_ATTENTION_PATH =
      'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z' +
      'M8 4.05a.75.75 0 0 1 .75.75v3.6a.75.75 0 0 1-1.5 0V4.8a.75.75 0 0 1 .75-.75Z' +
      'M8 10.32a.88.88 0 1 1 0 1.76.88.88 0 0 1 0-1.76Z'
    const SUBAGENT_STATUS_COLOR = {
      attention: 'var(--dsw-alias-state-warn-primary)',
      done: 'var(--dsw-alias-state-success-primary)',
      failed: 'var(--dsw-alias-state-error-primary)',
      waiting: 'var(--dsw-alias-label-tertiary)',
      canceled: 'var(--dsw-alias-label-tertiary)',
      inactive: 'var(--dsw-alias-label-tertiary)',
    }

    /**
     * 全窗口共享的运行表快照。只在至少一个右侧面板条目订阅时轮询；
     * 最后一个订阅者离开就清掉定时器，面板关掉后不再发请求。
     */
    let liveRunsSnapshot = { loaded: false, runs: [], outcomes: [] }
    const liveRunsListeners = new Set()
    let liveRunsTimer = null
    let liveRunsRequestSeq = 0

    function sameLiveRuns(a, b) {
      if (a === b) return true
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        const left = a[i] || {}
        const right = b[i] || {}
        if (
          left.id !== right.id
          || left.sid !== right.sid
          || left.title !== right.title
          || left.name !== right.name
          || left.engine !== right.engine
          || left.startedAt !== right.startedAt
          || left.conversationId !== right.conversationId
        ) return false
      }
      return true
    }

    function sameOutcomes(a, b) {
      if (a === b) return true
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        const left = a[i] || {}
        const right = b[i] || {}
        if (
          left.id !== right.id
          || left.status !== right.status
          || left.endedAt !== right.endedAt
          || left.conversationId !== right.conversationId
        ) return false
      }
      return true
    }

    function publishLiveRuns(runs, outcomes) {
      const next = Array.isArray(runs)
        ? runs.filter((run) => run && typeof run === 'object' && typeof run.id === 'string')
        : []
      const nextOutcomes = Array.isArray(outcomes)
        ? outcomes.filter((entry) => entry && typeof entry === 'object'
          && typeof entry.id === 'string'
          && (entry.status === 'done' || entry.status === 'failed' || entry.status === 'canceled'))
        : []
      if (
        liveRunsSnapshot.loaded === true
        && sameLiveRuns(liveRunsSnapshot.runs, next)
        && sameOutcomes(liveRunsSnapshot.outcomes, nextOutcomes)
      ) return
      liveRunsSnapshot = { loaded: true, runs: next, outcomes: nextOutcomes }
      for (const listener of [...liveRunsListeners]) {
        try {
          listener()
        } catch {
          /* 一个订阅者渲染失败不能影响其他面板 */
        }
      }
    }

    async function refreshLiveRuns() {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const seq = ++liveRunsRequestSeq
      try {
        const response = await fetch(RUNS_URL, { headers: { accept: 'application/json' } })
        if (!response || typeof response.json !== 'function') return
        const value = await response.json()
        if (seq !== liveRunsRequestSeq) return
        if (value && value.ok === true && Array.isArray(value.runs)) {
          // 旧版服务端没有 outcomes 字段：保留已有终态，不把图标全部冲回灰横杠。
          publishLiveRuns(value.runs, Array.isArray(value.outcomes) ? value.outcomes : liveRunsSnapshot.outcomes)
        }
      } catch {
        /* 保留上一次快照；轮询下一拍重试 */
      }
    }

    function subscribeLiveRuns(listener) {
      liveRunsListeners.add(listener)
      if (liveRunsListeners.size === 1) {
        void refreshLiveRuns()
        liveRunsTimer = setInterval(() => {
          void refreshLiveRuns()
        }, SUBAGENT_RUN_POLL_MS)
        if (liveRunsTimer && typeof liveRunsTimer.unref === 'function') liveRunsTimer.unref()
      }
      return () => {
        liveRunsListeners.delete(listener)
        if (liveRunsListeners.size === 0 && liveRunsTimer !== null) {
          clearInterval(liveRunsTimer)
          liveRunsTimer = null
        }
      }
    }

    function useLiveRunsSnapshot() {
      const [snapshot, setSnapshot] = React.useState(() => liveRunsSnapshot)
      React.useEffect(() => {
        const unsubscribe = subscribeLiveRuns(() => setSnapshot(liveRunsSnapshot))
        setSnapshot(liveRunsSnapshot)
        return unsubscribe
      }, [])
      return snapshot
    }

    function useClientSessionsSnapshot(ctx) {
      const read = () => {
        try {
          const sessions = ctx.get('sessions', false)
          return sessions?.list?.getSnapshot?.() ?? null
        } catch {
          return null
        }
      }
      const [snapshot, setSnapshot] = React.useState(read)
      React.useEffect(() => {
        let cancelled = false
        let off
        let timer
        const update = () => setSnapshot(() => read())
        const attach = () => {
          if (cancelled) return
          let list
          try {
            list = ctx.get('sessions', false)?.list
          } catch {
            list = undefined
          }
          if (list && typeof list.subscribe === 'function') {
            update()
            off = list.subscribe(update)
            return
          }
          setSnapshot(() => read())
          timer = setTimeout(attach, 1000)
          if (timer && typeof timer.unref === 'function') timer.unref()
        }
        attach()
        return () => {
          cancelled = true
          if (timer !== undefined) clearTimeout(timer)
          try {
            if (typeof off === 'function') off()
          } catch {
            /* ignore */
          }
        }
      }, [ctx])
      return snapshot
    }

    /**
     * 从会话列表找到条目的直接父会话与打开方式；external 条目没有可打开的本地会话。
     * 先问 sessions 服务（它已缓存 catalog 推导出的地址），拿不到再扫描 projection。
     */
    function resolveSubagentAddress(ctx, snapshot, itemId) {
      if (typeof itemId !== 'string' || itemId === '') return undefined
      try {
        const sessions = ctx.get('sessions', false)
        const direct = sessions?.subagentAddress?.(itemId)
        if (direct && typeof direct.parentSessionId === 'string' && typeof direct.childSessionId === 'string') {
          return direct.mode === 'external'
            ? undefined
            : { parentSessionId: direct.parentSessionId, childSessionId: direct.childSessionId, mode: direct.mode }
        }
      } catch {
        /* 服务未就绪时退回 projection 扫描 */
      }
      const bySession = snapshot?.projectionsBySession
      if (bySession && typeof bySession === 'object') {
        for (const [parentId, projection] of Object.entries(bySession)) {
          const entries = projection?.values?.subagentCatalog
          if (!Array.isArray(entries)) continue
          const entry = entries.find((candidate) => candidate && candidate.id === itemId)
          if (!entry) continue
          if (entry.mode === 'external') return undefined
          return { parentSessionId: parentId, childSessionId: entry.id, mode: entry.mode }
        }
      }
      return undefined
    }

    /** 与原生 ui-subagent 的 subagentChatAddress 保持同一格式。 */
    function subagentChatUri(address) {
      const query = new URLSearchParams({ parent: address.parentSessionId, mode: address.mode })
      return `dsh-resource://subagentchat/session/${encodeURIComponent(address.childSessionId)}?${query.toString()}`
    }

    /**
     * 原生 ActivityStatusIcon 的本地复刻：7 种状态 + 运行中外层旋转环。
     * 注册在 keyed slot（key='subagents'）后接管所有子代理行的图标，所以非运行态也必须完整渲染。
     */
    function SubagentActivityStatus(props) {
      React.useEffect(() => {
        ensurePanelStyle()
      }, [])
      const snapshot = useLiveRunsSnapshot()
      const itemId = typeof props?.itemId === 'string' ? props.itemId : ''
      const run = itemId === '' ? undefined : snapshot.runs.find((candidate) => candidate.id === itemId)
      const status = typeof props?.status === 'string' ? props.status : 'inactive'
      const outcome = run === undefined && itemId !== ''
        ? snapshot.outcomes.find((candidate) => candidate.id === itemId)
        : undefined
      const shownStatus = run !== undefined || status === 'running' ? 'running' : (outcome?.status ?? status)
      if (shownStatus === 'running') {
        return h(
          'svg',
          {
            className: 'dsh-subagent-status dsh-subagent-run',
            width: 14,
            height: 14,
            viewBox: '0 0 16 16',
            role: 'img',
            'aria-label': '正在运行',
            focusable: 'false',
            'data-subagent-run-indicator': run !== undefined ? 'true' : undefined,
          },
          h('title', null, run?.title ? `正在运行：${run.title}` : '正在运行'),
          h('circle', {
            cx: 8,
            cy: 8,
            r: 6.33,
            fill: 'none',
            stroke: 'currentColor',
            strokeOpacity: 0.25,
            strokeWidth: 1.33,
          }),
          h('path', {
            d: 'M8 1.67 A6.33 6.33 0 0 1 14.33 8',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.33,
            strokeLinecap: 'round',
          }),
        )
      }
      const color = SUBAGENT_STATUS_COLOR[shownStatus] ?? SUBAGENT_STATUS_COLOR.inactive
      const base = {
        className: 'dsh-subagent-status',
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        style: { color },
        'aria-hidden': 'true',
        focusable: 'false',
      }
      if (shownStatus === 'attention') {
        return h(
          'svg',
          { ...base, 'data-subagent-status': 'attention' },
          h('path', {
            fillRule: 'evenodd',
            clipRule: 'evenodd',
            fill: 'currentColor',
            d: SUBAGENT_ATTENTION_PATH,
          }),
        )
      }
      let inner
      if (shownStatus === 'waiting') {
        inner = h('path', { d: 'M8 4.75V8.15L10.35 9.55', stroke: 'currentColor', strokeWidth: 1.333, strokeLinecap: 'round', strokeLinejoin: 'round' })
      } else if (shownStatus === 'done') {
        inner = h('path', { d: 'M5.25 8.15L7.1 10L10.95 6.15', stroke: 'currentColor', strokeWidth: 1.333, strokeLinecap: 'round', strokeLinejoin: 'round' })
      } else if (shownStatus === 'failed') {
        inner = h('path', { d: 'M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25', stroke: 'currentColor', strokeWidth: 1.333, strokeLinecap: 'round' })
      } else if (shownStatus === 'canceled') {
        inner = h('path', { d: 'M5.4 5.4L10.6 10.6', stroke: 'currentColor', strokeWidth: 1.333, strokeLinecap: 'round' })
      } else {
        inner = h('path', { d: 'M5.35 8H10.65', stroke: 'currentColor', strokeWidth: 1.333, strokeLinecap: 'round' })
      }
      return h(
        'svg',
        { ...base, 'data-subagent-status': shownStatus },
        h('circle', { cx: 8, cy: 8, r: 6.333, stroke: 'currentColor', strokeWidth: 1.333 }),
        inner,
      )
    }

    /**
     * 行尾控件。注册 priority: -10 覆盖原生 priority: 0 的「在右侧栏打开」组件：
     * - 运行中的本插件外部任务：显示「终止」；首次点击进入确认态，再次点击才真的 kill；
     * - 本地子代理（one-shot / continuable）：复刻原生箭头，在右侧栏打开该会话；
     * - 其余 external（未运行或别的提供方）：返回 null，原生此刻本来也不渲染控件。
     */
    function createSubagentActivityActions(ctx) {
      return function SubagentActivityActions(props) {
        React.useEffect(() => {
          ensurePanelStyle()
        }, [])
        const snapshot = useLiveRunsSnapshot()
        const sessionsSnapshot = useClientSessionsSnapshot(ctx)
        const [phase, setPhase] = React.useState('idle')
        const stopRef = React.useRef(null)
        const itemId = typeof props?.itemId === 'string' ? props.itemId : ''
        const itemIdRef = React.useRef(itemId)
        itemIdRef.current = itemId
        const run = itemId === '' ? undefined : snapshot.runs.find((candidate) => candidate.id === itemId)
        const outcome = run === undefined && itemId !== '' ? snapshot.outcomes.find((candidate) => candidate.id === itemId) : undefined
        const active = run !== undefined
        const address = active ? undefined : resolveSubagentAddress(ctx, sessionsSnapshot, itemId)
        let sidebarRight
        try {
          sidebarRight = ctx.get('sidebarRight', false)
        } catch {
          sidebarRight = undefined
        }
        const canOpenAside = address !== undefined && sidebarRight && typeof sidebarRight.openResource === 'function'
        const ownerSid = typeof run?.sid === 'string' && run.sid !== ''
          ? run.sid
          : typeof outcome?.sid === 'string' && outcome.sid !== ''
            ? outcome.sid
            : ''
        const viewerSid = ownerSid || sessionIdOf(props) || (() => {
          try { return sidebarRight?.mounted?.getSnapshot?.() ?? '' } catch { return '' }
        })()
        const isOwnExternal = !canOpenAside && (active || outcome !== undefined)
        const canOpenViewer = isOwnExternal && viewerSid !== '' && sidebarRight && typeof sidebarRight.openResource === 'function'
        const shownName = run?.title || run?.name || outcome?.title || outcome?.name || '子代理'

        React.useEffect(() => {
          if (!active && phase !== 'idle') setPhase('idle')
        }, [active, phase])

        React.useEffect(() => {
          setPhase('idle')
        }, [itemId])

        // 指针离开整行、按钮失焦或 4 秒无操作 → 解除确认态（失败提示同样 4 秒后复位）。
        React.useEffect(() => {
          if (phase !== 'armed' && phase !== 'failed') return undefined
          const button = stopRef.current
          const row = button && typeof button.closest === 'function' ? button.closest('[data-activity-row]') : null
          if (row === null) return undefined
          const onLeave = (event) => {
            if (event && event.pointerType === 'touch') return
            setPhase((current) => (current === 'armed' || current === 'failed') ? 'idle' : current)
            // 首次点击会让按钮获焦；不主动 blur 的话 :focus-within 会把它一直留在可见态（原生同样处理）。
            if (button && typeof button.blur === 'function'
              && typeof document !== 'undefined' && document.activeElement === button) {
              button.blur()
            }
          }
          row.addEventListener('pointerleave', onLeave)
          return () => row.removeEventListener('pointerleave', onLeave)
        }, [phase])

        React.useEffect(() => {
          if (phase !== 'armed' && phase !== 'failed') return undefined
          const timer = setTimeout(() => {
            setPhase((current) => current === phase ? 'idle' : current)
          }, 4000)
          return () => clearTimeout(timer)
        }, [phase])

        const onStopClick = (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (phase === 'idle' || phase === 'failed') {
            setPhase('armed')
            return
          }
          if (phase !== 'armed' || run === undefined) return
          setPhase('stopping')
          const targetId = itemId
          void (async () => {
            let ok = false
            try {
              const response = await fetch(RUNS_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'kill', id: run.id, sid: typeof run.sid === 'string' ? run.sid : '' }),
              })
              if (response && typeof response.json === 'function') {
                const value = await response.json()
                ok = !!(value && value.ok === true) && value.requested !== false && response.ok !== false
              }
            } catch {
              ok = false
            }
            if (itemIdRef.current !== targetId) return
            if (ok) {
              // 先立刻拉一次；随后轮询确认该 run 已从运行表移除，届时按钮随空状态一起消失。
              void refreshLiveRuns()
            } else {
              setPhase('failed')
              // 若 run 恰好自然结束，下一次快照会让 active 变 false，按钮自动消失。
              void refreshLiveRuns()
            }
          })()
        }

        const children = []
        if (active) {
          const className = 'dsh-subagent-stop'
            + (phase === 'armed' ? ' is-armed' : '')
            + (phase === 'stopping' ? ' is-busy' : '')
            + (phase === 'failed' ? ' is-failed' : '')
          const label = phase === 'armed'
            ? '确认终止'
            : phase === 'stopping'
              ? '终止中…'
              : phase === 'failed'
                ? '终止失败'
                : '终止'
          children.push(h(
            'button',
            {
              key: 'stop',
              ref: stopRef,
              type: 'button',
              className,
              disabled: phase === 'stopping',
              'data-subagent-stop': itemId,
              'data-stop-phase': phase,
              'aria-label': phase === 'armed'
                ? `再按一次确认终止：${shownName}`
                : phase === 'stopping'
                  ? `正在终止：${shownName}`
                  : phase === 'failed'
                    ? `终止失败，重试：${shownName}`
                    : `终止子代理：${shownName}`,
              title: phase === 'armed'
                ? '再点一次确认终止'
                : phase === 'failed'
                  ? '终止失败，点击重试'
                  : `终止「${shownName}」`,
              onClick: onStopClick,
              onBlur: () => {
                setPhase((current) => (current === 'armed' || current === 'failed') ? 'idle' : current)
              },
            },
            label,
          ))
        }
        if (canOpenAside) {
          children.push(h(
            'button',
            {
              key: 'aside',
              type: 'button',
              'data-subagent-open-aside': '',
              'aria-label': '在右侧栏打开子代理',
              title: '在右侧栏打开',
              onClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                try {
                  sidebarRight.openResource(subagentChatUri(address), { kind: 'subagentchat', preferNewPane: true })
                  if (typeof props?.dismissOverlay === 'function') props.dismissOverlay()
                } catch {
                  /* 侧栏服务不可用时保持原行不受影响 */
                }
              },
            },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
              h('path', {
                d: 'M9 6l6 6-6 6',
                stroke: 'currentColor',
                strokeWidth: 1.8,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          ))
        }
        if (canOpenViewer) {
          children.push(h(
            'button',
            {
              key: 'viewer',
              type: 'button',
              'data-subagent-open-viewer': '',
              'aria-label': `在右侧栏查看外部子代理「${shownName}」`,
              title: '在右侧栏查看外部子代理会话',
              onClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                try {
                  sidebarRight.openResource(extSubagentResourceAddress(viewerSid, itemId), {
                    kind: EXTSUBAGENT_TAB_KIND,
                  })
                  if (typeof props?.dismissOverlay === 'function') props.dismissOverlay()
                } catch {
                  /* 侧栏服务不可用时保持原行不受影响 */
                }
              },
            },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
              h('path', {
                d: 'M9 6l6 6-6 6',
                stroke: 'currentColor',
                strokeWidth: 1.8,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          ))
        }
        if (children.length === 0) return null
        return children.length === 1 ? children[0] : h(React.Fragment, null, children)
      }
    }

    // ==================== 首次安装欢迎弹窗 ====================
      // 服务端 $DSH_HOME/multi-subagent-welcome.json 是持久化的唯一真相源；
    // 这里只缓存“本页是否已确认/已探测到待展示”，避免 slot 重挂时重复探测或重复弹出。
    let welcomeDoneInPage = false
    let welcomeKnownPending = false
    let welcomeChecking = null

    async function requestWelcomePending() {
      const response = await fetch(WELCOME_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (!response || !response.ok) throw new Error(`http-${response?.status ?? 0}`)
      const value = await response.json()
      if (!value || value.ok !== true) throw new Error('welcome-status')
      return value.pending === true
    }

    function checkWelcomePending() {
      if (welcomeDoneInPage) return Promise.resolve(false)
      if (welcomeChecking !== null) return welcomeChecking
      welcomeChecking = (async () => {
        try {
          // webServer 路由可能比客户端晚就绪；失败后延时重试两次。
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000))
            if (welcomeDoneInPage) return false
            try {
              const pending = await requestWelcomePending()
              welcomeKnownPending = pending
              // 服务端已经确认过（含其他窗口确认）时，本页也无需再探测。
              if (!pending) welcomeDoneInPage = true
              return pending
            } catch {
              /* 最后一次失败后放弃，不打扰用户 */
            }
          }
          return false
        } finally {
          welcomeChecking = null
        }
      })()
      return welcomeChecking
    }

    async function postWelcomeAcknowledged({ keepalive = false, timeoutMs = 4000 } = {}) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller !== null ? setTimeout(() => controller.abort(), timeoutMs) : null
      try {
        const response = await fetch(WELCOME_URL, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{}',
          keepalive,
          ...(controller !== null ? { signal: controller.signal } : {}),
        })
        if (!response || !response.ok) return false
        const value = await response.json().catch(() => null)
        return value !== null && value.ok === true && value.pending === false
      } catch {
        return false
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    const welcomeStyles = {
      backdrop: {
        position: 'fixed',
        inset: 0,
        zIndex: 2147482900,
        pointerEvents: 'auto',
        WebkitAppRegion: 'no-drag',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        // Windows 标题栏是 Electron 拖动区：用 DSH 的浮层顶距让开，并显式 no-drag。
        padding: 'max(24px, var(--dsh-frame-overlay-top, 24px)) 16px 24px',
        boxSizing: 'border-box',
        background: 'rgba(0, 0, 0, 0.46)',
      },
      card: {
        width: 'min(480px, calc(100vw - 32px))',
        // 父级遮罩已含顶部安全距；用 100% 而非 100vh 才不会在矮窗口顶进标题栏。
        maxHeight: 'min(660px, 100%)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        boxSizing: 'border-box',
        borderRadius: 14,
        border: `1px solid ${tokens.panelLine}`,
        background: tokens.panel,
        color: tokens.text,
        boxShadow: 'var(--dsw-elevation-prominent, 0 20px 48px rgba(0, 0, 0, 0.36))',
        font: '13px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
      },
      header: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
        padding: '16px 18px 12px',
        borderBottom: `1px solid ${tokens.line}`,
        flex: 'none',
      },
      title: { margin: 0, fontSize: 15, fontWeight: 600, color: tokens.text, lineHeight: 1.4 },
      subtitle: { margin: '4px 0 0', fontSize: 12.5, color: tokens.sub, lineHeight: 1.55 },
      closeBtn: {
        flex: 'none',
        width: 26,
        height: 26,
        borderRadius: 7,
        border: 'none',
        background: 'transparent',
        color: tokens.sub,
        fontSize: 16,
        lineHeight: 1,
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      },
      body: {
        padding: '14px 18px',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      },
      steps: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 10 },
      step: {
        display: 'grid',
        gridTemplateColumns: '20px 1fr',
        gap: 8,
        alignItems: 'start',
        fontSize: 12.5,
        color: tokens.sub,
        lineHeight: 1.6,
      },
      stepNum: {
        width: 20,
        height: 20,
        borderRadius: 10,
        background: tokens.field,
        border: `1px solid ${tokens.line}`,
        color: tokens.text,
        fontSize: 11,
        fontWeight: 600,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 1,
      },
      stepTitle: { color: tokens.text, fontWeight: 600 },
      code: {
        padding: '1px 5px',
        borderRadius: 4,
        background: tokens.inlineCodeBg,
        color: tokens.text,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Cascadia Mono", monospace',
        fontSize: 11.5,
      },
      repoBox: {
        padding: '10px 12px',
        borderRadius: 10,
        border: `1px solid ${tokens.line}`,
        background: tokens.field,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        fontSize: 12,
        color: tokens.sub,
      },
      repoTitle: { color: tokens.text, fontWeight: 600, fontSize: 12.5 },
      linkRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' },
      link: { color: tokens.accent, textDecoration: 'none', fontWeight: 500, wordBreak: 'break-all' },
      error: { color: tokens.danger, fontSize: 11.5, lineHeight: 1.55 },
      footer: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '12px 18px',
        borderTop: `1px solid ${tokens.line}`,
        flex: 'none',
      },
      footNote: { color: tokens.faint, fontSize: 11 },
      primaryBtn: {
        height: 32,
        padding: '0 16px',
        borderRadius: 8,
        border: `1px solid ${tokens.accent}`,
        // brand-primary 在深色主题下可能本身是白色；不能用“实心 accent + 固定白字”。
        // 用同色淡底 + accent 文字/边框，深浅主题和彩色主题下都保持可读。
        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent)',
        color: tokens.accent,
        fontSize: 12.5,
        fontWeight: 600,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
    }

    function WelcomeDialog() {
      const [visible, setVisible] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const dialogRef = React.useRef(null)
      const previousFocusRef = React.useRef(null)
      const savingRef = React.useRef(false)

      React.useEffect(() => {
        ensurePanelStyle()
        if (welcomeDoneInPage) return undefined
        let alive = true
        if (welcomeKnownPending) {
          setVisible(true)
          return () => {
            alive = false
          }
        }
        void checkWelcomePending().then((pending) => {
          if (alive && pending && !welcomeDoneInPage) {
            welcomeKnownPending = true
            setVisible(true)
          }
        })
        return () => {
          alive = false
        }
      }, [])

      const dismiss = React.useCallback(async () => {
        if (savingRef.current) return
        // 写盘失败后第二次关闭：本次页面不再出现，同时后台尽力补发一次。
        if (failed) {
          welcomeDoneInPage = true
          welcomeKnownPending = false
          setVisible(false)
          void postWelcomeAcknowledged({ keepalive: true, timeoutMs: 1500 })
          return
        }
        savingRef.current = true
        setSaving(true)
        const ok = await postWelcomeAcknowledged()
        savingRef.current = false
        setSaving(false)
        if (ok) {
          welcomeDoneInPage = true
          welcomeKnownPending = false
          setVisible(false)
        } else {
          setFailed(true)
        }
      }, [failed])

      // 打开时把焦点放进弹窗，关闭后还给原来的控件。
      React.useEffect(() => {
        if (!visible || typeof document === 'undefined') return undefined
        previousFocusRef.current = document.activeElement
        const target = dialogRef.current
        if (target && typeof target.focus === 'function') {
          try {
            target.focus()
          } catch {
            /* ignore */
          }
        }
        return () => {
          const previous = previousFocusRef.current
          previousFocusRef.current = null
          if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
            try {
              previous.focus()
            } catch {
              /* ignore */
            }
          }
        }
      }, [visible])

      // Escape 关闭；Tab / Shift+Tab 在弹窗内循环，避免焦点落到背景。
      React.useEffect(() => {
        if (!visible || typeof document === 'undefined') return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape' || event.key === 'Esc') {
            event.preventDefault()
            event.stopPropagation()
            void dismiss()
            return
          }
          if (event.key !== 'Tab') return
          const root = dialogRef.current
          if (!root) return
          const focusables = Array.from(
            root.querySelectorAll('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
          )
          if (focusables.length === 0) {
            event.preventDefault()
            root.focus()
            return
          }
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          if (!root.contains(document.activeElement) || document.activeElement === root) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [visible, dismiss])

      if (!visible) return null

      const code = (text) => h('code', { style: welcomeStyles.code }, text)
      const step = (number, title, ...content) =>
        h(
          'li',
          { style: welcomeStyles.step },
          h('span', { style: welcomeStyles.stepNum, 'aria-hidden': 'true' }, String(number)),
          h('div', null, h('strong', { style: welcomeStyles.stepTitle }, `${title}：`), ...content),
        )

      return h(
        'div',
        {
          className: 'dsh-subagent-welcome-backdrop',
          style: welcomeStyles.backdrop,
          onMouseDown: (event) => {
            if (event.button === 0 && event.target === event.currentTarget) void dismiss()
          },
        },
        h(
          'div',
          {
            ref: dialogRef,
            role: 'dialog',
            'aria-modal': true,
            'aria-labelledby': 'dsh-subagent-welcome-title',
            'aria-describedby': 'dsh-subagent-welcome-desc',
            tabIndex: -1,
            className: 'dsh-subagent-welcome-card',
            style: welcomeStyles.card,
          },
          h(
            'div',
            { style: welcomeStyles.header },
            h(
              'div',
              { style: { minWidth: 0 } },
              h('h2', { id: 'dsh-subagent-welcome-title', style: welcomeStyles.title }, '多引擎子代理已就绪'),
              h(
                'p',
                { id: 'dsh-subagent-welcome-desc', style: welcomeStyles.subtitle },
                '把本机 Antigravity、Codex 或 Claude Code CLI 接成 DSH 的外部子代理，支持同步、后台运行、同会话多会话保存与按 conversation_id 分别续接。',
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-subagent-welcome-close',
                style: welcomeStyles.closeBtn,
                'aria-label': '关闭引导弹窗',
                'aria-disabled': saving ? 'true' : undefined,
                onClick: () => void dismiss(),
              },
              '×',
            ),
          ),
          h(
            'div',
            { className: LIVE_SCROLL_CLASS, style: welcomeStyles.body },
            h(
              'ol',
              { style: welcomeStyles.steps },
              step(
                1,
                '配置引擎',
                '点击输入框工具行左侧的引擎图标，切换 Antigravity / Codex / Claude Code 与开关；面板里还能设置权限、模型、思考强度和调用倾向。使用前需本机已安装对应 CLI。',
              ),
              step(
                2,
                '派发任务',
                '向主代理描述任务；它会按当前「调用倾向」，通过 ',
                code('ext_subagent'),
                ' 把合适的任务委派给子代理，也可以直接点名引擎。后台任务可用 ',
                code('ext_subagent_status'),
                ' 查看进度。',
              ),
              step(
                3,
                '留意权限',
                '新装默认开启并允许「文件操作」，子代理可直接修改文件、执行命令；只想审阅代码时切为「仅审阅」；选「不指定」则由每次调用自行声明权限（未声明时按仅审阅）。首次调用会自动做一次环境自检。',
              ),
            ),
            h(
              'div',
              { style: welcomeStyles.repoBox },
              h('div', { style: welcomeStyles.repoTitle }, '如果这个插件对你有帮助，欢迎到 GitHub 点个 Star'),
              h('div', null, '遇到问题或有建议，欢迎提 Issue。'),
              h(
                'div',
                { style: welcomeStyles.linkRow },
                h(
                  'a',
                  {
                    href: WELCOME_REPO_URL,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'dsh-subagent-welcome-link',
                    style: welcomeStyles.link,
                  },
                  WELCOME_REPO_URL,
                ),
                h(
                  'a',
                  {
                    href: WELCOME_ISSUES_URL,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'dsh-subagent-welcome-link',
                    style: welcomeStyles.link,
                  },
                  '提 Issue ↗',
                ),
              ),
            ),
            failed
              ? h(
                  'div',
                  { role: 'alert', style: welcomeStyles.error },
                  '没能保存已读状态。再点一次「仍然关闭」可先关闭本次弹窗，但下次启动可能仍会提示。',
                )
              : null,
          ),
          h(
            'div',
            { style: welcomeStyles.footer },
            h('span', { style: welcomeStyles.footNote }, '关闭后不再自动弹出'),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-subagent-welcome-primary',
                style: welcomeStyles.primaryBtn,
                'aria-disabled': saving ? 'true' : undefined,
                onClick: () => void dismiss(),
              },
              saving ? '保存中…' : failed ? '仍然关闭' : '开始使用',
            ),
          ),
        ),
      )
    }

    // ==================== 外部子代理只读查看器（A1） ====================
    const ARCHIVE_URL = '/api/dsh-multi-subagent/archive'
    const EXTSUBAGENT_RESOURCE_PROTOCOL = 'extsubagent'
    const EXTSUBAGENT_TAB_ID = 'dsh-multi-subagent.extsubagent'
    const EXTSUBAGENT_TAB_KIND = 'dsh-multi-subagent-extsubagent'
    const EXTSUBAGENT_POLL_MS = 1500
    const extViewerStyles = {
      root: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', color: tokens.text, fontSize: 12, lineHeight: 1.55, background: 'transparent' },
      header: { padding: '12px 12px 10px', borderBottom: '1px solid ' + tokens.line, display: 'flex', flexDirection: 'column', gap: 8 },
      title: { fontSize: 14, fontWeight: 600, color: tokens.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      row: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, padding: '1px 4px', borderRadius: 4, background: tokens.inlineCodeBg, wordBreak: 'break-all' },
      button: { font: 'inherit', fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid ' + tokens.line, background: tokens.field, color: tokens.text, cursor: 'pointer' },
      body: { flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 12px 16px', display: 'flex', flexDirection: 'column', gap: 10 },
      notice: { padding: '8px 10px', borderRadius: 8, background: tokens.field, color: tokens.sub },
      error: { padding: '8px 10px', borderRadius: 8, background: 'color-mix(in srgb, ' + tokens.danger + ' 14%, transparent)', color: tokens.danger },
      card: { border: '1px solid ' + tokens.line, borderRadius: 8, padding: '10px 10px 8px', display: 'flex', flexDirection: 'column', gap: 8, background: tokens.field },
      cardHead: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      badge: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', borderRadius: 999, fontSize: 10, lineHeight: '16px', border: '1px solid ' + tokens.line, color: tokens.sub },
      sectionLabel: { fontSize: 11, fontWeight: 600, color: tokens.sub },
      text: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', font: 'inherit', maxHeight: 240, overflow: 'auto' },
      details: { fontSize: 11 },
      summary: { cursor: 'pointer', userSelect: 'none', color: tokens.sub },
      pre: { margin: '6px 0 0', padding: 8, borderRadius: 6, background: tokens.codeBg, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 260, overflow: 'auto', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, lineHeight: 1.45 },
      meta: { fontSize: 11, color: tokens.sub },
    }

    function parseExtSubagentResource(address) {
      if (typeof address !== 'string' || address === '') return undefined
      try {
        const url = new URL(address)
        if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== EXTSUBAGENT_RESOURCE_PROTOCOL) return undefined
        const parts = url.pathname.split('/').filter(Boolean)
        if (parts.length !== 2 || parts[0] !== 'run') return undefined
        const childId = decodeURIComponent(parts[1])
        const sid = (url.searchParams.get('sid') || '').trim()
        if (childId === '' || sid === '') return undefined
        return { sid, childId }
      } catch {
        return undefined
      }
    }

    function extSubagentResourceAddress(sid, childId) {
      return 'dsh-resource://' + EXTSUBAGENT_RESOURCE_PROTOCOL + '/run/' + encodeURIComponent(childId) + '?sid=' + encodeURIComponent(sid)
    }

    function abortableDelay(ms, signal) {
      return new Promise((resolve) => {
        if (signal && signal.aborted) {
          resolve()
          return
        }
        let timer
        const done = () => {
          if (timer !== undefined) clearTimeout(timer)
          if (signal) signal.removeEventListener('abort', done)
          resolve()
        }
        timer = setTimeout(done, ms)
        if (signal) signal.addEventListener('abort', done, { once: true })
      })
    }

    const extViewerVisibleCounts = new Map()
    const extViewerVisibilityWaiters = new Set()

    function changeExtViewerVisibility(contentId, delta) {
      if (typeof contentId !== 'string' || contentId === '') return
      const next = Math.max(0, (extViewerVisibleCounts.get(contentId) ?? 0) + delta)
      extViewerVisibleCounts.set(contentId, next)
      for (const waiter of [...extViewerVisibilityWaiters]) {
        if ((extViewerVisibleCounts.get(waiter.contentId) ?? 0) > 0) {
          extViewerVisibilityWaiters.delete(waiter)
          waiter.resolve()
        }
      }
    }

    function waitForExtViewerVisible(contentId, signal) {
      if ((extViewerVisibleCounts.get(contentId) ?? 0) > 0) return Promise.resolve()
      if (signal && signal.aborted) return Promise.resolve()
      return new Promise((resolve) => {
        const waiter = { contentId, resolve: () => { if (signal) signal.removeEventListener('abort', onAbort); resolve() } }
        const onAbort = () => {
          extViewerVisibilityWaiters.delete(waiter)
          resolve()
        }
        extViewerVisibilityWaiters.add(waiter)
        if (signal) signal.addEventListener('abort', onAbort, { once: true })
      })
    }

    function copyTextToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(text).then(() => true, () => fallbackCopy(text))
        }
      } catch {
        /* 继续回退 */
      }
      return Promise.resolve(fallbackCopy(text))
    }

    function fallbackCopy(text) {
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
        document.body.removeChild(area)
        return ok === true
      } catch {
        return false
      }
    }

    function extSubagentContinuePrompt(conversationId, engine) {
      const engineHint = typeof engine === 'string' && engine !== ''
        ? '（该会话所属引擎：' + (ENGINE_TITLES[engine] || engine) + '，发送前请确认输入框工具行左侧当前引擎一致）'
        : ''
      return '请用 ext_subagent 续接外部子代理会话 conversation_id="' + conversationId + '"' + engineHint + ' 并继续处理后续任务。'
    }

    function extRunSortTime(run) {
      return Number(run && run.startedAt) > 0 ? Number(run.startedAt) : Number(run && run.endedAt) || 0
    }

    function createExtSubagentResourceProvider() {
      const remoteError = (code, message) => {
        const error = new Error(message)
        error.name = 'RemoteError'
        error.code = code
        error.isDSHRemoteError = true
        return error
      }
      return {
        protocol: EXTSUBAGENT_RESOURCE_PROTOCOL,
        async *open(address, context) {
          const signal = context && context.signal ? context.signal : undefined
          const target = parseExtSubagentResource(address)
          if (target === undefined) {
            yield { ok: false, error: remoteError('invalid-address', '无效的外部子代理资源地址') }
            return
          }
          let lastKey = ''
          let loadedOnce = false
          if (!extViewerVisibleCounts.has(address)) extViewerVisibleCounts.set(address, 0)
          while (!(signal && signal.aborted)) {
            // 标签页可能在右侧栏折叠或窗口隐藏后仍被 DSH 常驻 pin；隐藏期间不发请求。
            while (!(signal && signal.aborted) && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              await new Promise((resolve) => {
                let settled = false
                const done = () => {
                  if (settled) return
                  settled = true
                  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
                  if (signal) signal.removeEventListener('abort', done)
                  resolve()
                }
                const onVisible = () => {
                  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') done()
                }
                if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
                if (signal) signal.addEventListener('abort', done, { once: true })
              })
            }
            if (signal && signal.aborted) return
            // 首帧允许在挂载前预取；此后只有当前实际可见的查看器组件才驱动轮询。
            if (loadedOnce) await waitForExtViewerVisible(address, signal)
            if (signal && signal.aborted) return
            let frame
            try {
              const response = await fetch(
                ARCHIVE_URL + '?sid=' + encodeURIComponent(target.sid) + '&childId=' + encodeURIComponent(target.childId),
                { headers: { accept: 'application/json' }, signal },
              )
              let payload = null
              try { payload = await response.json() } catch { payload = null }
              if (signal && signal.aborted) return
              if (!response.ok || !payload || payload.ok !== true) {
                const message = payload && typeof payload.error === 'string' ? payload.error : '加载外部子代理归档失败（HTTP ' + response.status + '）'
                frame = { ok: false, error: remoteError(response.status === 404 ? 'archive-not-found' : 'archive-failed', message) }
              } else {
                frame = { ok: true, value: {
                  childId: target.childId,
                  sid: target.sid,
                  conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : '',
                  runs: Array.isArray(payload.runs) ? payload.runs : [],
                } }
              }
            } catch (error) {
              if (signal && signal.aborted) return
              frame = { ok: false, error: remoteError('archive-failed', String(error && error.message ? error.message : error)) }
            }
            const key = JSON.stringify(frame)
            if (key !== lastKey) {
              lastKey = key
              yield frame
            }
            loadedOnce = true
            const running = frame.ok === true && Array.isArray(frame.value.runs)
              && frame.value.runs.some((run) => run && run.status === 'running')
            const delay = running ? EXTSUBAGENT_POLL_MS : frame.ok === true ? 8000 : 5000
            await abortableDelay(delay, signal)
          }
        },
      }
    }

    function ExtSubagentViewerTitle(props) {
      const tabInfo = props.useTabInfo()
      const tab = tabInfo && tabInfo.tab ? tabInfo.tab : {}
      const contentId = typeof tab.contentId === 'string' ? tab.contentId : ''
      const resource = props.useResource(contentId)
      const runs = resource && resource.value && Array.isArray(resource.value.runs) ? resource.value.runs : []
      let title = ''
      let bestTime = -1
      let bestEnd = -1
      for (let i = 0; i < runs.length; i += 1) {
        const run = runs[i]
        if (!run || typeof run.title !== 'string' || run.title === '') continue
        const time = extRunSortTime(run)
        const ended = Number(run.endedAt) || 0
        if (time > bestTime || (time === bestTime && ended >= bestEnd)) {
          title = run.title
          bestTime = time
          bestEnd = ended
        }
      }
      return h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title || '外部子代理')
    }

    function createExtSubagentViewer(ctx) {
      return function ExtSubagentViewerTab(props) {
        const tabInfo = props.useTabInfo()
        const tab = tabInfo && tabInfo.tab ? tabInfo.tab : {}
        const contentId = typeof tab.contentId === 'string' ? tab.contentId : ''
        const tabVisible = tab.visible !== false
        React.useEffect(() => {
          if (!tabVisible) return undefined
          changeExtViewerVisibility(contentId, 1)
          return () => changeExtViewerVisibility(contentId, -1)
        }, [contentId, tabVisible])
        const resource = props.useResource(contentId)
        const target = parseExtSubagentResource(contentId)
        const hostSid = sessionIdOf(props)
        const frame = resource && resource.value && typeof resource.value === 'object' ? resource.value : null
        const ownerSid = (frame && typeof frame.sid === 'string' && frame.sid !== '' ? frame.sid : '')
          || (target ? target.sid : '')
          || hostSid
        const [copied, setCopied] = React.useState('')
        const [draftNote, setDraftNote] = React.useState('')
        const filledRef = React.useRef('')
        const fillingRef = React.useRef(false)
        const contentRef = React.useRef(contentId)
        contentRef.current = contentId
        React.useEffect(() => {
          setCopied('')
          setDraftNote('')
          filledRef.current = ''
        }, [contentId])
        const runs = frame && Array.isArray(frame.runs)
          ? frame.runs.slice().sort((a, b) => extRunSortTime(b) - extRunSortTime(a) || (Number(b && b.endedAt) || 0) - (Number(a && a.endedAt) || 0))
          : []
        const latest = runs.length > 0 ? runs[0] : null
        const conversationId = frame && typeof frame.conversationId === 'string' && frame.conversationId !== ''
          ? frame.conversationId
          : latest && typeof latest.conversationId === 'string' ? latest.conversationId : ''
        const failure = resource && resource.failure && typeof resource.failure.message === 'string' ? resource.failure.message : ''
        const copy = (text, label) => {
          void copyTextToClipboard(text).then((ok) => { setCopied(ok ? label : '复制失败') })
        }
        const fillDraft = async () => {
          if (conversationId === '') return
          if (fillingRef.current) return
          if (ownerSid !== hostSid) {
            setDraftNote('该查看器属于另一个会话，不是当前主会话；请先切到所属会话，或复制续接指令手动发送')
            return
          }
          fillingRef.current = true
          try {
            const sessions = typeof ctx.get === 'function' ? ctx.get('sessions', false) : undefined
            const conversation = typeof ctx.get === 'function' ? ctx.get('conversation', false) : undefined
            const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(ownerSid) : undefined
            if (!binding || !conversation || !conversation.input || typeof conversation.input.requestDraftInitialization !== 'function') {
              setDraftNote('主会话输入框不可用；可复制续接指令手动发送')
              return
            }
            const input = typeof conversation.input.for === 'function' ? conversation.input.for(binding.ctx) : undefined
            const sessionSnapshot = (() => {
              try {
                return binding.session && typeof binding.session.getSnapshot === 'function'
                  ? binding.session.getSnapshot()
                  : undefined
              } catch {
                return undefined
              }
            })()
            const readOnlySession = sessionSnapshot !== undefined && (
              sessionSnapshot.removed === true ||
              (sessionSnapshot.subagent && sessionSnapshot.subagent.address &&
                sessionSnapshot.subagent.address.mode !== 'continuable')
            )
            const blocked = (input && typeof input.canInsertReferences === 'function' && input.canInsertReferences() === false) ||
              readOnlySession
            if (blocked) {
              setDraftNote('当前会话输入框只读或正被阻塞，无法填入；可复制续接指令手动发送')
              return
            }
            if (latest && latest.engine && typeof fetch === 'function') {
              let currentEngine = ''
              let sessionDisabled = false
              try {
                const response = await fetch(STATE_URL + '?sid=' + encodeURIComponent(ownerSid), { headers: { accept: 'application/json' } })
                const payload = await response.json()
                if (payload && payload.ok === true) {
                  currentEngine = (payload.session && typeof payload.session.engine === 'string' && payload.session.engine)
                    || (payload.global && typeof payload.global.engine === 'string' && payload.global.engine)
                    || ''
                  sessionDisabled = payload.session && payload.session.enabled === false
                }
              } catch {
                currentEngine = ''
              }
              if (contentRef.current !== contentId) return
              const currentHostSid = (() => {
                try {
                  const sr = typeof ctx.get === 'function' ? ctx.get('sidebarRight', false) : undefined
                  return sr?.mounted?.getSnapshot?.() ?? ''
                } catch {
                  return ''
                }
              })()
              if (currentHostSid !== '' && currentHostSid !== hostSid) return
              if (sessionDisabled) {
                setDraftNote('当前会话已关闭外部子代理，请先在输入框工具行开启后再续接；也可复制续接指令手动发送')
                return
              }
              if (currentEngine !== '' && currentEngine !== latest.engine) {
                setDraftNote('当前会话引擎为 ' + (ENGINE_TITLES[currentEngine] || currentEngine) +
                  '，该会话属于 ' + (ENGINE_TITLES[latest.engine] || latest.engine) +
                  '；请先在输入框工具行左侧切换引擎，或复制续接指令手动发送')
                return
              }
            }
            let draftAvailable = false
            const currentDraft = (() => {
              try {
                const snap = input && input.state && typeof input.state.getSnapshot === 'function' ? input.state.getSnapshot() : undefined
                if (snap && typeof snap.draft === 'string') {
                  draftAvailable = true
                  return snap.draft
                }
                return ''
              } catch {
                return ''
              }
            })()
            const templateNeedle = 'conversation_id="' + conversationId + '"'
            const alreadyInDraft = draftAvailable
              ? currentDraft.includes(templateNeedle)
              : filledRef.current === conversationId
            if (draftAvailable && !currentDraft.includes(templateNeedle)) filledRef.current = ''
            if (alreadyInDraft) {
              try { if (input && typeof input.focus === 'function') input.focus() } catch { /* ignore */ }
              setDraftNote('输入框已包含该会话续接指令，未重复追加')
              return
            }
            const result = conversation.input.requestDraftInitialization(binding, {
              prompt: extSubagentContinuePrompt(conversationId, latest && latest.engine),
              whenDraftExists: 'append',
            })
            if (result === 'applied') {
              filledRef.current = conversationId
              try { if (input && typeof input.focus === 'function') input.focus() } catch { /* ignore */ }
              setDraftNote('已填入主会话输入框，请确认后发送')
            } else if (result === 'preserved') {
              setDraftNote('主会话输入框已有草稿，已保留原内容；可复制续接指令')
            } else {
              setDraftNote('主会话输入框当前不可编辑；可复制续接指令')
            }
          } catch (error) {
            setDraftNote('无法填入主会话输入框：' + String(error && error.message ? error.message : error))
          } finally {
            fillingRef.current = false
          }
        }
        const headerChildren = []
        headerChildren.push(h('div', { key: 'title', style: extViewerStyles.title }, latest && latest.title ? latest.title : '外部子代理会话'))
        if (conversationId !== '') {
          headerChildren.push(h('div', { key: 'conv', style: extViewerStyles.row },
            h('span', { style: extViewerStyles.meta }, 'conversation_id'),
            h('code', { style: extViewerStyles.code }, conversationId),
            h('button', { type: 'button', style: extViewerStyles.button, onClick: () => copy(conversationId, '已复制') }, copied === '已复制' ? '已复制' : '复制 ID'),
          ))
          headerChildren.push(h('div', { key: 'actions', style: extViewerStyles.row },
            h('button', { type: 'button', style: extViewerStyles.button, onClick: () => copy(extSubagentContinuePrompt(conversationId, latest && latest.engine), '已复制续接指令') }, copied === '已复制续接指令' ? '已复制续接指令' : '复制续接指令'),
            h('button', { type: 'button', style: extViewerStyles.button, 'data-subagent-fill-draft': '', onClick: fillDraft }, '填入主输入框'),
          ))
        } else {
          headerChildren.push(h('div', { key: 'no-conv', style: extViewerStyles.meta }, '该运行未关联可续接的 conversation_id'))
        }
        if (copied === '复制失败') {
          headerChildren.push(h('div', { key: 'copy-failed', style: extViewerStyles.error }, '复制失败，请手动选择文本复制'))
        }
        if (draftNote !== '') headerChildren.push(h('div', { key: 'draft-note', style: extViewerStyles.notice }, draftNote))
        const bodyChildren = []
        if (failure !== '') bodyChildren.push(h('div', { key: 'failure', style: extViewerStyles.error }, failure))
        if (frame === null) {
          bodyChildren.push(h('div', { key: 'loading', style: extViewerStyles.notice }, resource && resource.status === 'failed' ? '加载运行归档失败' : '正在加载运行归档…'))
        } else if (runs.length === 0) {
          bodyChildren.push(h('div', { key: 'empty', style: extViewerStyles.notice }, conversationId !== '' ? '该会话暂无可显示的历史运行记录。' : '没有找到该运行的归档记录。'))
        } else {
          for (let index = 0; index < runs.length; index += 1) {
            const run = runs[index] || {}
            const runStatus = run.status === 'running' || run.status === 'done' || run.status === 'failed' || run.status === 'canceled' ? run.status : 'failed'
            const statusLabel = runStatus === 'running' ? '运行中' : runStatus === 'done' ? '完成' : runStatus === 'failed' ? '失败' : '已取消'
            const runTime = extRunSortTime(run)
            const when = runTime > 0 ? new Date(runTime).toLocaleString() : ''
            const badges = []
            badges.push('第 ' + (runs.length - index) + ' 轮')
            if (frame && frame.childId === run.id) badges.push('当前选中')
            if (run.engine) badges.push(run.engine)
            if (run.mode) badges.push(run.mode === 'blocking' ? '同步' : run.mode === 'async' ? '后台' : run.mode)
            if (run.model) badges.push('model: ' + run.model)
            if (run.effort && run.effort !== 'follow') badges.push('effort: ' + run.effort)
            if (run.permission) badges.push('permission: ' + run.permission)
            const events = Array.isArray(run.events) ? run.events : []
            const diagnosis = run.diagnosis && typeof run.diagnosis === 'object' ? run.diagnosis : null
            const cardChildren = []
            cardChildren.push(h('div', { key: 'head', style: extViewerStyles.cardHead },
              h('span', { style: extViewerStyles.title }, run.title || '未命名任务'),
              h('span', { style: extViewerStyles.badge }, statusLabel),
              when !== '' ? h('span', { style: extViewerStyles.meta }, when) : null,
            ))
            if (badges.length > 0) {
              cardChildren.push(h('div', { key: 'badges', style: extViewerStyles.row }, badges.map((text, badgeIndex) => h('span', { key: badgeIndex, style: extViewerStyles.badge }, text))))
            }
            cardChildren.push(h('div', { key: 'prompt-label', style: extViewerStyles.sectionLabel }, '任务'))
            cardChildren.push(h('pre', { key: 'prompt', style: extViewerStyles.text }, run.prompt || '（未归档任务文本）'))
            if (typeof run.reply === 'string' && run.reply !== '') {
              cardChildren.push(h('div', { key: 'reply-label', style: extViewerStyles.sectionLabel }, '回复'))
              cardChildren.push(h('pre', { key: 'reply', style: extViewerStyles.text }, run.reply))
            }
            if (diagnosis !== null) {
              const diagnosisText = [diagnosis.code, diagnosis.summary].filter((part) => typeof part === 'string' && part !== '').join('：')
                + (Array.isArray(diagnosis.fixes) && diagnosis.fixes.length > 0 ? '\n' + diagnosis.fixes.map((item) => '- ' + item).join('\n') : '')
              cardChildren.push(h('div', { key: 'diag-label', style: extViewerStyles.sectionLabel }, '诊断'))
              cardChildren.push(h('pre', { key: 'diag', style: extViewerStyles.text }, diagnosisText || '运行失败'))
            }
            if (runStatus === 'running') {
              cardChildren.push(h('div', { key: 'running', style: extViewerStyles.meta }, '任务仍在运行，查看器每 1.5 秒刷新一次。'))
            }
            if (events.length > 0) {
              cardChildren.push(h('details', { key: 'events', style: extViewerStyles.details },
                h('summary', { style: extViewerStyles.summary }, '过程日志（' + events.length + ' 行' + (run.eventsTruncated ? '，已截断' : '') + '）'),
                h('pre', { style: extViewerStyles.pre }, events.join('\n')),
              ))
            } else {
              cardChildren.push(h('div', { key: 'no-events', style: extViewerStyles.meta }, '该运行没有归档过程日志'))
            }
            bodyChildren.push(h('div', { key: run.id || String(index), style: extViewerStyles.card, 'data-extsubagent-run': run.id || '' }, cardChildren))
          }
        }
        return h('div', { style: extViewerStyles.root, 'data-extsubagent-viewer': '' },
          h('div', { style: extViewerStyles.header }, headerChildren),
          h('div', { style: extViewerStyles.body }, bodyChildren),
        )
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => installStatusTitlePolish(), 'dsh-multi-subagent: status title polish')
          else installStatusTitlePolish()
        } catch {
          /* 观察器不可用时不影响其他控件 */
        }
        // 预热快照，右侧面板第一次打开时不必先闪一下灰色横杠。
        void refreshLiveRuns()
        const registerExternalViewer = (scope) => {
          try {
            const resources = scope.resources ?? (typeof scope.get === 'function' ? scope.get('resources', false) : undefined)
            const tabs = scope.sidebarRightTabs ?? (typeof scope.get === 'function' ? scope.get('sidebarRightTabs', false) : undefined)
            if (!resources || typeof resources.register !== 'function' || !tabs || typeof tabs.register !== 'function') return
            const own = (register) => {
              if (typeof scope.effect === 'function') scope.effect(register, 'dsh-multi-subagent: external viewer')
              else register()
            }
            own(() => resources.register(createExtSubagentResourceProvider()))
            own(() => tabs.register({
              id: EXTSUBAGENT_TAB_ID,
              kind: EXTSUBAGENT_TAB_KIND,
              patterns: ['dsh-resource://' + EXTSUBAGENT_RESOURCE_PROTOCOL + '/**'],
              canOpen: (address) => parseExtSubagentResource(address) !== undefined,
              title: () => '外部子代理',
            }))
            scope.slots.inject('sidebar.right.pane.tab', () =>
              scope.slots.register(
                { name: 'sidebar.right.pane.tab', key: EXTSUBAGENT_TAB_ID },
                createExtSubagentViewer(ctx),
              ),
            )
            scope.slots.inject('sidebar.right.pane.tab.title', () =>
              scope.slots.register(
                { name: 'sidebar.right.pane.tab.title', key: EXTSUBAGENT_TAB_ID },
                ExtSubagentViewerTitle,
              ),
            )
          } catch {
            /* 查看器不可用时不影响原有控件 */
          }
        }
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['resources', 'sidebarRightTabs'], registerExternalViewer)
          } catch {
            /* 旧环境无资源/侧栏服务时跳过查看器 */
          }
        } else {
          registerExternalViewer(ctx)
        }
        ctx.slots.inject('conversation.session.panel.activity.item.status', () =>
          ctx.slots.register(
            { name: 'conversation.session.panel.activity.item.status', key: SUBAGENT_ACTIVITY_ID, priority: -10 },
            SubagentActivityStatus,
          ),
        )
        ctx.slots.inject('conversation.session.panel.activity.item.actions', () =>
          ctx.slots.register(
            { name: 'conversation.session.panel.activity.item.actions', key: SUBAGENT_ACTIVITY_ID, priority: -10 },
            createSubagentActivityActions(ctx),
          ),
        )
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            { name: 'conversation.input.left', id: 'multi-subagent', order: 20 },
            Control,
          ),
        )
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register({ name: 'tool.call.toolview', key: 'ext_subagent' }, SubagentToolRow),
        )
        // 历史会话里的旧工具名卡片仍用同一组件渲染。
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register({ name: 'tool.call.toolview', key: 'antigravity' }, SubagentToolRow),
        )
        // 首次安装欢迎弹窗放在 root 浮层：无需会话即可显示，也不受输入框/侧栏裁剪影响。
        try {
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: 'multi-subagent-welcome', order: 50 },
              WelcomeDialog,
            ),
          )
        } catch {
          /* root 浮层不可用时不影响其他槽位 */
        }
      },
    }
  },
})
