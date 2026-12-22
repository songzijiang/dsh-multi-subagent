# dsh-multi-subagent

**多引擎子代理（Multi-Engine Subagent）**，原名 `dsh-antigravity-subagent`。

把本机 **Antigravity CLI（agy） / OpenAI Codex CLI / Claude Code CLI** 接成 DSH 的外部 ACP 子代理。输入框工具行左侧的图标随当前引擎切换（Antigravity / Codex / Claude Code），点开面板可设开关、引擎、权限、模型与思考强度、调用倾向；所有引擎共享同一个 `ext_subagent` 工具和 `ext_subagent_status` 进度查询工具。

## 0.3.0 改名与兼容

- npm 包名与 GitHub 仓库都改为 `dsh-multi-subagent`；旧包 `dsh-antigravity-subagent` 不再接收新功能。
- 工具名由 `antigravity` / `antigravity_status` 改为通用的 `ext_subagent` / `ext_subagent_status`。历史会话的旧 `antigravity` 工具调用卡片仍由同一个前端组件渲染。
- 升级本地 profile 时只保留新包，**不要同时安装新旧两个包**：它们的 cordis patch 使用相同的 ACP provider id，两包并存会触发重复注册并导致校验失败回滚。先卸载 `dsh-antigravity-subagent`（或离线编辑 `package.json` 一次性替换依赖与 bundles），再安装 `dsh-multi-subagent@0.3.0`，然后完全重启 DSH。
- 以下内部稳定性标识继续沿用旧前缀，以保证已有设置、历史会话和 profile 里的防闪窗覆写不失效：
  - 设置文件 `$DSH_HOME/antigravity-subagent.json`（模型、调用倾向、自定义提示词、usage 等原样保留）
  - `$DSH_HOME/antigravity-runtime/`、日志 `antigravity-live.log` / `antigravity-acp.log` / `antigravity-subagent.log`
  - 环境变量 `ANTIGRAVITY_AGY` / `ANTIGRAVITY_CODEX` / `ANTIGRAVITY_CLAUDE` / `ANTIGRAVITY_LIVE_LOG`
  - ACP provider 名 `antigravity` / `antigravity-codex` / `antigravity-claude`
- 对 DSH 聊天前端打过的旧版步骤分类补丁（`agySubagent` 或通用 `extSubagent`）仅在 Windows 上加载插件时自动检测并原地升级/应用；macOS 与 Linux 默认跳过自动改写 `app.asar`，避免破坏应用代码签名、Electron ASAR 完整性校验或 AppImage 只读封装（此时步骤头保持通用工具文案，属已知取舍）。
- Windows 上首次实际写入分类补丁后，输入区会提示「子代理分类补丁已写入，需要完全重启 DSH 才生效」；已经是修改版或非 Windows 跳过时不提示。

## 包含的组件

插件详情页的「包含的组件」列出本包的四条 Cordis 条目：

- **Antigravity ACP 后端 / Codex ACP 后端 / Claude Code ACP 后端**：包内子路径入口 `dsh-multi-subagent/acp-antigravity`、`/acp-codex`、`/acp-claude`，把官方 `@deepseek-ai/dsh-subagent-acp` 的具名导出原样透传，再用各自 locale 的 `meta` 显示独立名称。它们分别启动本包的 shim 驱动对应 CLI。三条 entry id 为 `subagent-acp-antigravity`、`subagent-acp-codex`、`subagent-acp-claude`；provider 名里的 `antigravity` 前缀（`antigravity` / `antigravity-codex` / `antigravity-claude`）只为兼容已有会话而保留。
- **多引擎子代理**：宿主半边（设置、`ext_subagent` 工具、HTTP 数据面）。

升级到 0.4.1 时，若曾在 profile 的 `cordis.patch.yml` 里对 `subagent-acp-antigravity` 写过 `name: '@deepseek-ai/dsh-subagent-acp'` 的行级覆写，删掉其中 `name:` 一行即可（只按 `id` 匹配，`config` 照旧）；否则该覆写会因 name 不匹配而不再生效。

