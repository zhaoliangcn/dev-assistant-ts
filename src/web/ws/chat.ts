import { WebSocketServer, WebSocket, type RawData, type ServerOptions } from 'ws'
import type { IncomingMessage, Server } from 'node:http'
import { agentEventToWsEvent, finalAssistantEvent, type ClientMessage, type ServerEvent } from './events.js'
import { checkRequestOrigin } from '../guard.js'
import { log } from '../../utils/logger.js'
import { isAppError } from '../../utils/error.js'

/**
 * /ws/chat 处理器（对齐设计文档 12.2）。
 *
 * 每个 WS 连接对应一个"客户端视角"：
 * - 连接即推 session_ready（sessionId 为当前会话）
 * - user_message → app.run（Agent 事件流式映射为 WS 事件；完成后推 assistant_message + done）
 * - cancel → 中止当前运行（Agent 在下一工具边界 / 在途 LLM 请求处生效）
 * - 并发 user_message：前一个未完成时拒绝（busy 提示），避免上下文竞争
 * - 连接断开时若该连接持有运行权，中止在途任务
 */

export interface ChatAppHandle {
  run(message: string): Promise<{ success: boolean; message: string }>
  sessionId: string
  setOnEvent(cb: (event: unknown) => void): void
  /** 请求中止当前运行；返回是否确有在途运行 */
  cancel?(): boolean
}

export interface ChatWsHandlerOptions {
  /** 取当前 App 句柄（支持热重建） */
  getApp: () => ChatAppHandle
  /** 允许的 Host/Origin 主机名；提供时校验 WS 握手（防跨站连接） */
  allowedHosts?: string[]
}

interface ClientState {
  running: boolean
  messageId: string
}

interface Runtime {
  /** 当前持有运行权的连接（同一时刻只允许一个 Agent 运行） */
  activeRunner: WebSocket | null
  /** 当前运行的事件出口（只发往发起运行的连接） */
  sink: ((event: unknown) => void) | undefined
}

function send(ws: WebSocket, event: ServerEvent): void {
  if (ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify(event))
}

export function setupChatWs(server: Server, opts: ChatWsHandlerOptions): WebSocketServer {
  const wsOptions: ServerOptions = { server, path: '/ws/chat' }
  if (opts.allowedHosts) {
    const allowed = opts.allowedHosts
    wsOptions.verifyClient = (info, done) => {
      const result = checkRequestOrigin(
        { host: info.req.headers.host, origin: info.req.headers.origin },
        allowed,
      )
      if (!result.ok) {
        log.warn('WS 握手被拒绝（Host/Origin 守卫）', { reason: result.reason })
        done(false, 403, 'Forbidden')
        return
      }
      done(true)
    }
  }

  const wss = new WebSocketServer(wsOptions)
  const states = new Map<WebSocket, ClientState>()
  const runtime: Runtime = { activeRunner: null, sink: undefined }

  // 全局事件槽位只安装一次，按当前运行连接分发：
  // 同进程多标签页/多客户端时，A 的流式事件不会再被 B 覆盖后串到 B。
  opts.getApp().setOnEvent((event) => {
    runtime.sink?.(event)
  })

  wss.on('connection', (ws, _req: IncomingMessage) => {
    states.set(ws, { running: false, messageId: '0' })
    log.debug('WS 客户端连接', { total: wss.clients.size })

    send(ws, { type: 'session_ready', sessionId: opts.getApp().sessionId })

    ws.on('message', (data) => {
      void handleMessage(ws, states, data, opts, runtime)
    })
    ws.on('close', () => {
      states.delete(ws)
      // 连接断开时中止在途运行，避免后端继续空跑并占用 Agent
      if (runtime.activeRunner === ws) {
        runtime.activeRunner = null
        runtime.sink = undefined
        opts.getApp().cancel?.()
      }
      log.debug('WS 客户端断开', { total: wss.clients.size })
    })
  })

  return wss
}

async function handleMessage(
  ws: WebSocket,
  states: Map<WebSocket, ClientState>,
  data: RawData,
  opts: ChatWsHandlerOptions,
  runtime: Runtime,
): Promise<void> {
  const state = states.get(ws)
  const app = opts.getApp()
  if (!state || !app) return

  let text: string
  if (Buffer.isBuffer(data)) text = data.toString('utf8')
  else if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8')
  else text = Buffer.from(data).toString('utf8')

  let msg: ClientMessage
  try {
    msg = JSON.parse(text) as ClientMessage
  } catch {
    send(ws, { type: 'error', content: 'WS 消息不是合法 JSON' })
    return
  }

  if (msg.type === 'cancel') {
    // 只允许发起运行的连接取消，防止其他客户端/页面误中止
    if (runtime.activeRunner !== ws) {
      send(ws, { type: 'status', content: '当前没有由本连接发起的任务' })
      return
    }
    const cancelled = app.cancel?.() ?? false
    send(ws, {
      type: 'status',
      content: cancelled ? '已请求取消，将在下一工具边界生效' : '当前没有运行中的任务',
    })
    return
  }

  if (msg.type !== 'user_message') return

  if (state.running) {
    send(ws, { type: 'error', content: '当前任务仍在运行，请先等待完成或发送 cancel' })
    return
  }
  const content = (msg.content ?? '').trim()
  if (!content) {
    send(ws, { type: 'error', content: 'user_message 内容为空' })
    return
  }

  state.running = true
  state.messageId = String(Number(state.messageId) + 1)
  const messageId = state.messageId

  // Agent 事件 → WS 流式推送（ctx 对象内部累积 assistantSoFar）
  const streamCtx = { assistantSoFar: '' }
  runtime.activeRunner = ws
  runtime.sink = (event) => {
    const wsEvent = agentEventToWsEvent(event as never, streamCtx)
    if (wsEvent) send(ws, wsEvent)
  }

  try {
    const result = await app.run(content)
    for (const ev of finalAssistantEvent(result.message, messageId)) {
      send(ws, ev)
    }
  } catch (e) {
    const detail = isAppError(e) ? e.message : e instanceof Error ? e.message : String(e)
    send(ws, { type: 'error', content: detail })
    send(ws, { type: 'done', messageId })
  } finally {
    state.running = false
    if (runtime.activeRunner === ws) {
      runtime.activeRunner = null
      runtime.sink = undefined
    }
  }
}
