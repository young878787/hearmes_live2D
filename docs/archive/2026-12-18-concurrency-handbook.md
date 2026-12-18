# 非同步、併發與排程優化：專案盤點與 AI 協作指南

> **已歸檔（2026-12-18）**，通用手冊原文，保留不改。本專案的現行規則看 [`docs/guides/concurrency.md`](../guides/concurrency.md)；
> 哪些不照抄、為什麼，見 [ADR 0012](../decisions/0012-concurrency-rules.md)。

這份文件整理了非同步與併發排程的核心架構觀念、AI 寫作常見效能地雷、依賴切分工作流，以及業界標準的防呆與規範落地做法，可直接作為**專案健檢清單**與 **AI 開發規則庫**使用。

---

## 1. 核心觀念速查表

在盤點任何排程問題前，先區分兩個維度：
* **同步 (Sync) vs. 非同步 (Async)**：呼叫端「要不要原地乾等」。
* **併發 (Concurrency) vs. 並行 (Parallelism)**：任務是「單核輪流切分」還是「多核同時執行」。

| 執行模型 | 底層機制 | 最適合的任務 | 切換成本 | 常見陷阱 |
| :--- | :--- | :--- | :--- | :--- |
| **Event Loop 非同步**<br>(`asyncio`, Node.js) | 單執行緒 + 協作式多工，遇 I/O 讓出控制權 | 大量網路請求、API 串流、WebSocket (**I/O-bound**) | 極低 | 任一任務卡住 CPU，整條迴圈凍結 |
| **多執行緒**<br>(Threads) | OS 搶佔式切換，共享記憶體 | 隔離舊版同步阻塞套件、中量 I/O | 中等 | 共享狀態易 Race Condition / 死鎖；Python 受 GIL 限制 |
| **多行程**<br>(Processes) | 多個獨立實例，記憶體隔離 | 影像/音訊處理、資料壓縮、複雜運算 (**CPU-bound**) | 高 | 記憶體消耗大、IPC 序列化成本高 |
| **輕量級執行緒**<br>(Go Goroutines, Java Virtual Threads) | Runtime M:N 排程器自動映射多核 | 高併發網路 + 多核運算後端 | 極低 | 仍需注意共享記憶體鎖與洩漏 |

---

## 2. 專案盤點清單（Audit Checklist）

拿這份清單掃描現有專案程式碼，特別是 AI 生成的模組，優先抓出以下 6 大效能地雷：

### 語法與模式健檢
- [ ] **偽同步瀑布流**：檢查 `for` 迴圈裡是否對彼此獨立的 I/O 逐一 `await`（應改為 `Semaphore` + `TaskGroup` / `Promise.all`）。
- [ ] **`async` 內偷渡阻塞套件**：檢查 `async def` 裡是否出現 `time.sleep()`、`requests`、同步讀寫大檔或重度 CPU 運算（應換成原生非同步套件，或用 `to_thread` / Worker Pool 隔離）。
- [ ] **用 `sleep` 硬幹輪詢（Polling）**：檢查是否有 `while not ready: await sleep(0.1)` 或用 `sleep(2)` 賭背景任務跑完（應改為 `Event`、`Condition`、`Queue.get()` 或回呼喚醒）。
- [ ] **射後不理的孤兒任務（Task Leak）**：檢查是否有裸呼叫 `asyncio.create_task()` 或沒處理的 Floating Promise，且沒有綁定取消機制與例外處理。
- [ ] **無上限併發與無界佇列**：檢查批次 `gather` / `Promise.all` 是否沒設併發上限（易打爆連線池或觸發 429）；檢查 `Queue()` 是否沒設 `maxsize` 與滿載背壓策略。
- [ ] **混用跨執行緒的鎖**：檢查 `async` 函式內是否誤用 `threading.Lock()` 而非 `asyncio.Lock()`（會導致整條 Event Loop 死鎖）。
- [ ] **缺少逾時保護**：檢查所有外部 API、資料庫與網路呼叫是否都包上明確的 `timeout`。

---

## 3. 依賴切分（Dependency Splitting）實戰 SOP

在寫程式碼前，先將功能拆解為「階段（Stage）」，把沒有資料相依性的任務壓在同一層併發。

### 審查 AI 規劃的 3 個核心問題
1. **抓「假依賴」**：任務 B 沒用到任務 A 的回傳值，卻排在 A 之後？→ 拉到同一層併發。
2. **盯「關鍵路徑」**：同一層併發的耗時由最慢那顆決定。最慢的任務有沒有設 `timeout` 與失敗降級策略？
3. **踢掉「副作用」**：寫 Log、寄通知、更新統計等不影響回傳給使用者的動作，一律移出主流程改為背景執行。

### 給 AI 的規劃階段 Prompt 範本
在實作複雜流程前，直接貼上此指令：

```markdown
在寫任何程式碼之前，請先為這個功能產出「依賴切分與執行拓撲表」，並遵守以下格式與原則：

1. 列出所有子任務，並以表格呈現欄位：
   `| Stage | 任務名稱 | 依賴來源 (Input) | 執行模式 (串行/併發/背景) | 併發上限與 Timeout | 失敗處理 (中斷/降級) |`
2. 凡是沒有資料相依性的 I/O 任務，必須合併在同一個 Stage 併發執行。
3. 不影響主回傳結果的動作（如 Log、埋點、非同步存檔），必須切分至背景執行，不得阻塞主流程。
4. 若某步驟涉及重度 CPU 運算或同步阻塞套件，請在表格中標註需隔離至 Worker/Thread。

請先給我這張表，等我確認切分沒問題後再開始實作。
```

