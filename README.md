# dsh-multi-subagent

把本机 **Antigravity CLI（agy）/ OpenAI Codex CLI / Claude Code CLI** 接成 DSH 的外部子代理。输入框工具行左侧的图标随当前引擎切换；面板可设开关、引擎、权限、模型与思考强度、调用倾向。三个引擎共用 `ext_subagent`、`ext_subagent_status`、`ext_subagent_conversations` 与 `ext_subagent_reply` 四个工具。

要求 Node.js 20+、DSH `^0.4.0-rc.1`，随包安装兼容版本的 `@deepseek-ai/dsh-subagent-acp`。支持 Windows、macOS、Linux。

## 平台支持

三个引擎在三个平台上都可用；面板设置、同会话续接、权限控制、`ask_main_agent` 与失败诊断共用同一套逻辑。平台差异与验证程度如下：

| 平台 | 验证程度 | 平台差异 |
|---|---|---|
| Windows | 真机端到端验证通过；每次 push / PR 跑 CI | 自动给 `app.asar` 补步骤头分类逻辑；查询模型、额度与运行不弹控制台窗；`taskkill /T /F` 回收进程树 |
| Linux | 每次 push / PR 跑 CI，尚无真机验证记录 | 默认不改 `app.asar`，步骤头为通用文案；按 POSIX 可执行位校验 CLI；`SIGTERM → SIGKILL` 整组回收进程 |
| macOS | 纳入每日定时与手动触发的 CI，尚无真机验证记录 | 同 Linux，另扫描 Homebrew 等 macOS 常见目录 |

## 引擎

| 引擎 id | 显示名 | 本机入口（新环境变量优先，旧 `ANTIGRAVITY_*` 仍兼容） | 接入方式 |
|---|---|---|---|
| `antigravity` | Antigravity | `agy`（PATH）或 `MULTI_SUBAGENT_AGY` / `ANTIGRAVITY_AGY` | `agy acp`，由 shim 做 ACP 分帧转码 |
| `codex` | Codex | `codex`（PATH）或 `MULTI_SUBAGENT_CODEX` / `ANTIGRAVITY_CODEX` | `codex exec --json` |
| `claude` | Claude Code | `claude`（PATH）或 `MULTI_SUBAGENT_CLAUDE` / `ANTIGRAVITY_CLAUDE` | `claude -p --output-format stream-json` |

三个引擎共用开关与权限设置；模型与思考强度按引擎分别记住（`model` 对应 Antigravity，`codexModel` / `codexEffort`、`claudeModel` / `claudeEffort` 分别对应另两个引擎）。每次 `ext_subagent` 调用还可以用 `model` / `permission` / `effort` 单次覆盖这些设置，单次值不写回设置，也不记入会话记录。

- **权限**：面板为「仅审阅（`reject`）/ 不指定（`unspecified`）/ 文件操作（`allow`）」。
  - 新装默认 `enabled: true`、`permission: allow`（可直接改文件、执行命令，请谨慎使用）；显式保存的 `reject` / `enabled: false` 保持不变。
  - `unspecified` 表示会话不预设权限，由每次 `ext_subagent` 的 `permission` 参数决定（`allow` 或 `reject`）；调用方也不传时按 `reject` 处理。
  - `reject` 是硬上限：会话为仅审阅时，单次调用不能提升为 `allow`；会话为 `allow` 时，单次调用可降级为 `reject`。
  - `allow` 下 Antigravity 放行工具授权请求；Codex 使用 `--dangerously-bypass-approvals-and-sandbox`；Claude 使用 `--permission-mode bypassPermissions --dangerously-skip-permissions`。
  - `reject` 下 Antigravity 拒绝全部工具授权（只放行 `ask_main_agent`），Codex 用只读沙箱，Claude 用 `dontAsk` 且只允许 `ask_main_agent`。
  - 字段缺失时按新装默认；字段值非法（手改坏了）按 `reject`；设置文件损坏或不可读时回退为关闭 + `reject`。
