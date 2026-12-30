/**
 * 会话开关披露层（gate.mjs）自测：开关只隐藏派发/状态工具，回复工具始终可用；
 * agent 实例替换后重新开启开关仍能重新注入调用规则。
 */
import assert from 'node:assert/strict'

import { createDisclosure } from '../lib/gate.mjs'
import { CONVERSATIONS_TOOL_NAME, REPLY_TOOL_NAME, STATUS_TOOL_NAME, TOOL_NAME } from '../lib/identity.mjs'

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

function makeHarness() {
  const handlers = new Map()
  const emitted = []
  const denied = []
  const lifted = []
  const state = new Map()
  let guard = null

  const ctx = {
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect(register) {
      const dispose = register()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    get() {
      return undefined
    },
    tools: {
      guard(fn) {
        guard = fn
        return () => {}
      },
    },
  }

  const store = {
    forSession(sid) {
      return state.get(sid) ?? { enabled: true, engine: 'antigravity', permission: 'allow', promptPreset: 'balanced', customPrompt: '' }
    },
  }

  function makeAgent(sid) {
    const agentTools = {
      restrict({ deny }) {
        denied.push([...deny])
        return () => {
          lifted.push([...deny])
        }
      },
    }
    return {
      session: { id: sid, header: { id: sid } },
      ctx: {
        get(name) {
          return name === 'tools' ? agentTools : undefined
        },
        effect() {},
      },
    }
  }

  async function emit(event, payload) {
    for (const handler of handlers.get(event) ?? []) {
      if (event === 'agent/pre-step') {
        payload.result = await handler(payload, async () => payload.decision)
      } else {
        await handler(payload)
      }
    }
  }

  return {
    ctx,
    store,
    denied,
    lifted,
    state,
    makeAgent,
    emit,
    get guard() {
      return guard
    },
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

await (async () => {
  const h = makeHarness()
  const disclosure = createDisclosure(h.ctx, {
    store: h.store,
    log: {},
    toolNames: [TOOL_NAME, STATUS_TOOL_NAME, CONVERSATIONS_TOOL_NAME],
  })
  assert.ok(h.guard, 'guard 应已挂载')
  const agent1 = h.makeAgent('sid-1')
  await h.emit('agent/created', { agent: agent1 })
  await tick()

  const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '用户消息' }] }] }
  const pre1 = { agent: agent1, signal: new AbortController().signal, decision }
  await h.emit('agent/pre-step', pre1)
  assert.equal(pre1.result.messages.length, 2, '首次进入应注入调用规则')
  assert.match(pre1.result.messages[1].content[0].text, new RegExp(TOOL_NAME))

  check('关闭开关：只隐藏 ext_subagent、状态与列表工具，不隐藏也不拦截 ext_subagent_reply', () => {
    h.state.set('sid-1', { enabled: false, engine: 'antigravity', permission: 'allow', promptPreset: 'balanced', customPrompt: '' })
    disclosure.resync('sid-1')
    assert.ok(h.denied.length >= 1)
    const allDenied = h.denied.flat()
    assert.ok(allDenied.includes(TOOL_NAME))
    assert.ok(allDenied.includes(STATUS_TOOL_NAME))
    assert.ok(allDenied.includes(CONVERSATIONS_TOOL_NAME))
    assert.ok(!allDenied.includes(REPLY_TOOL_NAME), '回复工具不能随开关隐藏')
    const disabledAgent = h.makeAgent('sid-1')
    assert.equal(h.guard({ name: TOOL_NAME, agent: disabledAgent }), '外部子代理在当前会话未开启，这个工具不可用。请直接在主会话里完成任务，不要重试本工具。')
    assert.equal(h.guard({ name: REPLY_TOOL_NAME, agent: disabledAgent }), undefined, '开关关闭后仍必须能回答运行中子代理的提问')
    assert.equal(h.guard({ name: STATUS_TOOL_NAME, agent: disabledAgent }) !== undefined, true)
    assert.equal(h.guard({ name: CONVERSATIONS_TOOL_NAME, agent: disabledAgent }) !== undefined, true)
  })

  await (async () => {
    // agent 被替换成新实例（仍在关闭状态），随后重新开启：规则必须重新注入。
    const agent2 = h.makeAgent('sid-1')
    await h.emit('agent/created', { agent: agent2 })
    await tick()
    assert.ok(h.denied.length >= 2, '新实例在关闭态应重新 restrict')
    h.state.set('sid-1', { enabled: true, engine: 'antigravity', permission: 'allow', promptPreset: 'balanced', customPrompt: '' })
    disclosure.resync('sid-1')
    const decision2 = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '新消息' }] }] }
    const pre2 = { agent: agent2, signal: new AbortController().signal, decision: decision2 }
    await h.emit('agent/pre-step', pre2)
    assert.equal(pre2.result.messages.length, 2, '换实例后重新开启必须再注入规则')
    assert.match(pre2.result.messages[1].content[0].text, /规则更新/)
    await checkAsync('旧实例释放不删除新实例状态', async () => {
      await h.emit('agent/disposed', { agent: agent1 })
      const decision3 = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '再来一条' }] }] }
      const pre3 = { agent: agent2, signal: new AbortController().signal, decision: decision3 }
      await h.emit('agent/pre-step', pre3)
      assert.equal(pre3.result.messages.length, 1, '旧实例迟到的 disposed 不应清掉新实例')
    })
  })()

  if (failures > 0) {
    console.log(`失败 ${failures} 项`)
    process.exit(1)
  }
  console.log('全部通过')
})()
