/**
 * 对外名称与工具名。
 *
 * 状态文件、runtime 目录、日志与环境变量使用 multi-subagent / DSH_SUBAGENT 命名
 * （旧 antigravity-* / ANTIGRAVITY_* 只在读取时兼容回退）；ACP provider 名里的
 * antigravity 前缀与旧工具名是历史会话依赖的稳定外部标识，保持不变。
 */

export const PLUGIN_NAME = 'dsh-multi-subagent'
export const TOOL_NAME = 'ext_subagent'
export const STATUS_TOOL_NAME = 'ext_subagent_status'
/** 列出当前 DSH 会话 + 当前引擎已保存的外部子代理会话（多会话选择入口）。 */
export const CONVERSATIONS_TOOL_NAME = 'ext_subagent_conversations'
/** 主 agent 用来回答子代理提问的宿主工具。 */
export const REPLY_TOOL_NAME = 'ext_subagent_reply'
/** 子代理问主 agent 的本地 MCP 端点（只在当前会话的 webServer 上注册）。 */
export const ASK_MCP_PATH = '/api/dsh-multi-subagent/mcp'
/** 子代理唯一能看到的 MCP 工具名。 */
export const ASK_TOOL_NAME = 'ask_main_agent'
export const LEGACY_TOOL_NAME = 'antigravity'
export const LEGACY_STATUS_TOOL_NAME = 'antigravity_status'