- **模型**：Antigravity 来自 `agy models`；Codex 来自 `codex debug models`（含支持的思考强度）；Claude 合并 `~/.claude/settings.json` 与 DeepSeek `/models`，无数据时回退 `sonnet` / `opus` / `haiku`。面板可选「跟随默认」、列表内模型或手动模型 ID；手动 ID 以字母或数字开头，可含字母、数字、点、下划线、连字符、斜杠、冒号和 `@`（如第三方网关/Bedrock/Vertex 模型名），最长 200 字符。Antigravity 的思考强度已包含在模型名里（如 `gemini-4-carbon-high`）；Codex / Claude 的 `effort` 是独立参数。
- **启动与进程清理**：三个 ACP 后端都用宿主 Node（`DSH_NODE_EXECUTABLE || process.execPath`，配合 `ELECTRON_RUN_AS_NODE=1`）启动 shim，不依赖子进程 `PATH` 里的 `node`。启动原生 CLI 时自动剔除 `ELECTRON_RUN_AS_NODE`。Windows 上查询模型、额度、运行都不弹控制台窗，终止进程树走 `taskkill /T /F`；macOS / Linux 以独立进程组启动子 CLI，终止时先发 `SIGTERM`，超时升级 `SIGKILL` 整组回收。
- **CLI 入口发现**：新环境变量优先，其次 `PATH`，再查各平台常见目录。Windows 的 agy 还会回退 `%LOCALAPPDATA%\agy\bin\agy.exe`、`~/.gemini/bin/agy.exe`；macOS / Linux 额外扫描 `/usr/local/bin`、`~/.local/bin`、pnpm / bun / volta 与 nvm / fnm 版本目录（macOS 另含 `/opt/homebrew/bin`、asdf / mise），并按 POSIX 可执行位校验，agy 另回退 `~/.gemini/bin/agy`。Codex 覆盖 win32 / darwin / linux × x64 / arm64 六种平台包，优先直连原生二进制；npm 全局包装缺平台二进制（半装坏掉）时跳过它，继续找并最后回退 `~/.codex/packages/app-server-daemon/releases/*/bin/codex(.exe)` 里可用的版本，全部找不到才回退 `codex.js`；Claude 原生二进制直连，npm 包装脚本（含 POSIX symlink 指向 `cli.js` / `cli-wrapper.cjs`）经宿主 Node 启动。宿主的当前会话覆盖文件会把已解析的绝对路径传给 shim，避免两边 `PATH` 不一致。
- **额度显示**：Antigravity 走 `/quota`；Codex 官方账号走 app-server 的 `account/rateLimits/read`；Claude 官方账号读取 `~/.claude.json` 的 `cachedUsageUtilization`（过期、换号或窗口已重置时提示去 `/usage` 刷新）；指向 DeepSeek API 时显示该账户余额。API Key 按量计费不显示订阅窗口，第三方网关没有额度接口时显示中性提示。额度只用于显示；运行前的红点拦截只针对 Antigravity，不阻断 Codex / Claude。
- **CLI 检查与安装/升级**：打开子代理设置面板时，宿主按本地自然日每天真正检查一次三个 CLI 是否已安装、是否有新版本（当天后续打开直接复用缓存；面板里的「刷新」可手动重查；版本查询失败时不占用当天缓存，下次打开会重试，并在提示里保留失败原因）。版本判定来自 `--version` 与官方源（Codex / Claude 取 npm registry 的 `latest`，Antigravity 先取官方仓库 CHANGELOG、失败时自动回退官方更新端点的 `Stable Version`）。未安装或安装异常时显示「安装 / 重新安装」，有新版本时显示「升级」；Codex 用 `npm install -g @openai/codex@latest`（需要本机有 Node.js / npm），Antigravity 安装用官方脚本。Claude Code 的 npm 安装升级（替换 `bin/claude.exe` 并同步 `package.json`）、`~/.local/bin`（含旧版 `~/.claude/local`）原生安装的升级、以及全新安装（装到 `~/.local/bin/claude(.exe)`）都由插件直接按 npm registry 官方平台包流式下载（带百分比与速度）、SHA-512 校验、解压并原子替换；其它方式（Homebrew 等）或不支持的平台仍走官方安装脚本 / `claude update`。Antigravity 升级用官方 manifest + SHA-512 校验的流式下载并原子替换 `agy`：优先直连，直连失败自动回退系统代理（避免 agy 自带更新器约 10 分钟的下载超时卡在大文件上）；系统代理开启时其余安装/升级子进程与版本查询显式跟随系统代理（Windows Internet Settings / macOS scutil / Linux gsettings），覆盖过期的代理环境变量；单任务最长 30 分钟。不同引擎的任务可排队：当前任务运行期间点另一个引擎的安装/升级会显示「已排队」，当前任务结束后自动开始；同一引擎已有任务时仍返回忙。运行中面板显示进度条、百分比、已用时间（整数秒）、已下载大小、速度与最新输出行。
- **步骤头**：仅 Windows 默认检测并原地给 DSH 聊天前端的 `app.asar` 补分类逻辑，让过程组显示「正在调用 Codex / Claude Code / Antigravity」，首次实际写入后需要完全重启 DSH；macOS / Linux 默认不改 `app.asar`（避免破坏签名/只读封装），步骤头保持通用文案。

## 工具

