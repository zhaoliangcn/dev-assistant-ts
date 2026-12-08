import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveInWorkDir } from '../../src/tools/file/common.js'

/**
 * 文件路径围栏：逐段解析符号链接，断链 fail-closed。
 * 覆盖 Rust「读侧穿越收敛 / 路径穿越 fail-closed」对应的逃逸形态。
 */

let work: string
let outside: string

beforeAll(async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'dev-assistant-fence-'))
  work = path.join(base, 'work')
  outside = path.join(base, 'outside')
  await mkdir(work, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET', 'utf8')
  await writeFile(path.join(work, 'ok.txt'), 'ok', 'utf8')

  // 目录链接 → 工作目录外；断链 → 工作目录外不存在的目标
  await symlink(outside, path.join(work, 'link'))
  await symlink(path.join(outside, 'missing.txt'), path.join(work, 'broken'))
})

afterAll(async () => {
  await rm(path.dirname(work), { recursive: true, force: true })
})

describe('resolveInWorkDir 符号链接围栏', () => {
  it('普通相对/绝对路径 → 放行', () => {
    expect(resolveInWorkDir(work, 'ok.txt')).toBe(path.join(work, 'ok.txt'))
    expect(resolveInWorkDir(work, path.join(work, 'ok.txt'))).toBe(path.join(work, 'ok.txt'))
  })

  it('不存在的嵌套新文件 → 放行（祖先均在工作目录内）', () => {
    expect(resolveInWorkDir(work, 'nested/deeper/new.txt')).toBe(path.join(work, 'nested/deeper/new.txt'))
  })

  it('已存在文件经目录链接指向外部 → 拒绝', () => {
    expect(() => resolveInWorkDir(work, 'link/secret.txt')).toThrow('路径越界')
  })

  it('目标尚不存在但父目录是链接 → 拒绝（写侧逃逸）', () => {
    expect(() => resolveInWorkDir(work, 'link/new.txt')).toThrow('路径越界')
  })

  it('断链无法判定落点 → fail-closed 拒绝', () => {
    expect(() => resolveInWorkDir(work, 'broken')).toThrow('路径越界')
  })

  it('../ 词法穿越 → 拒绝', () => {
    expect(() => resolveInWorkDir(work, '../outside/secret.txt')).toThrow('路径越界')
  })

  it('空路径 → 拒绝', () => {
    expect(() => resolveInWorkDir(work, '   ')).toThrow('路径参数不能为空')
  })
})
