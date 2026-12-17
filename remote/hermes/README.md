# 遠端 Hermes 部署範本（`desktop-pet` profile）

這個目錄是遠端 **Hermes Agent**（`NousResearch/hermes-agent`）上 `desktop-pet` profile 的設定範本。

- 這裡只有**範本**：本 repo 不會自動部署、不會連線、也不會修改遠端主機，全部由使用者手動做。
- 範本裡**沒有任何真實 IP、token、金鑰**，敏感值一律是 `${ENV_VAR}` 占位符。
- `desktop-pet` 的角色：大腦在遠端，「手」在本機筆電。遠端不該有任何能在伺服器上
  執行命令或改檔案的工具，所有對使用者電腦的操作都走本機 Electron 的 Local MCP Server。

> **欄位查證日期：2026-12-17**，依據 Hermes Agent 官方文件
> （API Server、Profiles、Tools & Toolsets、MCP、Configuration、Personality & SOUL.md）。
> Hermes 迭代很快，欄位可能變動。部署前請用 `desktop-pet config check` 與本檔
> 「3. 驗證」章節再對一次。不確定的地方在檔案裡以 `# 待確認：` 標註，
> 最後的「6. 待確認清單」有彙整。

## 檔案表

| 檔 | 部署到（遠端主機） | 職責 |
|---|---|---|
| [`config.yaml`](config.yaml) | `~/.hermes/profiles/desktop-pet/config.yaml` | 停用遠端 terminal／檔案類 toolset；掛上本機 MCP |
| [`SOUL.md`](SOUL.md) | `~/.hermes/profiles/desktop-pet/SOUL.md` | 雙軌輸出規範（口語軌／視覺卡片） |
| [`desktop-pet.env.example`](desktop-pet.env.example) | `~/.hermes/profiles/desktop-pet/.env` | API Server 綁定、MCP 端點與 token |
| [`wireguard-order.conf`](wireguard-order.conf) | `/etc/systemd/system/hermes-gateway-desktop-pet.service.d/` | 讓 gateway 排在 `wg-quick@wg0` 之後啟動 |

profile 目錄長相（`hermes profile create` 會建好骨架）：

```text
~/.hermes/profiles/desktop-pet/
├── config.yaml     # 本範本要合併進去
├── .env            # 由 desktop-pet.env.example 改名填入
├── SOUL.md         # 直接放本範本
├── memories/  skills/  cron/  sessions/  logs/
```

---

## 1. 前提（這些沒到位就先不要往下做）

### 1.1 WireGuard

- 遠端主機與筆電的 wg 已互通（`wg` / `wg show` 看得到對面 peer 的 handshake）。
- 筆電 peer 要**固定 wg IP** 並設 `PersistentKeepalive = 25`，
  否則筆電在 NAT 後面，遠端連不回來（本機 MCP 是反向連線，遠端要主動連筆電）。
- 遠端主機的 `API_SERVER_HOST` 要用**遠端自己的 wg IP**。

### 1.2 防火牆：8642 與 TTS port 只對 `wg0` 開放

`API_SERVER_KEY` 只是第二層，第一層是「公網打不進來」。

- 只允許 `wg0` 介面進 `8642`（Hermes API Server）與 TTS 的 `8088`（irodori-tts）。
- 確認**沒有**更寬的規則（例如 `allow 8642/tcp` 而沒限定介面）蓋過去。
- 預設 deny incoming 要保持開著。

ufw 的例子（其他防火牆要換成等價規則）：

```bash
sudo ufw allow in on wg0 to any port 8642 proto tcp
sudo ufw allow in on wg0 to any port 8088 proto tcp
sudo ufw status numbered        # 確認規則編號與介面都對
```

> irodori-tts 本身預設綁 `127.0.0.1:8088`、沒有驗證機制，
> 要改綁遠端 wg IP（或在前面加一層只聽 wg IP 的反向代理）。
> **TTS 服務本身的部署不在這個目錄的範圍**，這裡只列出前提。

### 1.3 systemd 啟動順序

gateway 綁 wg IP，所以一定要排在 `wg-quick@wg0` 之後，見 [`wireguard-order.conf`](wireguard-order.conf)。

### 1.4 本機 Electron 端

- 本機 repo 根目錄的 `.env` 要填好，其中 `MCP_BEARER_TOKEN` 必須和遠端的
  `DESKTOP_PET_MCP_TOKEN` **完全相同**。
- 本機 OS 防火牆要允許 wg 介面 inbound 到 `MCP_PORT`。

---

## 2. 部署步驟

