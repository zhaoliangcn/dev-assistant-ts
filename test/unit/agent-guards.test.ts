import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Agent, type AgentEvent } from '../../src/agent/agent.js'
import { ToolRegistry } from '../../src/tools/registry.js'
import { ApprovalManager } from '../../src/security/approval.js'
import { SessionStore } from '../../src/persist/session-store.js'
import { HookManager } from '../../src/hooks/manager.js'
import type { LlmClient } from '../../src/llm/client.js'
import type { LlmStreamEvent, ToolCall } from '../../src/llm/models.js'
import type { ToolHandler, ToolResult } from '../../src/tools/registry.js'
import type { ToolSpec } from '../../src/tools/spec.js'

/**
 * Agent 运行时守卫：
 * - 空流（EOF 无文本无工具调用）不能被当作成功空回复
 * - pre-tool hook 输出 DENY 必须阻断工具执行
 */

let dir: string
let store: SessionStore

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'dev-assistant-guards-'))
  store = new SessionStore(dir)
})

afterAll(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function fakeLlm(turns: LlmStreamEvent[][]): LlmClient {
  let index = 0
  return {
    async *callStream(): AsyncGenerator<LlmStreamEvent> {
      const events = turns[Math.min(index, turns.length - 1)] ?? []
      index += 1
      for (const ev of events) yield ev
    },
  } as unknown as LlmClient
}

function toolCallTurn(call: ToolCall): LlmStreamEvent[] {
  return [{ kind: 'toolCallDelta', index: 0, call }, { kind: 'done' }]
}

function textTurn(text: string): LlmStreamEvent[] {
  return [{ kind: 'chunk', content: text }, { kind: 'done' }]
}

function makeAgent(llm: LlmClient, hooks?: HookManager, onEvent?: (e: AgentEvent) => void): {
  agent: Agent
  calls: () => number
} {
  const tools = new ToolRegistry()
  let calls = 0
  const spec: ToolSpec = {
    name: 'fake_tool',
    description: '测试工具',
    parameters: { type: 'object', properties: {} },
    dangerLevel: 'low',
    skipSecurity: true,
  }
  const handler: ToolHandler = async (): Promise<ToolResult> => {
    calls += 1
    return { success: true, content: '工具已执行', restartRequested: false }
  }
  tools.register(spec, handler)

  const agent = new Agent({
    llm,
    tools,
    sessionStore: store,
    approval: new ApprovalManager(async () => true),
    hooks,
    workingDir: dir,
    maxIterations: 3,
    systemPrompt: 'SYS',
    onEvent,
  })
  return { agent, calls: () => calls }
}

describe('空流守卫', () => {
  it('无文本且无工具调用 → success=false，不写入空 assistant 消息', async () => {
    const { agent } = makeAgent(fakeLlm([[{ kind: 'done' }]]))
    const result = await agent.run('说点什么')
    expect(result.success).toBe(false)
    expect(result.message).toContain('空响应')
    expect(agent.getContext().toMessages().some((m) => m.role === 'assistant')).toBe(false)
  })
})

describe('pre-tool hook DENY', () => {
  it('DENY 输出阻断工具执行，并把阻断结果回注上下文', async () => {
    const hooks = new HookManager()
    hooks.setHooks([{ name: 'deny-block', event: 'pre-tool', command: 'echo "DENY: 不允许执行"' }])
    const events: AgentEvent[] = []
    const { agent, calls } = makeAgent(
      fakeLlm([
        toolCallTurn({ id: 'c1', function: { name: 'fake_tool', arguments: '{}' } }),
        textTurn('好的，已跳过'),
      ]),
      hooks,
      (e) => events.push(e),
    )

    const result = await agent.run('执行工具')
    expect(result.success).toBe(true)
    expect(result.message).toBe('好的，已跳过')
    // 工具 handler 未被调用
    expect(calls()).toBe(0)

    const toolResult = events.find((e) => e.kind === 'toolResult')
    expect(toolResult).toBeDefined()
    if (toolResult?.kind === 'toolResult') {
      expect(toolResult.result.success).toBe(false)
      expect(toolResult.result.content).toContain('pre-tool hook 阻断: 不允许执行')
    }
    expect(agent.getContext().toMessages().some((m) => m.role === 'tool')).toBe(true)
  })
})