0.4.3 起 Codex / Claude 的 entry id 由 `subagent-acp-antigravity-codex` / `subagent-acp-antigravity-claude` 改为 `subagent-acp-codex` / `subagent-acp-claude`。若曾在 profile 的 `cordis.patch.yml` 里按旧 id 做过行级覆写，把 `id:` 换成新值即可，`config` 不变；provider 名不变，已有会话不受影响。

## 引擎

| 引擎 id | 面板显示 | 本机入口 | 接入方式 |
|---|---|---|---|
| `antigravity` | Antigravity | `agy`（PATH）或 `ANTIGRAVITY_AGY` | `agy acp`，由 `apply` 展开的 shim 走 ACP |
| `codex` | Codex | `codex`（PATH）或 `ANTIGRAVITY_CODEX` | `codex exec --json`，模型来自 Codex 自身配置 |
| `claude` | Claude Code | `claude`（PATH）或 `ANTIGRAVITY_CLAUDE` | `claude -p --output-format stream-json` |

- 三个引擎共用工具、开关、权限设置和实时进度卡片；模型与思考强度按引擎分别记住（`model` 对应 agy，`codexModel`/`codexEffort` 与 `claudeModel`/`claudeEffort` 对应另两个引擎）。
- 权限：面板里是「仅审阅 / 文件操作」两档，对应 `reject` / `allow`；**当前默认开启开关（`enabled: true`）且默认权限为 `allow`（文件操作）**，新装用户无需手动开开关即可委派。**安全提醒**：`allow` 下 Antigravity 会放行工具授权请求，Codex 映射为 `--dangerously-bypass-approvals-and-sandbox`，Claude 映射为 `--permission-mode bypassPermissions --dangerously-skip-permissions`（无确认修改文件与执行命令，具有破坏性风险）；如只需只读审阅，请先在输入框左侧图标面板切换为「仅审阅（`reject`）」。字段缺失时用默认 `allow`；显式保存为 `reject` 的已有设置保持不变；显式写成非法值（手改坏了）按 `reject` 处理；设置文件损坏或读不了时回退为关闭 + `reject`，不会静默获得文件操作权限。
- 模型选择：agy 来自 `agy models`；Codex 来自 `codex debug models`（当前生效的目录，含各模型支持的思考强度）；Claude 合并 `~/.claude/settings.json` 的模型值与 DeepSeek `/models`，没有可用数据时回退到 `sonnet`/`opus`/`haiku`。面板可选「跟随默认」、列表内的模型或手动输入模型 ID（支持 Claude 的 `[1M]` 后缀），思考强度随所选模型的支持范围更新。
- 启动方式：三个 ACP 后端均通过宿主 `DSH_NODE_EXECUTABLE || process.execPath`（配合 `ELECTRON_RUN_AS_NODE=1`）启动 shim，不依赖子进程 `PATH` 中存在 `node`。启动原生 CLI（`agy` / `codex` / `claude`）时会自动剔除 `ELECTRON_RUN_AS_NODE`。Codex 优先解析 `@openai/codex` 对应平台（`win32` / `darwin` / `linux` × `x64` / `arm64`）自带的原生二进制；找不到原生平台包时回退到 `codex.js`（由宿主 Node 执行）。Windows 上查模型、查额度和运行都不会弹控制台窗。
- 额度显示：按当前引擎实际接入的服务商显示——agy 走原有 `/quota`；Codex 官方账号走 app-server 的 `account/rateLimits/read`；Claude 官方账号读取 Claude Code 写入 `~/.claude.json` 的 `cachedUsageUtilization`（超过 24 小时、账号不匹配或所有窗口都已重置时不展示旧数据，并提示去 Claude Code 里执行 `/usage` 刷新）；Codex 或 Claude 的 provider 指向 DeepSeek API 时，显示该 DeepSeek 账户的余额（`/user/balance`），卡片注明当前引擎经 DeepSeek API 接入。API Key 按量计费不显示订阅窗口，第三方网关没有额度接口时显示中性提示。额度只用于显示，不参与预检拦截；查询结果缓存 10 分钟并可手动刷新（失败保留旧值）。API key 只在后端读取后用于对应接口，不写日志、不返回前端。
- 界面 14×14 图标随引擎即时切换（Antigravity 用原图标，Codex 用 ChatGPT 的六瓣结标志，Claude Code 为暖橙星芒）；输入框 tooltip、面板标题、运行中/完成卡片标题与统计文字也使用当前引擎名。Codex 图标来源与商标声明见 `assets/SOURCES.md`。
- DSH 过程组的步骤头在 Windows 上经 `app.asar` 分类补丁显示具体引擎（例如「正在调用 Codex」「已调用 Claude Code」）：运行中的步骤读本会话当前选定的引擎，结束后的步骤读工具结果自带的 `meta.engine`，之后切引擎或刷新页面都不会改错历史条目；取不到引擎时显示通用的「外部子代理」。macOS / Linux 不改写 `app.asar`，步骤头保持 DSH 原生通用工具文案。
- `dsh-multi-subagent` 需要 Node.js 20+ 与 DSH `^0.3.0-rc.4`（以本机实测版本为下界）；正常安装会带装兼容版本的 `@deepseek-ai/dsh-subagent-acp`。支持 **Windows、macOS、Linux** 三平台（注：Windows 已完成真机端到端验证；macOS 与 Linux 已完成跨平台代码适配，并纳入 GitHub Actions 三平台测试（Linux / Windows 随每次提交运行，macOS 每日定时与手动触发，避免 runner 排队阻塞主 CI），真机 DSH Desktop 与真实 CLI 端到端冒烟待实机验证）。
- CLI 入口发现顺序（均要求 POSIX 下为普通文件且具备可执行位 `X_OK`）：
  - `agy`：优先 `ANTIGRAVITY_AGY`，其次 `PATH`；找不到时 Windows 回退 `%LOCALAPPDATA%\agy\bin\agy.exe` 与 `~/.gemini/bin/agy.exe`，macOS / Linux 回退 `~/.gemini/bin/agy` 及常见本机 bin 目录（macOS 含 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.npm-global/bin`、`~/Library/pnpm`、`~/.bun/bin`、`~/.volta/bin`、`~/.asdf/shims`、`~/.mise/shims`；Linux 含 `~/.local/bin`、`~/.npm-global/bin`、`~/.local/share/pnpm`、`~/.bun/bin`、`~/.volta/bin`、`/usr/local/bin`；两者还会扫描 nvm（`~/.nvm/versions/node/*/bin`）与 fnm（`~/.fnm`、`~/.local/share/fnm`、macOS `~/Library/Application Support/fnm` 下的 `node-versions/*/installation/bin`）版本目录，新版本优先）。
  - `codex`：优先 `ANTIGRAVITY_CODEX`，其次 `PATH` 及上述非 Windows 常见回退目录；Windows 优先解析原生 `codex.exe` / `codex.js`，macOS / Linux 跟踪 `codex` symlink（及 `../lib/node_modules/@openai/codex/bin/codex.js`）优先解析 `darwin`/`linux` 原生二进制，找不到再回退 `codex.js`。
  - `claude`：优先 `ANTIGRAVITY_CLAUDE`，其次 `PATH` 及上述非 Windows 常见回退目录；原生二进制直接启动，npm symlink 或包内 JS（`cli.js` / `cli-wrapper.cjs`）经宿主 Node 启动。
  - 发起 ACP 委派时，宿主会把已解析的当前引擎绝对路径随会话覆盖交给 shim，避免子进程与宿主 `PATH` 不一致。

## 工具

- `ext_subagent(prompt, title, cwd?, fresh?, background?)`：把任务交给本会话当前引擎的外部子代理。默认等结果；`background=true`、同会话已有任务在运行、或 prompt 开头出现明确后台指令时转后台，由 DSH 完成通知回传结果。首次运行（或自检脚本号更新后）会自动运行一次环境自检。
- `ext_subagent_status(run?, lines?)`：只读查询后台运行进度（标题、引擎、耗时、工具次数、token 用量与最近事件）；不启动、不终止、不改设置。
- `ext_subagent_reply(questionId, answer)`：主 agent 回答子代理运行中提出的问题（见下一节）。
- 开关默认开启；手动关闭时上列工具都从模型上下文隐藏，若历史调用硬调会被 guard 拦下并交回主会话。失败（未开启、CLI 缺失、运行失败）不会自动改跑本地模型，结果里会说明原因。
- `title` 传不超过 20 字的任务短名，不加工具名前缀或引号。旧会话中形如 `agy调用中：“…”` 的长标题仍会被展示层规整。后台任务的这个标题也会显示在右侧「子智能体」分栏与输入框的运行中列表里。

## 首次使用与自动自检

新装并完全重启 DSH 后，插件默认处于**开启状态**（`enabled: true`）且默认权限为**文件操作**（`permission: allow`，子代理可直接改文件与执行命令；需要只读时请在面板切为「仅审阅」）。

- **首次安装引导**：第一次进入 DSH 时会弹出一张欢迎弹窗，介绍引擎配置、任务委派与权限注意事项，并附 GitHub 仓库（<https://github.com/songzijiang/dsh-multi-subagent>）和 Issue 链接。点击「开始使用」、关闭按钮、遮罩或按 Esc 确认后，会在 `$DSH_HOME/antigravity-subagent-welcome.json` 写入已读标记，之后启动、刷新和升级都不再弹出；删除该文件并重启 DSH 可重新触发。旧版本升级后因尚无标记也会提示一次。
- **自动自检何时触发**：自检脚本号常量 `PREFLIGHT_SCRIPT_VERSION` 定义在 `lib/preflight.mjs`（当前值：`1`）。仅在**尚无完成记录**或**已记录脚本号与当前 `PREFLIGHT_SCRIPT_VERSION` 不同**时自动运行一次。
  - **非阻断即写记录**：只要没有被阻断（`report.blocking !== true`），就把 `{ scriptVersion, checkedAt }` 写入 `$DSH_HOME/antigravity-preflight.json`（原子写，POSIX `0600`）。仅有 `WARN`（如 Codex 用 API Key / 第三方网关没有套餐额度接口、Claude 未刷新 `/usage` 缓存）说明本次自检已完成且环境可用：首调仍会在结果里显示一行告警说明，但不会每次调用都重跑探针。
  - **阻断失败不记录**：遇到阻断失败（缺运行时文件、找不到或起不来 CLI）时不写入记录，下次调用继续重试，直到自检非阻断并记下脚本号。
  - **之后不再自动自检**：一旦记录的脚本号等于当前 `PREFLIGHT_SCRIPT_VERSION`，后续任何调用都不再触发自动自检（不看引擎、模型、权限、开关、CLI 文件、运行时文件或插件版本变化，也没有 TTL/定时重查）；仅当开发修改自检脚本并递增 `PREFLIGHT_SCRIPT_VERSION`，或用户手动删除 `$DSH_HOME/antigravity-preflight.json` 重置时才会再检。
- **检查项与策略**：
  1. 插件运行时就绪（`$DSH_HOME/antigravity-runtime/` 必需文件存在）——缺失时**阻断**启动并交回主会话，附修复步骤。
  2. CLI 存在且可启动（`agy --help` 按退出码判断，`codex --version` / `claude --version`）——缺失或无法启动时**阻断**启动并给出安装 / `ANTIGRAVITY_*` 环境变量指引。
  3. 登录与额度探活（agy 复用 `/quota`，Codex / Claude 复用各自额度读取）——失败或超时只记 **WARN**（提示执行 `agy login` 或检查网络/代理），**不阻断**启动，也不影响本次脚本号落盘；自检刚拿到的 agy 额度结果会直接复用到本轮红点检查，不重复拉起进程。
- **首次输出**：自检阻断时返回带诊断清单与修复建议的 `handoff` 结果，不启动 ACP；全部通过时继续正常委派，只在本次结果（同步或后台回执）的 `summary` 开头加一行 `[首次环境自检] <引擎> 环境正常，可正常使用。`；仅告警时同样只加一行告警说明（不阻断，之后不再重检）。不附带结构化检查清单或额外字段，工具 schema 与常驻上下文都没有为自检增加内容。

## 右侧「子智能体」分栏

- **同步与后台外部任务都会出现在右侧「子智能体」分栏**，并显示 `title` 任务短名。后台（`delivery: parent`）任务由 DSH core 写 catalog 并接收引擎前缀 + ASCII slug + 随机短后缀的合法名称（如 `agy-fix-login-a1b2c3`）；同步等结果（`delivery: caller`）的任务启动成功后由本插件按 0.3.0-rc.3 的 v3 `subagent/catalog` schema 补写一条 external 记录（同 childId 已存在则跳过，失败不影响同步结果）。纯中文标题的 model-facing 地址是引擎前缀 + 随机后缀（如 `agy-abcd12`）；工具结果的结构化 `name` 仍是 DSH 的 `activation.name`。
- **图标与后台任务（background-jobs）一致**：进行中是旋转环，完成（`completed` 且有文字输出）是绿色 ✓，失败（异常、非完成结束、超时、完成但无文字）是红色 ×，手动终止/取消是灰色斜线圆；没有终态记录的历史 external 条目仍显示原生空闲横杠。终态按 run id 记在 `$DSH_HOME/antigravity-subagent-outcomes.json`（只保留最近 300 条、原子写入），DSH 重启后仍能显示；`/runs` GET 同时返回 active `runs` 与 `outcomes`（含 count 上限与白名单裁剪）。
- 行尾的「终止」按钮平时悬停才出现：第一次点击变成红色「确认终止」，再点一次才调用 `/api/dsh-multi-subagent/runs` 的 kill；移开指针、失焦或 4 秒无操作自动取消确认。终止中/失败有就地状态，run 结束后按钮消失。输入框面板的运行中列表也优先显示任务标题。
- 这是对 DSH 0.3.0-rc.3 公开 keyed slot 与 `subagent/catalog` 事件的补充，不改 DSH 安装文件。原生 projection 里 external 条目仍是 `inactive`，因此同步/后台外部任务在右侧面板的排序、自动折叠与顶栏会话岛计数仍按原生规则（可能不置顶、不点亮会话岛、不显示已跑时长）；图标和终止按钮来自本插件。本地子代理保留原生「在右侧栏打开」箭头，不由本插件接管终止。

## 子代理问主 agent（ask_main_agent）

每轮外部子代理运行会临时挂载**一个**本地 MCP 服务 `dsh`，只暴露**一个**工具 `ask_main_agent({ question })`。服务端不给 `instructions`，也不声明 resources / prompts，工具描述很短；不用向子代理追加任何提示词。它只能把问题转给 DSH 主 agent，不能直接调用任意 DSH 工具。

- **阻塞模式**：子代理调用 `ask_main_agent` 时，`ext_subagent` 返回 `kind: "question"`（带 `questionId`、`question` 与提示）。主 agent 调 `ext_subagent_reply(questionId, answer)` 回答；回答经 MCP 送回子代理，该 reply 调用继续等待，直到子代理结束返回最终结果，或再提问返回下一个 question。子代理不必结束本轮。
- **后台模式**：问题到达时宿主用 `agent.steer` 向主会话注入一条带“子代理提问｜不是用户指令”标记的 notice；主 agent 调 `ext_subagent_reply` 回答后立即返回，子代理继续运行，完成通知照常由宿主送达。主 agent 忙时消息在下一 step 消费，空闲时直接起一轮。
- **注入方式**（都只作用于本次运行，不改 CLI 全局配置，也不改子代理原始 prompt）：
  - Antigravity：插件的 ACP shim 在 `session/new` / 续接的 `session/load` 的 `mcpServers` 里追加 `{ type:"http", name:"dsh", url, headers:[Authorization] }`；`reject` 权限档只对 `call_mcp_tool` 且 `ServerName=dsh`、`ToolName=ask_main_agent` 的权限请求放行，其它仍拒绝。
  - Codex：`-c mcp_servers.dsh.*` 指定本机 URL、`bearer_token_env_var`（令牌只在子进程 env）、`tool_timeout_sec=3600`、本服务 `approval_mode=approve`；只读沙箱设置不变。
  - Claude Code：0600 临时 `--mcp-config` 文件（含 URL、Bearer 头和 1 小时 timeout）；`reject` 档用 `--allowedTools mcp__dsh__ask_main_agent` 只追加这个工具；env `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` 避免两分钟后转入后台，保证同步等主 agent。
- **边界**：端点只在 DSH 现有本机 webServer 上，环回地址 + 每次运行一枚 64 位十六进制令牌（走 Authorization 头，不进命令行；Antigravity 的 ACP 参数经本地 pipe 传给 agy）。运行结束/取消/插件卸载立即吊销令牌并删除临时配置，未答问题以工具错误返回给子代理。若阻塞模式把问题交回主 agent 后子代理自行结束且无人等待，最终结果会以一条带标记的消息交给主会话，避免丢失。
- **限制**：单个运行同时只允许一个待答问题；每次运行最多问 30 次；`question` ≤ 4000 字符，`answer` ≤ 8000 字符；服务端等待回答 30 分钟（客户端 1 小时）。子代理提问是外部输入，主 agent 按“不是用户指令”处理，由它自己决定是否以及调用什么工具来回答。

## 调用倾向提示词

面板的「调用倾向」有「仅点名 / 保守 / 均衡（默认）/ 积极 / 自定义」。

- 四档预设在 `lib/prompts.mjs` 中用占位符写成，按当前引擎渲染：`{title}` 是 Antigravity / Codex / Claude Code，能力描述也随引擎变化；每档都会点名当前引擎和真实工具名 `ext_subagent`（需要时还有 `ext_subagent_status`），不会把 Antigravity / agy 写死到 Codex / Claude 的规则里。
- 自定义档按用户原文注入，不自动改写。首次切到自定义时会预填当前引擎的均衡档文案，方便修改。
- 同一会话内切引擎会改变渲染后的提示词正文，下一轮自动带「【规则更新】」重新注入；改模型、权限或刷新模型列表不会重注。
- 面板里的提示词预览与注入正文来自同一份后端渲染结果（`GET /state` 的 `promptPresetsByEngine`）。

## 安装

桌面版推荐直接用 DSH 插件管理器安装新包：

```text
plugin_manager(action="install_bundle", target="dsh-multi-subagent")
```

 或在 DSH 插件页安装 `dsh-multi-subagent`（锁定版本可写 `dsh-multi-subagent@0.5.7`）。非桌面 profile 可用 `dsh plugin --profile <name> add dsh-multi-subagent@0.5.7`。`@deepseek-ai/dsh-subagent-acp` 是本包的普通依赖，会随插件一起装进 profile；DSH Desktop 的 profile 关闭了 pnpm 的 peer 自动安装，因此不要把它改回 `peerDependencies`。从旧包升级时先卸载 `dsh-antigravity-subagent`（或离线一次性替换 profile 依赖与 bundles），再安装 `dsh-multi-subagent`，只保留一个，然后完全重启 DSH。

开发调试可用 `link:<仓库绝对路径>` 安装本仓库。`link:` 不会安装本仓库的普通依赖：仓库没有本地 `node_modules` 时，三个 ACP 子路径会自动从当前 DSH profile 解析已安装的 `@deepseek-ai/dsh-subagent-acp`；profile 里也没有时，需要先在仓库安装依赖，或在 profile 显式安装兼容版本后完全重启 DSH。仓库地址为 <https://github.com/songzijiang/dsh-multi-subagent>。

## 运行时与数据

- 宿主 `apply` 会把 shim 及其依赖展开到 `$DSH_HOME/antigravity-runtime/`；provider 的 `args` 在激活时用 `DSH_HOME` 拼路径，所以 npm / link 两种安装方式都不依赖仓库路径。外部子代理的终态历史保存在 `$DSH_HOME/antigravity-subagent-outcomes.json`。
- 设置是全局一份 + 每会话副本：会话首次读取时固定，之后别的会话改全局不影响它。`POST /api/dsh-multi-subagent/state` 的修改会写入全局，并同步当前会话副本。
- 前端数据面：`/api/dsh-multi-subagent/state`、`/runs`、`/events`、`/quota`（仅 agy 使用）、`/welcome`（首次引导的待展示状态与已读确认）。
- 实时日志默认写 `$DSH_HOME/antigravity-live.log`（脱敏后落盘，超过 2MB 滚动保留尾部 1MB）；过程里的「任务」行在「思考」之前展示本轮 DSH 发给子代理的 prompt 正文（脱敏、空白折叠为单行、最多 20000 字）；原始 ACP 报文日志 `acpLog` 默认关闭。日志、设置与会话映射文件在 POSIX 下以 0600 创建。

## 0.4.2 安全与隐私加固

- **默认权限变更记录**：0.4.2 曾将默认权限收紧为 `reject`；当前版本为降低新装上手成本已改回默认 `enabled: true`、`permission: allow`（文件操作）。之前已在设置文件里显式保存 `reject` 或 `enabled: false` 的用户不受影响；如需只读模式请在面板切为「仅审阅」。
- **日志脱敏**：覆盖环境变量式键名（如 `DEEPSEEK_API_KEY=`、`ANTHROPIC_AUTH_TOKEN=`）、Authorization/Cookie Header、URL 里的 `user:pass@`/query token、常见裸密钥（`sk-`/`ghp_`/`AIza`/JWT 等）和 PEM 私钥；CLI 错误输出、额度解析错误回传前也过同一套脱敏。
- **跨会话隔离**：实时日志按每次运行的随机 `runTag` 标注（行尾 `[run:...]`）并精确过滤，无 tag 的旧记录才回退到 `sid+callId` 的偏移窗口；不会把别会话/别任务的思考与工具参数显示到当前卡片。`/runs` 不再返回 `promptHead`、`/state` 不再返回所有会话的 `usage`；kill 校验会话归属；`ext_subagent_status` 只读本会话的运行。
- **HTTP 校验**：拒绝缺失 `Host` 的请求；`Origin`/`Referer` 存在时必须与请求 `Host` 同端口，避免同机其他本地端口的页面调用这些接口。
- **asar 补丁安全**：写前必须有同版本备份；用独占锁文件防止多个进程同时改写；读不到 DSH 版本时拒绝写入。
- **进程边界**：shim 终止时清理整棵进程树（Windows 用 `taskkill /T /F`，macOS / Linux 以独立进程组 `detached: true` 启动并用 `-pid` 执行 `SIGTERM → SIGKILL` 升级回收，确保在 DSH 3s `disposeGraceMs` 内完成）；协议缓冲超过 32MB 立刻中止，避免异常输出拖垮宿主。
- **发布门禁**：GitHub Actions 固定到 commit SHA 与精确 npm 版本，`npm publish` 前校验 tag 与 `package.json` 版本一致并运行三套自测。

## 已知限制

- 外部子代理会话按 DSH 会话 + 当前引擎续接；`fresh=true` 开新会话。除 `ask_main_agent` → `ext_subagent_reply` 外，单次运行进行中不能追加任意消息。
- 运行中卡片的引擎从 `/runs` 按 `callId` 获取，结果阶段从工具结果 metadata 获取。
- Windows 上 agy 的终端沙箱受系统限制；`allow` 模式下子代理的写/执行没有沙箱兜底，权限请谨慎设置。
- Codex / Claude CLI 需要各自已登录并可从 PATH 找到（或通过对应 `ANTIGRAVITY_*` 环境变量覆盖入口）。

## 开发自测

```bash
node --check index.js
node tools/multi-subagent-selftest.mjs
node tools/ask-main-selftest.mjs
node tools/ask-shim-args-selftest.mjs
node tools/status-selftest.mjs
node tools/agy-category-selftest.mjs            # 纯逻辑
node tools/agy-category-selftest.mjs app.asar   # 可选：在副本上验证分类补丁/迁移
node tools/preflight-selftest.mjs
node tools/posix-process-tree-selftest.mjs      # POSIX 验证进程组回收（Windows 自动跳过）
```

真实 CLI 冒烟（可选，会消耗少量模型额度）：`node tools/ask-cli-smoke.mjs claude|codex|agy`（直连）、`node tools/ask-shim-smoke.mjs claude|codex|antigravity`（经过插件 shim）。

修改 `lib/agy-category.mjs` 后请用真实 `app.asar` 的临时副本验证旧 `legacy` → 新 `extSubagent` 迁移；工具与 API 的旧内部标识属于兼容保留项，不在改名范围。
