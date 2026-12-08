import { describe, expect, it } from 'vitest'
import { redactSensitiveArgs, redactSensitiveText } from '../../src/utils/redact.js'

/**
 * 敏感信息脱敏：持久化/导出前使用。
 * 覆盖常见密钥形态、敏感键名与嵌套结构。
 */

describe('redactSensitiveText', () => {
  it('常见密钥形态被替换', () => {
    expect(redactSensitiveText('key=sk-abcdefghijklmnop1234')).toBe('key=[REDACTED]')
    expect(redactSensitiveText('token ghp_abcdefghijklmnopqrstuvwxyz123')).toContain('[REDACTED]')
    expect(redactSensitiveText('AKIAABCDEFGHIJKLMNOP')).toBe('[REDACTED]')
    expect(redactSensitiveText('Authorization: Bearer abcdefghijklmn')).toBe(
      'Authorization: Bearer [REDACTED]',
    )
    expect(redactSensitiveText('curl -H "Authorization: Bearer abcdefghijklmn"')).toBe(
      'curl -H "Authorization: Bearer [REDACTED]"',
    )
  })

  it('环境变量与命令行参数形式被替换', () => {
    expect(redactSensitiveText('DEV_ASSISTANT_API_KEY=secretvalue')).toBe(
      'DEV_ASSISTANT_API_KEY=[REDACTED]',
    )
    expect(redactSensitiveText('run --api-key abc123 --verbose')).toBe('run --api-key [REDACTED] --verbose')
  })

  it('普通文本原样保留', () => {
    const text = 'read_file: src/app.ts（共 120 行）'
    expect(redactSensitiveText(text)).toBe(text)
  })
})

describe('redactSensitiveArgs', () => {
  it('敏感键名整体替换（大小写/下划线变体）', () => {
    expect(
      redactSensitiveArgs({
        api_key: 'abc',
        apiKey: 'def',
        authorization: 'Bearer xyz',
        password: 'p@ss',
        model: 'gpt-4',
      }),
    ).toEqual({
      api_key: '[REDACTED]',
      apiKey: '[REDACTED]',
      authorization: '[REDACTED]',
      password: '[REDACTED]',
      model: 'gpt-4',
    })
  })

  it('嵌套对象/数组递归处理', () => {
    expect(
      redactSensitiveArgs({
        env: { OPENAI_API_KEY: 'sk-abcdefghijklmnop', PATH: '/usr/bin' },
        items: ['sk-abcdefghijklmnop', 'plain'],
      }),
    ).toEqual({
      env: { OPENAI_API_KEY: '[REDACTED]', PATH: '/usr/bin' },
      items: ['[REDACTED]', 'plain'],
    })
  })

  it('非敏感结构保持不变', () => {
    expect(redactSensitiveArgs({ path: 'a.txt', count: 3, ok: true, none: null })).toEqual({
      path: 'a.txt',
      count: 3,
      ok: true,
      none: null,
    })
  })
})
