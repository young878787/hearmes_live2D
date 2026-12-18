/**
 * 接話（計畫 S5）：一輪被切斷後，下一輪要帶什麼給 Hermes。純函式，不碰 IO。
 *
 * - 還沒出聲就接著講：前段併進下一輪的文字，並說明前段沒聽到回覆、工具做到哪。
 * - 講到一半被打斷：說明使用者實際聽到哪幾句。
 *
 * 說明一律走 `instructions`；泡泡與對話紀錄只顯示使用者的話。
 */

import { joinSpoken } from '@shared/spoken-text'
import type { ToolCompletedEvent, ToolStartedEvent } from './events'

/** 一輪文字的來源；只有語音會併段（打字是使用者自己送出的完整句子）。 */
export type InputSource = 'voice' | 'text'

export interface ToolTrace {
  tool: string
  /** Hermes 給的參數預覽（已去敏、截斷）。 */
  preview: string
  callId: string | null
  status: 'running' | 'done' | 'failed'
}

/** 送給 Renderer 的一句有聲回覆。 */
export interface SpokenLine {
  seq: number
  text: string
  durationMs: number
  /** Renderer 回報的開始播放時間；`null`＝還沒播。 */
  startedAtMs: number | null
}

/** 一輪進行到哪裡；管線邊跑邊更新。 */
export interface TurnProgress {
  text: string
  source: InputSource
  /** 包含併進來的前段用過的工具。 */
  tools: ToolTrace[]
  lines: SpokenLine[]
  /** 已經在畫面上顯示過沒有聲音的回覆。 */
  shown: boolean
  /** 串流結束，而且每一句都處理完。 */
  settled: boolean
  /** 使用者按停止的時間；`null`＝沒按。 */
  stoppedAtMs: number | null
  /** 這一輪帶給 Hermes 的「聽到哪」；還沒出聲就被切斷時要再往後帶。 */
  heard: string[] | null
}

/** 下一輪要帶的東西。 */
export interface Carry {
  /** 要併進下一輪（限語音）的前段文字。 */
  priorText: string | null
  tools: ToolTrace[]
  /** 使用者聽到的句子；空陣列＝只看到文字；`null`＝沒有被打斷的回覆。 */
  heard: string[] | null
}

export function startTool(tools: ToolTrace[], event: ToolStartedEvent): void {
  tools.push({ tool: event.tool, preview: event.preview, callId: event.toolCallId, status: 'running' })
}

/** 對到那一次呼叫；沒有 id 就用同名、還在跑的最後一個。 */
export function completeTool(tools: ToolTrace[], event: ToolCompletedEvent): void {
  const trace = tools.findLast(
    (item) =>
      item.status === 'running' &&
      (event.toolCallId === null ? item.tool === event.tool : item.callId === event.toolCallId)
  )
  if (trace !== undefined) trace.status = event.error ? 'failed' : 'done'
}

/** 整段都播完了沒；用最後一句的開始時間＋長度判斷。 */
function isFinished(progress: TurnProgress, atMs: number): boolean {
  if (!progress.settled) return false
  const last = progress.lines.at(-1)
  if (last === undefined) return true
  return last.startedAtMs !== null && atMs >= last.startedAtMs + last.durationMs
}

/** 一輪被切斷（打斷、停止或被新的一輪取代）時，算出要帶給下一輪的東西。 */
export function carryFrom(progress: TurnProgress, nowMs: number): Carry | null {
  const atMs = progress.stoppedAtMs ?? nowMs
  if (isFinished(progress, atMs)) return null

  const heard = progress.lines.filter((line) => line.startedAtMs !== null).map((line) => line.text.trim())
  if (heard.length > 0 || progress.shown) return { priorText: null, tools: [], heard }

  const mergeable = progress.source === 'voice' && progress.stoppedAtMs === null
  return {
    priorText: mergeable ? progress.text : null,
    tools: mergeable ? progress.tools : [],
    heard: progress.heard
  }
}

const TOOL_STATUS: Record<ToolTrace['status'], string> = {
  done: '已完成（成功）',
  failed: '已完成（失敗）',
  running: '已開始、結果不明'
}

function mergedNote(priorText: string): string {
  return [
    `使用者這次的話分成兩段說：說完前段「${priorText}」之後，還沒有聽到任何回覆，就接著說了後段。這次的輸入已經把兩段合在一起。`,
    '對話歷史裡如果已經有前段那句話（或你對它的回覆），那是同一個要求，而且那個回覆使用者完全沒有聽到。請把這次的輸入當成一個完整的要求，只回答一次；前段和後段都要完整回答，前段就算歷史裡已經答過也要再說一次。'
  ].join('\n')
}

function toolsNote(tools: ToolTrace[]): string {
  const lines = tools.map(({ tool, preview, status }) => {
    const detail = preview.replace(/\s+/g, ' ').trim()
    return `- ${TOOL_STATUS[status]}：${tool}${detail.length > 0 ? `（${detail}）` : ''}`
  })
  return [
    '處理前段時已經用過這些工具：',
    ...lines,
    '要不要重做由你判斷；已經成功的動作不要重複執行，結果不明的先確認再決定。'
  ].join('\n')
}

function heardNote(heard: string[]): string {
  if (heard.length === 0) {
    return '你上一段回覆還沒說完就被使用者打斷。使用者沒有聽到任何語音，只在畫面上看到部分文字，所以不要當作整段都已經說過。'
  }
  const last = heard[heard.length - 1]
  const lines = heard.map((text, index) => `${index + 1}. ${text}${index === heard.length - 1 ? '（可能沒聽完）' : ''}`)
  // Hermes 的歷史記的是整段生成的文字，不明說的話它會從歷史停下的地方接，跳過沒播出來的句子。
  return [
    '你上一段回覆說到一半被使用者打斷，使用者只聽到這幾句：',
    ...lines,
    `播放停在「${last}」。對話歷史裡這句之後的文字從來沒有播出來，請當成不存在、還沒說過。`,
    `使用者要你繼續時，你的第一句必須是「${last}」的下一句（清單就是下一項），就算歷史裡已經寫過也要再說一次；不要從歷史最後停下的地方接，也不要從頭重講。`
  ].join('\n')
}

/** 組出這一輪要送的文字與說明；沒有要說明的就不給 `instructions`。 */
export function applyCarry(
  text: string,
  source: InputSource,
  carry: Carry | null
): { text: string; tools: ToolTrace[]; heard: string[] | null; instructions: string | undefined } {
  const priorText = source === 'voice' ? (carry?.priorText ?? null) : null
  const tools = priorText === null ? [] : (carry?.tools ?? [])
  const heard = carry?.heard ?? null

  const notes: string[] = []
  if (heard !== null) notes.push(heardNote(heard))
  if (priorText !== null) notes.push(mergedNote(priorText))
  if (tools.length > 0) notes.push(toolsNote(tools))
  if (notes.length > 0) notes.push('以上是語音播放狀況的說明，不要在回覆裡提到它。')

  return {
    text: priorText === null ? text : joinSpoken([priorText, text]),
    tools,
    heard,
    instructions: notes.length > 0 ? notes.join('\n\n') : undefined
  }
}
