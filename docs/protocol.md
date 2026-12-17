# 中转协议说明

腕上 Agent 三边（手表 rpk / 中转 relay / DSH 插件）只通过本协议通信，各自可独立升级；协议变更时新增路径并保留旧版兼容。

架构：手表和插件都主动连中转（HTTPS 长轮询），中转只做内存转发，不落盘。插件注册后生成 6 位配对码（10 分钟有效、单次使用），手表输码换取 deviceToken 完成配对。

## 鉴权

- 插件请求：`Authorization: Bearer <pluginToken>` + `x-plugin-id: <pluginId>`
- 手表请求：`Authorization: Bearer <deviceToken>`
- token 在中转仅存 SHA-256 哈希；限流 300 次/分钟/IP；普通请求体上限 16KB（语音接口单独 2MB）

## v1 基础接口

| 接口 | 说明 |
|---|---|
| `POST /v1/plugin/register` | 插件注册，返回 pluginId/pluginToken/配对码 |
| `POST /v1/plugin/pairing/refresh` | 刷新配对码 |
| `POST /v1/watch/pair` | 手表凭配对码换 deviceToken |
| `POST /v1/watch/command` | 手表发文本任务 `{text}`，返回 taskId |
| `GET /v1/plugin/poll?wait=25` | 插件长轮询取指令 |
| `POST /v1/plugin/result` | 插件回传结果 `{taskId,status,result?,transcript?}` |
| `GET /v1/watch/task/:id` | 手表查任务状态/结果 |
| `GET /health` | 健康检查 |

## v2 审批转发

DSH 需要权限审批或向用户提问时，请求推到手表决定。原则：向后兼容 v1；审批默认 5 分钟超时自动拒绝；决定记审计日志；手表批准需长按防误触。

| 接口 | 说明 |
|---|---|
| `POST /v1/plugin/approval` | 插件发起审批/提问 `{taskId,approvalId,kind:"approval"\|"question",title,detail,options?}`，任务进入 `waiting_approval` |
| `GET /v1/watch/task/:id` | `waiting_approval` 时附带 `approval:{approvalId,kind,title,detail,options,expiresAt,expiresInMs}`；过期附带 `approvalExpired:true` |
| `POST /v1/watch/approval` | 手表回传决定 `{taskId,approvalId,decision:"approve"\|"reject"\|optionId}`；越权 403、无效决定 400、过期 410、重复决定幂等 |
| `GET /v1/plugin/approval/:id?wait=25` | 插件长轮询决定，返回 `{decision}` / `{pending:true}` / `{expired:true}` |

## v3 语音指令

| 接口 | 说明 |
|---|---|
| `POST /v1/watch/voice` | 手表上传录音 `{audioBase64,format:"wav"\|"opus",durationMs?}`，解码后 ≤1.5MB，返回 taskId |
| 插件 poll 指令 | 语音指令带 `voice:{format,audioBase64,durationMs}`，text 为空；插件做 ASR 后按文本任务投递 |
| 插件 result | 可带 `transcript`（识别文本），手表据此更新语音气泡 |

## 状态与清理

- 任务状态：`queued → running →（waiting_approval）→ done/error`
- 中转状态全在内存：重启清空配对与任务，设备需重新配对
- 任务结果约 1 小时过期清理；音频不落盘

## 安全限流（v4）

公共中转公开后防滥用，参数均可由环境变量调整（括号内为默认值）：

| 接口 | 限制 | 超限响应 |
|---|---|---|
| `POST /v1/watch/pair` | 5 次/分钟/IP（`PAIR_RATE_LIMIT`）；猜错累计 5 次（`PAIR_MAX_FAILURES`）当前配对码作废，需在 DSH 刷新 | `429 pair_rate_limited`；作废后正确码也返回 `invalid_or_expired_code`（不泄露码是否存在） |
| `POST /v1/plugin/register` | 10 次/小时/IP（`REGISTER_RATE_LIMIT`）；插件总数上限 10000（`MAX_PLUGINS`） | `429 register_rate_limited` / `503 relay_full` |
| `POST /v1/watch/voice` | 10 条/分钟/设备（`VOICE_RATE_LIMIT`）；同时只允许 1 条未完成语音任务 | `429 voice_rate_limited` / `429 voice_in_progress` |

- 插件/设备记录带 `lastSeen`，7 天未活跃自动清理（`PLUGIN_TTL_MS` / `DEVICE_TTL_MS`），连带其任务与审批；被清理的插件需重新注册、设备需重新配对
- 限流按真实客户端 IP：中转在反代后时读 `X-Forwarded-For` 首项（仅信任本机反代）
