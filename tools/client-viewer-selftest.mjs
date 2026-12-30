/**
 * 客户端 A1 查看器自测：用最小 React 钩子桩执行 lib/client.js，验证资源提供者、标签注册、查看器渲染与主输入框填充。
 * 跑法：node tools/client-viewer-selftest.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8').replace(/\r\n/g, '\n')

let failures = 0
async function check(name, body) {
  try {
    await body()
    console.log('  ok   ' + name)
  } catch (error) {
    failures += 1
    console.log('  FAIL ' + name + '\n       ' + (error && error.stack ? error.stack : error))
  }
}

let hooks = []
let hookIndex = 0
const React = {
  createElement(type, props) {
    const children = Array.prototype.slice.call(arguments, 2).flat(Infinity)
    return { type, props: props || {}, children }
  },
  useState(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    const setState = (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }
    return [hooks[index], setState]
  },
  useEffect() { hookIndex += 1 },
  useRef(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = { current: initial }
    return hooks[index]
  },
  useCallback(fn) { return fn },
  useMemo(fn) { return fn() },
  Fragment: 'Fragment',
}
function render(Component, props) {
  hookIndex = 0
  return Component(props)
}
function collect(node, visit) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const item of node) collect(item, visit)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    visit({ text: String(node) })
    return
  }
  visit(node)
  if (node.children) for (const child of node.children) collect(child, visit)
}
function findNode(tree, predicate) {
  let found = null
  collect(tree, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}
function textOf(tree) {
  const out = []
  collect(tree, (node) => { if (typeof node.text === 'string') out.push(node.text) })
  return out.join(' ')
}

const sampleRun = {
  id: 'child-1',
  sid: 'sid-1',
  status: 'done',
  title: '归档查看测试',
  name: 'agy-test',
  engine: 'antigravity',
  mode: 'blocking',
  conversationId: 'conv-1',
  permission: 'reject',
  model: 'gemini-4-neon-low',
  effort: 'follow',
  prompt: '原始任务内容',
  reply: '最终回复内容',
  startedAt: 1000,
  endedAt: 2000,
  events: ['[启动] agy pid=1 model=gemini-4-neon-low', '[退出] code=0'],
  eventsTruncated: false,
}

const liveRuns = [
  { id: 'run-active', sid: 'sid-1', title: '运行中任务', engine: 'antigravity', mode: 'blocking', startedAt: 1, conversationId: 'conv-active' },
  { id: 'run-child', sid: 'sid-child', title: '子会话任务', engine: 'codex', mode: 'blocking', startedAt: 2, conversationId: 'conv-child' },
  { id: 'run-no-conv', sid: 'sid-1', title: '无会话运行', engine: 'codex', mode: 'blocking', startedAt: 3, conversationId: '' },
]
const liveOutcomes = [
  { id: 'out-done', sid: 'sid-1', status: 'done', title: '已完成', engine: 'antigravity', mode: 'blocking', endedAt: 10, conversationId: 'conv-done' },
  { id: 'out-legacy', sid: 'sid-1', status: 'done', title: '旧记录', engine: 'antigravity', mode: 'blocking', endedAt: 11 },
  { id: 'out-child', sid: 'sid-child', status: 'done', title: '子会话完成', engine: 'codex', mode: 'blocking', endedAt: 12, conversationId: 'conv-child' },
]

const savedWindow = globalThis.window
const savedFetch = globalThis.fetch
let definition
const resourceProviders = []
const tabDefinitions = []
const registrations = []
let draftCalls = []
let focused = false
const binding = { sessionId: 'sid-1', ctx: {} }
const openedResources = []
const sidebarRight = {
  openResource(address, options) { openedResources.push({ address, options }) },
  mounted: { getSnapshot: () => 'sid-1' },
}
const sessions = {
  binding: (sid) => (sid === 'sid-1' ? binding : undefined),
  subagentAddress: (id) => (id === 'local-1'
    ? { parentSessionId: 'sid-1', childSessionId: 'local-1', mode: 'continuable' }
    : undefined),
  list: { getSnapshot: () => null },
}
const conversation = {
  input: {
    requestDraftInitialization(target, options) {
      draftCalls.push({ target, options })
      return 'applied'
    },
    for() { return { focus() { focused = true } } },
  },
}
const ctx = {
  get(name) {
    if (name === 'resources') return { register(provider) { resourceProviders.push(provider); return () => {} } }
    if (name === 'sidebarRightTabs') return { register(definition) { tabDefinitions.push(definition); return () => {} } }
    if (name === 'conversation') return conversation
    if (name === 'sessions') return sessions
    if (name === 'sidebarRight') return sidebarRight
    return undefined
  },
  inject(_deps, callback) { return callback(ctx) },
  effect(callback) { return callback() },
  slots: {
    inject(_name, callback) { return callback() },
    register(options, Component) { registrations.push({ options, Component }); return () => {} },
  },
}

globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
globalThis.fetch = async (url) => {
  const target = String(url)
  if (target.startsWith('/api/dsh-multi-subagent/runs')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, runs: liveRuns, outcomes: liveOutcomes }) }
  }
  if (target.startsWith('/api/dsh-multi-subagent/archive')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, sid: 'sid-1', childId: 'child-1', conversationId: 'conv-1', runs: [sampleRun] }) }
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, error: 'unexpected-url' }) }
}

try {
  new Function(client)()
  const api = definition.factory((id) => (id === 'react' ? React : undefined))
  api.apply(ctx)

  await check('注册 extsubagent 资源提供者与右侧栏标签定义', () => {
    assert.equal(resourceProviders.length, 1)
    assert.equal(resourceProviders[0].protocol, 'extsubagent')
    assert.equal(tabDefinitions.length, 1)
    assert.equal(tabDefinitions[0].kind, 'dsh-multi-subagent-extsubagent')
    assert.deepEqual(tabDefinitions[0].patterns, ['dsh-resource://extsubagent/**'])
    assert.equal(tabDefinitions[0].canOpen('dsh-resource://extsubagent/run/child-1?sid=sid-1'), true)
    assert.equal(tabDefinitions[0].canOpen('dsh-resource://extsubagent/run/child-1'), false)
    assert.ok(registrations.some((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'dsh-multi-subagent.extsubagent'))
    assert.ok(registrations.some((item) => item.options.name === 'sidebar.right.pane.tab.title' && item.options.key === 'dsh-multi-subagent.extsubagent'))
  })

  await check('资源提供者取回归档并支持中止', async () => {
    const controller = new AbortController()
    const stream = resourceProviders[0].open('dsh-resource://extsubagent/run/child-1?sid=sid-1', { signal: controller.signal })
    const first = await stream.next()
    assert.equal(first.done, false)
    assert.equal(first.value.ok, true)
    assert.equal(first.value.value.conversationId, 'conv-1')
    assert.equal(first.value.value.runs[0].prompt, '原始任务内容')
    controller.abort()
    const ended = await stream.next()
    assert.equal(ended.done, true)
    const bad = resourceProviders[0].open('dsh-resource://extsubagent/run/child-1', { signal: new AbortController().signal })
    const badFrame = await bad.next()
    assert.equal(badFrame.value.ok, false)
    assert.equal(badFrame.value.error.code, 'invalid-address')
  })

  await check('查看器渲染归档、标题与“填入主输入框”', () => {
    const viewer = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'dsh-multi-subagent.extsubagent')
    assert.ok(viewer)
    const title = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab.title' && item.options.key === 'dsh-multi-subagent.extsubagent')
    assert.ok(title)
    const contentId = 'dsh-resource://extsubagent/run/child-1?sid=sid-1'
    const tabInfo = { tab: { contentId } }
    const resource = { status: 'live', value: { childId: 'child-1', sid: 'sid-1', conversationId: 'conv-1', runs: [sampleRun] }, failure: undefined }
    const titleTree = title.Component({ useTabInfo: () => tabInfo, useResource: () => resource })
    assert.equal(textOf(titleTree), '归档查看测试')
    hooks = []
    const props = { sessionId: 'sid-1', useTabInfo: () => tabInfo, useResource: () => resource }
    let tree = render(viewer.Component, props)
    const text = textOf(tree)
    assert.ok(text.includes('归档查看测试'))
    assert.ok(text.includes('conv-1'))
    assert.ok(text.includes('原始任务内容'))
    assert.ok(text.includes('最终回复内容'))
    assert.ok(text.includes('gemini-4-neon-low'))
    assert.ok(text.includes('[退出] code=0'), '过程日志应渲染')
    const fill = findNode(tree, (node) => node && node.props && node.props['data-subagent-fill-draft'] === '')
    assert.ok(fill, '应存在填入主输入框按钮')
    fill.props.onClick()
    tree = render(viewer.Component, props)
    assert.equal(draftCalls.length, 1)
    assert.equal(draftCalls[0].target, binding)
    assert.equal(draftCalls[0].options.whenDraftExists, 'append')
    assert.ok(draftCalls[0].options.prompt.includes('conv-1'))
    assert.equal(focused, true, '填入后应聚焦主输入框')
    assert.ok(textOf(tree).includes('已填入主会话输入框'))
  })

  await check('归档失败帧在查看器中展示错误而非崩溃', () => {
    const viewer = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'dsh-multi-subagent.extsubagent')
    assert.ok(viewer)
    hooks = []
    const contentId = 'dsh-resource://extsubagent/run/missing?sid=sid-1'
    const tree = render(viewer.Component, {
      sessionId: 'sid-1',
      useTabInfo: () => ({ tab: { contentId } }),
      useResource: () => ({ status: 'failed', value: undefined, failure: { message: 'run-not-found' } }),
    })
    assert.ok(textOf(tree).includes('run-not-found'))
  })
+  await new Promise((resolve) => setTimeout(resolve, 25))
  const renderAction = (itemId, sessionId = 'sid-1') => {
    const reg = registrations.find((item) => item.options.name === 'conversation.session.panel.activity.item.actions')
    assert.ok(reg, '应注册行尾动作组件')
    hooks = []
    return render(reg.Component, { itemId, sessionId, dismissOverlay() {} })
  }
  const propNode = (tree, name) => findNode(tree, (node) => node && node.props && Object.prototype.hasOwnProperty.call(node.props, name))

  await check('行尾按钮：运行中/已结束/旧记录/子会话/本地子代理', () => {
    openedResources.length = 0
    let tree = renderAction('run-active', 'sid-1')
    assert.ok(propNode(tree, 'data-subagent-stop'), '运行中应保留终止按钮')
    let viewer = propNode(tree, 'data-subagent-open-viewer')
    assert.ok(viewer, '运行中本插件 external 应显示查看按钮')
    viewer.props.onClick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(openedResources[0].address, 'dsh-resource://extsubagent/run/run-active?sid=sid-1')
    assert.equal(openedResources[0].options.kind, 'dsh-multi-subagent-extsubagent')
    assert.equal(openedResources[0].options.preferNewPane, true)

    openedResources.length = 0
    tree = renderAction('out-done', 'sid-1')
    assert.equal(propNode(tree, 'data-subagent-stop'), null, '已结束运行不应再显示终止')
    viewer = propNode(tree, 'data-subagent-open-viewer')
    assert.ok(viewer, '已结束 external 应显示查看按钮')
    viewer.props.onClick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(openedResources[0].address, 'dsh-resource://extsubagent/run/out-done?sid=sid-1')

    tree = renderAction('out-legacy', 'sid-1')
    viewer = propNode(tree, 'data-subagent-open-viewer')
    assert.ok(viewer, '无 conversationId 的旧 outcomes 也必须能打开查看器（P1-2）')
    tree = renderAction('run-no-conv', 'sid-1')
    assert.ok(propNode(tree, 'data-subagent-open-viewer'), '无 conversationId 的活跃运行也应能打开查看器')

    openedResources.length = 0
    tree = renderAction('out-child', 'sid-1')
    viewer = propNode(tree, 'data-subagent-open-viewer')
    assert.ok(viewer, '父会话面板中的子会话 external 应显示查看按钮')
    viewer.props.onClick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(openedResources[0].address, 'dsh-resource://extsubagent/run/out-child?sid=sid-child', '资源地址必须使用运行归属的 sid（P1-3）')

    openedResources.length = 0
    tree = renderAction('run-child', 'sid-1')
    viewer = propNode(tree, 'data-subagent-open-viewer')
    assert.ok(viewer)
    viewer.props.onClick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(openedResources[0].address, 'dsh-resource://extsubagent/run/run-child?sid=sid-child')

    openedResources.length = 0
    tree = renderAction('local-1', 'sid-1')
    assert.equal(propNode(tree, 'data-subagent-open-viewer'), null, '本地子代理不应显示外部查看按钮')
    const aside = propNode(tree, 'data-subagent-open-aside')
    assert.ok(aside, '本地子代理应保留原生右侧栏打开按钮')
    aside.props.onClick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(openedResources[0].address, 'dsh-resource://subagentchat/session/local-1?parent=sid-1&mode=continuable')
  })

  await check('查看器跨子会话不把续接草稿填入错误主会话', () => {
    const viewer = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'dsh-multi-subagent.extsubagent')
    const childRun = { ...sampleRun, id: 'child-2', sid: 'sid-child', conversationId: 'conv-child', title: '子会话任务' }
    const contentId = 'dsh-resource://extsubagent/run/child-2?sid=sid-child'
    const resource = { status: 'live', value: { sid: 'sid-child', childId: 'child-2', conversationId: 'conv-child', runs: [childRun] }, failure: undefined }
    hooks = []
    draftCalls = []
    focused = false
    const props = { sessionId: 'sid-1', useTabInfo: () => ({ tab: { contentId } }), useResource: () => resource }
    let tree = render(viewer.Component, props)
    const fill = findNode(tree, (node) => node && node.props && node.props['data-subagent-fill-draft'] === '')
    assert.ok(fill)
    fill.props.onClick()
    tree = render(viewer.Component, props)
    assert.equal(draftCalls.length, 0, '不得把子会话草稿填入父会话输入框')
    assert.equal(focused, false)
    assert.ok(textOf(tree).includes('子代理会话'))
  })

  await check('剪贴板失败时显示复制失败反馈', async () => {
    const viewer = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'dsh-multi-subagent.extsubagent')
    const contentId = 'dsh-resource://extsubagent/run/child-1?sid=sid-1'
    const resource = { status: 'live', value: { sid: 'sid-1', childId: 'child-1', conversationId: 'conv-1', runs: [sampleRun] }, failure: undefined }
    hooks = []
    const props = { sessionId: 'sid-1', useTabInfo: () => ({ tab: { contentId } }), useResource: () => resource }
    let tree = render(viewer.Component, props)
    const copyButton = findNode(tree, (node) => node && node.type === 'button' && textOf(node).includes('复制 ID'))
    assert.ok(copyButton)
    copyButton.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = render(viewer.Component, props)
    assert.ok(textOf(tree).includes('复制失败'))
  })

  await check('查看器样式使用 DSH 真实主题 token', () => {
    assert.ok(!client.includes('--dsw-alias-text-primary'))
    assert.ok(!client.includes('--dsw-alias-text-secondary'))
    assert.ok(!client.includes('--dsw-alias-line'))
    assert.ok(!client.includes('--dsw-alias-bg-code'))
    assert.ok(!client.includes('--dsw-alias-font-mono'))
    assert.ok(client.includes('tokens.inlineCodeBg'))
    assert.ok(client.includes('tokens.codeBg'))
  })

} finally {
  if (savedWindow === undefined) delete globalThis.window
  else globalThis.window = savedWindow
  if (savedFetch === undefined) delete globalThis.fetch
  else globalThis.fetch = savedFetch
}
if (failures > 0) {
  console.log('失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('全部通过')