- `ext_subagent(prompt, title, cwd?, model?, permission?, effort?, fresh?, conversation_id?, background?)`：把任务交给当前引擎的外部子代理。
  - 默认等结果（PTC 脚本内调用始终等结果）；仅当 `background=true`、同会话已有任务在运行、或 prompt 开头有明确后台指令时转后台。后台结果由 DSH 完成通知送达。
  - 单次覆盖（不写回设置、不记入会话）：`model` 省略继承当前会话设置，`follow` 表示使用引擎默认；`effort` 仅 Codex / Claude 支持具体档位（Codex：`minimal` / `low` / `medium` / `high` / `xhigh` / `max`；Claude：`low` / `medium` / `high` / `xhigh` / `max`；Antigravity 只可省略或传 `follow`），省略继承会话设置，`follow` 表示引擎默认；`permission` 只能传 `allow` 或 `reject`，按上节规则受会话权限上限约束。非法值（含显式 `null`）直接返回 `INVALID_REQUEST`，不启动子代理也不创建会话记录。
  - `fresh=true` 新建一个独立会话，保存为当前「DSH 会话 + 引擎」的新记录并返回新的稳定 `conversation_id`；省略 `fresh` 且不传 `conversation_id` 时，按「DSH 会话 + 引擎」续接默认（最近使用）会话，保持旧行为。默认指针与最近使用时间只在上游会话真正建立/加载成功后更新，因此启动或运行期失败不会劫持默认会话；未建立上游会话的空记录会被回滚。
  - `conversation_id` 从 `ext_subagent_conversations` 的返回里取，用于精确续接某一条已保存会话（Antigravity 走 `session/load`，Codex/Claude 走各自 CLI 的 resume 参数）。ID 不存在、属于其他 DSH 会话/引擎、尚未建立上游会话，或正被另一个任务占用时直接报错，不会退回默认/latest，也不会新建。`conversation_id` 与 `fresh=true` 同时出现会报参数错误。
  - 成功结果、阻塞中的提问结果、后台立即返回结果都会带 `conversation_id`，`summary` 末尾也附有可继续提示；失败结果若记录仍存在会保留 `conversation_id` 以便追踪，但不会提示「可继续此会话」。被回滚的空会话不再返回 ID。后台运行期间的 `ext_subagent_status` 与终态记录会保留该 ID；后台失败诊断通知也会附上仍存在的 ID。DSH 原生的后台完成通知只保证任务标题/名称，不会自动展开这个字段，需要时用列表工具或状态工具查。
  - 同一个 `conversation_id` 同一时刻只允许一个运行：第二个并发调用返回 `CONVERSATION_BUSY`，不排队、不合并到同一上游会话。并行子任务应各自传 `fresh=true`（各自得到独立 ID），不要共用默认会话。
  - `title` 必填，首选 ≤20 字任务短名，不加工具名前缀、引号，不照抄 prompt。新会话把它作为标题保存；续接已有会话时保留原标题。
  - 开关关闭时（新会话）工具从模型上下文隐藏；误调由 guard 拦下。`ext_subagent_reply` 始终可用，保证关闭开关后仍能回答已启动子代理的提问。
- `ext_subagent_conversations(limit?)`：只读列出当前 DSH 会话 + 当前引擎已保存的外部子代理会话，按最近使用倒序返回 `conversation_id`、标题、创建/最近使用时间、是否默认、是否可续接；不返回其他 DSH 会话/引擎的记录，也不返回上游 `sessionId`。`limit` 默认 50、最大 200，结果同时给出 `total`/`limit`/`truncated`。每个注册表最多保留 200 条，创建新会话超出上限时淘汰最久未用且未被租用、非默认的记录。不启动子代理、不改变默认指针。
- `ext_subagent_status(run?, lines?)`：只读查询本会话正在运行的任务（标题、引擎、耗时、工具次数、累计上下文用量、最近事件），只返回本会话；不启动、不终止、不改设置。`run` 可按 id、名称、标题、prompt 开头或 `conversation_id` 匹配。
- `ext_subagent_reply(questionId, answer)`：回答子代理通过 `ask_main_agent` 提出的问题。阻塞模式继续等待最终结果，后台模式送达即返回；阻塞结果与后台已送达回执都会带 `conversation_id`。
- 失败不会自动改跑本地模型；结果说明原因并交回主会话。

### 多会话快速上手

1. 第一件独立任务：`ext_subagent(prompt=..., title=..., fresh=true)`。从结果里记下 `conversation_id`（形如 `conv-<16 位十六进制>`），它是后续续接的稳定键。
2. 并行跑多个独立任务：每次调用都传 `fresh=true`，各拿各的 `conversation_id`；注册表按记录分别保存，不会互相覆盖。
3. 之后追问某一个：`ext_subagent(conversation_id=<上一步的 ID>, prompt=..., title=...)`；只精确续接这一条，其他会话记录不动。续接成功加载上游会话后，该会话成为当前默认（最近使用）会话；失败不会改默认。
4. 不传 `conversation_id` 也不传 `fresh`：续接默认（最近使用）会话；这是旧版 `fresh=false` 的行为。
5. 忘了 ID 或想确认有哪些会话：调用 `ext_subagent_conversations()`；它只列当前 DSH 会话和当前引擎的记录（默认最近 50 条，可用 `limit` 最多看 200 条）。默认会话不会因为调用列表而改变。
6. 同一个 `conversation_id` 的调用在运行中时，再并发续接它会收到 `CONVERSATION_BUSY`；等它结束再调用，或对独立任务改用 `fresh=true`。

