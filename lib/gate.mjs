/**
 * dsh-multi-subagent — 会话级「按开关披露」。
 *
 * 官方没有「把工具塞进上下文」的接口：`tools.restrict({ deny })` 只能减、不能加，
 * 且对未注册的工具名直接抛错。所以流程是：
 *
 *   1. 子代理工具在 apply() 里**始终注册**（否则 deny 无从谈起）；
 *   2. 每个会话按 `store.forSession(sid).enabled` 决定是否把它 deny 掉；
 *      关闭 = 模型上下文里没有这个工具，外部子代理对本会话隐身；
 *   3. 开关切换立即重算，并在下一次 `agent/pre-step` 往决策里追一条提示；
 *   4. `tools.guard` 兜底：关闭期间若模型凭历史硬调，返回一句可读的拒绝理由。
 *
 * 两个踩过的坑：
 *   - **状态必须按 session id 存，不能按 agent 对象身份**。agent 实例会被重新包装，
 *     用对象当键会为同一个会话反复建条目、反复 restrict。
 *   - **restrict 自身会触发 `tools/change`**，重算里再 restrict 就成环（实测 15ms 内
 *     刷了 11 次 deny，最终只撤销掉其中一层，工具再也回不来）。所以重算要防重入。
 *
 * 失败策略：任何一步出错都保持「工具可见 + guard 拦执行」，绝不让会话凭空失去能力。
 */

import { randomUUID } from 'node:crypto'

import { PLUGIN_NAME, TOOL_NAME } from './identity.mjs'
import { hintTextFor } from './prompts.mjs'

const DEFAULT_TOOL = TOOL_NAME

/** 已注入过规则后，再因倾向/自定义文案变化而重注时，盖在文本前的声明。 */
const UPDATE_PREFIX = '【规则更新】本会话的子代理调用规则已调整，以下为最新规则，立即取代此前注入的同类规则：\n'

