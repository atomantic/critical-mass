// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createServer } from 'vite'

const require = createRequire(import.meta.url)

const createMinimalApp = () => {
  const routes = []
  const middlewares = []
  const addRoute = (method, routePath, ...handlers) => routes.push({ method, routePath, handlers })
  const app = {
    get: (routePath, ...handlers) => addRoute('GET', routePath, ...handlers),
    post: (routePath, ...handlers) => addRoute('POST', routePath, ...handlers),
    put: (routePath, ...handlers) => addRoute('PUT', routePath, ...handlers),
    delete: (routePath, ...handlers) => addRoute('DELETE', routePath, ...handlers),
    use: (prefix, fn) => {
      if (typeof prefix === 'function') middlewares.push({ prefix: '/', fn: prefix })
      else middlewares.push({ prefix, fn })
    },
  }
  const runChain = async (fns, req, res) => {
    for (const fn of fns) {
      let nextCalled = false
      await new Promise((resolve, reject) => {
        const next = (err) => {
          if (err) return reject(err)
          nextCalled = true
          resolve()
        }
        try {
          const maybe = fn(req, res, next)
          if (maybe && typeof maybe.then === 'function') {
            maybe.then(() => { if (!nextCalled) resolve() }, reject)
          } else if (fn.length < 3 || res.writableEnded) {
            if (!nextCalled) resolve()
          }
        } catch (err) {
          reject(err)
        }
      })
      if (res.writableEnded || !nextCalled) return false
    }
    return true
  }
  const handle = async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0]
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    req.body = raw ? JSON.parse(raw) : {}
    req.path = urlPath
    req.get = (name) => req.headers[String(name).toLowerCase()]
    res.status = (code) => {
      res.statusCode = code
      return res
    }
    res.set = (name, value) => {
      res.setHeader(name, value)
      return res
    }
    res.cookie = (name, value, opts = {}) => {
      const parts = [`${name}=${value}`, `Path=${opts.path || '/'}`]
      if (opts.httpOnly) parts.push('HttpOnly')
      if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`)
      res.setHeader('Set-Cookie', parts.join('; '))
      return res
    }
    res.clearCookie = (name, opts = {}) => res.cookie(name, '', { ...opts })
    res.json = (payload) => {
      if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(payload))
      return res
    }
    res.send = (payload) => {
      res.end(payload)
      return res
    }
    const route = routes.find((r) => r.method === req.method && r.routePath === urlPath)
    if (route) {
      await runChain(route.handlers, req, res)
      return
    }
    const matchedMws = middlewares.filter((mw) => urlPath.startsWith(mw.prefix)).map((mw) => mw.fn)
    if (!(await runChain(matchedMws, req, res))) return
    if (req.method === 'GET' && urlPath === '/api/protected') {
      res.json({ ok: true })
      return
    }
    res.status(404).json({ error: 'Not found' })
  }
  return { app, handle }
}

describe('Vite dev server host allowlist and local auth proxy', () => {
  let apiServer
  let bus
  let authFile
  let server
  let baseUrl
  let vitePort
  let prevApiPort

  beforeAll(async () => {
    const { createOperatorAuth } = require('../../src/gateway/operator-auth')
    const { createRealtimeBus } = require('../../src/gateway/realtime-bus')
    const { readJSON, writeJSON } = require('../../src/shared-utils')

    authFile = path.join(os.tmpdir(), `vite-dev-auth-${process.pid}-${Date.now()}.json`)
    const { app, handle } = createMinimalApp()
    const auth = createOperatorAuth({ authFile, readJSON, writeJSON })
    auth.registerSessionRoutes(app)
    app.use('/api', auth.requireAuth)

    apiServer = http.createServer((req, res) => {
      handle(req, res).catch((err) => {
        res.statusCode = 500
        res.end(JSON.stringify({ error: err.message }))
      })
    })
    bus = createRealtimeBus({ httpServer: apiServer, authorize: auth.authorizeUpgrade })
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
    const apiPort = apiServer.address().port

    prevApiPort = process.env.VITE_API_PORT
    process.env.VITE_API_PORT = String(apiPort)
    server = await createServer({
      configFile: 'vite.config.js',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await server.listen()
    const address = server.httpServer.address()
    vitePort = address.port
    baseUrl = `http://127.0.0.1:${vitePort}`
  })

  afterAll(async () => {
    if (prevApiPort === undefined) delete process.env.VITE_API_PORT
    else process.env.VITE_API_PORT = prevApiPort
    await server?.close()
    await bus?.close()
    apiServer?.closeAllConnections?.()
    await new Promise((resolve) => (apiServer?.listening ? apiServer.close(resolve) : resolve()))
    if (authFile) fs.rmSync(authFile, { force: true })
  })

  it('blocks arbitrary hosts while allowing local and Tailscale MagicDNS hosts', async () => {
    const request = (host) => new Promise((resolve, reject) => {
      const req = http.get(baseUrl, { headers: { Host: host } }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
      req.on('error', reject)
    })

    const blocked = await request('attacker.example')
    expect(blocked).toBe(403)

    const localhost = await request('localhost')
    expect(localhost).toBe(200)

    const magicDns = await request('operator.tailnet.ts.net')
    expect(magicDns).toBe(200)
  })

  it('allows fresh-install operator password enrollment over the /api proxy without forwarding headers', async () => {
    const devOrigin = `http://localhost:${vitePort}`
    const devBase = `http://localhost:${vitePort}`

    const sessionRes = await fetch(`${devBase}/api/auth/session`)
    expect(sessionRes.status).toBe(200)
    expect(await sessionRes.json()).toEqual({
      authenticated: false,
      required: true,
      bootstrapRequired: true,
      bootstrapSecretRequired: false,
    })

    const enrollRes = await fetch(`${devBase}/api/auth/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: devOrigin },
      body: JSON.stringify({ password: 'vite-dev-password-1' }),
    })
    expect(enrollRes.status).toBe(200)
    const cookie = enrollRes.headers.get('set-cookie')?.split(';')[0]
    expect(cookie).toContain('critical_mass_operator=')

    const protectedRes = await fetch(`${devBase}/api/protected`, {
      headers: { Cookie: cookie, Origin: devOrigin },
    })
    expect(protectedRes.status).toBe(200)
    expect(await protectedRes.json()).toEqual({ ok: true })

    // Verify /realtime WebSocket upgrade succeeds through the same Vite proxy.
    const opened = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${vitePort}/realtime`, {
        headers: { Cookie: cookie, Origin: devOrigin },
      })
      ws.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(String(data))
        if (frame.t === 'open') {
          ws.close()
          resolve(frame)
        }
      })
      ws.addEventListener('error', () => reject(new Error('realtime upgrade failed')))
    })
    expect(opened.t).toBe('open')
  })

  it('stamps x-forwarded-for on /api proxy requests from non-loopback peers while leaving loopback peers untouched', async () => {
    const { EventEmitter } = await import('node:events')
    const { default: viteConfig } = await import('../vite.config.js')
    const { isLoopbackRequest } = require('../../src/gateway/operator-auth')
    const proxy = new EventEmitter()
    viteConfig.server.proxy['/api'].configure(proxy)

    const runProxyHook = (remoteAddress, initialHeaders = {}) => {
      const headers = { host: 'localhost:5571', origin: 'http://localhost:5571', ...initialHeaders }
      const proxyReq = { setHeader: (name, value) => { headers[name.toLowerCase()] = value } }
      proxy.emit('proxyReq', proxyReq, { socket: { remoteAddress } })
      return headers
    }

    // Direct loopback peer stays header-less and passes isLoopbackRequest.
    const localHeaders = runProxyHook('127.0.0.1')
    expect(localHeaders['x-forwarded-for']).toBeUndefined()
    expect(isLoopbackRequest({ headers: localHeaders, socket: { remoteAddress: '127.0.0.1' } })).toBe(true)

    // Loopback reverse proxy keeps its upstream forwarding header and fails isLoopbackRequest.
    const reverseProxiedHeaders = runProxyHook('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })
    expect(reverseProxiedHeaders['x-forwarded-for']).toBe('203.0.113.9')
    expect(isLoopbackRequest({ headers: reverseProxiedHeaders, socket: { remoteAddress: '127.0.0.1' } })).toBe(false)

    // Non-loopback LAN/Tailscale peer spoofing Host: localhost:5571 gets stamped and fails isLoopbackRequest.
    const lanHeaders = runProxyHook('::ffff:192.168.1.50', { 'x-forwarded-for': '127.0.0.1' })
    expect(lanHeaders['x-forwarded-for']).toBe('::ffff:192.168.1.50')
    expect(isLoopbackRequest({ headers: lanHeaders, socket: { remoteAddress: '127.0.0.1' } })).toBe(false)
  })
})
