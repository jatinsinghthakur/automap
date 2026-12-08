import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import https from 'node:https'
import dns from 'node:dns'

dns.setDefaultResultOrder('ipv4first')

const STICKY_COOKIE_NAME = 'vhgjtuufsm'
const POOL_NODES = [
  'rs1_upbhunaksha_gov_80',
  'rs3_upbhunaksha_gov_80',
  'rs2_upbhunaksha_gov_80',
]

const upstreamAgent = new https.Agent({
  keepAlive: false,
  family: 4,
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
  ciphers: 'DEFAULT@SECLEVEL=1',
  rejectUnauthorized: false,
})

const parseCookies = (rawCookie) => {
  if (!rawCookie) return []
  return rawCookie
    .split(';')
    .map(p => p.trim())
    .filter(p => p.includes('='))
    .map(p => {
      const idx = p.indexOf('=')
      return { name: p.slice(0, idx).trim(), value: p.slice(idx + 1).trim() }
    })
}

const buildCookieHeader = (baseCookies, stickyValue) => {
  const filtered = baseCookies.filter(c => c.name !== STICKY_COOKIE_NAME)
  if (stickyValue) filtered.push({ name: STICKY_COOKIE_NAME, value: stickyValue })
  return filtered.map(c => `${c.name}=${c.value}`).join('; ')
}

const getCandidates = (baseCookies) => {
  const existing = baseCookies.find(c => c.name === STICKY_COOKIE_NAME)?.value
  const list = []
  if (existing) list.push(existing)
  for (const node of POOL_NODES) {
    if (!list.includes(node)) list.push(node)
  }
  list.push(null)
  return list
}

const rewriteSetCookieForLocal = (rawCookie) => {
  const parts = rawCookie.split(';').map(p => p.trim()).filter(Boolean)
  if (parts.length === 0 || !parts[0].includes('=')) return null
  const [nameValue, ...attrs] = parts
  const kept = attrs.filter((attr) => {
    const lower = attr.toLowerCase()
    return (
      !lower.startsWith('domain=') &&
      !lower.startsWith('path=') &&
      !lower.startsWith('samesite=') &&
      lower !== 'secure'
    )
  })
  kept.push('Path=/', 'SameSite=Lax')
  return [nameValue, ...kept].join('; ')
}

const sendUpstream = (subPath, method, headers, body, timeoutMs = 4500) => {
  return new Promise((resolve, reject) => {
    let settled = false
    let proxyReq
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const err = new Error(`Upstream timed out after ${timeoutMs}ms`)
      if (proxyReq) proxyReq.destroy(err)
      reject(err)
    }, timeoutMs)

    proxyReq = https.request({
      hostname: 'upbhunaksha.gov.in',
      port: 443,
      path: subPath,
      method,
      agent: upstreamAgent,
      headers,
    }, (proxyRes) => {
      const chunks = []
      proxyRes.on('data', c => chunks.push(c))
      proxyRes.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          statusCode: proxyRes.statusCode || 502,
          headers: proxyRes.headers,
          body: Buffer.concat(chunks),
        })
      })
      proxyRes.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
    })

    proxyReq.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    if (body.length > 0) proxyReq.write(body)
    proxyReq.end()
  })
}

const bhuNakshaProxyPlugin = () => ({
  name: 'bhunaksha-proxy',
  configureServer(server) {
    server.middlewares.use('/bhunakshaserver', (req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', async () => {
        const body = Buffer.concat(chunks)
        const subPath = req.url.startsWith('/bhunakshaserver')
          ? req.url
          : `/bhunakshaserver${req.url.startsWith('/') ? '' : '/'}${req.url}`

        const baseCookies = parseCookies(req.headers.cookie || '')
        const candidates = getCandidates(baseCookies)

        let chosen = null
        let chosenSticky = null
        let lastError = null

        for (const stickyValue of candidates) {
          const proxyHeaders = {
            'host': 'upbhunaksha.gov.in',
            'origin': 'https://upbhunaksha.gov.in',
            'referer': 'https://upbhunaksha.gov.in/home',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'accept': req.headers['accept'] || 'application/json, text/plain, */*',
            'accept-encoding': 'identity',
            'connection': 'close',
            'content-type': req.headers['content-type'] || 'application/x-www-form-urlencoded',
          }
          const cookieHeader = buildCookieHeader(baseCookies, stickyValue)
          if (cookieHeader) proxyHeaders['cookie'] = cookieHeader
          if (body.length > 0) proxyHeaders['content-length'] = body.length

          try {
            const resp = await sendUpstream(subPath, req.method, proxyHeaders, body)
            chosen = resp
            if (resp.statusCode < 500) {
              chosenSticky = stickyValue
              break
            }
          } catch (err) {
            lastError = err
          }
        }

        if (!chosen) {
          console.error('[Proxy Error]:', lastError?.message, 'for path:', subPath)
          if (!res.headersSent) {
            res.statusCode = 502
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'Proxy Gateway Error', details: lastError?.message }))
          }
          return
        }

        const respHeaders = { ...chosen.headers }
        delete respHeaders['content-length']
        delete respHeaders['transfer-encoding']

        if (chosen.statusCode < 500) {
          const rewritten = Array.isArray(respHeaders['set-cookie'])
            ? respHeaders['set-cookie'].map(rewriteSetCookieForLocal).filter(Boolean)
            : []
          if (!rewritten.some(c => c.startsWith(`${STICKY_COOKIE_NAME}=`)) && chosenSticky) {
            rewritten.push(`${STICKY_COOKIE_NAME}=${chosenSticky}; Path=/; SameSite=Lax`)
          }
          if (rewritten.length > 0) {
            respHeaders['set-cookie'] = rewritten
          } else {
            delete respHeaders['set-cookie']
          }
        } else {
          delete respHeaders['set-cookie']
        }

        res.writeHead(chosen.statusCode, respHeaders)
        res.end(chosen.body)
      })
    })
  }
})

export default defineConfig({
  plugins: [react(), bhuNakshaProxyPlugin()],
  server: {
    port: 5173
  }
})
