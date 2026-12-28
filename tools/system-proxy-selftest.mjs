/**
 * 系统代理检测/注入自测：解析器与本地假代理，不访问外网、不改系统设置。
 * 跑法：node tools/system-proxy-selftest.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applySystemProxyEnv,
  detectSystemProxy,
  downloadFileViaProxy,
  fetchTextViaProxy,
  parseScutilProxy,
  parseWindowsProxyOverride,
  parseWindowsProxyServer,
  readLinuxSystemProxy,
  readWindowsSystemProxy,
  shouldBypassProxy,
} from '../lib/system-proxy.mjs'

let failures = 0
function check(name, body) {
  try {
    body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL - ${name}`)
    console.error(error)
  }
}
async function checkAsync(name, body) {
  try {
    await body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL - ${name}`)
    console.error(error)
  }
}

check('Windows ProxyServer：裸 host:port 与按协议条目', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:10808'), {
    http: 'http://127.0.0.1:10808',
    https: 'http://127.0.0.1:10808',
  })
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:10808;https=127.0.0.1:10809'), {
    http: 'http://127.0.0.1:10808',
    https: 'http://127.0.0.1:10809',
  })
  assert.deepEqual(parseWindowsProxyServer('https=proxy.local:8443'), {
    http: 'http://proxy.local:8443',
    https: 'http://proxy.local:8443',
  })
  assert.deepEqual(parseWindowsProxyServer('http=user:pass@127.0.0.1:8080'), {
    http: 'http://user:pass@127.0.0.1:8080',
    https: 'http://user:pass@127.0.0.1:8080',
  })
  assert.equal(parseWindowsProxyServer(''), null)
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:10808'), null)
  assert.equal(parseWindowsProxyServer('http://'), null)
})

check('Windows ProxyOverride：<local> 展开并去重', () => {
  assert.deepEqual(parseWindowsProxyOverride('<local>;localhost;127.*;*.example.com'), [
    'localhost',
    '127.0.0.1',
    '::1',
    '127.*',
    '*.example.com',
  ])
  assert.deepEqual(parseWindowsProxyOverride(''), [])
})

check('读取 Windows 注册表：ProxyEnable 控制开关', () => {
  const query = (enabled, server, override) => (command, args) => {
    assert.equal(command, 'reg')
    assert.ok(args.join(' ').includes('Internet Settings'))
    return [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      `    ProxyEnable    REG_DWORD    0x${enabled}`,
      `    ProxyServer    REG_SZ    ${server}`,
      `    ProxyOverride    REG_SZ    ${override}`,
      '',
    ].join('\r\n')
  }
  const on = readWindowsSystemProxy(query(1, '127.0.0.1:10808', '<local>;*.example.com'))
  assert.equal(on.http, 'http://127.0.0.1:10808')
  assert.equal(on.https, 'http://127.0.0.1:10808')
  assert.ok(on.noProxy.includes('localhost'))
  assert.ok(on.noProxy.includes('*.example.com'))
  assert.equal(readWindowsSystemProxy(query(0, '127.0.0.1:10808', '<local>')), null)
  assert.equal(
    readWindowsSystemProxy(() => {
      throw new Error('ENOENT')
    }),
    null,
  )
})

check('解析 macOS scutil --proxy 输出', () => {
  const text = [
    '<dictionary> {',
    '  ExceptionsList : <array> {',
    '    0 : *.local',
    '    1 : 169.254/16',
    '  }',
    '  ExcludeSimpleHostnames : 1',
    '  HTTPEnable : 1',
    '  HTTPPort : 7890',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7890',
    '  HTTPSProxy : 127.0.0.1',
    '}',
  ].join('\n')
  const proxy = parseScutilProxy(text)
  assert.equal(proxy.http, 'http://127.0.0.1:7890')
  assert.equal(proxy.https, 'http://127.0.0.1:7890')
  assert.ok(proxy.noProxy.includes('*.local'))
  assert.ok(proxy.noProxy.includes('169.254/16'))
  assert.ok(proxy.noProxy.includes('localhost'))
  const off = parseScutilProxy('HTTPEnable : 0\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890')
  assert.equal(off, null)
})

check('读取 Linux GNOME 手动代理', () => {
  const values = {
    'org.gnome.system.proxy mode': "'manual'",
    'org.gnome.system.proxy.http host': "'127.0.0.1'",
    'org.gnome.system.proxy.http port': '7890',
    'org.gnome.system.proxy.https host': "'127.0.0.1'",
    'org.gnome.system.proxy.https port': '7891',
    'org.gnome.system.proxy ignore-hosts': "['localhost', '127.0.0.0/8']",
  }
  const proxy = readLinuxSystemProxy((command, args) => {
    assert.equal(command, 'gsettings')
    const key = `${args[1]} ${args[2]}`
    return values[key] ?? ''
  })
  assert.equal(proxy.http, 'http://127.0.0.1:7890')
  assert.equal(proxy.https, 'http://127.0.0.1:7891')
  assert.deepEqual(proxy.noProxy, ['localhost', '127.0.0.0/8'])
  assert.equal(readLinuxSystemProxy(() => "'none'"), null)
})

check('detectSystemProxy 按平台分派，异常返回 null', () => {
  const out = detectSystemProxy({
    platform: 'win32',
    execFileSync: () => '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n',
  })
  assert.equal(out.https, 'http://127.0.0.1:10808')
  assert.equal(
    detectSystemProxy({
      platform: 'win32',
      execFileSync: () => {
        throw new Error('blocked')
      },
    }),
    null,
  )
  assert.equal(detectSystemProxy({ platform: 'aix', execFileSync: () => '' }), null)
})

check('applySystemProxyEnv：覆盖过期代理、合并 NO_PROXY、打开 Node/npm 代理', () => {
  const env = {
    PATH: 'x',
    HTTP_PROXY: 'http://stale:1',
    https_proxy: 'http://stale:2',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost',
  }
  const proxy = {
    http: 'http://127.0.0.1:10808',
    https: 'http://127.0.0.1:10808',
    noProxy: ['100.64.*', '*.example.com', 'localhost'],
  }
  const next = applySystemProxyEnv(env, proxy)
  assert.equal(next.HTTP_PROXY, 'http://127.0.0.1:10808')
  assert.equal(next.http_proxy, 'http://127.0.0.1:10808')
  assert.equal(next.HTTPS_PROXY, 'http://127.0.0.1:10808')
  assert.equal(next.https_proxy, 'http://127.0.0.1:10808')
  assert.equal(next.NODE_USE_ENV_PROXY, '1')
  assert.equal(next.npm_config_proxy, 'http://127.0.0.1:10808')
  assert.equal(next.npm_config_https_proxy, 'http://127.0.0.1:10808')
  const noProxy = next.NO_PROXY.split(',')
  for (const entry of ['localhost', '127.0.0.1', '100.64.*', '*.example.com']) assert.ok(noProxy.includes(entry))
  assert.equal(noProxy.filter((entry) => entry === 'localhost').length, 1)
  assert.equal(env.HTTP_PROXY, 'http://stale:1', '不修改传入的 env')
  assert.equal(env.NODE_USE_ENV_PROXY, undefined)

  const untouched = applySystemProxyEnv(env, null)
  assert.equal(untouched.HTTP_PROXY, 'http://stale:1')
  assert.notEqual(untouched, env)
})

check('shouldBypassProxy：域名后缀、通配、IPv4 CIDR', () => {
  const list = ['localhost', '.internal.test', '*.corp.example', '100.64.*', '169.254/16', '10.0.0.0/8']
  assert.equal(shouldBypassProxy('http://registry.npmjs.org/x', list), false)
  assert.equal(shouldBypassProxy('http://localhost:8080/x', list), true)
  assert.equal(shouldBypassProxy('http://a.internal.test/x', list), true)
  assert.equal(shouldBypassProxy('http://internal.test.evil.com/x', list), false)
  assert.equal(shouldBypassProxy('http://api.corp.example/x', list), true)
  assert.equal(shouldBypassProxy('http://100.64.1.2/x', list), true)
  assert.equal(shouldBypassProxy('http://169.254.10.20/x', list), true)
  assert.equal(shouldBypassProxy('http://169.255.0.1/x', list), false)
  assert.equal(shouldBypassProxy('http://10.9.8.7/x', list), true)
  assert.equal(shouldBypassProxy('http://[::1]:8080/x', ['::1']), true)
  assert.equal(shouldBypassProxy('http://x.test/', []), false)
})

await checkAsync('fetchTextViaProxy：绝对 URI HTTP 代理 + Basic 认证 + 重定向 + 超时', async () => {
  const targetHits = []
  const target = http.createServer((req, res) => {
    targetHits.push(req.url)
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/latest' })
      res.end()
      return
    }
    if (req.url === '/boom') {
      res.statusCode = 500
      res.end('boom')
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ version: '1.2.3', host: req.headers.host }))
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  const targetBase = `http://127.0.0.1:${target.address().port}`

  const proxyHits = []
  let seenAuth = null
  const proxy = http.createServer((req, res) => {
    proxyHits.push(req.url)
    seenAuth = req.headers['proxy-authorization'] ?? null
    const upstream = http.request(
      { host: '127.0.0.1', port: target.address().port, path: new URL(req.url).pathname, method: req.method },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      res.statusCode = 502
      res.end(String(error))
    })
    upstream.end()
  })
  proxy.on('connect', (req, socket) => {
    proxyHits.push(`CONNECT ${req.url}`)
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const proxyUrl = new URL(`http://user:pass@127.0.0.1:${proxy.address().port}`)

  try {
    const text = await fetchTextViaProxy(`${targetBase}/latest`, { http: proxyUrl.toString() }, { timeoutMs: 5000 })
    assert.deepEqual(JSON.parse(text), { version: '1.2.3', host: `127.0.0.1:${target.address().port}` })
    assert.ok(proxyHits.includes(`${targetBase}/latest`), '应把绝对 URI 发给代理')
    assert.equal(seenAuth, `Basic ${Buffer.from('user:pass').toString('base64')}`)

    const redirected = await fetchTextViaProxy(`${targetBase}/redirect`, { http: proxyUrl.toString() }, { timeoutMs: 5000 })
    assert.equal(JSON.parse(redirected).version, '1.2.3')
    assert.ok(targetHits.includes('/latest'))

    await assert.rejects(
      fetchTextViaProxy(`${targetBase}/boom`, { http: proxyUrl.toString() }, { timeoutMs: 5000 }),
      /HTTP 500/,
    )

    // HTTPS 目标走 CONNECT；假代理直接回 502，应快速失败而不是挂住。
    await assert.rejects(
      fetchTextViaProxy('https://registry.npmjs.org/@openai%2Fcodex/latest', { https: proxyUrl.toString() }, { timeoutMs: 5000 }),
      /HTTP 502/,
    )
    assert.ok(proxyHits.some((entry) => entry.startsWith('CONNECT registry.npmjs.org:443')))

    // 无响应时按 timeoutMs 结束
    const hanging = http.createServer(() => {})
    await new Promise((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    try {
      await assert.rejects(
        fetchTextViaProxy(`${targetBase}/latest`, { http: `http://127.0.0.1:${hanging.address().port}` }, { timeoutMs: 200 }),
        /timeout/,
      )
    } finally {
      hanging.closeAllConnections?.()
      await new Promise((resolve) => hanging.close(resolve))
    }
  } finally {
    proxy.closeAllConnections?.()
    target.closeAllConnections?.()
    await new Promise((resolve) => proxy.close(resolve))
    await new Promise((resolve) => target.close(resolve))
  }
})

await checkAsync('downloadFileViaProxy：流式下载、Content-Length 与进度回调', async () => {
  const payload = Buffer.concat([Buffer.alloc(200_000, 0x61), Buffer.from('END')])
  const target = http.createServer((req, res) => {
    res.setHeader('content-length', String(payload.length))
    res.end(payload)
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  const targetUrl = `http://127.0.0.1:${target.address().port}/binary`
  const proxy = http.createServer((req, res) => {
    const upstream = http.request(
      { host: '127.0.0.1', port: target.address().port, path: new URL(req.url).pathname, method: req.method },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      res.statusCode = 502
      res.end(String(error))
    })
    upstream.end()
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'dsh-proxy-download-'))
  const dest = join(dir, 'download.bin')
  const progress = []
  try {
    const result = await downloadFileViaProxy(targetUrl, { http: proxyUrl }, dest, {
      timeoutMs: 5000,
      onProgress: (item) => progress.push(item),
    })
    assert.equal(result.downloadedBytes, payload.length)
    assert.equal(result.totalBytes, payload.length)
    assert.ok(readFileSync(dest).equals(payload))
    assert.ok(progress.length > 0)
    const last = progress[progress.length - 1]
    assert.equal(last.downloadedBytes, payload.length)
    assert.equal(last.totalBytes, payload.length)
  } finally {
    proxy.closeAllConnections?.()
    target.closeAllConnections?.()
    await new Promise((resolve) => proxy.close(resolve))
    await new Promise((resolve) => target.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nsystem-proxy selftest passed')
