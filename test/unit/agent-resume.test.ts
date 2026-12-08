import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Agent } from '../../src/agent/agent.js'
import { ToolRegistry } from '../../src/tools/registry.js'
import { ApprovalManager } from '../../src/security/approval.js'
import { SessionStore } from '../../src/persist/session-store.js'
import type { SessionEvent } from '../../src/persist/events.js'
import type { LlmClient } from '../../src/llm/client.js'
import type { LlmMessage } from '../../src/llm/models.js'

/**
 * 会话恢复（--resume）与运行中止：
 * - replaySessionEvents：把持久化事件重建为上下文（工具调用成对、压缩边界、重启重置）
 * - abortCurrent：中止在途 LLM 请求并在结束后复位
 */

let dir: string
let store: SessionStore

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'dev-assistant-resume-'))
  store = new SessionStore(dir)
})

afterAll(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function ev(partial: Record<string, unknown>): SessionEvent {
  return { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'sess', ...partial } as SessionEvent
}

function makeAgent(resumeEvents: SessionEvent[] = [], llm?: LlmClient): Agent {
  return new Agent({
    llm: llm ?? ({} as LlmClient),
    tools: new ToolRegistry(),
    sessionStore: store,
    approval: new ApprovalManager(async () => true),
    workingDir: dir,
    systemPrompt: 'SYS-PROMPT',
    resumeEvents,
  })
}

function messages(agent: Agent): LlmMessage[] {
  return agent.getContext().toMessages()
}

describe('resume 上下文回放', () => {
  it('用户/助手消息按顺序恢复', () => {
    const agent = makeAgent([
      ev({ type: 'user_message', content: '你好' }),
      ev({ type: 'assistant_message', content: '在的' }),
      ev({ type: 'user_message', content: '读一下文件' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在的' },
      { role: 'user', content: '读一下文件' },
    ])
  })

  it('工具调用轮恢复为 assistant(toolCalls) + tool 结果', () => {
    const agent = makeAgent([
      ev({ type: 'user_message', content: '看下目录' }),
      ev({ type: 'tool_call_request', toolCallId: 'call_1', name: 'list_directory', arguments: { path: '.' } }),
      ev({ type: 'tool_result', toolCallId: 'call_1', name: 'list_directory', success: true, content: 'a.txt' }),
      ev({ type: 'assistant_message', content: '目录里有 a.txt' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '看下目录' },
      {
        role: 'assistant',
        content: undefined,
        toolCalls: [
          { id: 'call_1', function: { name: 'list_directory', arguments: '{"path":"."}' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', content: 'a.txt' },
      { role: 'assistant', content: '目录里有 a.txt' },
    ])
  })

  it('工具轮被中断（请求无结果）→ 丢弃工具上下文只保留文本', () => {
    const agent = makeAgent([
      ev({ type: 'user_message', content: '写文件' }),
      ev({ type: 'assistant_message', content: '我来写' }),
      ev({ type: 'tool_call_request', toolCallId: 'call_x', name: 'write_file', arguments: { path: 'a.txt' } }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '写文件' },
      { role: 'assistant', content: '我来写' },
    ])
  })

  it('从最后一次上下文压缩之后开始回放', () => {
    const agent = makeAgent([
      ev({ type: 'user_message', content: '旧消息' }),
      ev({ type: 'assistant_message', content: '旧回复' }),
      ev({ type: 'context_compression', beforeTokens: 9000, afterTokens: 2000 }),
      ev({ type: 'user_message', content: '压缩后的问题' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '压缩后的问题' },
    ])
  })

  it('会话重启事件清除此前上下文', () => {
    const agent = makeAgent([
      ev({ type: 'user_message', content: '重启前' }),
      ev({ type: 'system_message', content: '会话重启: 上下文已重置（restart 工具）' }),
      ev({ type: 'user_message', content: '重启后' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '重启后' },
    ])
  })

  it('丢弃首个 user 之前的孤立 assistant 消息（压缩/中断边界）', () => {
    const agent = makeAgent([
      ev({ type: 'assistant_message', content: '孤儿回复' }),
      ev({ type: 'user_message', content: '新问题' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'user', content: '新问题' },
    ])
  })

  it('非 system_message 的注入内容保留为 system 消息', () => {
    const agent = makeAgent([
      ev({ type: 'system_message', content: '[hooks] 注入的提醒' }),
      ev({ type: 'user_message', content: '你好' }),
    ])
    expect(messages(agent)).toEqual([
      { role: 'system', content: 'SYS-PROMPT' },
      { role: 'system', content: '[hooks] 注入的提醒' },
      { role: 'user', content: '你好' },
    ])
  })
})

describe('abortCurrent', () => {
  it('运行中中止在途 LLM 请求，结束后复位', async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => (markStarted = resolve))

    const llm = {
      async *callStream(
        _messages: LlmMessage[],
        _schemas: unknown,
        signal: AbortSignal,
      ): AsyncGenerator<never> {
        markStarted()
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('已取消'))
            return
          }
          signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
        })
      },
    } as unknown as LlmClient

    const agent = makeAgent([], llm)
    expect(agent.abortCurrent()).toBe(false)

    const running = agent.run('开始')
    await started
    expect(agent.isRunning).toBe(true)
    expect(agent.abortCurrent()).toBe(true)

    const result = await running
    expect(result.success).toBe(false)
    expect(result.message).toContain('LLM 流中断')
    expect(agent.isRunning).toBe(false)
    expect(agent.abortCurrent()).toBe(false)
  })
})
