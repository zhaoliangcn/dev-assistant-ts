import { describe, expect, it } from 'vitest'
import {
  buildSystemPrompt,
  envInfoBlock,
  subagentInstructions,
  type PromptContext,
} from '../../src/prompt.js'
import type { EnvInfo } from '../../src/env-info.js'

/**
 * system prompt（src/prompt.ts）单测：
 * 锁定对齐 dev-assistant-rs 的提示词结构（铁律 / 执行循环 / 工作模式 / 提问 / 记忆沉淀等），
 * 以及运行环境注入、审批开关与可选小节。
 */

const baseCtx: PromptContext = {
  workingDir: '/tmp/project',
  platform: 'darwin',
}

const env: EnvInfo = {
  platform: 'darwin',
  arch: 'arm64',
  osRelease: '23.0.0',
  nodeVersion: 'v20.11.0',
  shell: '/bin/zsh',
  isTTY: true,
}

describe('buildSystemPrompt 基础结构', () => {
  it('包含身份、工作目录与核心章节', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('dev-assistant')
    expect(prompt).toContain('/tmp/project')
    for (const section of ['核心原则', '执行循环', '工作模式', '特殊工具说明', '输出规范']) {
      expect(prompt).toContain(section)
    }
  })

  it('可选小节缺省时不渲染', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).not.toContain('## 运行环境')
    expect(prompt).not.toContain('## 可用技能')
    expect(prompt).not.toContain('## 项目记忆')
    expect(prompt).not.toContain('## 补充指令')
  })
})

describe('铁律与安全策略', () => {
  it('铁律与建议分区', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('铁律（永远遵守）')
    expect(prompt).toContain('不可违背')
    expect(prompt).toContain('其余小节为工作方式建议')
    expect(prompt).toContain('不读构建产物')
    expect(prompt).toContain('node_modules/')
  })

  it('破坏性操作安全与多步清单', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('删除先备份')
    expect(prompt).toContain('小批量改动')
    expect(prompt).toContain('步骤清单')
  })
})

describe('执行循环与工作模式', () => {
  it('显式迭代循环，禁止未确认结果就假设成功', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('执行循环')
    expect(prompt).toContain('迭代')
    expect(prompt).toContain('没拿到工具结果前不要假设成功')
  })

  it('Agent / Plan / Ask 三模式', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('Agent（默认）')
    expect(prompt).toContain('Plan')
    expect(prompt).toContain('Ask')
    expect(prompt).toContain('不要未确认就改文件')
  })
})

describe('提问、结果纪律与记忆沉淀', () => {
  it('何时提问', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('何时提问')
    expect(prompt).toContain('选项式提问')
  })

  it('summary 自洽可读且携带证据', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('自洽可读')
    expect(prompt).toContain('不要只写')
    expect(prompt).toContain('finish(message=')
  })

  it('记忆沉淀引用 kb_store 且预算工具入特殊说明', () => {
    const prompt = buildSystemPrompt(baseCtx)
    expect(prompt).toContain('记忆沉淀')
    expect(prompt).toContain('kb_store')
    expect(prompt).toContain('context_budget/compress_context/save_summary')
  })
})

describe('运行环境与审批开关', () => {
  it('传入 env 时渲染运行环境小节', () => {
    const prompt = buildSystemPrompt({ ...baseCtx, env })
    expect(prompt).toContain('## 运行环境')
    expect(prompt).toContain('zsh')
    expect(prompt).toContain('v20.11.0')
  })

  it('envInfoBlock 复用环境渲染', () => {
    const block = envInfoBlock(env)
    expect(block).toContain('## 运行环境')
    expect(block).toContain('darwin/arm64')
  })

  it('默认渲染审批机制，approvalEnabled=false 时省略', () => {
    expect(buildSystemPrompt(baseCtx)).toContain('## 审批机制')
    const noApproval = buildSystemPrompt({ ...baseCtx, approvalEnabled: false })
    expect(noApproval).not.toContain('## 审批机制')
  })
})

describe('可选注入小节', () => {
  it('技能 / 项目记忆 / 补充指令按传入渲染', () => {
    const prompt = buildSystemPrompt({
      ...baseCtx,
      sessionId: 'sess-1',
      skills: [{ name: 'code-review', description: '审查代码' }],
      memory: ['项目使用 ESM'],
      extraInstructions: ['额外要求'],
    })
    expect(prompt).toContain('会话 ID: sess-1')
    expect(prompt).toContain('## 可用技能')
    expect(prompt).toContain('code-review: 审查代码')
    expect(prompt).toContain('## 项目记忆')
    expect(prompt).toContain('项目使用 ESM')
    expect(prompt).toContain('## 补充指令')
    expect(prompt).toContain('额外要求')
  })
})

describe('subagentInstructions', () => {
  it('包含任务、工具优先级、完成条件与交付纪律', () => {
    const text = subagentInstructions('整理测试目录')
    expect(text).toContain('你是一名子代理')
    expect(text).toContain('任务: 整理测试目录')
    expect(text).toContain('工具优先级')
    expect(text).toContain('完成条件')
    expect(text).toContain('大型交付物')
    expect(text).toContain('kb_store')
    expect(text).toContain('finish(message=...)')
  })
})