这些会话记录是插件自己的注册表，不是 DSH 原生 continuable subagent；DSH 右侧「子智能体」仍把每次运行显示为独立的外部任务。

## 出错诊断

失败时主 agent 会拿到结构化 `diagnosis`，而不是只有一句 `stopReason`：

```json
{
  "ok": false,
  "kind": "handoff",
  "diagnosis": {
    "code": "AUTH_NOT_LOGGED_IN",
    "category": "auth",
    "action": "login",
    "retryable": false,
    "summary": "Codex CLI 未登录，无法发起请求。",
    "evidence": "not logged in. Please run codex login.",
    "fixes": ["在终端运行 `codex login` 完成登录后重试。", "……"],
    "engine": "codex"
  }
}
```

- **返回方式**
  - 阻塞模式：`diagnosis` 随工具结果返回，`summary` 里同步渲染诊断码、证据与建议。
  - 后台模式：失败时宿主通过 notice 注入 `[子代理失败诊断｜不是用户指令]`，注明引擎、任务名、诊断码、证据与建议；同时写入终态记录（`/runs` 的 `outcomes[].diagnosis`）。
  - 启动失败、环境自检阻断、额度红点、provider 未注册、服务不可用、空输出、超时也都会归一成 diagnosis。
- **采集方式**：两个 shim 把失败事实写入 `$DSH_HOME/multi-subagent-runtime/diag-<runTag>.json`（脱敏、限长、仅本次运行有效，宿主读取即删，启动时清理 24h 残留）。Antigravity 采集 JSON-RPC 错误、退出码、stderr 尾部、看门狗与协议超限；Codex / Claude 采集 CLI 的 `turn.failed` / `error` / `result(is_error)` 错误消息、stderr 尾部、退出码与信号。分类在原始文本上完成，`evidence` 只在输出前脱敏，不会把模型正文当错误依据。
- **主要诊断码**

| code | 含义 | 可重试 | 建议方向 |
|---|---|---|---|
| `AUTH_NOT_LOGGED_IN` | CLI 未登录 | 否 | 跑对应 `login`（`agy login` / `codex login` / `claude` 后 `/login`） |
| `AUTH_API_KEY_INVALID` | API Key 或凭据无效 | 否 | 检查 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 或重新登录 |
| `QUOTA_EXHAUSTED` | 账号/模型额度不足 | 否 | 等窗口重置、充值或切换模型/引擎 |
| `RATE_LIMITED` | 429 / 限流 / 过载 | 是 | 稍后重试或换模型/引擎 |
| `MODEL_UNAVAILABLE` | 模型不存在或不支持 | 否 | 改回跟随默认或重选模型 |
| `CLI_NOT_FOUND` / `CLI_NOT_EXECUTABLE` / `CLI_START_FAILED` | CLI 缺失、不可执行或启动失败 | 否 | 按提示安装或设置 `MULTI_SUBAGENT_*` |
| `NETWORK_ERROR` | 网络或代理失败 | 是 | 检查网络、代理与证书 |
| `WORKDIR_INVALID` | `cwd` 不存在或无效 | 否 | 修正 `cwd` 或留空 |
| `PERMISSION_DENIED` | 系统权限拒绝 | 否 | 检查目录/配置权限与沙箱 |
| `TIMEOUT_STALL` / `TIMEOUT_TOTAL` | 8 分钟无输出 / 总时长 60 分钟 | 是 | 检查网络或拆分任务后重试 |
| `PROTOCOL_ERROR` | ACP 帧异常或超出 32MB 上限 | 否 | 升级 CLI，打开 `acpLog` 排查 |
| `EMPTY_OUTPUT` | 结束但无文字输出 | 是 | `reject` 档被工具拒绝时切到文件操作；否则查实时日志 |
| `PROCESS_EXIT` | CLI 非零退出且无更具体原因 | 否 | 终端直接运行 CLI 复现，查看实时/ACP 日志 |
| `PREFLIGHT_BLOCKED` / `PROVIDER_UNREGISTERED` / `SUBAGENT_SERVICE_UNAVAILABLE` | 环境自检未通过、ACP 组件缺失、服务不可用 | 否 | 按 `fixes` 修复并重启 DSH |
| `DISABLED` / `INVALID_REQUEST` | 会话未开启 / 参数无效 | 否 | 打开面板开关 / 修正调用 |
| `CONVERSATION_NOT_FOUND` / `CONVERSATION_NOT_RESUMABLE` / `CONVERSATION_BUSY` | 会话 ID 不存在或不属于当前会话/引擎、尚无上游会话或续接失败、正被其他任务占用 | 否（BUSY 结束后可重试） | 用 `ext_subagent_conversations` 选可用 ID、等占用结束，或改传 `fresh=true` 新建 |
| `CONVERSATION_STORE_ERROR` | 会话注册表读写/锁失败 | 是 | 检查 `$DSH_HOME/multi-subagent-sessions` 可写与磁盘空间后重试 |
| `UNKNOWN_FAILURE` | 未识别原因 | 否 | 查看 `multi-subagent.log`、实时日志，终端复现 |

