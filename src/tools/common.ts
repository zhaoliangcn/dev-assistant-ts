/**
 * 宽容参数解析（lenient args parsing）。
 *
 * LLM 生成的 JSON 参数经常"形状不对"：
 * - 应传对象却传了 JSON 字符串
 * - 应传数组却传了逗号分隔字符串
 * - 应传数字却传了数字字符串
 * - 多余的空格 / null
 * - 漏写外层花括号，输出裸键值对（如 `"target": "整个仓库"`）
 * - 键未加引号（如 `target: "整个仓库"`）
 * - 裸键值对伴生分隔符畸形：对间漏逗号 / 分号分隔 / 悬空尾逗号
 *   （如 `"keywords": ["a"] "tags": ["b"]`）
 *
 * 本模块提供一组容错取值函数，避免 Agent 因参数形状问题反复失败。
 */

/** 取字符串参数：容忍 null/undefined/数字；空串返回 undefined */
export function argString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  const s = String(v).trim()
  return s.length > 0 ? s : undefined
}

/** 取数字参数：容忍字符串数字；非法返回 undefined */
export function argNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') return undefined
  const n = typeof v === 'number' ? v : Number(String(v).trim())
  return Number.isFinite(n) ? n : undefined
}

/** 取布尔参数：容忍 "true"/"1"/"yes" 字符串 */
export function argBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v === 'boolean') return v
  const s = String(v).trim().toLowerCase()
  if (s === '' ) return undefined
  if (['true', '1', 'yes', 'on'].includes(s)) return true
  if (['false', '0', 'no', 'off'].includes(s)) return false
  return undefined
}

/** 取数组参数：容忍逗号/分号分隔字符串、单个字符串 */
export function argStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter((x) => x.length > 0)
  if (typeof v === 'string') {
    return v
      .split(/[,;\n]/)
      .map((x) => x.trim())
      .filter((x) => x.length > 0)
  }
  return [String(v)]
}

/**
 * 取值并尝试 JSON 反序列化（LLM 常把对象参数传成 JSON 字符串）。
 * 已是对象则原样返回；字符串尝试 parse 失败则返回原始字符串。
 */
export function argObject(args: Record<string, unknown>, key: string): Record<string, unknown> | string | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string') {
    const s = v.trim()
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s)
        if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>
      } catch {
        // 返回原始字符串
      }
    }
    return v
  }
  return String(v)
}

/** 宽松解析工具调用参数 JSON 字符串；失败时返回 {} 并给出诊断 */
export function lenientParseArgs(json: string): { args: Record<string, unknown>; warning?: string } {
  if (!json || !json.trim()) return { args: {} }
  try {
    const parsed = JSON.parse(json)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> }
    }
    return { args: {}, warning: `工具参数应为 JSON 对象，实际为 ${Array.isArray(parsed) ? '数组' : typeof parsed}` }
  } catch (e) {
    // 常见错误：LLM 在 JSON 前后加了多余文本或 markdown 围栏
    const cleaned = json.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    try {
      const parsed = JSON.parse(cleaned)
      if (typeof parsed === 'object' && parsed !== null) {
        return {
          args: (Array.isArray(parsed) ? {} : parsed) as Record<string, unknown>,
          warning: '工具参数含 markdown 围栏，已自动清理',
        }
      }
    } catch {
      // 继续
    }
    // 常见错误②：LLM 漏写外层花括号，输出了裸键值对（如 `"target": "整个仓库"`）
    try {
      const parsed = JSON.parse(`{${cleaned}}`)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return {
          args: parsed as Record<string, unknown>,
          warning: '工具参数缺少外层花括号，已自动补全；请直接输出标准 JSON 对象',
        }
      }
    } catch {
      // 继续
    }
    // 常见错误③：键未加引号（如 `target: "整个仓库"`）——补键引号后再包花括号
    try {
      const repaired = `{${cleaned}}`.replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":')
      const parsed = JSON.parse(repaired)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return {
          args: parsed as Record<string, unknown>,
          warning: '工具参数键未加引号，已自动修复；请直接输出标准 JSON 对象',
        }
      }
    } catch {
      // 继续
    }
    // 常见错误⑤：裸键值对的伴生分隔符畸形 —— 对间漏逗号（`"a": 1 "b": 2`）、
    // 分号分隔（`"a": 1; "b": 2`）、悬空尾逗号（`"a": 1,`）、数组元素漏逗号（`[1 2]`）、
    // 裸键与上述复合（`keywords: ["a"] tags: ["b"]`）。扫描器字符串感知（引号内的
    // 冒号/分号/逗号不动），输出仍经 JSON.parse 验证，失败则落入截断修复。
    const pairFixed = repairPairSequence(cleaned)
    try {
      const parsed = JSON.parse(`{${pairFixed}}`)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return {
          args: parsed as Record<string, unknown>,
          warning: '工具参数为裸键值对序列（缺外层花括号/逗号），已自动修复；请直接输出标准 JSON 对象',
        }
      }
    } catch {
      // 继续
    }
    // 常见错误④：输出被截断（模型生成中断导致字符串/括号未闭合）——闭合修复
    const repairedArgs = repairTruncatedJson(json)
    if (repairedArgs) {
      return {
        args: repairedArgs,
        warning: '工具参数疑似被截断，已自动修复；请避免超长参数',
      }
    }
    const msg = e instanceof Error ? e.message : String(e)
    return { args: {}, warning: `工具参数 JSON 解析失败: ${msg}` }
  }
}

