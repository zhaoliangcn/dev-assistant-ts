import type { RequestHandler } from 'express'
import { log } from '../utils/logger.js'

/**
 * 本机访问守卫：Host / Origin 校验（对齐 dev-assistant-rs `src/web/guard.rs`）。
 *
 * 背景：Web 服务无鉴权，仅绑定 127.0.0.1 不足以阻止恶意网页发起跨站请求
 * （WebSocket 升级不受 CORS 约束），也无法阻止 DNS rebinding。
 * 本模块校验每个 HTTP 请求与 WS 握手的 Host / Origin 主机名：
 * - Host 必须存在且在允许列表内（回环名 + 显式绑定的非通配地址）
 * - Origin 存在时（浏览器跨站请求/WS 握手必带）主机名也必须在允许列表内；
 *   `Origin: null`（sandboxed iframe / file: 页面）一律拒绝
 *
 * 非浏览器本机客户端（curl 等）通常不带 Origin、Host 为回环地址，正常放行。
 * 这不是 token 级鉴权；同机恶意进程不在威胁模型内。
 */

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']

/** 按绑定地址构建允许的主机名列表（通配地址不加入，保持仅回环可用的安全默认） */
export function buildAllowedHosts(bindHost: string): string[] {
  const allowed = [...LOOPBACK_HOSTS]
  const h = bindHost.trim().toLowerCase()
  if (h && h !== '0.0.0.0' && h !== '::' && !allowed.includes(h)) allowed.push(h)
  return allowed
}

/**
 * 从 `host[:port]`、`[v6]:port`、`scheme://host[:port]/...` 中提取主机名（小写）。
 * 畸形输入返回 undefined，调用方必须拒绝（fail-closed）。
 */
export function extractHostname(value: string | undefined): string | undefined {
  if (!value) return undefined
  const lower = value.trim().toLowerCase()
  if (!lower) return undefined
  // sandboxed iframe / file: 页面的 Origin 序列化为 "null"，永远不可信
  if (lower === 'null') return undefined
  const schemeIdx = lower.indexOf('://')
  const authority = schemeIdx === -1 ? lower : lower.slice(schemeIdx + 3)
  const hostPort = authority.split('/')[0] ?? ''
  if (!hostPort) return undefined

  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']')
    if (end <= 1) return undefined
    const after = hostPort.slice(end + 1)
    if (after !== '' && !(after.startsWith(':') && /^\d+$/.test(after.slice(1)))) return undefined
    return hostPort.slice(1, end)
  }

  const colon = hostPort.lastIndexOf(':')
  if (colon === -1) return hostPort
  const host = hostPort.slice(0, colon)
  const port = hostPort.slice(colon + 1)
  if (!host || host.includes(':') || !/^\d+$/.test(port)) return undefined
  return host
}

export type GuardResult = { ok: true } | { ok: false; reason: string }

/** 校验 Host / Origin 是否在允许列表内 */
export function checkRequestOrigin(
  headers: { host?: string; origin?: string },
  allowed: string[],
): GuardResult {
  const hostname = extractHostname(headers.host)
  if (!hostname) return { ok: false, reason: '缺少或非法的 Host 头' }
  if (!allowed.includes(hostname)) return { ok: false, reason: `Host 不在允许列表: ${hostname}` }

  if (headers.origin !== undefined) {
    const originHost = extractHostname(headers.origin)
    if (!originHost) return { ok: false, reason: '缺少或非法的 Origin 头' }
    if (!allowed.includes(originHost)) {
      return { ok: false, reason: `Origin 不在允许列表: ${originHost}` }
    }
  }
  return { ok: true }
}

/** Express 中间件：拒绝不在允许列表内的 Host / Origin */
export function hostOriginGuard(allowed: string[]): RequestHandler {
  return (req, res, next) => {
    const result = checkRequestOrigin(
      { host: req.headers.host, origin: req.headers.origin },
      allowed,
    )
    if (!result.ok) {
      log.warn('Web 请求被拒绝（Host/Origin 守卫）', {
        reason: result.reason,
        method: req.method,
        path: req.path,
      })
      res.status(403).json({ error: 'forbidden' })
      return
    }
    next()
  }
}
