/**
 * 安装/升级外部 CLI 时的系统代理跟随。
 *
 * 宿主进程不一定继承代理环境变量（或变量已过期），而“系统代理”在 Windows 上只写在
 * Internet Settings 注册表里，Go / Node / npm / curl 都不会主动读它。这里只读检测
 * 系统代理，在启动安装/升级子进程和查询最新版本时显式使用；不改任何系统设置。
 */

import { execFileSync as defaultExecFileSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

function normalizeProxy(value, fallbackScheme = 'http') {
  const text = String(value ?? '').trim()
  if (text === '') return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${fallbackScheme}://${text}`
  try {
    const url = new URL(withScheme)
    if (url.hostname === '') return null
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const auth =
      url.username !== '' || url.password !== ''
        ? `${url.username}${url.password !== '' ? `:${url.password}` : ''}@`
        : ''
    return `${url.protocol}//${auth}${url.host}`
  } catch {
    return null
  }
}

/**
 * 解析 Windows ProxyServer。常见两种写法：
 * - `127.0.0.1:10808`（裸 host:port，HTTP/HTTPS 共用）
 * - `http=127.0.0.1:10808;https=127.0.0.1:10809`
 * 只支持 http/https 代理；只有 socks 或 PAC 时返回 null，交回环境变量兜底。
 */
export function parseWindowsProxyServer(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  const entries = new Map()
  let bare = ''
  for (const part of text.split(';')) {
    const piece = part.trim()
    if (piece === '') continue
    const eq = piece.indexOf('=')
    if (eq === -1) {
      bare = piece
      continue
    }
    const key = piece.slice(0, eq).trim().toLowerCase()
    const value = piece.slice(eq + 1).trim()
    if (value !== '') entries.set(key, value)
  }
  const httpProxy = normalizeProxy(entries.get('http') || bare || entries.get('https') || '', 'http')
  const httpsProxy = normalizeProxy(entries.get('https') || entries.get('http') || bare || '', 'http')
  if (httpProxy === null && httpsProxy === null) return null
  return { http: httpProxy, https: httpsProxy }
}

/** 把 Windows ProxyOverride 转成 NO_PROXY 列表；`<local>` 展开成本机地址。 */
export function parseWindowsProxyOverride(raw) {
  const items = []
  for (const part of String(raw ?? '').split(';')) {
    const piece = part.trim()
    if (piece === '') continue
    if (piece.toLowerCase() === '<local>') {
      items.push('localhost', '127.0.0.1', '::1')
      continue
    }
    items.push(piece)
  }
  return [...new Set(items)]
}

function regValue(output, name) {
  const match = output.match(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'mi'))
  return match ? match[1].trim() : ''
}

/** 只读查询当前用户的 WinINET 系统代理（设置 → 代理 → 手动设置代理）。 */
export function readWindowsSystemProxy(exec = defaultExecFileSync) {
  let output = ''
  try {
    output = String(
      exec(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'latin1', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
      ) ?? '',
    )
  } catch {
    return null
  }
  const enabled = regValue(output, 'ProxyEnable')
  if (enabled === '' || Number.isNaN(Number(enabled)) || Number(enabled) === 0) return null
  const proxy = parseWindowsProxyServer(regValue(output, 'ProxyServer'))
  if (proxy === null) return null
  return { ...proxy, noProxy: parseWindowsProxyOverride(regValue(output, 'ProxyOverride')) }
}

/** 解析 `scutil --proxy` 输出（macOS）。 */
export function parseScutilProxy(text) {
  const values = {}
  const exceptions = []
  let inExceptions = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true
      continue
    }
    if (inExceptions) {
      if (/^\s*\}/.test(line)) {
        inExceptions = false
        continue
      }
      const item = line.match(/^\s*\d+\s*:\s*(.+?)\s*$/)
      if (item) exceptions.push(item[1].trim())
      continue
    }
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/)
    if (match && values[match[1]] === undefined) values[match[1]] = match[2]
  }
  const build = (prefix) => {
    if (values[`${prefix}Enable`] !== '1') return null
    const host = values[`${prefix}Proxy`] ?? ''
    const port = values[`${prefix}Port`] ?? ''
    if (host === '' || port === '') return null
    return normalizeProxy(`${host}:${port}`, 'http')
  }
  const httpProxy = build('HTTP')
  const httpsProxy = build('HTTPS')
  if (httpProxy === null && httpsProxy === null) return null
  if (values.ExcludeSimpleHostnames === '1') exceptions.push('localhost', '127.0.0.1', '::1')
  return { http: httpProxy, https: httpsProxy, noProxy: [...new Set(exceptions)] }
}

