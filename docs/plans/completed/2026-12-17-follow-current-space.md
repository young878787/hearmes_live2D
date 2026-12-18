# 角色跟著目前的桌面空間走（macOS Spaces／全螢幕 App）

狀態：結案（2026-12-18）；決策見 [ADR 0008](../../decisions/0008-macos-panel-window.md)

## 1. 問題理解

需求：開著角色時切換桌面（Mission Control 的桌面、全螢幕 App 的那一頁），角色要出現在**目前正在看的那一頁**，不要留在原本那一頁。

現況分析（已實際執行確認）：

- [src/main/window.ts:49-50](../../../src/main/window.ts#L49-L50) 已經呼叫 `setAlwaysOnTop(true, 'screen-saver')` 與 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`。
- 用同一組視窗參數寫最小重現腳本跑 Electron 45.8.1：`isVisibleOnAllWorkspaces()` 在 show 前後都是 `true`，`app.dock.isVisible()` 是 `false`（Electron 對 `visibleOnFullScreen` 會自動把 App 轉成 UIElement）。**旗標本身有設上去。**
- 這台 Mac 只有一個螢幕，`com.apple.spaces` 裡有 `type = 4`（全螢幕 App 空間）。也就是你平常會切到「全螢幕 App 的那一頁」。

使用者回報（2026-12-17）：**有全螢幕 App 時，三指滑動切換頁面，角色沒有跟過來。** 情境確定是 H1，H3 排除；修法有沒有效仍要靠步驟 1、3 實測確認。

| 假設 | 說明 | 可能性 |
|---|---|---|
| H1：切到**全螢幕 App** 那一頁時角色不見 | 一般視窗（`NSWindow`）只靠 `CanJoinAllSpaces`＋`FullScreenAuxiliary` 在新版 macOS 上常浮不上別人的全螢幕空間；Electron 針對這個情況提供 `type: 'panel'`（執行時加上 `NSWindowStyleMaskNonactivatingPanel`，會浮在全螢幕 App 之上，也會出現在所有桌面） | **已確認情境** |
| H2：切**一般桌面**時角色也不跟 | 旗標已是 `true`，理論上應該會跟；若實測也不跟，代表有別的原因（例如點過角色後視窗變成 key window 被系統綁在原空間），要再查 | 低，步驟 1 順便確認 |
| H3：「頁面」指的是別的東西（多螢幕、瀏覽器分頁…） | 已排除 | 排除 |

## 2. 影響範圍

- 只改 [src/main/window.ts](../../../src/main/window.ts) 的視窗建立參數（macOS 限定）。
- 不動 IPC、Renderer、語音管線、資料契約；不影響首音延遲與機密邊界。
- 可能被波及的行為（都列入驗收）：輸入框打字（含注音輸入法）、點擊／拖曳／右鍵選單、透明區滑鼠穿透、托盤顯示／隱藏、Live2D 幀率、Dock 圖示。

## 3. 建議方案

**推薦：macOS 上建視窗時加 `type: 'panel'`，保留既有的 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` 與 `screen-saver` 層級。**

- 理由：這是 Electron 文件說明的「浮在全螢幕 App 上、出現在所有桌面」做法（`electron.d.ts` 裡 `type` 只標成 `string`，panel 的行為說明出自官方文件 `base-window-options`，**實作時要以實測為準**）。一行參數、可直接回退；不新增 dependency、不寫原生模組。
- 代價／風險：panel 是「不搶焦點」的視窗，點角色不會把 App 拉到前景。輸入框能不能正常打字（特別是注音輸入法的選字窗）**必須實測**，這是本方案最大的風險。

替代方案（不推薦，除非推薦方案實測失敗）：

- B. 監聽空間切換後把視窗搬過來：Electron 沒有「目前空間改變」事件，要靠輪詢或原生模組，成本高且會閃。
- C. 寫原生 addon 直接改 `collectionBehavior`：要新增建置鏈與 dependency，違反最小改動。

若 panel 讓輸入框無法打字：停下回報，不硬上；再討論是否改成「輸入時暫時切回一般視窗」之類的取捨（會增加範圍，需你決定）。

## 4. 實作步驟

| # | 步驟 | 驗證方式 |
|---|---|---|
| 1 | **先重現**：`npm run dev` 開角色，三指滑動，依序切到（a）全螢幕 App 那一頁（主要情境）、（b）另一個一般桌面（如果有），各跑一次下方「在場檢查」指令並記錄結果 | 改之前的基準：（a）應該重現「不在目前這一頁」；結果寫進本計畫第 7 節 |
| 2 | [window.ts](../../../src/main/window.ts) 建視窗參數加 `...(process.platform === 'darwin' ? { type: 'panel' } : {})`，更新檔頭註解說明為什麼要 panel | typecheck、build 通過 |
| 3 | 重跑步驟 1 的兩種切換＋第 5 節的互動驗收 | 全部通過才進下一步 |
| 4 | 在 [docs/guides/pitfalls.md](../../guides/pitfalls.md) 補一條「只設 visibleOnAllWorkspaces 浮不上全螢幕 App → 要 `type: 'panel'`」；[docs/flows/app-shell.md](../../flows/app-shell.md) 建視窗那格補「panel」字樣 | lint 全套 0 違規 |
| 5 | 驗證 → commit → push（`fix: 角色跟著目前桌面空間（macOS panel 視窗）`） | 見第 5 節 |

「在場檢查」指令（列出**目前這一頁**畫面上的 Electron 視窗；有列出 480×480 那個就代表角色在場）：

```bash
osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); const a = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)); ObjC.deepUnwrap(a).filter(w => /Electron|Hermes/i.test(w.kCGWindowOwnerName)).map(w => w.kCGWindowOwnerName + " " + JSON.stringify(w.kCGWindowBounds)).join("\n") || "不在目前這一頁"'
```

（指令本身已在這台機器實際跑過，能正常列出／回報「不在」。）

## 5. 驗收計畫

### 自動化

| 項目 | 指令 | 通過標準 | 失敗處置 |
|---|---|---|---|
| 型別 | `npm run typecheck` | 0 error | 修到過 |
| 單元測試 | `npm test` | 全綠（本次不新增單元測試：改的是 Electron 視窗參數，vitest 環境沒有 BrowserWindow） | 修到過 |
| 建置 | `npm run build` | 成功 | 修到過 |
| Lint | `bash ../Rushia_on/scripts/lint.sh hearmes_live2D` | 0 違規 | 修程式，不放寬規則 |

### 真實環境（本機 `npm run dev`，需要你在電腦前操作切換）

| 項目 | 操作 | 通過標準 | 失敗處置 |
|---|---|---|---|
| 全螢幕 App（主要） | 三指滑動切到全螢幕 App 那一頁，跑「在場檢查」 | 列出 480×480 的視窗，肉眼看得到角色浮在全螢幕 App 之上 | 停下回報，不疊其他修法 |
| 一般桌面 | 三指滑動切到另一個一般桌面，跑「在場檢查」 | 同上 | 停下回報（代表 H2，原因另查） |
| 切回原桌面 | 切回來 | 角色仍在、位置不變 | 停下回報 |

### 人工互動驗收（改成 panel 後最容易壞的地方）

| 項目 | 操作 | 通過標準 |
|---|---|---|
| 輸入框英數 | 點輸入框打英文、按 Enter 送出 | 文字正確送出、有回覆泡泡 |
| 輸入框注音 | 用注音打中文、選字 | 選字窗出現在輸入框附近，能選字送出 |
| 點擊穿透 | 點角色周圍透明區 | 點到下面的視窗 |
| 拖曳與右鍵 | 拖角色、對角色按右鍵 | 能拖動；四種模式選單出現且能切換 |
| 托盤 | 點托盤圖示兩次 | 隱藏 → 顯示，顯示後仍在目前這一頁 |
| 語音 | 開口說一句 | 能收音、有回覆語音（確認 panel 不影響麥克風） |
| 幀率 | 開 DevTools Performance 或既有 fps 顯示看 10 秒 | ≥ 55fps |

**需要你確認通過標準的地方**：注音輸入法的選字窗「出現在輸入框附近」是否就算過？若選字窗位置偏掉但能打字，算過還是不過？

### 不在本次範圍

- 多螢幕（目前只有一個螢幕）。
- Windows 版（`setVisibleOnAllWorkspaces` 在 Windows 本來就無作用，Windows 沒有同等的「桌面空間」問題要處理）。
- 打包後的 `.app`（本 repo 尚未有打包設定，等打包時再驗一次）。

## 6. 風險與假設

- 情境已確認：三指滑動切到全螢幕 App 那一頁（H1）。
- panel 不搶焦點：點角色後鍵盤焦點可能還留在原本的 App，必須點到輸入框才能打字；若你希望點角色就能直接打字，需另外討論。
- 若步驟 1 發現一般桌面也不跟（H2），一樣先套 panel 再測；panel 修不好一般桌面時停下回報，不再往下疊修法。

## 7. 實測紀錄

- 2026-12-17 使用者回報：全螢幕 App＋三指切換頁面，角色沒有跟過來（改之前）。
- 2026-12-18 步驟 1、3 實測（Claude 用 `System Events` 送 Ctrl+←／→ 切換空間；這台只有「桌面 1」與「Orca 全螢幕」兩個空間；在場檢查加印目前頁面的全螢幕擁有者，確認真的切到了）：

| 版本 | 一般桌面（啟動後） | 切到 Orca 全螢幕 | 切回一般桌面 |
|---|---|---|---|
| 改之前（無 panel） | 在場 480×480 @(936,396) | **不在目前這一頁**（重現） | 在場、位置不變 |
| 改之後（panel），來回 2 輪 | 在場 | **在場**、位置不變 | 在場、位置不變 |

- 改之後麥克風正常（dev log 有 `speech:start`、Smart Turn 探測）；Hermes／TTS 前後都 `fetch failed`（遠端連不上，與本次無關），回覆語音未驗。
- 自動化：typecheck 0 error、vitest 42 檔 690 測試全綠、build 成功（`out/main/index.js` 含 `type: "panel"`）、lint 全套 0 違規。
- 人工互動驗收（輸入框英數／注音、點擊穿透、拖曳與右鍵、托盤隱藏→顯示、幀率）：Claude 未執行；使用者 2026-12-18 指示直接結案，未逐項回報結果。注音選字窗的通過標準未定。
