/**
 * 子代理问主 agent 的注入参数（纯函数，host / shim / 自测共用）。
 * 只做参数拼装，不读文件、不启动进程。令牌尽量走 env（Codex）或 0600 临时配置文件（Claude），
 * Antigravity 的 ACP session/new 本身走本地 stdio 管道；一律不写进子代理命令行。
 */

import { ASK_TOOL_NAME } from './identity.mjs'

export const ASK_SERVER_NAME = 'dsh'
/** Codex 通过 bearer_token_env_var 读取它；只存在于子进程环境中。 */
export const ASK_TOKEN_ENV = 'DSH_MULTI_SUBAGENT_ASK_TOKEN'
/** Claude 的 MCP 工具全名（--allowedTools 用）。 */
export const ASK_TOOL_ALLOW = `mcp__${ASK_SERVER_NAME}__${ASK_TOOL_NAME}`
export const ASK_TOOL_TIMEOUT_SEC = 3600

/** 注入 ACP / MCP 配置的 HTTP MCP 服务声明。 */
export function buildAskMcpServer({ url, token }) {
  return {
    type: 'http',
    name: ASK_SERVER_NAME,
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  }
}

/** 在 ACP session/new（或 session/load）的 params 里追加我们的那一个 MCP；已有同名就原样返回。 */
export function withAskMcpServers(params, server) {
  if (server === null || server === undefined) return params
  const base = params !== null && typeof params === 'object' ? params : {}
  const servers = Array.isArray(base.mcpServers) ? base.mcpServers : []
  if (servers.some((item) => item !== null && typeof item === 'object' && item.name === server.name)) return base
  return { ...base, mcpServers: [...servers, server] }
}

/**
 * agy 会对本插件的 MCP 工具发 session/request_permission。只认它：
 * toolCall.name='call_mcp_tool'，args.ServerName='dsh'、args.ToolName='ask_main_agent'。
 * 认出来时调用方可在 reject 档只放行这一次；其它工具照旧拒绝。
 * 不用 title 兜底：别家 MCP 也可能起同名标题，参数里的 server/tool 才和注入的服务一一对应。
 */
export function isAskMcpPermission(params) {
  const call = params?.toolCall
  if (call === null || typeof call !== 'object') return false
  // 只认 MCP 调用工具本身：别的工具（如 run_command）即使伪造了同名 args 也不能放行。
  if (call.name !== 'call_mcp_tool') return false
  const args = call.args
  if (args !== null && typeof args === 'object') {
    const server = args.ServerName ?? args.serverName ?? args.server
    const tool = args.ToolName ?? args.toolName ?? args.tool
    if (server === ASK_SERVER_NAME && tool === ASK_TOOL_NAME) return true
  }
  return false
}

/** Codex `-c` 参数：追加一个 streamable HTTP MCP；令牌从 env 读取，不进命令行。 */
export function codexAskArgs({ url }) {
  return [
    '-c', `mcp_servers.${ASK_SERVER_NAME}.url=${JSON.stringify(url)}`,
    '-c', `mcp_servers.${ASK_SERVER_NAME}.bearer_token_env_var="${ASK_TOKEN_ENV}"`,
    '-c', `mcp_servers.${ASK_SERVER_NAME}.tool_timeout_sec=${ASK_TOOL_TIMEOUT_SEC}`,
    // 只放行这一个只读问答服务的工具；文件/命令仍按只读沙箱策略。
    '-c', `mcp_servers.${ASK_SERVER_NAME}.default_tools_approval_mode="approve"`,
  ]
}

/** Claude Code 的会话级参数：--mcp-config 文件路径，reject 模式只追加这一个工具的允许规则。 */
export function claudeAskArgs({ configPath, permission }) {
  const args = ['--mcp-config', configPath]
  if (permission !== 'allow') args.push('--allowedTools', ASK_TOOL_ALLOW)
  return args
}

/** 子进程环境：Codex 的令牌；Claude 不让两分钟后的 MCP 调用自动转后台（保证同步等回答）。 */
export function askChildEnv(engine, token) {
  if (engine === 'codex') return { [ASK_TOKEN_ENV]: token }
  if (engine === 'claude') return { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' }
  return {}
}
