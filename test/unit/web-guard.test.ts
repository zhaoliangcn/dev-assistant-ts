import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { buildAllowedHosts, checkRequestOrigin, extractHostname } from '../../src/web/guard.js'
import { startWeb, type WebServerHandle } from '../../src/web/server.js'
import type { App } from '../../src/app.js'

/**
 * Web Host/Origin 守卫（对齐 Rust `web/guard.rs`）：
 * 单元覆盖主机名解析与判定，集成覆盖 HTTP 403 / CORS 回显 / WS 握手拒绝。
 */

describe('extractHostname', () => {
  it.each([
    ['127.0.0.1:8080', '127.0.0.1'],
    ['localhost', 'localhost'],
    ['LOCALHOST:5173', 'localhost'],
    ['http://localhost:5173', 'localhost'],
    ['https://127.0.0.1:443/api/x?y=1', '127.0.0.1'],
    ['[::1]:8080', '::1'],
    ['[::1]', '::1'],
  ])('%s → %s', (input, expected) => {
    expect(extractHostname(input)).toBe(expected)
  })

  it.each(['', '   ', undefined, 'null', 'file://', 'http://', 'evil.com:abc', '[::1', 'host:1:2'])(
    '畸形输入 %j → undefined',
    (input) => {
      expect(extractHostname(input)).toBeUndefined()
    },
  )
})

describe('buildAllowedHosts', () => {
  it('回环绑定：包含 localhost / 127.0.0.1 / ::1', () => {
    expect(buildAllowedHosts('127.0.0.1')).toEqual(['localhost', '127.0.0.1', '::1'])
  })

  it('通配绑定不加入 0.0.0.0 / ::，保持仅回环可用', () => {
    expect(buildAllowedHosts('0.0.0.0')).not.toContain('0.0.0.0')
    expect(buildAllowedHosts('::')).not.toContain('::')
  })

  it('显式绑定具体地址时加入该地址', () => {
    expect(buildAllowedHosts('192.168.1.5')).toContain('192.168.1.5')
  })
})

describe('checkRequestOrigin', () => {
  const allowed = buildAllowedHosts('127.0.0.1')

  it('无 Origin + 回环 Host → 放行（curl 等非浏览器客户端）', () => {
    expect(checkRequestOrigin({ host: '127.0.0.1:8080' }, allowed)).toEqual({ ok: true })
  })

  it('缺少 Host → 拒绝', () => {
    expect(checkRequestOrigin({}, allowed).ok).toBe(false)
  })

  it('Host 不在允许列表 → 拒绝', () => {
    const r = checkRequestOrigin({ host: 'evil.example:8080' }, allowed)
    expect(r.ok).toBe(false)
  })

  it('跨站 Origin → 拒绝', () => {
    const r = checkRequestOrigin({ host: '127.0.0.1:8080', origin: 'http://evil.example' }, allowed)
    expect(r).toEqual({ ok: false, reason: 'Origin 不在允许列表: evil.example' })
  })

  it('Origin: null → 拒绝', () => {
    expect(checkRequestOrigin({ host: '127.0.0.1:8080', origin: 'null' }, allowed).ok).toBe(false)
  })

  it('本机不同端口的 Origin → 放行（嵌入/开发前端场景）', () => {
    expect(
      checkRequestOrigin({ host: '127.0.0.1:8080', origin: 'http://localhost:5173' }, allowed),
    ).toEqual({ ok: true })
  })
})

describe('HTTP / WS 集成', () => {
  let dir: string
  let handle: WebServerHandle

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'dev-assistant-guard-'))
    const app = {
      workingDir: dir,
      sessionId: 'sess-guard',
      approval: { isDisabled: () => false },
      tools: { listNames: () => [] },
      memory: { size: 0 },
      scheduler: { isRunning: false },
      llm: { activeConfig: () => ({ name: 'm' }), setActiveByName: () => undefined },
      run: async () => ({ success: true, message: '' }),
      setOnEvent: () => undefined,
      abortCurrent: () => false,
    } as unknown as App
    handle = await startWeb({ app, port: 0 })
  })

  afterAll(async () => {
    await handle.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('跨站 Origin 的 HTTP 请求 → 403 forbidden', async () => {
    const res = await fetch(`${handle.url}/api/status`, {
      headers: { origin: 'http://evil.example' },
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'forbidden' })
  })

  it('本机 Origin → 200 且回显该 Origin（不再使用 *）', async () => {
    const res = await fetch(`${handle.url}/api/status`, {
      headers: { origin: 'http://localhost:5173' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    expect(res.headers.get('vary')).toBe('Origin')
  })

  it('跨站 Origin 的 WS 握手 → 拒绝连接', async () => {
    const ws = new WebSocket(handle.url.replace('http://', 'ws://') + '/ws/chat', {
      origin: 'http://evil.example',
    })
    const outcome = await new Promise<string>((resolve) => {
      ws.once('open', () => {
        ws.close()
        resolve('open')
      })
      ws.once('error', () => resolve('error'))
      ws.once('unexpected-response', () => resolve('error'))
    })
    expect(outcome).toBe('error')
  })

  it('本机 Origin 的 WS 握手 → 正常连接并收到 session_ready', async () => {
    const ws = new WebSocket(handle.url.replace('http://', 'ws://') + '/ws/chat', {
      origin: 'http://localhost:5173',
    })
    const first = await new Promise<string>((resolve, reject) => {
      ws.once('message', (data) => resolve(String(data)))
      ws.once('error', reject)
    })
    expect(JSON.parse(first)).toEqual({ type: 'session_ready', sessionId: 'sess-guard' })
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve())
      ws.close()
    })
  })
})