/**
 * 修复"裸键值对序列"的分隔符畸形（LLM 漏写外层花括号时的伴生形态）：
 * - 对间漏逗号：`"keywords": ["a"] "tags": ["b"]`
 * - 分号分隔：`"keywords": ["a"]; "tags": ["b"]`
 * - 悬空尾逗号：`"keywords": ["a"],`
 * - 前导逗号（首对键值被丢弃）：`, "depth": 2`
 * - 键未加引号：`keywords: ["a"]`
 * - 数组元素漏逗号：`[1 2]`
 *
 * 逐字符扫描，跟踪字符串/转义状态，仅在"位置安全"处插入/替换分隔符
 * （引号内的冒号/分号/逗号一律不动）；修复结果由调用方 JSON.parse 验证。
 * 输入应为无外层花括号的键值对序列（调用前已剥离围栏与空白）。
 */
export function repairPairSequence(rawBody: string): string {
  // 前导逗号/分号（首对键值被丢弃的残骸）必为语法错误，直接剥离
  const body = rawBody.replace(/^[,;\s]+/, '')
  let out = ''
  let inString = false
  let escaped = false
  /** 刚完成一个完整值（字符串/数字/字面量/闭括号），处于"等分隔符"位置 */
  let afterValue = false

  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i)

    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') {
        inString = false
        afterValue = true // 暂记为值；若随后是冒号（键位置）由 ':' 分支复位
      }
      continue
    }

    if (ch === '"') {
      if (afterValue) out += ',' // 值后直接跟引号：对间漏逗号，补上
      out += ch
      inString = true
      escaped = false
      continue
    }

    if (ch === '{' || ch === '[') {
      if (afterValue) out += ','
      out += ch
      afterValue = false
      continue
    }

    if (ch === '}' || ch === ']') {
      out = out.replace(/,\s*$/, '') // 悬空尾逗号（闭括号前）
      out += ch
      afterValue = true
      continue
    }

    if (ch === ':') {
      out += ch
      afterValue = false
      continue
    }

    if (ch === ',') {
      out += ch
      afterValue = false
      continue
    }

    if (ch === ';') {
      out += afterValue ? ',' : ch // 分隔位置的分号当逗号
      afterValue = false
      continue
    }

    if (/\s/.test(ch)) {
      out += ch
      continue
    }

    // 裸 token：数字 / true / false / null / 未加引号的键
    let j = i
    while (j < body.length && !/[\s,;:{}[\]"]/.test(body.charAt(j))) j++
    const token = body.slice(i, j)
    let k = j
    while (k < body.length && /\s/.test(body.charAt(k))) k++
    const isKey = k < body.length && body.charAt(k) === ':'
    if (afterValue) out += ','
    out += isKey ? `"${token}"` : token
    afterValue = !isKey
    i = j - 1
  }

  return out.replace(/,\s*$/, '') // 末尾悬空逗号（包花括号后必为语法错误）
}

/**
 * 尝试修复被截断的 JSON（LLM 输出被切断时的典型形态：
 * 字符串未闭合、括号未闭合、悬空的键/冒号/逗号/转义符）。
 * 修复成功返回解析后的对象；无法修复返回 null。
 */
export function repairTruncatedJson(json: string): Record<string, unknown> | null {
  const trimmed = json.trim()
  const objStart = trimmed.indexOf('{')
  const arrStart = trimmed.indexOf('[')
  const start =
    objStart === -1 ? arrStart : arrStart === -1 ? objStart : Math.min(objStart, arrStart)
  if (start === -1) return null
  const s = trimmed.slice(start)

  // 扫描：跟踪字符串/转义状态与未闭合括号栈
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (const ch of s) {
    if (escaped) {
      escaped = false
    } else if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    } else if (ch === '{' || ch === '[') {
      stack.push(ch)
    } else if (ch === '}' || ch === ']') {
      stack.pop()
    }
  }

  let repaired = s
  if (escaped) repaired += '\\' // 末尾悬挂转义符
  if (inString) repaired += '"' // 未闭合字符串
  const t = repaired.trimEnd()
  if (t.endsWith(':')) repaired = `${t} ""` // 悬空冒号（键无值）
  else if (t.endsWith(',')) repaired = t.slice(0, -1) // 悬空逗号
  else if (/\{\s*"[^"]*"\s*$/.test(t) || /,\s*"[^"]*"\s*$/.test(t)) {
    repaired = `${t}: ""` // 悬空键（无冒号）
  }
  while (stack.length > 0) repaired += stack.pop() === '{' ? '}' : ']' // 闭合括号

  try {
    const parsed: unknown = JSON.parse(repaired)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

/**
 * 确保工具参数是合法的 JSON 对象字符串（回注上下文/发回服务端前用）：
 * 合法对象原样返回；非法时先试裸键值对序列修复（保留真实参数），再试截断修复；
 * 仍失败回退空对象。
 * 非法参数一旦进入消息历史，下一轮请求会被服务端拒绝（HTTP 500）。
 */
export function ensureValidArgsJson(args: string): string {
  if (!args || !args.trim()) return '{}'
  try {
    const parsed: unknown = JSON.parse(args)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return args
  } catch {
    // 落入修复
  }
  // 裸键值对序列修复（对间漏逗号/分号/尾逗号/裸键），恢复出真实参数而非整体丢弃
  try {
    const cleaned = args.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    const parsed: unknown = JSON.parse(`{${repairPairSequence(cleaned)}}`)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return JSON.stringify(parsed)
    }
  } catch {
    // 落入截断修复
  }
  return JSON.stringify(repairTruncatedJson(args) ?? {})
}
