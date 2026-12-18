import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFillerLibrary } from '../../src/main/voice/filler'
import { buildWav } from '../tts/fakes'

const silent = { info: () => {}, warn: () => {}, error: () => {} }
let dir = ''

afterEach(async () => {
  if (dir !== '') await rm(dir, { recursive: true, force: true })
  dir = ''
})

async function libraryWith(names: string[], random: () => number) {
  dir = await mkdtemp(path.join(tmpdir(), 'fillers-'))
  for (const name of names) await writeFile(path.join(dir, name), new Uint8Array(buildWav()))
  const library = createFillerLibrary({ dir, log: silent, random })
  await library.load()
  return library
}

describe('過場音庫', () => {
  it('不會連續挑到同一條', async () => {
    // 隨機源永遠回 0：舊寫法會一直挑第一條。
    const library = await libraryWith(['a.wav', 'b.wav', 'c.wav'], () => 0)
    const picked = Array.from({ length: 6 }, () => library.pick()?.name)
    expect(picked).toEqual(['a.wav', 'b.wav', 'a.wav', 'b.wav', 'a.wav', 'b.wav'])
    for (let i = 1; i < picked.length; i += 1) expect(picked[i]).not.toBe(picked[i - 1])
  })

  it('隨機源接近 1 也不越界、不重複', async () => {
    const library = await libraryWith(['a.wav', 'b.wav', 'c.wav'], () => 0.999_999)
    const picked = Array.from({ length: 4 }, () => library.pick()?.name)
    expect(picked).toEqual(['c.wav', 'b.wav', 'c.wav', 'b.wav'])
  })

  it('只有一條時照樣回那一條', async () => {
    const library = await libraryWith(['only.wav'], () => 0.5)
    expect(library.pick()?.name).toBe('only.wav')
    expect(library.pick()?.name).toBe('only.wav')
  })

  it('第一次讀檔途中再被呼叫：等同一次讀取，兩邊拿到一樣的清單', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'fillers-'))
    for (const name of ['a.wav', 'b.wav']) await writeFile(path.join(dir, name), new Uint8Array(buildWav()))
    const library = createFillerLibrary({ dir, log: silent })
    const [first, second] = await Promise.all([library.load(), library.load()])
    expect(first.map((track) => track.name)).toEqual(['a.wav', 'b.wav'])
    expect(second).toEqual(first)
  })
})