> ⚠️ `config.yaml` 是**要合併進去**的片段，不是可以整個覆蓋的檔案。
> Hermes 的 `config.yaml` 還有 model／provider 等設定，覆蓋會洗掉。
> YAML 同一個頂層索引出現兩次會互相蓋掉，合併時不要重複寫 `agent:` 或 `mcp_servers:`。

```bash
# 0. 先留退路
cp -a ~/.hermes ~/.hermes.bak-$(date +%F)

# 1. 建立 profile（會自動建立目錄骨架與 `desktop-pet` 命令別名）
hermes profile create desktop-pet

# 2. 設定模型與 provider（不在本範本範圍，Hermes 自己的流程）
desktop-pet setup
```

```bash
# 3. 合併 config.yaml：把 remote/hermes/config.yaml 的兩段（agent、mcp_servers）
#    插進 ~/.hermes/profiles/desktop-pet/config.yaml
${EDITOR:-vi} ~/.hermes/profiles/desktop-pet/config.yaml

# 4. 放 SOUL.md
cp remote/hermes/SOUL.md ~/.hermes/profiles/desktop-pet/SOUL.md

# 5. 填 .env（改名＋填值，然後收緊權限）
cp remote/hermes/desktop-pet.env.example ~/.hermes/profiles/desktop-pet/.env
${EDITOR:-vi} ~/.hermes/profiles/desktop-pet/.env
chmod 600 ~/.hermes/profiles/desktop-pet/.env
```

```bash
# 6. 裝 systemd drop-in（服務名稱先確認，見 wireguard-order.conf 的待確認）
sudo mkdir -p /etc/systemd/system/hermes-gateway-desktop-pet.service.d
sudo cp remote/hermes/wireguard-order.conf \
  /etc/systemd/system/hermes-gateway-desktop-pet.service.d/
sudo systemctl daemon-reload

# 7. 裝服務並啟動（per-profile gateway 模式）
desktop-pet gateway install
sudo systemctl restart hermes-gateway-desktop-pet
systemctl show hermes-gateway-desktop-pet -p After -p Wants   # 應看到 wg-quick@wg0.service
```

> **multiplex 模式的差別**：`gateway.multiplex_profiles: true` 時只有一個 gateway 程序
> （default profile 的），`api_server` 這種「會綁埠的平台」只能設在 default profile，
> 其他 profile 透過 `/p/<profile>` 前綴走同一個 listener。
> 那時候：`.env` 與 drop-in 都要改到 default profile 的服務上，
> 本機 `.env` 的 `HERMES_BASE_URL` 要加 `/p/desktop-pet`。

---

## 3. 驗證

### 3.1 API Server 有起來，而且只對 wg 開放

```bash
# 在筆電上（經 WireGuard）：應回 {"status":"ok"}
curl -sS http://<遠端 wg IP>:8642/health

# 錯誤的 key：應回 401／403，而不是 200
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer wrong-key" http://<遠端 wg IP>:8642/v1/models
```

**公網一定要測不到**：從手機熱點（離家、不經 WireGuard）打同一個公網 IP 的 8642，
應該連不上。連得上就代表防火牆規則漏了，**先修這個再繼續**。

### 3.2 遠端 toolset 真的被停用了

```bash
curl -sS -H "Authorization: Bearer $API_SERVER_KEY" \
  http://<遠端 wg IP>:8642/v1/toolsets | jq
```

通過標準：

- 出現 `mcp-desktop_pet`，且它的工具是下面那 6 個。
- **沒有** `terminal`、`file`、`code_execution`、`computer_use` 這幾個 toolset，
  工具清單裡也不該出現 `terminal`、`read_file`、`write_file`、`patch`、
  `search_files`、`execute_code`、`computer_use`。

> 為什麼要特別查：`hermes-api-server` 這個平台 toolset 預設「除 clarify／
> send_message／tts 之外全部保留」，光靠「我沒特別開」是不夠的。

### 3.3 本機 MCP 的 6 個工具

```bash
# 在遠端主機上，筆電要開著、wg 連著
desktop-pet mcp test desktop_pet
```

或直接在聊天裡叫一個工具（例如「幫我讀一下剪貼簿」）。

- 6 個工具全部可用。
- 換一個錯的 token → 應被拒。
- 從非 allowlist 的 IP → 應被拒（這是本機 Electron 的 IP allowlist 在擋，不是 Hermes）。

### 3.4 雙軌輸出（計畫的 R10）

請 Hermes 寫一段程式碼，通過標準：

