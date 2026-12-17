import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertSafeRelative,
  checkAppAllowlist,
  PathGuardError,
  resolveWithin
} from '../../src/main/mcp/guards'
import { createLocalConfig, fakePathResolver } from './fakes'

/** 取純字串檢查失敗的原因；通過時回傳 `'通過'`。 */
function reasonOfRelative(requested: string): string {
  try {
    assertSafeRelative(requested)
  } catch (error) {
    if (error instanceof PathGuardError) return error.reason
    throw error
  }
  return '通過'
}

/** 取 `resolveWithin` 失敗的原因；通過時直接讓測試炸掉。 */
async function reasonOfResolved(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof PathGuardError) return error.reason
    throw error
  }
  throw new Error('resolveWithin 不應該成功')
}

describe('assertSafeRelative（純字串檢查）', () => {
  it('一般相對路徑回傳以 path.sep 連接的安全相對路徑', () => {
    expect(assertSafeRelative('notes/todo.md')).toBe(path.join('notes', 'todo.md'))
    expect(assertSafeRelative('./notes/./todo.md')).toBe(path.join('notes', 'todo.md'))
    expect(assertSafeRelative('notes//todo.md')).toBe(path.join('notes', 'todo.md'))
  })

  it('Windows 風格的反斜線也當成區隔', () => {
    expect(assertSafeRelative('notes\\todo.md')).toBe(path.join('notes', 'todo.md'))
  })

  it('擋掉 .. 與上跳', () => {
    for (const bad of ['../secret', 'notes/../../secret', '..\\secret', 'a/..', 'notes/../..']) {
      expect(reasonOfRelative(bad), bad).toBe('traversal')
    }
  })

  it('擋掉絕對路徑（POSIX、Windows 磁碟機號、UNC）', () => {
    for (const bad of ['/etc/passwd', '\\etc\\passwd', 'C:/Windows/system.ini', 'C:\\Windows\\x', '\\\\server\\share\\x']) {
      expect(reasonOfRelative(bad), bad).toBe('absolute_path')
    }
  })

  it('擋掉編碼過的 traversal', () => {
    for (const bad of ['%2e%2e/secret', '%2E%2E%2fsecret', 'notes%2f..%2f..%2fetc', '%252e%252e/secret', 'a%00b']) {
      expect(reasonOfRelative(bad), bad).toBe('encoded_path')
    }
  })

  it('擋掉空字串與純空白', () => {
    for (const bad of ['', '   ']) {
      expect(reasonOfRelative(bad), JSON.stringify(bad)).toBe('empty_path')
    }
  })

  it('擋掉 NUL 位元組', () => {
    expect(reasonOfRelative('a\0b')).toBe('encoded_path')
  })

  it('無法解析的 percent-encoding 被擋', () => {
    expect(reasonOfRelative('notes/%E0%A4%A')).toBe('encoded_path')
  })

  it('四個點是合法檔名，不算 traversal', () => {
    expect(assertSafeRelative('....')).toBe('....')
  })
})