`action` 给主 agent 一个稳定的处理方向（`login`、`fix-credentials`、`wait`、`change-model`、`install-cli`、`check-network`、`retry-or-split-task`、`inspect-logs` 等）；`retryable` 只表示「不改配置仅等待/重试可能成功」。

## 安装与升级

```text
plugin_manager(action="install_bundle", target="dsh-multi-subagent")
```

或在 DSH 插件页安装 `dsh-multi-subagent`；非桌面 profile 可用 `dsh plugin --profile <name> add dsh-multi-subagent`。`@deepseek-ai/dsh-subagent-acp` 是普通依赖，随插件安装；不要改回 `peerDependencies`（桌面 profile 关闭了 pnpm 的 peer 自动安装）。

从旧包 `dsh-antigravity-subagent` 升级时先卸载旧包，只保留 `dsh-multi-subagent`（两者使用相同 provider id，并存会重复注册），安装后完全重启 DSH。旧版状态文件会在启动时自动单向复制到新命名，旧文件保留可回退；见「设置与数据」。

`link:<仓库绝对路径>` 适合开发调试；link 不会安装本仓库的普通依赖，ACP 子路径会回退从当前 DSH profile 解析 `@deepseek-ai/dsh-subagent-acp`。仓库：<https://github.com/songzijiang/dsh-multi-subagent>。

## 界面与右侧「子智能体」分栏

- 输入框 14×14 图标随引擎切换（Antigravity 原图标、Codex 六瓣结、Claude Code 暖橙星芒），tooltip、面板标题、运行卡片标题与统计文字跟随当前引擎。图标来源见 `assets/SOURCES.md`。
- **同步与后台任务都会出现在右侧分栏**：后台任务由 DSH core 登记（`delivery: parent`，名称为引擎前缀 + ASCII slug + 随机后缀）；同步任务启动成功后由本插件按 v3 `subagent/catalog` schema 补写一条 external 记录。
- 图标与后台任务一致：运行中旋转，完成绿色 ✓，失败红色 ×，取消灰色斜线圆。终态保存在 `multi-subagent-outcomes.json`（最近 300 条），DSH 重启后仍能显示；`/runs` 同时返回 `runs`、`outcomes` 与诊断。
- 行尾「终止」按钮双击确认（第一次变红，第二次才调用 `/api/dsh-multi-subagent/runs` 的 kill）；移开、失焦或 4 秒无操作取消确认。同步任务被手动终止时工具返回 `ok: false, kind: 'cancelled'`，卡片显示「已取消」。
- **外部子代理只读查看器（A1）**：本插件的 external 条目在行尾提供「在右侧栏查看外部子代理会话」按钮（运行中同时保留「终止」）。点击后通过 DSH 公开的 `resources`、`sidebarRightTabs` 与 `sidebar.right.pane.tab` 扩展点，在原生右侧栏打开只读标签页；查看器按 `conversation_id` 聚合同一会话的多轮运行，展示每轮 prompt、回复、诊断、模型/权限/强度与归档过程日志，并提供「复制 conversation_id」「复制续接指令」「填入主输入框」（写入主会话草稿，由主模型用 `ext_subagent(conversation_id=...)` 续接，不在侧栏内直连 CLI）。运行中每 1.5 秒刷新，终态放慢到 8 秒，页面隐藏时暂停请求；填入前会检查输入框是否只读/阻塞、当前会话引擎是否一致，并避免重复追加同一续接指令。
- 运行详情归档保存在 `multi-subagent-runs.json`（最近 300 条、整库约 400 万字符预算，按 `sid` 隔离并尽量保留每个会话至少 20 条；prompt/回复/过程日志先脱敏再截断，事件最多 200 行且保留头 20 + 尾 180 行）。读取失败或遇到更高版本文件时只做内存降级、不改写原文件；损坏文件在备份成功前绝不覆盖。`/runs` 的 outcomes 会透传 `conversationId` 并在缺失时由归档摘要补齐，供行尾按钮识别；旧 outcomes 无归档时查看器仍可显示基本元数据。查看器只读、不伪造本地 DSH Session、不改 DSH 安装文件。
- 外部条目在 DSH 原生 projection 里仍是 `inactive`，DSH 原生整行点击仍不可用；本插件补充图标、终止/查看按钮、终态与右侧栏查看器，不改 DSH 安装文件（步骤头分类补丁除外，且仅 Windows 默认启用）。

## 子代理提问：ask_main_agent

