# Antigravity Token HUD

![Token HUD 预览](docs/preview.png)

> 社区插件，非 Google 官方出品。仅支持 Antigravity App 的**全局**插件（右侧辅助栏）。
>
> **状态**：v0.2.3 · 已在 macOS 与 Windows 11 / Antigravity App 实测。

一个给 Google Antigravity 桌面 App 用的**只读**插件：在右侧辅助栏（Auxiliary Pane）实时显示当前对话的：

- **上下文占用**：最近一次调用的 prompt + output 估算占用，及 Antigravity 本机报告的上下文上限（百分比）
- **输出速度**：最近一次有效采样的 tok/s，以及最近 8 次的加权平均
- **缓存命中率**：最近一次调用的 cache hit，以及整段会话的累计命中率
- **Token 用量**：本会话累计输入（未缓存 / 缓存读取）、输出、总计与调用次数
- **Gemini 池子额度**：5 小时与每周两个额度窗口的剩余比例、已用比例、重置时间；快用完时会变黄/变红
- **本机用量 / 周额度**：在 Gemini 池子下方显示今日（本机自然日）、本周（周一 00:00 至今）累计分别占周额度的百分比。额度中途重置不会清零今日/本周累计，周内多次重置时本周累计可以超过 100%；周额度金额沿用上次有效估算。清理本地对话记录后估算会不准，界面上会给出提示

数据 100% 来自本机，只读，不发任何外部网络请求。

> **UI 位置说明（重要）**
>
> Antigravity 官方插件 API 目前只提供 sidecar 的 **辅助栏 / 侧栏 / 整页 / MCP Apps** 等界面位置，**没有 DSH 那种贴在输入框旁边、底部留白的 composer 槽位**。
> 因此本插件显示在**右侧辅助栏**。想要“输入框旁常驻一条”的效果，社区是用 CDP 注入页面 DOM 实现的（非官方、需要带调试端口重启 App，升级后容易坏）；这个版本没有做那种非官方注入。
> 但指标本身（速度、Token、缓存、上下文、5 小时/每周额度）都已实现。

## 截图/界面

```
┌ TOKEN HUD                     ● 实时 ┐
│ 上下文                       63.9% │
│ 327.4K / 512K                      │
│ ██████████████░░░░░░               │
│ 最近一次调用的上下文占用  Gemini 4 Neon (Medium) │
├──────────────┬─────────────────────┤
│ 输出速度      │ 缓存命中率           │
│ 11 tok/s     │ 99.2%               │
│ 近 8 次平均 35│ 本次 99.2% · 会话 89.5%│
├──────────────┼─────────────────────┤
│ Token 用量    │ 调用次数             │
│ 39.14M       │ 206                 │
├──────────────┴─────────────────────┤
│ GEMINI 池子                          │
│ 5 小时额度          剩余 53.7% 已用 46.3%│
│ ███████░░░░░░                      │
│ 12-24 14:21 · 2 小时 32 分后刷新      │
│ 每周额度            剩余 12.7% 已用 87.3%│
│ ███░░░░░░░░░░                      │
│ 12-28 09:22 · 3 天 16 小时后刷新      │
├──────────────┬─────────────────────┤
│ 本机用量 / 周额度    周额度 ≈ $38.70 │
│ 今日 31.9% 占周额度  │ 本周(周一至今) 30.9% 占周额度│
│ 今日按自然日、本周按自然周；额度重置不清零。清理对话记录后… │
└────────────────────────────────────┘
```

## 安装

