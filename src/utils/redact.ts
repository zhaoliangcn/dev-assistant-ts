/**
 * 敏感信息脱敏：用于持久化（会话 JSONL）与导出，避免把 API Key / Token 落盘。
 *
 * 只做"可识别的常见密钥形态"与敏感键名脱敏，不追求完备 DLP；
 * 目的是降低会话文件/导出包泄露凭据的风险，同时保持 JSON 结构可恢复。
 */

/** 键名命中即整体替换（大小写不敏感） */
const SENSITIVE_KEY = /(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|refresh[-_]?token|secret|password|passwd|authorization|private[-_]?key|client[-_]?secret)/i

/** 常见密钥形态（按值替换） */
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]'],
  [/(\bAuthorization\s*:\s*)(?:Basic|Token|Digest)\s+[^\s'"]+/gi, '$1[REDACTED]'],
  [/\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD))\s*=\s*[^\s'"]+/g, '$1=[REDACTED]'],
  [/(--(?:api-key|token|password|secret)[=\s]+)[^\s'"]+/gi, '$1[REDACTED]'],
]

/** 文本级脱敏 */
export function redactSensitiveText(text: string): string {
  let out = text
  for (const [pattern, replacement] of VALUE_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** 结构化参数脱敏（递归；敏感键名整体替换，字符串值做形态匹配） */
export function redactSensitiveArgs(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map((item) => redactSensitiveArgs(item))
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key) && (typeof item === 'string' || typeof item === 'number')) {
        result[key] = '[REDACTED]'
      } else {
        result[key] = redactSensitiveArgs(item)
      }
    }
    return result
  }
  return value
}