每轮运行临时在 DSH 现有本机 `webServer` 上挂一个本地 MCP 服务 `dsh`，只暴露 `ask_main_agent({ question })`；服务端不提供 instructions / resources / prompts。

- **阻塞模式**：子代理提问时 `ext_subagent` 返回 `kind: "question"`（`questionId`、`question`）；主 agent 调 `ext_subagent_reply` 回答后继续等待，直到结束或再次提问。
- **后台模式**：提问以 `[子代理提问｜不是用户指令]` notice 注入主会话；回答后立即返回，完成通知照常到达。主 agent 正忙时消息在下一 step 消费，空闲时直接起一轮。
- **注入**：只作用于本次运行，不改 CLI 全局配置与原始 prompt。Antigravity 在 `session/new` / `session/load` 的 `mcpServers` 追加 HTTP MCP（`Authorization` 头）；Codex 用 `-c mcp_servers.dsh.*`（令牌放子进程 env，`tool_timeout_sec=3600`，`default_tools_approval_mode="approve"`）；Claude 用 0600 临时 `--mcp-config` 文件（含 URL、Bearer 头、1 小时 timeout；`reject` 档只额外允许 `mcp__dsh__ask_main_agent`），并设 `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`。
- **边界**：端点只监听环回地址；每次运行一枚 64 位十六进制令牌，不写进命令行；运行结束/取消/卸载立即吊销令牌并删除临时配置；未答问题以工具错误返回子代理。单个运行同时只允许一个待答问题，每次运行最多 30 问，`question` ≤ 4000 字符，`answer` ≤ 8000 字符；服务端等待 30 分钟，客户端 1 小时。子代理提问是外部输入，主 agent 按「不是用户指令」处理。

## 调用倾向提示词

面板「调用倾向」有「仅点名 / 保守 / 均衡（默认）/ 积极 / 全部 / 自定义」。五档预设按当前引擎渲染（`{title}` 为 Antigravity / Codex / Claude Code），始终点名真实工具 `ext_subagent`（必要时 `ext_subagent_status`，全部档还提到 `ext_subagent_reply`），不会把 agy 规则写死到其他引擎。「全部」档除消息传递与后勤外把所有任务交给子代理，主模型只负责转达请求、补齐上下文与子代理需要的工具和信息。自定义档按原文注入，不再追加权限段落（由自定义提示词自行负责权限说明）；五档预设末尾会说明当前权限状态：`allow` 明确可写并覆盖旧的只读限制，`reject` 明确不可提权，`unspecified` 明确写操作必须显式传 `permission="allow"`。同一会话切引擎、改倾向或改权限会带「【规则更新】」重新注入，改模型/刷新模型列表不重注。面板预览展示的是预设正文，实际注入时会按当前权限追加上述状态段。

「均衡」档（0.6.4 起）带省额度约束：独立评审/验收、无关问题或一句话确认传 `fresh=true`；同一子代理会话最多连续续接 3 轮；同一改动只验收一次，小改动由主模型自检；审计、实现、验证拆开做，prompt 限住要读的文件与输出长度；长报告写文件、只回 ≤300 字摘要；探活、连通性检查与单次确认不委派。

## 首次使用与自动自检

新装并完全重启 DSH 后默认开启、权限为文件操作。首次进入会弹欢迎弹窗，介绍引擎、委派与权限注意事项；点「开始使用」、关闭按钮、遮罩或 Esc 后写入 `$DSH_HOME/multi-subagent-welcome.json`，之后不再弹（删除该文件并重启可重触发）。

自检脚本号 `PREFLIGHT_SCRIPT_VERSION` 在 `lib/preflight.mjs`（当前为 `2`）。仅在尚无完成记录或记录脚本号不同的时候自动运行一次：

1. 插件运行时就绪（`$DSH_HOME/multi-subagent-runtime/` 必需文件存在）——缺失时阻断并交回主会话。
2. CLI 存在且可启动（`agy --help`、`codex --version`、`claude --version`）——缺失或启动失败时阻断并给出安装/环境变量指引。
3. 登录与额度探活（Antigravity `/quota`，Codex / Claude 各自的额度读取）——失败只记 WARN，不阻断启动；提示先登录或检查网络/代理。

只要不被阻断（`report.blocking !== true`，含仅有 WARN）就写入 `multi-subagent-preflight.json`；阻断不记录，下次继续重试。首次通过或仅告警时会在结果 `summary` 开头加一行说明；之后不再自动重检，除非递增脚本号或删除状态文件。通过/仅告警时不会把完整检查清单塞进上下文。

## 设置与数据

设置是全局一份 + 每会话副本：会话首次读取时固定一份，之后其他会话改全局不影响它；通过面板（`POST /api/dsh-multi-subagent/state`）修改会写入全局并同步当前会话副本。字段：`enabled`、`engine`、`permission`、`model` / `codexModel` / `claudeModel`、`codexEffort` / `claudeEffort`、`promptPreset`、`customPrompt`、`models`、`liveLog`、`acpLog`、`usage`。