- 語音只唸 1～3 句，且**沒有**唸出任何反引號、Markdown 符號、網址、路徑。
- 程式碼只出現在卡片，**沒有**被送進 TTS。
- 句首情緒標籤有被本機解析成 Live2D cue，**沒有**被唸出來。

不合就改 [`SOUL.md`](SOUL.md) 的雙軌章節，不要改本機解析器去遷就它。

---

## 4. 刻意不定義的內容

以下**由使用者自己在 `SOUL.md` 維護**，範本刻意留白：

| 不定義 | 為什麼 |
|---|---|
| 角色設定、性格 | 這是「你的寵物」，不是實作範本該決定的事 |
| 口頭禪、語尾習慣 | 同上；而且它會進語音，改了聽得出來 |
| 對使用者的稱呼 | 同上 |
| 自稱、自我介紹詞 | 同上 |
| 整體語域（賣萌／冷靜／毒舌⋯⋯） | 同上 |

也**不在**這個目錄範圍：模型與 provider 設定（`desktop-pet setup`）、
irodori-tts 服務本身的部署、本機 Electron 的 `.env`。

`SOUL.md` 裡「雙軌輸出」那一節**不要動**：它是和本機客戶端的介面契約，
改了本機就會解析錯。角色內容請加在別的章節。

---

## 5. 已知行為與限制

這些是 Hermes 本身的行為，本專案不處理，但要知道：

- **筆電休眠後工具會慢半拍回來**。首次連線失敗會退避重試（30 秒起、倍數成長到 10 分鐘）；
  重試次數用盡後會被「parked」：工具先移除，5 分鐘後試一次，之後每次失敗拉長到最多 1 小時。
  所以筆電喚醒後，工具可能要等一段時間才恢復。要馬上重試就用 `/reload mcp`。
- **token 錯不會一直重試**。用靜態 `Authorization` header 的遠端 server 若在連線時回 401／403，
  Hermes 會**立刻 park 並停止重試**（日誌寫 `credentials rejected`）。
  修好 token 之後要 `/reload mcp` 或等它下一次自檢，才不會停在假的失敗狀態。
  → 所以第一次部署時 token 要一次填對。
- **`SOUL.md` 有長度上限**：所有 context 檔合計 20,000 字元，超過會被截斷。
- **`SOUL.md` 改了要開新 session** 才乾淨生效，舊 session 可能沿用舊 prompt。
- **`config.yaml` 有 hot-reload**：正在跑的 gateway 會 watching，
  新增的 MCP 項目會被連上，移除或 `enabled: false` 的項目約一分鐘內被拆掉。
- **打斷（barge-in）時舊句會丟棄**，所以重點要講在前面（`SOUL.md` 已寫進規範）。

---

## 6. 待確認清單

部署前需要使用者確認／填入的項目。檔案裡也有對應的 `# 待確認：` 標註。

### 要填的值

- [ ] `API_SERVER_HOST`：遠端主機的 wg IP
- [ ] `API_SERVER_KEY`：高強度隨機字串（要和本機 `.env` 的 `HERMES_API_KEY` 同值）
- [ ] `DESKTOP_PET_MCP_URL`：本機 wg IP＋埠＋端點路徑
- [ ] `DESKTOP_PET_MCP_TOKEN`：和本機 `.env` 的 `MCP_BEARER_TOKEN` 同值
- [ ] `wg-quick@wg0` 的介面名稱（不是 `wg0` 就改 drop-in）

### 要跟其他階段對過的契約

- [ ] **card 圍欄格式**（`SOUL.md`）：三個還是四個反引號、語言標記寫法、結尾要不要閉合
      → 和 **S3** 的雙軌解析器對過，兩邊只能有一個版本
- [ ] **情緒標籤詞表**（`SOUL.md`）：`happy`／`worried`／`teasing`／`thinking`
      → 和 **S3** 的「情緒標籤 → Live2D cue」對應對過（對齊 `docs/hermes_live2d.md` §3.1 的 cue）
- [ ] **6 個工具的名稱**（`config.yaml` 的 `tools.include`）
      → 和 **S8** 本機 MCP Server 實際公布的原始工具名對過
- [ ] **MCP 端點路徑**（`DESKTOP_PET_MCP_URL` 的路徑部分）→ 和 **S8** 對過

### 要在遠端主機上查證的

- [ ] systemd 服務名稱是否為 `hermes-gateway-desktop-pet`
      （`systemctl list-unit-files 'hermes-gateway-*'`）
- [ ] 8642 有沒有被其他 profile 占用；per-profile 還是 multiplex 模式
- [ ] Hermes 版本與本範本的欄位是否一致（`desktop-pet config check`）