describe('resolveWithin', () => {
  const root = '/work/notes'
  const resolver = fakePathResolver({
    [root]: root,
    [`${root}/notes`]: `${root}/notes`,
    [`${root}/notes/todo.md`]: `${root}/notes/todo.md`
  })

  it('授權目錄內的路徑回傳解析後的絕對路徑', async () => {
    await expect(resolveWithin(root, 'notes/todo.md', resolver)).resolves.toBe('/work/notes/notes/todo.md')
  })

  it('還沒存在的檔案直接報 not_found（現有工具都是讀檔）', async () => {
    const partial = fakePathResolver({ [root]: root, [`${root}/notes`]: `${root}/notes` })
    expect(await reasonOfResolved(resolveWithin(root, 'notes/new/todo.md', partial))).toBe('not_found')
  })

  it('symlink 指向授權目錄外面就擋掉', async () => {
    // /work/notes/link 實際指向 /etc，所以 /work/notes/link/passwd 解析後變成 /etc/passwd。
    const symlink = fakePathResolver({
      [root]: root,
      [`${root}/link`]: '/etc',
      [`${root}/link/passwd`]: '/etc/passwd'
    })
    expect(await reasonOfResolved(resolveWithin(root, 'link/passwd', symlink))).toBe('escape')
  })

  it('symlink 在中間層把路徑帶出去也擋掉', async () => {
    const symlink = fakePathResolver({
      [root]: root,
      [`${root}/outside`]: '/tmp/outside',
      [`${root}/outside/secret.txt`]: '/tmp/outside/secret.txt'
    })
    expect(await reasonOfResolved(resolveWithin(root, 'outside/secret.txt', symlink))).toBe('escape')
  })

  it('授權目錄本身就是 symlink 也能動（以解析後的目錄為基準）', async () => {
    const linkedRoot = fakePathResolver({
      '/work/link': '/private/work/notes',
      '/private/work/notes/a.txt': '/private/work/notes/a.txt'
    })
    await expect(resolveWithin('/work/link', 'a.txt', linkedRoot)).resolves.toBe('/private/work/notes/a.txt')
  })

  it('../ 與絕對路徑在碰檔案系統之前就被擋掉', async () => {
    const neverCalled = (): string => {
      throw new Error('resolveWithin 不應該呼叫 resolver')
    }
    expect(await reasonOfResolved(resolveWithin(root, '../../etc/passwd', neverCalled))).toBe('traversal')
    expect(await reasonOfResolved(resolveWithin(root, '/etc/passwd', neverCalled))).toBe('absolute_path')
  })

  it('目標不存在時報 not_found', async () => {
    const onlyRoot = fakePathResolver({ [root]: root })
    expect(await reasonOfResolved(resolveWithin(root, 'a/new.txt', onlyRoot))).toBe('not_found')
  })

  it('授權目錄本身不存在時，直接拋出檔案系統的原始錯誤', async () => {
    await expect(resolveWithin(root, 'a.txt', fakePathResolver({}))).rejects.toThrow('ENOENT')
  })

  it('非 ENOENT 的錯誤直接拋出，不當成不存在', async () => {
    const denied = (): string => {
      const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    await expect(resolveWithin(root, 'notes/todo.md', denied)).rejects.toThrow('EACCES')
  })

  it('WORKSPACE_DIR 不是絕對路徑就報錯', async () => {
    expect(await reasonOfResolved(resolveWithin('notes', 'a.txt', resolver))).toBe('absolute_path')
  })
})

describe('checkAppAllowlist', () => {
  const allowlist = createLocalConfig().appAllowlist

  it('http 與 https 一律放行，不看白名單', () => {
    expect(checkAppAllowlist('http://10.8.0.2:8642/health', allowlist)).toEqual({
      allowed: true,
      kind: 'url',
      url: 'http://10.8.0.2:8642/health'
    })
    expect(checkAppAllowlist('https://example.com/a?b=1', []).allowed).toBe(true)
  })

  it('file:、mailto: 等其他協定一律拒絕', () => {
    for (const target of ['file:///etc/passwd', 'mailto:a@b.com', 'javascript:alert(1)']) {
      const result = checkAppAllowlist(target, allowlist)
      expect(result.allowed, target).toBe(false)
      if (result.allowed) continue
      expect(result.reason).toBe('unsupported_protocol')
    }
  })

  it('白名單內的 App 放行，大小寫與空白不拘', () => {
    expect(checkAppAllowlist('safari', allowlist)).toEqual({ allowed: true, kind: 'app', target: 'safari' })
    expect(checkAppAllowlist('  Safari  ', allowlist).allowed).toBe(true)
    expect(checkAppAllowlist('/Applications/Notes.app', ['Notes', '/applications/notes.app']).allowed).toBe(true)
  })

  it('不在白名單的 App 被拒', () => {
    const result = checkAppAllowlist('Terminal', allowlist)
    expect(result.allowed).toBe(false)
    if (result.allowed) return
    expect(result.reason).toBe('not_in_allowlist')
  })

  it('空目標被拒', () => {
    const result = checkAppAllowlist('   ', allowlist)
    expect(result.allowed).toBe(false)
    if (result.allowed) return
    expect(result.reason).toBe('empty_target')
  })
})