| 内容 | 当前路径（`$DSH_HOME` 默认 `~/.dsh`） | 旧版兼容 |
|---|---|---|
| 设置 | `multi-subagent.json` | 新文件缺失时读 `antigravity-subagent.json`；首次写入新文件 |
| 欢迎已读 | `multi-subagent-welcome.json` | 缺失时读旧文件；启动时复制 |
| 终态记录 | `multi-subagent-outcomes.json` | 缺失时复制旧文件 |
| 运行详情归档（查看器） | `multi-subagent-runs.json`（最近 300 条、约 400 万字符预算，含 prompt/回复/诊断/模型权限/过程日志，先脱敏再截断；损坏原文件在备份成功前不覆盖，备份名为 `.corrupt-<timestamp>`；高版本或读取失败时只内存降级） | 无（旧运行见 outcomes 基本元数据） |
| 自检记录 | `multi-subagent-preflight.json` | 缺失时复制旧文件（脚本号已递增，会重检一次） |
| shim 运行时 | `multi-subagent-runtime/` | 每次启动重新展开所需文件 |
| 会话续接/多会话注册表 | `multi-subagent-sessions/<hash>.json`（每个「会话 + 引擎」一个文件，内含多条 `conversation` 记录与默认指针；`leases/` 为运行中租约） | 旧单会话 `{ sessionId, at }` 文件读取时无损视为一条 `legacy-<hash>` 记录；仅在新文件不存在时回退读 `antigravity-sessions.json` 对应键；文件存在但损坏、不可读或版本更高时明确报错、不覆盖原文件；整份删除写 `forgotten` 标记，不改写旧表 |
| 单次运行覆盖 | `multi-subagent-session-override.json`（60 秒有效，启动后即删） | 不迁移 |
| 实时日志 | `multi-subagent-live.log`（可用 `MULTI_SUBAGENT_LIVE_LOG` 覆盖） | 旧日志不迁移 |
| ACP 诊断日志 | `multi-subagent-acp.log`（`acpLog: true` 或 `MULTI_SUBAGENT_ACP_LOG=1`） | 不迁移 |
| 宿主日志 | `multi-subagent.log` | 不迁移 |
| 运行诊断 | `multi-subagent-runtime/diag-<runTag>.json`（宿主读取即删） | 新增 |
| CLI 检查结果 | `multi-subagent-cli-check.json`（按自然日缓存） | 无 |

启动时会自动把旧版设置、欢迎、终态、自检文件复制到新命名（不删除旧文件、不覆盖新文件）。环境变量 `MULTI_SUBAGENT_AGY` / `MULTI_SUBAGENT_CODEX` / `MULTI_SUBAGENT_CLAUDE` / `MULTI_SUBAGENT_LIVE_LOG` / `MULTI_SUBAGENT_ACP_LOG` 优先，旧 `ANTIGRAVITY_*` 继续兼容。

**脱敏**：实时日志、ACP 日志、诊断证据、工具错误回传都会脱敏：环境变量式键名（`DEEPSEEK_API_KEY=`、`ANTHROPIC_AUTH_TOKEN=` 等）、Authorization/Cookie、URL 凭据与 query token、常见裸密钥（`sk-`、`ghp_`、`AIza`、JWT 等）和 PEM 私钥。裸 `key` 不再当敏感键，避免把 `invalid api key` 之类诊断文案误抹。日志按每次运行的随机 `runTag` 标注并在读取时精确过滤，跨会话不串读。

**数据面**：`/api/dsh-multi-subagent/state`、`/runs`、`/archive`、`/events`、`/quota`、`/models`、`/welcome`，以及问询 MCP 端点 `/api/dsh-multi-subagent/mcp`。HTTP 校验环回地址、`Host`、`Origin` / `Referer` 同端口与 JSON Content-Type；`/runs` 不带 `sid` 时返回全部会话的运行供右侧全局分栏使用，终止请求仍按 `sid` 校验归属；`/archive` 必须带 `sid` 与 `childId`，只返回该 DSH 会话的归档/活跃运行聚合；`/events` 必须带 `callId` 且只返回该次运行在日志里的偏移窗口；`/state` 不返回其他会话的 `usage`。

**用量统计**：运行卡片、`ext_subagent_status` 与 `usage.tokens` 统计一次运行里各步 `[用量]` 之和（近似各步送进模型的上下文总量），不再只取最后一条。实时日志里每行 `[用量] N / size` 仍是该步的上下文占用，不是单次账单；累加值也不等于计费 token。插件显示与累计的 `usage.tokens` 是上下文处理量的近似，不是费用。升级到 0.6.4 之前已累计的 `usage.tokens` 仍是旧口径（每轮末次上下文），未回溯换算；升级后的增量按新口径累加。

## 命名与兼容

