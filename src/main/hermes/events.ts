/**
 * Hermes Runs API 的事件型別（計畫 S3）。
 *
 * 事件名稱以 Hermes 官方 API Server 文件為準：
 * - 文字串流是 `message.delta`（欄位 `delta`），中途評註是 `message.interim`；
 * - 工具是 `tool.started`／`tool.completed`；
 * - 結尾是 `run.completed`／`run.failed`／`run.cancelled`／`run.interrupted`；
 * - 等人確認時是 `approval.request`。
 *
 * **不是** `output_text.delta`／`function_call`（那是 Responses API 的名稱），Runs 串流也**沒有**
 * `tool.failed`：工具成敗看 `tool.completed` 的 `error` 布林值（計畫 §0）。
 *
 * 每個事件都保留 `raw`（伺服器送的原始 payload，未修改）：R3 要用它核對 `tool.completed` 的實際內容，
 * 之後要加新的判讀規則也不必改解析器。
 */

/** 原始 payload 的型別別名（一個 JSON 物件）。 */
export type RunsRawPayload = Record<string, unknown>

/** 終止事件的名稱。收到這四個其中一個，這輪就結束了。 */
export const TERMINAL_RUN_EVENTS = ['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted'] as const

/** 終止事件名稱的聯集型別。 */
export type TerminalRunEventName = (typeof TERMINAL_RUN_EVENTS)[number]

/** 每個事件都帶的共同欄位。 */
export interface RunsEventEnvelope {
  /** run id；伺服器沒帶時是 null。 */
  runId: string | null
  /** Hermes 的事件流水號（從 0 起算）；缺值是 null。 */
  seq: number | null
  /** 伺服器的 Unix 時間戳（秒）；缺值是 null。 */
  timestamp: number | null
  /** 原始 payload，原封不動保留。 */
  raw: RunsRawPayload
}

/** 中文串流的一小塊。口語軌只吃這個（`text` 對應 wire 上的 `delta`）。 */
export interface MessageDeltaEvent extends RunsEventEnvelope {
  type: 'message.delta'
  text: string
}

/** 中途評註（工具之間的旁白）。`alreadyStreamed` 為 true 表示同一份文字也用 `message.delta` 送過了。 */
export interface MessageInterimEvent extends RunsEventEnvelope {
  type: 'message.interim'
  text: string
  alreadyStreamed: boolean
}

/** 工具開始執行。`preview` 是參數的預覽（已去敏、截斷）。 */
export interface ToolStartedEvent extends RunsEventEnvelope {
  type: 'tool.started'
  tool: string
  preview: string
  toolCallId: string | null
}

/**
 * 工具執行完畢。`error` 是 wire 上的同名布林欄位：工具本身失敗、被拒絕（`BLOCKED: ...`）或核准被駁回時為 true。
 * `preview` 是結果預覽（去敏後截到 500 字元），不是完整輸出。
 */
export interface ToolCompletedEvent extends RunsEventEnvelope {
  type: 'tool.completed'
  tool: string
  preview: string | null
  /** 工具執行的秒數；伺服器沒帶時是 null。 */
  durationSeconds: number | null
  error: boolean
  toolCallId: string | null
}

/** Hermes 要人確認（例如被核准政策擋下的工具）。title／detail 是從 `command`／`description` 盡量取的。 */
export interface ApprovalRequestEvent extends RunsEventEnvelope {
  type: 'approval.request'
  /** 回答時要放進 `request_id` 的值；wire 上叫 `request_id` 或 `prompt_id`（`/v1/runs` 送後者），都沒有是 null。 */
  requestId: string | null
  /** 有帶的話，回答時必須原樣帶回，否則遠端會拒絕；缺值是 null。 */
  executionGeneration: number | null
  title: string
  detail: string
  /** 可以回答的選項（`once`／`session`／`always`／`deny`），伺服器沒帶時是空陣列。 */
  choices: string[]
}

/** 一輪結束。`error` 是失敗原因的文字（wire 上只有失敗時才有）。 */
export interface RunTerminalEvent extends RunsEventEnvelope {
  type: TerminalRunEventName
  completed: boolean
  partial: boolean
  interrupted: boolean
  error: string | null
}

/** 文件裡出現但本專案目前不特別解讀的事件（例如 `subagent.start`、`reasoning.available`）。 */
export interface OtherRunsEvent extends RunsEventEnvelope {
  type: string
}

/** Runs 串流會送出的任何事件。 */
export type RunsEvent =
  | MessageDeltaEvent
  | MessageInterimEvent
  | ToolStartedEvent
  | ToolCompletedEvent
  | ApprovalRequestEvent
  | RunTerminalEvent
  | OtherRunsEvent

/** 這個名稱是不是終止事件。 */
export function isTerminalRunEvent(type: string): boolean {
  return (TERMINAL_RUN_EVENTS as readonly string[]).includes(type)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

/**
 * 把一筆 `data:` 的內容解析成事件。
 * 回傳 null 的情況：不是 JSON、不是物件、沒有 `event` 欄位，或是 `data: [DONE]` 這種結束旗標。
 * 事件名稱認識幾個就拆成對應型別，其餘一律包成 `OtherRunsEvent`（`type` 保留原名、`raw` 保留全部）。
 */
export function parseRunsEvent(data: string): RunsEvent | null {
  const trimmed = data.trim()
  if (trimmed.length === 0 || trimmed === '[DONE]') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const payload = parsed as RunsRawPayload
  const name = asString(payload.event)
  if (name === null) return null

  const envelope: RunsEventEnvelope = {
    runId: asString(payload.run_id),
    seq: asNumber(payload.seq),
    timestamp: asNumber(payload.timestamp),
    raw: payload
  }

  switch (name) {
    case 'message.delta':
      return { ...envelope, type: name, text: asString(payload.delta) ?? '' }
    case 'message.interim':
      return {
        ...envelope,
        type: name,
        text: asString(payload.text) ?? '',
        alreadyStreamed: payload.already_streamed === true
      }
    case 'tool.started':
      return {
        ...envelope,
        type: name,
        tool: asString(payload.tool) ?? '',
        preview: asString(payload.preview) ?? '',
        toolCallId: asString(payload.tool_call_id)
      }
    case 'tool.completed':
      return {
        ...envelope,
        type: name,
        tool: asString(payload.tool) ?? '',
        preview: asString(payload.preview),
        durationSeconds: asNumber(payload.duration),
        error: payload.error === true,
        toolCallId: asString(payload.tool_call_id)
      }
    case 'approval.request':
      return {
        ...envelope,
        type: name,
        requestId: asString(payload.request_id) ?? asString(payload.prompt_id),
        executionGeneration: asNumber(payload.execution_generation),
        title: asString(payload.command) ?? asString(payload.tool) ?? 'Hermes 需要確認',
        detail: asString(payload.description) ?? '',
        choices: asStringList(payload.choices)
      }
    case 'run.completed':
    case 'run.failed':
    case 'run.cancelled':
    case 'run.interrupted':
      return {
        ...envelope,
        type: name as TerminalRunEventName,
        completed: payload.completed === true,
        partial: payload.partial === true,
        interrupted: payload.interrupted === true,
        error: asString(payload.error)
      }
    default:
      return { ...envelope, type: name }
  }
}