export function readMacSystemProxy(exec = defaultExecFileSync) {
  try {
    const output = exec('scutil', ['--proxy'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseScutilProxy(String(output ?? ''))
  } catch {
    return null
  }
}

/** Linux（GNOME）手动代理；没有 gsettings 时返回 null。 */
export function readLinuxSystemProxy(exec = defaultExecFileSync) {
  const get = (schema, key) => {
    try {
      return String(
        exec('gsettings', ['get', schema, key], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }) ?? '',
      ).trim()
    } catch {
      return ''
    }
  }
  const unquote = (text) => text.replace(/^['"]|['"]$/g, '')
  if (unquote(get('org.gnome.system.proxy', 'mode')) !== 'manual') return null
  const part = (schema) => {
    const host = unquote(get(schema, 'host'))
    const port = get(schema, 'port').replace(/[^\d]/g, '')
    if (host === '' || port === '') return null
    return normalizeProxy(`${host}:${port}`, 'http')
  }
  const httpProxy = part('org.gnome.system.proxy.http')
  const httpsProxy = part('org.gnome.system.proxy.https')
  if (httpProxy === null && httpsProxy === null) return null
  const ignore = get('org.gnome.system.proxy', 'ignore-hosts')
  const noProxy = [...ignore.matchAll(/'([^']+)'/g)].map((match) => match[1])
  return { http: httpProxy, https: httpsProxy, noProxy }
}

/** 返回当前系统代理：{ http, https, noProxy } 或 null。检测失败一律视为未开启。 */
export function detectSystemProxy({ platform = process.platform, execFileSync: exec = defaultExecFileSync } = {}) {
  try {
    if (platform === 'win32') return readWindowsSystemProxy(exec)
    if (platform === 'darwin') return readMacSystemProxy(exec)
    if (platform === 'linux') return readLinuxSystemProxy(exec)
  } catch {
    /* 检测失败不阻断安装/升级 */
  }
  return null
}

function splitList(value) {
  return String(value ?? '')
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/**
 * 把系统代理写进子进程环境（覆盖可能过期的 HTTP_PROXY/HTTPS_PROXY），并合并 NO_PROXY。
 * 同时打开 Node 的环境代理开关、补齐 npm 的 proxy/https-proxy 配置。
 */
export function applySystemProxyEnv(env, proxy) {
  const base = { ...env }
  if (proxy === null || proxy === undefined) return base
  const httpProxy = proxy.http ?? proxy.https ?? null
  const httpsProxy = proxy.https ?? proxy.http ?? null
  if (httpProxy === null && httpsProxy === null) return base
  if (httpProxy !== null) {
    base.HTTP_PROXY = httpProxy
    base.http_proxy = httpProxy
    base.ALL_PROXY = httpProxy
    base.all_proxy = httpProxy
  }
  if (httpsProxy !== null) {
    base.HTTPS_PROXY = httpsProxy
    base.https_proxy = httpsProxy
    base.ALL_PROXY = httpsProxy
    base.all_proxy = httpsProxy
  }
  const merged = [
    ...new Set([
      ...splitList(env.NO_PROXY),
      ...splitList(env.no_proxy),
      ...(Array.isArray(proxy.noProxy) ? proxy.noProxy : [])
        .map((item) => String(item).trim())
        .filter((item) => item !== ''),
    ]),
  ]
  if (merged.length > 0) {
    base.NO_PROXY = merged.join(',')
    base.no_proxy = merged.join(',')
    base.npm_config_noproxy = merged.join(',')
  }
  // Node 24 的 fetch/http 只认 NODE_USE_ENV_PROXY=1 之后的环境变量；npm 直接认 npm_config_*。
  base.NODE_USE_ENV_PROXY = '1'
  base.npm_config_proxy = httpProxy ?? httpsProxy
  base.npm_config_https_proxy = httpsProxy ?? httpProxy
  return base
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

/** NO_PROXY 匹配：支持域名后缀、`*` 通配、IPv4 与 IPv4 CIDR。 */
export function shouldBypassProxy(rawUrl, noProxy) {
  let host = ''
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (host === '') return false
  for (const rawEntry of noProxy ?? []) {
    const entry = String(rawEntry ?? '').trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*' || entry === '<local>') return true
    let cleaned = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    // 去端口：IPv6 本身有多个冒号，只有一冒号或方括号写法才可能带端口。
    if (cleaned.startsWith('[')) {
      const bracketed = cleaned.match(/^\[([^\]]+)\](?::\d+)?$/)
      if (bracketed) cleaned = bracketed[1]
    } else if ((cleaned.match(/:/g) ?? []).length === 1) {
      cleaned = cleaned.replace(/:\d+$/, '')
    }
    if (cleaned === '') continue
    // 允许 macOS 常见的缩写写法，如 169.254/16。
    const cidr = cleaned.match(/^(\d+(?:\.\d+){0,3})\/(\d+)$/)
    if (cidr) {
      const baseParts = cidr[1].split('.')
      while (baseParts.length < 4) baseParts.push('0')
      const target = ipv4ToInt(host)
      const base = ipv4ToInt(baseParts.join('.'))
      const bits = Number(cidr[2])
      if (target !== null && base !== null && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
        if ((target & mask) >>> 0 === (base & mask) >>> 0) return true
      }
      continue
    }
    if (cleaned.includes('*')) {
      const pattern = cleaned.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
      if (new RegExp(`^${pattern}$`).test(host)) return true
      continue
    }
    const bare = cleaned.startsWith('.') ? cleaned.slice(1) : cleaned
    if (bare !== '' && (host === bare || host.endsWith(`.${bare}`))) return true
  }
  return false
}

function proxyAuthHeader(proxyUrl) {
  if (proxyUrl.username === '' && proxyUrl.password === '') return null
  const user = decodeURIComponent(proxyUrl.username)
  const pass = decodeURIComponent(proxyUrl.password)
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

function selectProxy(target, proxy) {
  if (proxy === null || proxy === undefined) return null
  const raw = target.protocol === 'https:' ? proxy.https ?? proxy.http : proxy.http ?? proxy.https
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}

/**
 * 通过 HTTP(S) 代理 GET 文本：HTTPS 目标走 CONNECT 隧道，HTTP 目标走绝对 URI。
 * 只用于版本查询这类小请求，不依赖 Node 的环境代理开关（调用方需先处理 NO_PROXY）。
 */
export function fetchTextViaProxy(rawUrl, proxy, options = {}) {
  const timeoutMs = options.timeoutMs ?? 12_000
  const headers = options.headers ?? {}
  const maxRedirects = options.maxRedirects ?? 3
  return new Promise((resolve, reject) => {
    let settled = false
    const sockets = new Set()
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
      if (error !== null && error !== undefined) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
    const track = (socket) => {
      if (socket === null || socket === undefined) return
      sockets.add(socket)
      if (typeof socket.once === 'function') socket.once('close', () => sockets.delete(socket))
    }

    const request = (targetUrl, redirectsLeft) => {
      let target
      let proxyUrl
      try {
        target = new URL(targetUrl)
        proxyUrl = selectProxy(target, proxy)
      } catch (error) {
        finish(error)
        return
      }
      if (proxyUrl === null) {
        finish(new Error('no usable http(s) proxy'))
        return
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        finish(new Error(`unsupported protocol ${target.protocol}`))
        return
      }
      const targetPort = target.port !== '' ? Number(target.port) : target.protocol === 'https:' ? 443 : 80
      const proxyModule = proxyUrl.protocol === 'https:' ? https : http
      const proxyPort =
        proxyUrl.port !== '' ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80
      const auth = proxyAuthHeader(proxyUrl)
      const baseHeaders = {
        accept: 'application/json, text/plain, */*',
        ...headers,
        Host: target.host,
      }
      const fail = (error) => finish(error)

      const onResponse = (res) => {
        const status = res.statusCode ?? 0
        if (
          [301, 302, 303, 307, 308].includes(status) &&
          typeof res.headers.location === 'string' &&
          redirectsLeft > 0
        ) {
          const next = new URL(res.headers.location, target).href
          res.resume()
          request(next, redirectsLeft - 1)
          return
        }
        if (status < 200 || status >= 300) {
          res.resume()
          finish(new Error(`HTTP ${status}`))
          return
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (settled) return
          body += chunk
          if (body.length > 2_000_000) finish(new Error('response too large'))
        })
        res.on('end', () => finish(null, body))
        res.on('error', fail)
      }

      if (target.protocol === 'http:') {
        const req = proxyModule.request(
          {
            host: proxyUrl.hostname,
            port: proxyPort,
            method: 'GET',
            path: target.href,
            headers: { ...baseHeaders, ...(auth !== null ? { 'Proxy-Authorization': auth } : {}) },
            ...(proxyUrl.protocol === 'https:' ? { servername: proxyUrl.hostname } : {}),
          },
          onResponse,
        )
        req.on('error', fail)
        req.on('socket', track)
        req.end()
        return
      }

      const authority = `${target.hostname}:${targetPort}`
      const connectReq = proxyModule.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: { Host: authority, ...(auth !== null ? { 'Proxy-Authorization': auth } : {}) },
        ...(proxyUrl.protocol === 'https:' ? { servername: proxyUrl.hostname } : {}),
      })
      connectReq.on('connect', (res, socket) => {
        track(socket)
        if (res.statusCode !== 200) {
          socket.destroy()
          finish(new Error(`proxy CONNECT HTTP ${res.statusCode}`))
          return
        }
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
          ALPNProtocols: ['http/1.1'],
        })
        track(tlsSocket)
        tlsSocket.on('secureConnect', () => {
          const req = https.request(
            {
              hostname: target.hostname,
              port: targetPort,
              path: `${target.pathname}${target.search}`,
              method: 'GET',
              headers: baseHeaders,
              createConnection: () => tlsSocket,
              agent: false,
            },
            onResponse,
          )
          req.on('error', fail)
          req.end()
        })
        tlsSocket.on('error', fail)
      })
      connectReq.on('response', (res) => {
        res.resume()
        finish(new Error(`proxy CONNECT HTTP ${res.statusCode}`))
      })
      connectReq.on('error', fail)
      connectReq.on('socket', track)
      connectReq.end()
    }

    request(rawUrl, maxRedirects)
  })
}