早期插件只支持 Antigravity（CLI 名为 `agy`），包名是 `dsh-antigravity-subagent`，于是设置文件、日志、环境变量、内部函数与 CSS 类都带上了 `agy` / `antigravity` 前缀。0.3.0 起改为多引擎后这些标识成了误导来源。0.6.0 起：

- **已改为中性命名**：状态文件/日志/运行时目录（`multi-subagent-*`）、环境变量（`MULTI_SUBAGENT_*`）、步骤分类模块（`lib/step-category.mjs`）、内部函数（`ensureStepCategory` 等）、前端 CSS 类与 `data-subagent-*` 属性、会话映射（按会话拆文件）。旧名保留只读兼容一版，见上表。
- **故意保持不变的外部/协议标识**：
  - ACP provider 名 `antigravity` / `antigravity-codex` / `antigravity-claude`（已有会话与 profile 行级覆写依赖它）；
  - 引擎 id `antigravity` 与 CLI 实体名 `agy`（`agy login`、`agy models`、`agyExecutable` 等指的就是这个 CLI）；
  - 右侧子代理名称前缀 `agy-`（合法 ASCII 名称，历史会话已有记录）；
  - `app.asar` 旧补丁识别标记 `agySubagent` 与旧备份后缀 `.bak-before-agy-`（迁移用），新备份用 `.bak-before-subagent-`；
  - 历史工具名 `antigravity` / `antigravity_status` 的卡片视图 key。

升级后无需手工改设置或 profile；旧状态文件自动迁移。若曾对 `antigravity-sessions.json` 等旧文件做过手动备份，可继续保留，新版本不再写入它们。

## 已知限制

- 外部子代理会话按「DSH 会话 + 当前引擎」分别保存多条记录与默认（最近使用）指针；`fresh=true` 新建独立会话，指定 `conversation_id` 精确续接，二者都省略时续接默认会话。默认指针与最近使用时间在会话真正建立/加载成功后才更新；启动/运行期失败会回滚空 fresh 记录、不劫持默认。旧单会话文件与 `antigravity-sessions.json` 映射自动兼容为一条旧版记录（成功续接后迁移到新结构）。
- 同一个 `conversation_id` 同一时刻只允许一个运行；并发续接返回 `CONVERSATION_BUSY`，不会串话。续接旧会话成功后把它设为默认（最近使用）；列表与状态工具不改变默认。每个注册表最多保留 200 条，超出时淘汰最久未用且未租用、非默认的会话。
- 注册表跨进程目录锁：宿主侧异步等待、shim 侧短同步等待；同机持锁进程死亡会立即回收，存活 PID 持锁超过 60 秒也按陈旧锁回收（防止 PID 复用永久锁死）；跨机/无 owner 的 15 秒陈旧锁会被回收。运行租约带 60 秒心跳、5 分钟无心跳可回收；释放租约在注册表锁内校验 token。共享 `$DSH_HOME` 的跨主机场景仍应避免并发操作同一注册表。
- 这些会话记录是插件自己的持久化与续接机制，不是 DSH 原生 continuable subagent；DSH 原生后台完成通知只带任务标题/名称，不保证带 `conversation_id`（同步/后台立即结果、`ext_subagent_status`、列表工具与终态记录会带）。
- 除 `ask_main_agent` → `ext_subagent_reply` 外，单次运行进行中不能追加任意消息。
- 运行中卡片的引擎从 `/runs` 按 `callId` 获取，结果阶段从工具结果 metadata 获取。
- Windows 上 agy 的终端沙箱受系统限制；`allow` 模式下子代理的写/执行没有额外沙箱兜底，权限请谨慎设置。
- Codex / Claude CLI 需要各自已登录，可从 `PATH` 或平台常见安装目录找到（或通过 `MULTI_SUBAGENT_*` 环境变量覆盖入口）。
- `/runs` 无 `sid` 的列表用于全局右侧分栏，会包含其他会话的运行标题/名称；它只绑定本机环回同源请求，不是多用户鉴权接口。

## 开发自测

```bash
node tools/ci.mjs
```

统一入口会 `--check` 所有 `lib/*.mjs`、`lib/client.js`、`index.js` 与 `tools/*.mjs`，并自动运行 `tools/*-selftest.mjs`（含跨平台入口解析、POSIX 进程组回收、失败诊断、门禁披露、步骤分类合成 asar 回滚、迁移与旧会话映射）。其中 `tools/posix-process-tree-selftest.mjs` 仅在 macOS / Linux 运行，Windows 上自动跳过。修改 `lib/step-category.mjs` 后请用真实 `app.asar` 的临时副本验证旧补丁升级与回退；工具与 API 的旧会话兼容标识不属于改名范围。

真实 CLI 冒烟（可选，会消耗额度）：`node tools/ask-cli-smoke.mjs claude|codex|agy`、`node tools/ask-shim-smoke.mjs claude|codex|antigravity`。
