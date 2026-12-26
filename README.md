# ⚡ Garmin Personal MCP (Cloudflare Workers 一鍵部署版)

**繁體中文** | [English](README.en.md)

**免裝 Python、免開電腦、不用買主機，3 分鐘把 Garmin Personal API 變成你的免費雲端 MCP 網址！**

> 支援 **Streamable HTTP MCP**（`POST /mcp`，給 Claude / Cursor / Antigravity / 手機端 AI 連線）與 **REST API**（`GET /health`，給 iPhone 捷徑 / ChatGPT Actions / LINE Bot 呼叫）。

---

## ✅ 開始前準備（只要 3 個帳號）
1. **GitHub 帳號**：免費註冊 https://github.com/signup
2. **Cloudflare 帳號**：免費註冊 https://dash.cloudflare.com/sign-up
3. **Garmin Connect 帳號**：就是你平常用的手錶帳號

> 部署時 Cloudflare 會要你授權 GitHub，並直接跳出兩個密碼欄位，照提示貼上即可。

---

## 🚀 三步無腦上線

### 第一步：取得 Garmin Personal API 金鑰
1. 用瀏覽器登入 [Garmin Connect 網頁版](https://connect.garmin.com/app/settings/personalApiToken)
2. 進入「**設定 -> 個人 API 金鑰（Personal API Key）**」
3. 建立金鑰並複製存好（只會顯示一次）

### 第二步：一鍵部署到免費 Cloudflare Workers
> （推送到 GitHub 後即可直接點擊下方一鍵部署按鈕）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nenbtsou-glitch/garmin-mcp-worker-2)

部署過程會自動請你填入兩個環境密碼（Secrets）：
* `GARMIN_PERSONAL_API_KEY`：貼上剛才申請的 Garmin 金鑰
* `MCP_ACCESS_TOKEN`：自己隨便設一組長密碼，用來鎖住你的專屬網址

部署完成後，你會拿到一串免費網址，例如：
`https://garmin-mcp-worker.<你的帳號>.workers.dev`

### 第三步：接進 Gemini / Claude（網頁與手機版）
1. 在 AI 的「新增遠端 MCP 連接器 / Custom Connector」填入網址即可（**不用再帶 `?token=`**）：
   `https://garmin-mcp-worker.<你的帳號>.workers.dev/mcp`
2. 按連接後會跳出授權頁，輸入你的 `MCP_ACCESS_TOKEN` 當密碼，按「允許授權」即完成。
3. 之後 AI 會自動換發、更新憑證（存取 24 小時、自動續期 30 天），不需 KV、不需額外設定。

> 內建無狀態單人版 OAuth 2.1 + PKCE，所有憑證都用 `MCP_ACCESS_TOKEN` 簽章。若更換 `MCP_ACCESS_TOKEN`，舊憑證會全部失效，需重新連接。

**舊式用法（仍相容）**：
* URL 帶參數：`.../mcp?token=<你的MCP_ACCESS_TOKEN>`，或 Header：`Authorization: Bearer <你的MCP_ACCESS_TOKEN>`
* 瀏覽器 / 捷徑 / ChatGPT Actions 快速測試：
  `https://garmin-mcp-worker.<你的帳號>.workers.dev/health?token=<你的MCP_ACCESS_TOKEN>&date=today`

---

## 🛠️ 提供工具

| 工具名稱 | 說明 |
| :--- | :--- |
| `get_garmin_health` | 一次查詢指定日期（`today` / `yesterday` / `YYYY-MM-DD`）的步數、靜息心率、壓力、卡路里、Body Battery、睡眠時長/分數與昨晚 HRV |
| ↳ 擴充欄位 | `calories_resting` / `calories_active`（基礎／活動熱量）、`distance_m`、`step_goal`、`body_battery_charged` / `body_battery_drained`、`sleep_start` / `sleep_end`、`sleep_deep_pct` / `sleep_rem_pct` / `sleep_light_pct`、`awake_count`、`hrv_weekly_avg`、`hrv_baseline`（`{low, high}`）、`water_ml`（僅 API 有提供時）。Garmin 沒記錄的欄位回傳 `null` |
| `get_garmin_activities` | 查詢最近 1~20 筆運動紀錄（活動名稱、類型、時間、分鐘數、公里數、卡路里、平均心率） |

---

## 💻 本機開發與測試

```bash
npm test
npm run dev
```


### V2 完整唯讀資料目錄（候選版本）
- `get_garmin_readonly_catalog`：列出 Garmin 官方 Python Personal API 中 23 個唯讀資料集及參數，不抓取個人生理資料。
- `get_garmin_readonly_data`：指定單一資料集，取得原始 JSON 欄位（日期範圍每次最多 31 天，避免 Cloudflare 免費方案／回傳大小超限）。包括每日摘要、壓力、步數、水分、體重及目標、飲食、睡眠、Body Battery、HRV、VO2max、心率區間、健康年齡、每日心率、血氧、週期資料（僅適用時）、健康活動、使用者設定、活動明細及訓練內容。端點存在不代表帳號有授權或裝置有資料。
- 歷史活動可設 `include_raw: true` 保留原始欄位，預設只輸出摘要；新工具不會呼叫任意 URL 或修改 Garmin 資料。
- 原始檔 API 官方回傳 ZIP，可能包含 FIT 或其他類型。實際帳號授權、真實日期、分頁、活動 ID、資料可用性及原始檔內容須在既有 Worker 上部署後逐一核實。不得將原始檔或個人健康資料提供給公開日誌。
- 官方資料來源：https://github.com/garmin/connect-personal-api-python/blob/main/src/garmin_personal_api/client.py

V2 亦保留本專案原本擴充之健康摘要欄位。保留既有 Cloudflare Secrets，勿將金鑰放入網址或 Git。

### V3 — Multi-account (private, read-only)
- Keep the original `GARMIN_PERSONAL_API_KEY` and `MCP_ACCESS_TOKEN` unchanged; original account alias and default: `ultranenb`.
- In the same Cloudflare Worker, add a **Secret** named `GARMIN_PERSONAL_API_KEY_SECONDARY` containing the distinct Garmin Personal API Key of the authorized second account; do not put it in a URL, chat or code. Use `account: "secondary"` explicitly (or `/health?account=secondary` with Bearer authentication). Unknown, unavailable or identical account keys cause an error, never fallback to primary.
- `get_garmin_accounts` lists configured aliases without exposing secrets. All data-fetching tools accept `account` and retain read-only routes. Each account uses an independent token cache; rotation invalidates the matching cache. Default and secondary FIT resource URIs cannot collide. Existing MCP OAuth/password protection remains unchanged; all clients you authorize to this same MCP can explicitly select either configured account. Only connect accounts you are authorized to access; do not share the MCP access password.
- Refresh MCP tool definitions in the existing client if `account` is not visible. Existing queries that omit it safely remain on `ultranenb`.
