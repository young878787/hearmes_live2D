/**
 * WAV 標頭解析（計畫 §1.4：irodori-tts 回傳統整句 wav）。純函式：不碰 IO、不 import electron。
 *
 * 用途：從 wav 位元組算出音訊長度（毫秒），泡泡打字速度＝中文字數 ÷ 這個值；
 * 順便驗證回應真的是可播放的 wav，不是錯誤頁或空字串。
 *
 * 只讀 RIFF／WAVE 的 `fmt ` 與 `data` 兩個 chunk，其餘 chunk（例如 `LIST`、`fact`）跳過。
 * chunk 長度以檔頭宣告的值為準，但**不信任 RIFF 總長度欄位**：伺服器偶爾會填錯或填 0，
 * 所以一律以實際拿到的位元組數為準（串流式的 wav 也可能把 `data` 長度填成 0xFFFFFFFF）。
 */

/** WAV 標頭解析結果。 */
export interface WavInfo {
  /** 取樣率（Hz），例如 24000。 */
  sampleRate: number
  /** 聲道數，1＝mono、2＝stereo。 */
  channels: number
  /** 位元組率（每秒位元組數），用來算時長。 */
  byteRate: number
  /** 音訊長度（毫秒），由 `data` 長度除以位元組率算出。 */
  durationMs: number
}

const RIFF_TAG = 'RIFF'
const WAVE_TAG = 'WAVE'
const FMT_TAG = 'fmt '
const DATA_TAG = 'data'

/** `fmt ` chunk 至少要有的欄位長度（audioFormat 到 bitsPerSample）。 */
const FMT_MIN_SIZE = 16

function readTag(view: DataView, offset: number): string {
  let tag = ''
  for (let i = 0; i < 4; i += 1) tag += String.fromCharCode(view.getUint8(offset + i))
  return tag
}

/**
 * 解析 wav 位元組。不是 wav、缺 `fmt `／`data`、取樣率或位元組率為 0、資料段是空的，
 * 都拋錯（呼叫端據此放棄這一句，只顯示泡泡）。
 */
export function parseWav(bytes: ArrayBuffer): WavInfo {
  const view = new DataView(bytes)
  if (bytes.byteLength < 12) throw new Error('WAV 太小，不是有效的 wav 檔')
  if (readTag(view, 0) !== RIFF_TAG || readTag(view, 8) !== WAVE_TAG) {
    throw new Error('回應不是 wav 檔（缺少 RIFF／WAVE 標頭）')
  }

  let sampleRate = 0
  let channels = 0
  let byteRate = 0
  let dataBytes = -1

  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const tag = readTag(view, offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (body > bytes.byteLength) break

    if (tag === FMT_TAG) {
      if (size < FMT_MIN_SIZE || body + FMT_MIN_SIZE > bytes.byteLength) {
        throw new Error('WAV 的 fmt 區塊不完整，讀不到取樣率')
      }
      // fmt 欄位順序：audioFormat(2)、channels(2)、sampleRate(4)、byteRate(4)、blockAlign(2)、bitsPerSample(2)。
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      byteRate = view.getUint32(body + 8, true)
      if (sampleRate === 0) throw new Error('WAV 的 fmt 區塊沒有取樣率（sampleRate 是 0）')
      // 有些伺服器把 byteRate 留成 0：用取樣率×聲道×位元組數自己算。
      if (byteRate === 0) {
        const bitsPerSample = view.getUint16(body + 14, true)
        if (channels > 0 && bitsPerSample > 0) byteRate = (sampleRate * channels * bitsPerSample) / 8
      }
    } else if (tag === DATA_TAG) {
      // 宣告長度可能超過實際內容（或被填成 0xFFFFFFFF）：一律夾到剩餘位元組數。
      dataBytes = Math.min(size, bytes.byteLength - body)
    }

    // chunk 資料補成偶數位元組，所以下一個 chunk 從 body + size + (size % 2) 開始。
    const next = body + size + (size % 2)
    if (next <= offset) break
    offset = next
  }

  if (byteRate <= 0) throw new Error('WAV 的 fmt 區塊算不出位元組率（byteRate 與 bitsPerSample 都是 0）')
  if (dataBytes <= 0) throw new Error('WAV 沒有音訊資料（data 區塊是空的）')

  return {
    sampleRate,
    channels,
    byteRate,
    durationMs: Math.round((dataBytes / byteRate) * 1000)
  }
}
