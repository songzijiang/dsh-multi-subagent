/**
 * 子代理注入参数自测（纯函数，不启动任何 CLI/进程）：
 * 覆盖 MCP 服务声明、ACP session 注入、agy 权限识别、Codex / Claude 命令行参数与子进程环境。
 * 真实的三个引擎调用由 tools/ask-cli-smoke.mjs 与 tools/ask-shim-smoke.mjs 手动验证。
 */

import assert from 'node:assert/strict'

import {
  ASK_SERVER_NAME,
  ASK_TOKEN_ENV,
  ASK_TOOL_ALLOW,
  ASK_TOOL_TIMEOUT_SEC,
  askChildEnv,
  buildAskMcpServer,
  claudeAskArgs,
  codexAskArgs,
  isAskMcpPermission,
  withAskMcpServers,
} from '../lib/ask-inject.mjs'
import { ASK_TOOL_NAME, REPLY_TOOL_NAME } from '../lib/identity.mjs'

let failures = 0
function check(name, body) {
  try {
    body()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}\n       ${error?.stack ?? error}`)
  }
}

const token = 'a'.repeat(64)
const url = 'http://127.0.0.1:43210/api/dsh-multi-subagent/mcp'

console.log('dsh-multi-subagent 子代理 MCP 注入参数自测')

check('MCP 声明：一个 HTTP 服务，Bearer 头只在内存对象里，工具名唯一', () => {
  const server = buildAskMcpServer({ url, token })
  assert.equal(server.type, 'http')
  assert.equal(server.name, 'dsh')
  assert.equal(server.url, url)
  assert.deepEqual(server.headers, [{ name: 'Authorization', value: `Bearer ${token}` }])
  assert.equal(ASK_SERVER_NAME, 'dsh')
  assert.equal(ASK_TOOL_NAME, 'ask_main_agent')
  assert.equal(ASK_TOOL_ALLOW, 'mcp__dsh__ask_main_agent')
  assert.equal(REPLY_TOOL_NAME, 'ext_subagent_reply')
})

check('ACP session/new 注入：保留原有 mcpServers 与 cwd，仅追加一个；重复调用不重复', () => {
  const server = buildAskMcpServer({ url, token })
  const originalParams = { cwd: 'C:/work', mcpServers: [{ name: 'other', type: 'stdio', command: 'x', args: [] }] }
  const params = withAskMcpServers(originalParams, server)
  assert.equal(params.cwd, 'C:/work')
  assert.equal(originalParams.mcpServers.length, 1, '不应修改调用方的 params')
  assert.equal(params.mcpServers.length, 2)
  assert.equal(params.mcpServers[1].name, 'dsh')
  assert.equal(params.mcpServers[1].type, 'http')
  const again = withAskMcpServers(params, server)
  assert.equal(again.mcpServers.length, 2)
  assert.equal(again, params, '已有同名 MCP 时原样返回')
  const empty = withAskMcpServers({ cwd: 'C:/work' }, server)
  assert.deepEqual(empty.mcpServers, [server])
})

check('agy 权限识别：只认 call_mcp_tool + ServerName=dsh + ToolName=ask_main_agent', () => {
  const mcpReq = {
    toolCall: {
      name: 'call_mcp_tool',
      args: { Arguments: { question: 'x' }, ServerName: 'dsh', ToolName: 'ask_main_agent' },
      kind: 'execute',
      title: 'MCP Tool ask_main_agent',
    },
  }
  assert.equal(isAskMcpPermission(mcpReq), true)
  assert.equal(isAskMcpPermission({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'dsh', ToolName: 'other' } } }), false)
  assert.equal(isAskMcpPermission({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'evil', ToolName: 'ask_main_agent' } } }), false)
  assert.equal(isAskMcpPermission({ toolCall: { name: 'run_command', args: { Command: 'del *' }, title: 'Run command' } }), false)
  assert.equal(
    isAskMcpPermission({ toolCall: { name: 'run_command', args: { ServerName: 'dsh', ToolName: 'ask_main_agent' } } }),
    false,
    '非 call_mcp_tool 的工具即使伪造同名 args 也不能被只读档放行',
  )
  assert.equal(isAskMcpPermission({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'dsh', ToolName: 'mcp_client' } } }), false)
  assert.equal(isAskMcpPermission({ toolCall: { name: 'call_mcp_tool', title: 'MCP Tool ask_main_agent' } }), false)
  assert.equal(isAskMcpPermission(null), false)
})

check('Codex 参数：streamable HTTP + env 取令牌 + 3600s 超时 + 仅本服务 approve；不含令牌值', () => {
  const args = codexAskArgs({ url })
  const pairs = new Map()
  for (let i = 0; i < args.length; i += 2) {
    assert.equal(args[i], '-c')
    const raw = args[i + 1]
    const eq = raw.indexOf('=')
    pairs.set(raw.slice(0, eq), raw.slice(eq + 1))
  }
  assert.equal(pairs.get('mcp_servers.dsh.url'), JSON.stringify(url))
  assert.equal(pairs.get('mcp_servers.dsh.bearer_token_env_var'), JSON.stringify(ASK_TOKEN_ENV))
  assert.equal(pairs.get('mcp_servers.dsh.tool_timeout_sec'), String(ASK_TOOL_TIMEOUT_SEC))
  assert.equal(pairs.get('mcp_servers.dsh.default_tools_approval_mode'), '"approve"')
  assert.ok(ASK_TOOL_TIMEOUT_SEC < 60 * 60 * 24)
  assert.ok(!args.join(' ').includes(token))
  assert.ok(!args.join(' ').includes('Authorization'))
  assert.equal(args.filter((x) => x.startsWith('mcp_servers.')).length, 4)
})

check('Claude 参数：reject 模式只追加一个 MCP 工具允许规则；allow 模式不加白名单', () => {
  const reject = claudeAskArgs({ configPath: 'C:/tmp/ask-x.json', permission: 'reject' })
  assert.deepEqual(reject, ['--mcp-config', 'C:/tmp/ask-x.json', '--allowedTools', 'mcp__dsh__ask_main_agent'])
  assert.equal(reject.filter((x) => x === '--allowedTools').length, 1)
  assert.equal(reject.filter((x) => x.startsWith('mcp__')).length, 1)
  const allow = claudeAskArgs({ configPath: 'C:/tmp/ask-x.json', permission: 'allow' })
  assert.deepEqual(allow, ['--mcp-config', 'C:/tmp/ask-x.json'])
})

check('子进程环境：只用 env 传递，按引擎隔离', () => {
  assert.deepEqual(askChildEnv('codex', token), { [ASK_TOKEN_ENV]: token })
  assert.deepEqual(askChildEnv('claude', token), { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' })
  assert.deepEqual(askChildEnv('antigravity', token), {})
})

if (failures > 0) {
  console.log(`\n失败 ${failures} 项`)
  process.exitCode = 1
} else {
  console.log('\n全部通过')
}