前提：Antigravity App 2.43.0 或更新版本。sidecar 只在**全局**插件目录生效；请放入 `~/.gemini/config/plugins/`（Windows 是 `%USERPROFILE%\.gemini\config\plugins\`），不要放在工作区的 `.agents/plugins/`。

### 方式一：Antigravity CLI

```bash
agy plugin install https://github.com/leai9572000/antigravity-token-hud
```

### 方式二：手动（只用 App）

**Windows 11**：下载仓库 zip 并解压，进入 `antigravity-token-hud` 文件夹，打开 PowerShell 运行：

```powershell
.\install.ps1
```

脚本只是把整个文件夹复制到 `%USERPROFILE%\.gemini\config\plugins\antigravity-token-hud`。也可以手动复制。

**macOS / Linux**：复制到 `~/.gemini/config/plugins/antigravity-token-hud`（或运行 `./install.sh`）。

### 启用与打开

1. 完全退出并重开 Antigravity App（如果刚安装完列表里没出现）。
2. 左侧 **Plugins → Installed** → 找到 **Token HUD · 缓存、速度与额度** → **Enable**。首次启用若出现 sidecar 权限确认，按界面提示允许。
3. 在右侧辅助栏（Auxiliary Pane）的 `＋` 菜单里选 **Token HUD**；开启后每 2 秒自动刷新。

> 实测环境：macOS + Windows 11。

## 文件结构

```
antigravity-token-hud/
├── plugin.json
├── LICENSE
├── .gitignore
├── assets/logo.svg
├── install.ps1 / install.sh
├── tests/
│   ├── stats.test.mjs
│   ├── rpc-helpers.test.mjs
│   └── usage.test.mjs
└── sidecars/token_hud/
    ├── sidecar.json      # has_web_ui, AUX_PANE
    ├── main.mjs          # SidecarApp HTTP API + 本地数据源拼装
    ├── stats.mjs         # transcript 统计（纯函数）
    ├── usage.mjs         # 本机花费 / 周额度估算（纯函数）
    ├── rpc.mjs           # Antigravity 本地 RPC（额度 / 上下文上限）
    ├── ui.html / ui.css / ui.js