/** 打开一个经代理的 GET 响应（处理 HTTPS CONNECT），返回 IncomingMessage 供流式下载。 */
function openProxyResponse(rawUrl, proxy, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target
    let proxyUrl
    try {
      target = new URL(rawUrl)
      proxyUrl = selectProxy(target, proxy)
    } catch (error) {
      reject(error)
      return
    }
    if (proxyUrl === null) {
      reject(new Error('no usable http(s) proxy'))
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`unsupported protocol ${target.protocol}`))
      return
    }
    const isHttpsTarget = target.protocol === 'https:'
    const targetPort = target.port !== '' ? Number(target.port) : isHttpsTarget ? 443 : 80
    const proxyModule = proxyUrl.protocol === 'https:' ? https : http
    const proxyPort = proxyUrl.port !== '' ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80
    const auth = proxyAuthHeader(proxyUrl)
    const baseHeaders = { ...headers, Host: target.host }
    let settled = false
    const settle = (error, response) => {
      if (settled) return
      settled = true
      if (error !== null && error !== undefined) reject(error)
      else resolve(response)
    }
    const fail = (error) => settle(error)
    const onResponse = (res) => {
      res.setTimeout(timeoutMs, () => res.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
      settle(null, res)
    }
    if (!isHttpsTarget) {
      const req = proxyModule.request(
        {
          host: proxyUrl.hostname,
          port: proxyPort,
          method: 'GET',
          path: target.href,
          headers: { ...baseHeaders, ...(auth !== null ? { 'Proxy-Authorization': auth } : {}) },
          timeout: timeoutMs,
          ...(proxyUrl.protocol === 'https:' ? { servername: proxyUrl.hostname } : {}),
        },
        onResponse,
      )
      req.on('timeout', () => req.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
      req.on('error', fail)
      req.end()
      return
    }
    const authority = `${target.hostname}:${targetPort}`
    const connectReq = proxyModule.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority, ...(auth !== null ? { 'Proxy-Authorization': auth } : {}) },
      timeout: timeoutMs,
      ...(proxyUrl.protocol === 'https:' ? { servername: proxyUrl.hostname } : {}),
    })
    let responseEmitted = false
    connectReq.on('connect', (res, socket) => {
      responseEmitted = true
      if (res.statusCode !== 200) {
        socket.destroy()
        fail(new Error(`proxy CONNECT HTTP ${res.statusCode}`))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname, ALPNProtocols: ['http/1.1'] })
      tlsSocket.on('error', fail)
      tlsSocket.on('secureConnect', () => {
        const req = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers: baseHeaders,
            createConnection: () => tlsSocket,
            agent: false,
            timeout: timeoutMs,
          },
          onResponse,
        )
        req.on('timeout', () => req.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
        req.on('error', fail)
        req.end()
      })
    })
    connectReq.on('response', (res) => {
      if (responseEmitted) return
      res.resume()
      fail(new Error(`proxy CONNECT HTTP ${res.statusCode}`))
    })
    connectReq.on('timeout', () => connectReq.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
    connectReq.on('error', fail)
    connectReq.end()
  })
}