確認表格後，補上下一句鎖死實作：
> 「依賴切分表確認。請嚴格按照這張表的 Stage 結構寫程式碼：同一個 Stage 內的任務一律使用併發原語（含上限與 Timeout）同時執行，禁止拆成迴圈逐一 `await`。」

---

## 4. 業界級防呆與統一寫法（4 層防線）

### 防線 1：封鎖底層裸語法（Banned APIs）
將底層 API 全專案禁用，只允許專案唯一的 `core/concurrency` 模組豁免，強迫所有程式碼走統一出口。

* **Python (`pyproject.toml` - Ruff 設定)**：
```toml
[tool.ruff.lint]
select = ["ASYNC", "TID251"]

[tool.ruff.lint.flake8-tidy-imports.banned-api]
"time.sleep".msg = "禁止阻塞式 sleep，請改用 Event/Queue 喚醒或非同步退避。"
"asyncio.create_task".msg = "禁止裸開背景任務，請改用 TaskGroup 或 core.concurrency。"
"asyncio.gather".msg = "禁止無上限併發，請改用 core.concurrency.map_concurrent。"
"requests".msg = "禁止同步網路請求，請改用專案統一的 async http client。"
```
* **TypeScript / JavaScript (ESLint)**：
  * 開啟 `no-await-in-loop`（抓串行迴圈）
  * 開啟 `@typescript-eslint/no-floating-promises` 與 `no-misused-promises`（抓孤兒任務）
  * 使用 `no-restricted-syntax` / `no-restricted-imports` 禁用裸 `Promise.all` 與 `setInterval`，統一走封裝好的 `runBounded()`。

### 防線 2：統一標準原語選型

| 痛點 | Python 推薦標準 | TS / JS 推薦標準 |
| :--- | :--- | :--- |
| **結構化併發與取消** | `anyio` (`TaskGroup`, `CapacityLimiter`) / Python 3.11+ `TaskGroup` | `p-limit` + `AbortSignal`（輕量）或 `Effect-TS`（嚴格標準化） |
| **失敗重試與退避** | `tenacity` (`@retry`) | `p-retry` / `cockatiel` |
| **CPU / 同步隔離** | `asyncio.to_thread` / `ProcessPoolExecutor` | `piscina` (Worker Thread Pool) |
| **長任務 / 斷點續跑** | Temporal / Taskiq / Celery | Temporal / BullMQ |

### 防線 3：架構分層（Functional Core, Imperative Shell）
* **核心業務層 (`domain/`)**：**嚴格禁止 `async`、I/O 與排程**，只放純同步邏輯與資料轉換。
* **編排與基礎設施層 (`orchestration/` & `infra/`)**：集中處理併發、佇列、重試與外部呼叫。
* **自動化邊界檢查**：使用 `import-linter` (Python) 或 `dependency-cruiser` / `eslint-plugin-boundaries` (TS) 在 CI 中禁止 `domain/` 引入非同步與 I/O 套件。

### 防線 4：測試期執行時防線
1. **假延遲併發測試**：用 Mock 模擬 10 個各 50ms 的 I/O（併發上限 5），在測試中斷言總耗時 `< 250ms`，防止重構時偷偷退回串行（500ms）。
2. **孤兒任務探測**：在測試 teardown 檢查 `asyncio.all_tasks()`（或追蹤未結案的 Promise），有殘留背景任務直接報錯。
3. **Event Loop 阻塞警報**：開發與測試環境開啟 `PYTHONASYNCIODEBUG=1`（設 `slow_callback_duration = 0.05`）或 Node.js `monitorEventLoopDelay`，揪出卡住 Event Loop 的程式碼。

---

## 5. 可直接貼入 `AGENTS.md` / 專案規範的規則範本

```markdown
## Concurrency & Scheduling Rules
1. **No serial loops for independent I/O**: 禁止在 `for` 迴圈中對彼此獨立的 I/O 呼叫 `await`。必須使用專案的統一併發工具（如 `map_concurrent` / `runBounded`）。若任務確有前後相依性，必須在迴圈上方加註解說明原因。
2. **No polling with sleep**: 禁止使用 `while ...: sleep(...)` 等待狀態變更或任務完成。一律改用 `Event`、`Condition`、`Queue.get()` 或回呼/Promise 喚醒。
3. **No unbounded concurrency or queues**: 任何批次併發必須設定上限（Semaphore / pool size）；任何 Queue 必須指定 `maxsize` 並明確定義滿載策略（背壓等待或 drop-oldest）。
4. **No fire-and-forget tasks**: 禁止裸呼叫 `create_task()` 或不處理回傳的 Promise。必須納入 `TaskGroup` / `AbortController` 生命週期管理，且所有外部 I/O 必設 `timeout`。
5. **Isolate blocking work**: 禁止在 `async` 函式內呼叫阻塞式套件（如 `time.sleep`、`requests`、重度 CPU 運算）；必須隔離至 `to_thread` / Worker Pool。
6. **Keep domain pure**: `domain/` 層禁止出現 `async` 與 I/O 呼叫，所有排程與併發調度統一收斂在編排層處理。
```