export function createDisclosure(ctx, deps) {
  const store = deps?.store
  const log = deps?.log ?? {}
  // 一次管一组工具（ext_subagent + ext_subagent_status）：开关语义是"整个子代理能力可见"，
  // 拆成两个独立开关会让关闭态下状态工具还留在上下文里。
  const requested =
    Array.isArray(deps?.toolNames) && deps.toolNames.length > 0
      ? deps.toolNames
      : [typeof deps?.toolName === 'string' && deps.toolName !== '' ? deps.toolName : DEFAULT_TOOL]
  const toolNames = [...new Set(requested.filter((one) => typeof one === 'string' && one !== ''))]
  const toolLabel = toolNames.join(' / ')

  /** sid → { agent, lift, hidden, hint, injectedText, hasInjected }；sid 是唯一身份，agent 只保存最新引用。 */
  const states = new Map()
  let disposed = false
  /** 防重入：restrict() 会触发 tools/change，重算里再重算会成环。 */
  let syncing = false
  /** 重入期间被挡下的会话（按 sid 去重并保留 first 标记）：等这轮结束后补跑，别把状态更新丢掉。 */
  const queued = new Map()

  function sidOf(agent) {
    try {
      const session = agent?.session
      const candidates = [session?.header?.id, session?.id, agent?.id]
      for (const value of candidates) if (typeof value === 'string' && value !== '') return value
    } catch {
      /* ignore */
    }
    return ''
  }

  function enabledFor(agent) {
    if (store === undefined || typeof store.forSession !== 'function') return false
    try {
      return store.forSession(sidOf(agent)).enabled === true
    } catch {
      return false
    }
  }

  /** 取（或建）某会话的条目，并刷新 agent 引用。 */
  function entryOf(agent) {
    const sid = sidOf(agent)
    if (sid === '') return undefined
    let entry = states.get(sid)
    if (entry === undefined) {
      entry = {
        agent,
        lift: undefined,
        hidden: false,
        hint: false,
        // 上次真正注入且仍生效的规则正文（不含【规则更新】头）；关闭开关时清空，用它和当前设置对账。
        injectedText: null,
        hasInjected: false,
      }
      states.set(sid, entry)
    } else {
      if (entry.agent !== agent) {
        // agent 换了实例：旧的 restrict 绑在旧 scope 上，撤销掉再按新实例重新决定，
        // 否则关闭态会把工具泄露给新实例（旧 lift 撤不动新的作用域）。
        try {
          entry.lift?.()
        } catch {
          /* ignore */
        }
        entry.lift = undefined
        // hint / injectedText / hidden / hasInjected 归属会话 sid，不随 agent 包装实例替换而清空：
        // hidden 若在这里清掉，同一轮「关→开」或换实例后会误判成从未隐藏，导致规则提示不再注入。
      }
      entry.agent = agent
    }
    return entry
  }

  /**
   * 把某个会话的工具可见性对齐到开关状态。
   * @param first true = 这个会话刚挂上，各注入一次就绪提示。
   * 首次挂载、「关→开」、或者已注入过且当前倾向提示词变了，才注入提示：
   * 改模型、刷新模型列表不会改变提示词；改权限会改变权限状态段，需要重注。
   */
  function sync(agent, first) {
    if (disposed) return
    if (syncing) {
      if (agent !== undefined && agent !== null) {
        const qSid = sidOf(agent)
        const key = qSid !== '' ? qSid : agent
        const prev = queued.get(key)
        queued.set(key, { agent, first: prev?.first === true || first === true })
      }
      return
    }
    const entry = entryOf(agent)
    if (entry === undefined) return
    syncing = true
    try {
      const visible = enabledFor(entry.agent)
      if (visible) {
        const wasHidden = entry.lift !== undefined || entry.hidden === true
        if (entry.lift !== undefined) {
          const lift = entry.lift
          entry.lift = undefined
          entry.hidden = false
          try {
            lift()
          } catch (error) {
            log.warn?.(`恢复 ${toolLabel} 可见性失败：${error?.message ?? error}`)
          }
        }
        entry.hidden = false
        if (first === true || wasHidden) entry.hint = true
        else if (entry.hasInjected === true) {
          // 与上次实际注入的正文对账：改了倾向/自定义就挂起注入，切回原样则取消挂起。
          entry.hint = hintTextFor(settingsOf(entry.agent)) !== entry.injectedText
        }
        return
      }

      entry.hint = false
      // 关闭期间旧规则不算「已生效」：重新打开后即使 inbox/tools 事件先于 pre-step 触发 sync，
      // desired !== null 也会让待注入提示保留下来，直到真正发出新的规则消息。
      entry.injectedText = null
      if (entry.lift !== undefined) return
      const scoped = entry.agent?.ctx?.get?.('tools')
      if (scoped === undefined || scoped === null || typeof scoped.restrict !== 'function') return
      try {
        entry.lift = scoped.restrict({ deny: toolNames })
        entry.hidden = true
        log.info?.(`会话 ${sidOf(entry.agent)} 隐藏 ${toolLabel}`)
      } catch (error) {
        // 整组失败通常是其中一个名字没注册（restrict 对未知工具名直接抛错）。
        // 逐个重试：能隐藏的照样隐藏，注册失败的那个交给 guard 拦执行。
        const lifts = []
        for (const each of toolNames) {
          try {
            lifts.push(scoped.restrict({ deny: [each] }))
          } catch {
            /* 该工具未注册：跳过，guard 兜底 */
          }
        }
        if (lifts.length > 0) {
          entry.lift = () => {
            for (const one of lifts) {
              try {
                one?.()
              } catch {
                /* ignore */
              }
            }
          }
          entry.hidden = true
          log.info?.(`会话 ${sidOf(entry.agent)} 隐藏 ${toolLabel}（逐个回退）`)
        } else {
          log.warn?.(`隐藏 ${toolLabel} 失败：${error?.message ?? error}`)
        }
      }
    } finally {
      syncing = false
      if (queued.size > 0) {
        const waiting = [...queued.values()]
        queued.clear()
        for (const item of waiting) sync(item.agent, item.first)
      }
    }
  }

  function attach(agent) {
    if (disposed || agent === undefined || agent === null) return
    const sid = sidOf(agent)
    if (sid === '') return
    const prevAgent = states.get(sid)?.agent
    const isNew = prevAgent === undefined
    const entry = entryOf(agent)
    if (entry === undefined) return
    if (isNew || prevAgent !== agent) {
      try {
        // 捕获本次绑定的具体实例，避免旧实例释放时把已换上的新实例从表里删掉。
        const bound = agent
        bound?.ctx?.effect?.(() => () => detach(bound), 'multi-subagent:agent')
      } catch {
        /* ignore */
      }
    }
    sync(entry.agent, isNew)
  }

  function detach(agent) {
    const sid = sidOf(agent)
    if (sid === '') return
    const entry = states.get(sid)
    if (entry === undefined) return
    // 旧实例晚释放时不能删掉新实例的条目：会话身份是 sid，条目归最新的那个 agent。
    if (entry.agent !== agent) return
    states.delete(sid)
    try {
      entry.lift?.()
    } catch {
      /* ignore */
    }
  }

  /** 设置变更后重算：sid 为空表示全局开关，所有会话一起对齐。 */
  function resync(sid) {
    const key = typeof sid === 'string' ? sid : ''
    for (const [eachSid, entry] of [...states.entries()]) {
      if (key !== '' && eachSid !== key) continue
      // first=false：开关跃迁或提示词正文变化才重注；改模型不重复注入，改权限会因权限状态段变化而重注。
      sync(entry.agent, false)
    }
  }

  /** 从 agents 服务补挂已有会话：插件晚于会话加载时不会漏。 */
  function adoptExisting() {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents', false) : undefined
      const listed = agents?.list?.()
      if (!Array.isArray(listed)) return
      for (const agent of listed) attach(agent)
    } catch {
      /* ignore */
    }
  }

  function use(register, label) {
    try {
      ctx.effect(register, label)
    } catch (error) {
      log.warn?.(`${label} 事件挂载失败：${error?.message ?? error}`)
    }
  }

  function settingsOf(agent) {
    try {
      return store === undefined || typeof store.forSession !== 'function' ? undefined : store.forSession(sidOf(agent))
    } catch {
      return undefined
    }
  }

  function createHintMessage(text) {
    const body = typeof text === 'string' && text !== '' ? text : hintTextFor(undefined)
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: body }],
      // 与官方时区插件同形（form: snapshot + sections），确保通过消息校验。
      source: {
        kind: PLUGIN_NAME,
        form: 'snapshot',
        sections: [{ name: PLUGIN_NAME, text: body }],
      },
    }
  }

  use(() => ctx.on('agent/created', (payload) => attach(payload?.agent)), 'multi-subagent:created')
  use(
    () =>
      ctx.on('agent/inbox/inserted', (payload) => {
        const agent = payload?.agent
        if (agent === undefined) return
        // 新的一轮开始前再对齐一次：早于 systemPrompt.assemble，改得动工具列表。
        // 之前没挂上的会话（插件晚加载、agent 换实例）在这里补挂。
        attach(agent)
        sync(agent, false)
      }),
    'multi-subagent:inbox',
  )
  use(
    () =>
      ctx.on('tools/change', () => {
        for (const entry of [...states.values()]) sync(entry.agent, false)
      }),
    'multi-subagent:tools-change',
  )
  use(() => ctx.on('agent/disposed', (payload) => detach(payload?.agent)), 'multi-subagent:disposed')

  // 提示注入点：pre-step 已拿到本轮决策，往里追一条轻量消息；开关关闭时立即退回不注入。
  use(
    () =>
      ctx.on(
        'agent/pre-step',
        async (payload, next) => {
          const decision = await next()
          try {
            const sid = sidOf(payload?.agent)
            const entry = sid === '' ? undefined : states.get(sid)
            if (entry === undefined) return decision
            if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
            // 空消息列表是「这一轮没有真正要给模型的东西」，塞一条进去会凭空多一次调用。
            // 官方 dsh-agent 对同类注入也做这个判断；这里保留 hint，等下一步有内容时再注入。
            if (decision.messages.length === 0) return decision
            // 这一步被取消：消息没发出去，提示留到下一次，不要白白消费掉。
            if (payload?.signal?.aborted === true) return decision
            if (!enabledFor(payload?.agent)) {
              entry.hint = false
              return decision
            }
            const desired = hintTextFor(settingsOf(payload?.agent))
            const needs = entry.hint === true || (entry.hasInjected === true && desired !== entry.injectedText)
            if (!needs) return decision
            // 已经是第二次及以后注入：旧规则仍在上下文里，加一句覆盖声明，只认最新规则。
            const body = entry.hasInjected === true ? `${UPDATE_PREFIX}${desired}` : desired
            // 确认要追加消息时才记下「已注入」，前面空消息/已取消的提前返回不会消费这次提示。
            entry.hint = false
            entry.injectedText = desired
            entry.hasInjected = true
            return { ...decision, messages: [...decision.messages, createHintMessage(body)] }
          } catch {
            return decision
          }
        },
        { prepend: true },
      ),
    'multi-subagent:pre-step',
  )

  // 执行期兜底：开关关闭时仍被调用，就明确告诉模型「没开，回退自己做」。
  const guard = (exec) => {
    try {
      if (typeof exec?.name !== 'string' || !toolNames.includes(exec.name)) return undefined
      const agent = exec?.agent
      if (agent === undefined || agent === null) return undefined
      if (enabledFor(agent)) return undefined
      return '外部子代理在当前会话未开启，这个工具不可用。请直接在主会话里完成任务，不要重试本工具。'
    } catch {
      return undefined
    }
  }
  let disposeGuard
  try {
    disposeGuard = ctx.tools?.guard?.(guard)
  } catch (error) {
    log.warn?.(`guard 挂载失败：${error?.message ?? error}`)
  }

  adoptExisting()

  try {
    ctx.effect(
      () => () => {
        disposed = true
        try {
          disposeGuard?.()
        } catch {
          /* ignore */
        }
        for (const entry of [...states.values()]) {
          try {
            entry.lift?.()
          } catch {
            /* ignore */
          }
        }
        states.clear()
      },
      'multi-subagent:disclosure',
    )
  } catch {
    /* ignore */
  }

  return { resync, attach, adoptExisting, states }
}