```

## 数据口径

- **transcript**：`<appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`，只取 `source=MODEL, type=PLANNER_RESPONSE` 且带 token 字段的行。
  - `input_tokens` = 未命中缓存的输入；
  - `cache_read_tokens` = 从 prompt cache 读到的输入；
  - `output_tokens` = 输出；
  - 本次缓存命中率 = `cache_read_tokens / (input_tokens + cache_read_tokens)`；
  - 上下文占用 = `input_tokens + cache_read_tokens + output_tokens`（与 Antigravity 的 `contextWindowUsage.estimatedTokensUsed` 实测一致）。
- **上下文上限**：调用本机 Antigravity RPC `StreamAgentStateUpdates` 的 `contextWindowUsage.maxContextTokens`（在 2.43.0 上实测为 512000）。解析异常或读不到时显示“上限未知”。
- **Gemini 额度**：调用本机 Antigravity RPC `RetrieveUserQuotaSummary`，取 `Gemini Models` 组的 `5h` 与 `weekly` 两个 bucket。显示的是“剩余 `remainingFraction`”和“已用 `1 - remainingFraction`”。额度接口 30 秒缓存一次。
- **本机用量 / 周额度**：扫描所有本地会话的 transcript，只统计 Gemini Models 组（`gemini-*`、Orchestrator、`flash-worker`）的 `PLANNER_RESPONSE`，按公开 API 标准价（USD / 1M tokens）把 token 折算成等值美元。Antigravity 的额度按 token 成本消耗，因此：
  - 周额度估算 = 当前额度周期（官方 weekly `resetTime` 往前 7 天）的本机花费 ÷ 官方 weekly 已用比例。官方已用不足 1% 时不更新估算，不足 5% 标“粗估”。
  - **多设备 / 历史缺失自动识别与增量校准**：同一账号在多台设备（如 Mac + Windows）切换使用或清理过本地对话记录时，本机 transcript 仅覆盖周期内的一部分花费，直接用“本机花费 ÷ 官方已用比例”会严重低估周额度并高估今日/本周占比。插件会结合 5 小时与每周额度的一致性以及额度跳变观测自动识别历史缺失，停用整周期反推，并在本机产生新用量触发额度刷新时改用**增量校准**（`Δ本机花费 ÷ Δ官方周额度已用比例`，并过滤其它设备同时活跃导致的低斜率区间），校准完成后标记为“增量校准”。
  - 今日 = 本机时区的自然日（00:00 至今）；本周 = 本机时区的自然周（周一 00:00 至今，周日结束）。两个累计都**不随**官方额度重置清零，周内额度多次重置时本周累计可以超过 100%。
  - 官方周额度刷新、已用不足 1% 或额度接口暂时读不到时，沿用上次保存在 sidecar 数据目录 `weekly-quota-cap.json` 的有效周额度估算，避免今日/本周占比突然清零或显示 `—`。
  - 只用本机 transcript 估算；清理对话记录会让本机花费变少，其它设备使用同一账号时也没有计入，所以这两个百分比是估算值，不是官方账单。
- **输出速度**：`output_tokens / (下一条 GENERIC 步骤的 created_at − 本条 PLANNER_RESPONSE 的 created_at)`，只取 0–300 秒内的样本，向上取整到秒；`tok/s` 是**估算值**（transcript 的时间戳只有秒精度）。它和 Antigravity 自己的生成耗时口径可能略有不同。

这些 RPC 是 Antigravity App 的本地接口，不是公开承诺的稳定 API；升级后若某个数字变成“—”，多半是这里字段改了，改 `rpc.mjs` 即可。插件本身放在 `~/.gemini/config/plugins/` 下，**升级 Antigravity 不会删除插件或清除启用状态**，但界面/数据接口的兼容性需要每次大版本后验证一下。

## 安全边界

- 不修改 transcript、不写 session、不发外部请求、不落盘任何凭据；只在 sidecar 自己的数据目录写一份 `weekly-quota-cap.json`（周额度估算数值与更新时间，不含对话内容）。
- `ANTIGRAVITY_CSRF_TOKEN` 只在 sidecar 进程的内存里用于 `127.0.0.1` 的本地 RPC，不打日志、不写入插件数据。
- `agent_permissions.allows_user_interactions: false`，没有 agent 调用；对 Antigravity 的会话/额度数据只读，仅写自己的估算缓存。
- 只监听本机；与官方 sidecar 的 web 服务同款（127.0.0.1 + SDK 自带 token 校验）。

## 开发自测

```bash
node --test tests/*.test.mjs
```

实际数据的手工烟测：

```bash
# 在 sidecars/token_hud 目录里，由宿主自动启动时无需这些环境变量；
# 手工启动需要 sidecar_sdk 的 ESM loader：
node --import "$HOME/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js" main.mjs
```

配套环境变量：`ANTIGRAVITY_SIDECAR_WEB_PORT`（任意空闲端口）、`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`（可从 `~/.gemini/antigravity/daemon/hub_*.json` 读取后 export；不要写进任何文件）。HTTP 接口：

- `GET /api/stats?conversationId=<uuid>`：全部指标
- `GET /api/health`：`{"ok":true}`

## 已知限制 / 未做

- ❌ 输入框旁的常驻 HUD：官方插件 API 无此槽位（见上）。
- ⚠️ “输出速度”是秒级估算，不是流式实时测速。
- ⚠️ 多窗口同时开不同会话时，若宿主没有把 conversationId 给到 sidecar 页面，则回退显示最近有 transcript 的那个会话。
- ⚠️ Gemini 额度 5h/weekly 来自 Antigravity 当前登录账号；切换账号后可能需要等缓存过期（30 秒）或重开面板。
- ⚠️ “本机用量 / 周额度”是估算：清理本地对话记录后本机花费会变少，百分比会不准；官方已用比例也包含其它设备的用量，本插件只按当前周的本机记录反推周额度。
- ⚠️ 当前额度周期官方已用不足 1% 或读不到官方额度时，界面会沿用上次保存的周额度估算；此时“周额度 ≈”可能暂时是上一次的值，等本周期用量上来后会重新校准。
- 只展示 Gemini 池子；Claude/GPT 池子没有画到界面上（数据其实在 `quota.groups` 里也有）。
- sidecar 仅在**全局**插件目录生效；工作区级（`.agents/plugins/`）安装不会启动。

## 许可

[MIT](LICENSE) © 2026 leai9572000