/** 直连 GET：显式新建 Agent，绕开 NODE_USE_ENV_PROXY 设置的全局代理。 */
function openDirectResponse(rawUrl, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(rawUrl)
    } catch (error) {
      reject(error)
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`unsupported protocol ${target.protocol}`))
      return
    }
    const isHttps = target.protocol === 'https:'
    const mod = isHttps ? https : http
    const agent = isHttps ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
    const req = mod.request(
      {
        hostname: target.hostname,
        port: target.port !== '' ? Number(target.port) : undefined,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { ...headers, Host: target.host },
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        res.setTimeout(timeoutMs, () => res.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
        resolve(res)
      },
    )
    req.on('timeout', () => req.destroy(new Error(`download timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end()
  })
}

async function streamResponseToFile(response, destPath, onProgress) {
  const lengthHeader = response.headers['content-length']
  const totalBytes = typeof lengthHeader === 'string' && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
  const file = createWriteStream(destPath, { flags: 'w', mode: 0o755 })
  let downloadedBytes = 0
  let writeError = null
  file.on('error', (error) => {
    writeError = error
    try {
      response.destroy(error)
    } catch {
      /* ignore */
    }
  })
  try {
    for await (const chunk of response) {
      if (writeError !== null) throw writeError
      downloadedBytes += chunk.length
      if (!file.write(chunk)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            file.off('error', onError)
            resolve()
          }
          const onError = (error) => {
            file.off('drain', onDrain)
            reject(error)
          }
          file.once('drain', onDrain)
          file.once('error', onError)
        })
      }
      onProgress?.({ downloadedBytes, totalBytes })
    }
    await new Promise((resolve, reject) => file.end((error) => (error ? reject(error) : resolve())))
    return { downloadedBytes, totalBytes }
  } catch (error) {
    try {
      response.destroy()
    } catch {
      /* ignore */
    }
    try {
      file.destroy()
    } catch {
      /* ignore */
    }
    throw error
  }
}

async function downloadWithOpener(rawUrl, destPath, openResponse, options) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const maxRedirects = options.maxRedirects ?? 5
  let currentUrl = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await openResponse(currentUrl)
    const status = response.statusCode ?? 0
    if ([301, 302, 303, 307, 308].includes(status) && typeof response.headers.location === 'string') {
      const next = new URL(response.headers.location, currentUrl).href
      response.resume()
      currentUrl = next
      continue
    }
    if (status < 200 || status >= 300) {
      response.resume()
      throw new Error(`HTTP ${status}`)
    }
    const result = await streamResponseToFile(response, destPath, onProgress)
    return { ...result, finalUrl: currentUrl }
  }
  throw new Error('too many redirects')
}

/**
 * 经代理把文件流式下载到 destPath，支持重定向、Content-Length 与进度回调。
 * timeoutMs 按连接空闲计时（慢速但持续有数据不会误杀）。
 */
export async function downloadFileViaProxy(rawUrl, proxy, destPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000
  const headers = options.headers ?? {}
  return await downloadWithOpener(
    rawUrl,
    destPath,
    (url) => openProxyResponse(url, proxy, headers, timeoutMs),
    options,
  )
}

/** 直连下载（不经任何代理），同样支持重定向、Content-Length 与进度回调。 */
export async function downloadFileDirect(rawUrl, destPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  const headers = options.headers ?? {}
  return await downloadWithOpener(
    rawUrl,
    destPath,
    (url) => openDirectResponse(url, headers, timeoutMs),
    options,
  )
}
