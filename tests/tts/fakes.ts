/**
 * `tests/tts` 共用的假物件與 wav 產生器：全部離線——不打網路、不讀 `.env`、不碰檔案系統。
 */

import type { TtsFetchLike, TtsFetchLikeInit, TtsFetchLikeResponse } from '../../src/main/tts/client'

export interface WavOptions {
  sampleRate?: number
  channels?: number
  bitsPerSample?: number
  byteRate?: number
  /** `data` 裡實際的位元組數（預設正好 1 秒）。 */
  dataBytes?: number
  /** `data` 檔頭宣告的長度（測「不信任檔頭宣告」時用）。 */
  declaredDataSize?: number
  /** 插在 `fmt ` 前面的 chunk 名稱（RIFF payload 的順序不固定）。 */
  leadingChunks?: string[]
  /** 不寫 `data` chunk。 */
  omitData?: boolean
  /** 直接給整塊位元組（測「回應不是 wav」時用）。 */
  raw?: ArrayBuffer
}

/** 把 ASCII 標籤寫進指定偏移（4 個字元，例如 `RIFF`、`fmt `）。 */
export function writeAsciiTag(view: DataView, offset: number, tag: string): void {
  for (let i = 0; i < tag.length; i += 1) view.setUint8(offset + i, tag.charCodeAt(i))
}

/** 手拼一個 wav：預設 24kHz／mono／16bit，`data` 正好 1 秒。 */
export function buildWav(options: WavOptions = {}): ArrayBuffer {
  if (options.raw !== undefined) return options.raw

  const sampleRate = options.sampleRate ?? 24_000
  const channels = options.channels ?? 1
  const bitsPerSample = options.bitsPerSample ?? 16
  const computedByteRate = Math.round((sampleRate * channels * bitsPerSample) / 8)
  // byteRate 可以被壓成 0（測推導），所以資料長度用算出來的值，不要用被壓成 0 的那個。
  const byteRate = options.byteRate ?? computedByteRate
  const dataBytes = options.dataBytes ?? computedByteRate
  const leading = options.leadingChunks ?? []
  const declaredDataSize = options.declaredDataSize ?? dataBytes

  const leadingBytes = leading.reduce((total, tag) => total + 8 + tag.length + (tag.length % 2), 0)
  const dataChunkBytes = options.omitData === true ? 0 : 8 + dataBytes
  const bodySize = 4 + 8 + 16 + leadingBytes + dataChunkBytes
  const buffer = new ArrayBuffer(8 + bodySize)
  const view = new DataView(buffer)

  let offset = 0
  writeAsciiTag(view, offset, 'RIFF')
  offset += 4
  view.setUint32(offset, bodySize, true)
  offset += 4
  writeAsciiTag(view, offset, 'WAVE')
  offset += 4

  // 先寫前面的其他 chunk（例如 LIST），測解析器會跳過不認識的 chunk。
  for (const tag of leading) {
    writeAsciiTag(view, offset, tag)
    offset += 4
    view.setUint32(offset, tag.length, true)
    offset += 4
    for (let i = 0; i < tag.length; i += 1) view.setUint8(offset + i, 0x20)
    offset += tag.length
    if (tag.length % 2 === 1) {
      view.setUint8(offset, 0)
      offset += 1
    }
  }

  writeAsciiTag(view, offset, 'fmt ')
  offset += 4
  view.setUint32(offset, 16, true)
  offset += 4
  view.setUint16(offset, 1, true) // audioFormat：PCM
  offset += 2
  view.setUint16(offset, channels, true)
  offset += 2
  view.setUint32(offset, sampleRate, true)
  offset += 4
  view.setUint32(offset, byteRate, true)
  offset += 4
  view.setUint16(offset, Math.round((channels * bitsPerSample) / 8), true)
  offset += 2
  view.setUint16(offset, bitsPerSample, true)
  offset += 2

  if (options.omitData !== true) {
    writeAsciiTag(view, offset, 'data')
    offset += 4
    view.setUint32(offset, declaredDataSize, true)
    offset += 4
    for (let i = 0; i < dataBytes; i += 1) view.setUint8(offset + i, i % 251)
  }

  return buffer
}

/** 成功的合成回應：`data` 長度由 `dataBytes` 決定（預設 1 秒）。 */
export function wavResponse(dataBytes?: number): TtsFetchLikeResponse {
  const wav = buildWav(dataBytes === undefined ? {} : { dataBytes })
  return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => wav }
}

/** 失敗的合成回應：內文是文字錯誤訊息。 */
export function errorResponse(status: number, body: string): TtsFetchLikeResponse {
  return { ok: false, status, text: async () => body, arrayBuffer: async () => new ArrayBuffer(0) }
}

/** 攔下的請求。 */
export interface CapturedRequest {
  url: string
  init: TtsFetchLikeInit
}

export interface RecordingFetch {
  fetchImpl: TtsFetchLike
  /** 收到的請求（依順序）。 */
  requests: CapturedRequest[]
  /** 同時在飛的請求數峰值（驗並行上限用）。 */
  peakInFlight: number
}

/**
 * 等 `ms` 毫秒，但 signal 中止就立刻以 abort reject（跟真 fetch 一樣被中止就中斷）。
 */
function delayOrAbort(signal: AbortSignal | undefined, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('The operation was aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 攔下請求、記錄同時在飛數的 fetch。
 * `delayMs` 讓多個請求真的重疊在一起，才能看出並行上限有沒有作用。
 */
export function recordingFetch(
  respond: (request: CapturedRequest, index: number) => TtsFetchLikeResponse | Promise<TtsFetchLikeResponse>,
  options: { delayMs?: number } = {}
): RecordingFetch {
  const requests: CapturedRequest[] = []
  const delayMs = options.delayMs ?? 0
  let inFlight = 0
  let peakInFlight = 0

  const fetchImpl: TtsFetchLike = async (url, init) => {
    const index = requests.length
    requests.push({ url, init })
    inFlight += 1
    peakInFlight = Math.max(peakInFlight, inFlight)
    try {
      await delayOrAbort(init.signal, delayMs)
      return await respond(requests[index], index)
    } finally {
      inFlight -= 1
    }
  }

  return {
    fetchImpl,
    requests,
    get peakInFlight() {
      return peakInFlight
    }
  }
}

/**
 * 永不自己完成的 fetch：只在 signal 中止時 reject。
 * 測逾時與 `abortAll()` 用（呼叫端自己決定要不要讓它結束）。
 */
export function hangingFetch(): TtsFetchLike {
  return (_url, init) =>
    new Promise<TtsFetchLikeResponse>((_resolve, reject) => {
      const signal = init.signal
      const abort = (): void => reject(new Error('The operation was aborted'))
      if (signal?.aborted === true) {
        abort()
        return
      }
      signal?.addEventListener('abort', abort, { once: true })
    })
}