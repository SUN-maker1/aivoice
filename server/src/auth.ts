// 访问口令鉴权：与 ios/main.py 的 AccessAuth 中间件行为对齐。
// 所有 /api/* 都要带口令（X-Access-Token 头优先，兼容 ?token= 查询参数）；
// 例外：/api/pair/join、/api/pair/poll（配对前两步公开）、/api/preview/*（token 在路径段里，路由自校验）。
// 主口令或任一已信任设备的令牌都算通过；设备令牌由配对流程签发，只存 sha256，可随时吊销。
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context, Next } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { ConfigStore } from './config.js'
import { loadConfig } from './config.js'

const PUBLIC_PATHS = new Set(['/api/pair/join', '/api/pair/poll'])
const AUTH_ERROR = '需要访问口令（服务端启动日志或设置页可查看）'

export function tokenOk(store: ConfigStore, token: string): boolean {
  token = (token || '').trim()
  if (!token) return false
  const cfg = loadConfig(store)
  const main = (cfg.access_token || '').trim()
  if (main && safeEqual(token, main)) return true
  // 设备令牌：config.pair_devices 里只存哈希，吊销即删条目，令牌立刻失效
  const digest = createHash('sha256').update(token).digest('hex')
  for (const dev of cfg.pair_devices || []) {
    if (!dev || typeof dev !== 'object') continue
    const sha = String((dev as Record<string, any>).token_sha || '')
    if (sha && safeEqual(digest, sha)) return true
  }
  return false
}

/** 定长比较，避免按长度/逐字符泄露口令；长度不等直接 false */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
  } catch {
    return false
  }
}

export function extractToken(c: Context): string {
  const header = c.req.header('X-Access-Token') || ''
  if (header.trim()) return header.trim()
  return (c.req.query('token') || '').trim()
}

export function masterTokenOk(store: ConfigStore, token: string): boolean {
  const main = (loadConfig(store).access_token || '').trim()
  return !!main && safeEqual(String(token || '').trim(), main)
}

function isLoopbackHostname(h: string): boolean {
  const clean = String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return clean === 'localhost' || clean === '::1' || clean.startsWith('127.')
}

/** 本机可信回环判定：socket 真实来源 IP 为回环 + Host 为回环域名 + Origin 为空或回环 + 非跨站 Sec-Fetch。
 *  四层同时满足才免口令，防局域网伪造 Host 与恶意网页 DNS rebinding / CSRF 借本机白名单。 */
export function isLocalTrustedRequest(c: Context): boolean {
  if (!isLoopbackHostname(c.req.header('host') || '')) return false
  const origin = String(c.req.header('origin') || '').trim()
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false
    } catch {
      return false
    }
  }
  if (String(c.req.header('sec-fetch-site') || '').toLowerCase() === 'cross-site') return false
  try {
    const info = getConnInfo(c)
    const addr = String(info?.remote?.address || '').trim().toLowerCase()
    return addr === '::1' || addr.startsWith('127.') || addr === '::ffff:127.0.0.1' || addr.startsWith('::ffff:127.')
  } catch {
    return false
  }
}

export function isMasterRequest(store: ConfigStore, c: Context): boolean {
  if (!extractToken(c).trim() && ((c as any).get?.('localTrusted') === true || isLocalTrustedRequest(c))) return true
  return masterTokenOk(store, extractToken(c))
}

export function createAuthMiddleware(store: ConfigStore) {
  return async (c: Context, next: Next) => {
    const path = new URL(c.req.url).pathname
    if (path.startsWith('/api/')) {
      // 仅未显式携带口令的本机回环请求自动视同主权限；显式设备令牌仍保持非主身份不被回环提权
      if (!extractToken(c).trim() && isLocalTrustedRequest(c)) {
        c.set('localTrusted', true)
        return next()
      }
      if (PUBLIC_PATHS.has(path) || path.startsWith('/api/preview/')) {
        return next()
      }
      if (!tokenOk(store, extractToken(c))) {
        return c.json({ ok: false, error: AUTH_ERROR }, 401)
      }
    }
    return next()
  }
}
