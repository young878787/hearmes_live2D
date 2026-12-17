/**
 * `src/main/mcp/capture.ts` 的測試：Main ↔ Renderer 的截圖往返。
 * 不載入 electron、不碰真實串流；只驗證請求／回答／逾時／中止的狀態邏輯。
 */

import { describe, expect, it, vi } from 'vitest'
import type { CaptureRequest, CaptureResult } from '@shared/ipc'
import { CAPTURE_TIMEOUT_MS, createCaptureBridge } from '../../src/main/mcp/capture'

function createHarness() {
  const sent: CaptureRequest[] = []
  const bridge = createCaptureBridge({ send: (request) => sent.push(request) })
  return { bridge, sent }
}

function pngResult(requestId: string): CaptureResult {
  return { requestId, png: new Uint8Array([1, 2, 3]).buffer, width: 64, height: 32, error: null }
}

describe('createCaptureBridge', () => {
  it('發出請求後才開始等，requestId 會一起送出去', async () => {
    const { bridge, sent } = createHarness()
    const pending = bridge.requestPng()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.requestId).toMatch(/[0-9a-f-]{36}/)
    expect(bridge.pending()).toBe(1)

    bridge.resolve(pngResult(sent[0]!.requestId))
    expect(await pending).toEqual({ png: expect.any(ArrayBuffer), width: 64, height: 32 })
  })

  it('Renderer 回報錯誤時用它的訊息拒絕', async () => {
    const { bridge, sent } = createHarness()
    const pending = bridge.requestPng()
    bridge.resolve({ ...pngResult(sent[0]!.requestId), png: null, error: 'permission denied' })
    await expect(pending).rejects.toThrowError('permission denied')
  })

  it('png 是 null 但沒有 error 時給預設訊息', async () => {
    const { bridge, sent } = createHarness()
    const pending = bridge.requestPng()
    bridge.resolve({ ...pngResult(sent[0]!.requestId), png: null, error: null })
    await expect(pending).rejects.toThrowError('Renderer 沒有回傳圖片')
  })

  it('逾時後拒絕，遲到的回答會被忽略', async () => {
    vi.useFakeTimers()
    try {
      const { bridge, sent } = createHarness()
      const pending = bridge.requestPng()
      const assertion = expect(pending).rejects.toThrowError('沒有在期限內回傳截圖')

      vi.advanceTimersByTime(CAPTURE_TIMEOUT_MS)
      await assertion
      expect(bridge.pending()).toBe(0)
      // 逾時後才到的回答不應該讓 promise 有第二個結果。
      expect(bridge.resolve(pngResult(sent[0]!.requestId))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('不存在的 requestId 回答回 false', () => {
    const { bridge } = createHarness()
    expect(bridge.resolve(pngResult('not-requested'))).toBe(false)
  })

  it('同一個 requestId 回答兩次只有第一次算數', async () => {
    const { bridge, sent } = createHarness()
    const pending = bridge.requestPng()
    bridge.resolve(pngResult(sent[0]!.requestId))
    expect(bridge.resolve(pngResult(sent[0]!.requestId))).toBe(false)
    expect(await pending).toMatchObject({ width: 64 })
  })

  it('dispose 會拒絕還在等的請求，不會讓 promise 一直吊著', async () => {
    const { bridge } = createHarness()
    const pending = bridge.requestPng()
    const assertion = expect(pending).rejects.toThrowError('截圖已中止')
    bridge.dispose()
    await assertion
    expect(bridge.pending()).toBe(0)
  })

  it('多次請求各有自己的 requestId 與結果', async () => {
    const { bridge, sent } = createHarness()
    const first = bridge.requestPng()
    const second = bridge.requestPng()
    expect(sent).toHaveLength(2)
    expect(sent[0]?.requestId).not.toBe(sent[1]?.requestId)

    bridge.resolve(pngResult(sent[1]!.requestId))
    expect(await second).toMatchObject({ width: 64 })
    expect(bridge.pending()).toBe(1)

    bridge.resolve({ ...pngResult(sent[0]!.requestId), error: '第一張失敗' })
    await expect(first).rejects.toThrowError('第一張失敗')
  })
})