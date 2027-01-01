# 腕上DSH · dsh-Xiaomiwatch-Online-agent

**把小米手表变成桌面 DeepSeek Harness（DSH）的遥控器。**

抬腕说话或打字，就能给电脑上的 DSH 下任务；DSH 需要审批时，审批卡直接震到手表上，长按批准、点按拒绝。手表和电脑只要都联网就能用，**不限局域网**。

> **English summary:** A DeepSeek Harness (DSH) plugin that turns a Xiaomi Vela watch into an internet remote for a desktop DSH session — text/voice tasks, live watch approvals, model switching, and session targeting. Watch and computer connect out to a lightweight relay, so it works beyond the LAN. See the Chinese sections below for install steps; the one-click install prompt works as-is.

- 仓库：[xkdz520/dsh-Xiaomiwatch-Online-agent](https://github.com/xkdz520/dsh-Xiaomiwatch-Online-agent)
- 插件包名：`dsh-xiaomiwatch-online-agent`，当前版本 `0.2.5`
- DSH 兼容：`^0.4.0-rc.1`（已在 `0.4.0-rc.1` 验证）
- 手表端：Vela 快应用（rpk），包名 `com.xkdz.watchagent`；各型号版本不同，见下方「第二步」对照表（S5 46mm `v0.5.2`、REDMI Watch 5/6 源码 `v0.5.8`、466 圆屏 `v0.5.1`）

仓库根目录就是插件包，安装不需要 clone 或构建。

0.2.5 在「设置 → 手表任务」新增「检查更新 / 一键更新」：从 GitHub Release 下载新版 tgz、校验 SHA-256 后通过官方命令安装，重启 DSH 生效，绝不静默自动更新。0.2.4 新增「重置连接」按钮：手表发送失败、配对状态不一致时点一下即可清除配对、重新注册并生成新配对码，在手表上重新配对即可，无需卸载重装插件（手表 rpk 不用更新）。0.2.3 修复 DSH 0.4 中「设置 → 手表任务」页面空白的问题：设置组件现在显式接收 locale 函数，并对缺失 props 做保护。0.2.2 同时提供 DSH 0.4 兼容、模型切换通知、reasoningEffort 保留、无 agent 提问与归档会话校验。插件已使用 0.4 的 `ctx.agents.create()` 和对象形式事件监听选项，不需要迁移用户配置。DSH 0.3 用户请继续使用 0.2.1。

## 截图

<!-- 截图位：把图片放进 docs/images/ 后取消下面三行注释即可
![手表聊天](docs/images/watch-chat.png)
![配对](docs/images/watch-pair.png)
![手表审批](docs/images/watch-approval.png)
-->

| 场景 | 说明 |
|---|---|
| 手表聊天 | 语音/打字下任务，气泡显示转写与 DSH 回复 |
| 配对 | 输入 DSH 设置页的 6 位配对码 |
| 手表审批 | 审批卡震动提醒，长按批准、点按拒绝 |

## 功能一览

- **语音下令**（仅 S5 46mm）：手表按住说话（opus 录音），经中转到电脑，插件调用 DeepSeek ASR 转写后作为任务发送；转写先回显到手表气泡。REDMI Watch 5/6 不支持快应用录音，方屏版为打字输入。
- **打字下令**：中文拼音输入法（基于开源 Vela_input_method），适合安静场合。
- **审批转发**：DSH 工具调用需要审批时转发到手表，批准/拒绝都在腕上完成；单选问题（`ask_user_question`）也以选项卡形式转发。
- **模型与会话切换**：手表上发 `/model`、`/session` 即可查看和切换目标模型与会话，设置页也有图形选择器。
- **不限局域网**：手表与电脑都主动连接中转服务（长轮询），人在外面、电脑在家也能远程开工。
- **安全默认**：默认 `workspace-write` + 手表审批，完全权限（`danger-full-access`）只能手动开启，绝不是默认。

## 架构

```
小米手表 rpk ──HTTPS──▶ 中转服务 relay ──HTTPS 长轮询──▶ DSH 插件 ──▶ DSH 会话
   (Vela 快应用)          (relay.xk21.top)                 (本仓库根目录)
```

三部分独立更新，只通过锁定的中转协议通信：

| 部分 | 位置 | 说明 |
|---|---|---|
| DSH 插件 | 仓库根目录 | 注册到中转、生成配对码、收任务、转发审批、调用 ASR |
| 手表 rpk | `watch/`、`watch-466/`、`watch-redmi/` | 三种屏幕的 Vela 快应用源码 |
| 中转服务 | `relay/` | 零依赖 Node.js 实现，可自托管；默认使用作者的公共中转 |

## 安装教程

### 第一步：装 DSH 插件

**方式一（推荐）：一键提示词**

把下面这段复制给你的 DSH agent / 创造模式，让它替你装：

```text
帮我安装腕上DSH插件：执行 dsh plugin --profile web add github:xkdz520/dsh-Xiaomiwatch-Online-agent，安装后重启/重载并启用，在设置页确认出现『手表任务』并生成配对码，把配对码告诉我。默认权限保持 workspace-write + 手表审批，不要改成完全权限。语音识别优先在插件设置页点『一键授权 DSH 账号』（复用已登录的 DeepSeek 账号，无需找 API Key）；也可以自填 DeepSeek API Key（自填优先）。提醒我操作，不要替我填 Key。
```

**方式二：命令行**

```powershell
dsh plugin --profile web add github:xkdz520/dsh-Xiaomiwatch-Online-agent
```

**方式三：桌面客户端装 .tgz**

如果 GitHub Release 提供了 `dsh-xiaomiwatch-online-agent-0.2.5.tgz`：打开 **设置 → 插件 → 添加插件**，粘贴 `.tgz` 文件的**直链**（不要粘 Release 页面链接）后确认。本地 tarball 测试同理：

```powershell
dsh plugin --profile web add .\dsh-xiaomiwatch-online-agent-0.2.5.tgz
```

卸载：

```powershell
dsh plugin --profile web remove dsh-xiaomiwatch-online-agent
```

或在 **设置 → 插件** 里禁用/移除。卸载会停止轮询并从 profile 移除插件；DSH 会话历史与中转的内存记录不会被插件改写。

### 第二步：装手表 rpk

所有型号的包名都是 `com.xkdz.watchagent`，靠**屏幕尺寸**区分，别只看包名。按你的手表型号选包：

| 手表 | 屏幕 | 最新版 | 本仓库下载 | 米坛 |
|---|---|---|---|---|
| 小米 Watch S5 46mm | 480×480 圆屏 | `v0.5.2`（release，真机验证，支持语音） | [downloads/com.xkdz.watchagent.release.0.5.2.rpk](downloads/com.xkdz.watchagent.release.0.5.2.rpk) | [资源帖](https://www.bandbbs.cn/resources/9655/) |
| REDMI Watch 6 / Watch 5 | 432×514 方屏 | 源码 `v0.5.8`；本仓库成品暂为 `v0.5.7`（release，真机验证，**无语音、打字输入**） | [downloads/com.xkdz.watchagent.release.0.5.7.rpk](downloads/com.xkdz.watchagent.release.0.5.7.rpk) | [资源帖](https://www.bandbbs.cn/resources/9656/) |
| 小米 Watch S5 41mm / S4 / S4 Sport / S4 41mm / S3 | 466×466 圆屏 | `v0.5.1`（debug，**未真机验证**） | [com.xkdz.watchagent.debug.0.5.1-466.rpk](com.xkdz.watchagent.debug.0.5.1-466.rpk) | [S5 41mm 资源帖](https://www.bandbbs.cn/resources/9657/) |

说明：

- REDMI `v0.5.8` 修复了 REDMI Watch 5 退出应用后配对 token 丢失、每次要重输配对码的问题（已真机验证修复）；成品 rpk 待同步到本仓库，源码已在 `watch-redmi/`。在那之前 REDMI Watch 5 用户装 `v0.5.7` 可能遇到重输配对码。
- REDMI Watch 5/6 官方不支持快应用录音，所以方屏版没有语音按钮，用全键盘打字；只有 S5 46mm 版能语音下令。
- 仓库根目录与 `downloads/` 里的 `debug.0.5.0` / `debug.0.5.1`（480 / 432）是旧版，保留作历史，**新装请用上表**。

安装步骤（**小米运动健康不支持装第三方 rpk，必须用 AstroBox**）：

1. 手机或电脑打开 AstroBox，连接你的小米手表。
2. 进入设备页 → **安装应用 / 本地安装**。
3. 选择下载好的 `.rpk` 文件，等传输安装完成。
4. 在手表上打开「腕上DSH」。

rpk 可直接在本仓库下载（点上表链接，进文件页点 Download raw file），没有米坛/AstroBox 也能装；也可从上表米坛资源帖获取，或从本仓库 `watch/`、`watch-redmi/`、`watch-466/` 源码自行构建。

### 第三步：配对

1. 启用插件，如 DSH 已打开请重启/刷新。
2. 打开 **设置 → 手表任务**，页面会显示 6 位配对码、过期倒计时、中转地址、权限、ASR 状态、模型/会话选择器和最近任务。
3. 在手表上输入配对码。配对码 **10 分钟有效、单次使用**。
4. 发一条任务试试。首条任务会创建专属会话并在本插件激活期间复用；也可用 `/session` 指定已有会话。

配对码可在设置页点「刷新配对码」重新生成。插件重载或 DSH 重启会重新注册并生成新码；中转服务重启会清空内存状态，插件收到 401 后自动重新注册，手表需要重新配对。

### 第四步：开语音（可选）

在 **设置 → 手表任务 → 语音识别（ASR）**：

- **推荐**：点「一键授权 DSH 账号」，复用已登录 DSH 的 DeepSeek 账号，不用找 API Key。
- 或自填 DeepSeek API Key 并保存（自填优先于账号授权）。

凭据存放在 DSH 凭据库，不进插件配置、不进日志。没授权也没填 Key 时，语音任务会直接返回明确错误，不会挂起。DeepSeek ASR 是付费云 API，按 Key 所属账号计费，使用前请确认 DeepSeek 当前价格与条款。

## 更新

0.2.5 起，在「设置 → 手表任务」点「检查更新」，有新版时会出现「一键更新」按钮：插件会从 GitHub Release 下载 tgz、校验 SHA-256，再执行官方安装命令 `dsh plugin --profile web add <tgz>`，完成后重启 DSH 生效。更新只在你点击时发生，不会静默自动更新。

注意：如果某次 DSH 大版本更新导致插件根本加载不了，设置页的更新按钮也救不了——这时手动重装即可：

```bash
dsh plugin --profile web add github:xkdz520/dsh-Xiaomiwatch-Online-agent
```

## 权限与审批

默认安全姿态：

```yaml
permissionPreset: workspace-write
approvalPolicy: ask
```

- 文件写入被 DSH 沙箱限制在工作区内。
- 工具调用需要审批时，插件经中转协议 v2 转发到手表（`POST /v1/plugin/approval` + 长轮询 `GET /v1/plugin/approval/:id?wait=25`）。
- 批准：该工具可执行一次。拒绝或 5 分钟过期：工具被拒，会话被告知用户已拒绝，任务继续或返回错误。
- 若中转未升级、审批端点返回 404/405/501，插件立即失败关闭，不会挂起等待。
- `danger-full-access` 不是默认，只能在插件配置里手动开启。

### 可选：DSH 自动审查（Auto review）

把 `permissionPreset` 设为 `auto`，可让 DSH 的 `@deepseek-ai/dsh-experimental-auto-review` 先逐条评估工具调用，只有被它拒绝并转为审批请求的调用才发到手表。Auto 的官方设计是全主机权限 + 逐条审查，比 `workspace-write` 更宽松，因此不是默认。**开启即表示你信任它的逐条判断；不信任就别开**，默认的 `workspace-write` + 手表审批完整可用。

Auto 审查规则（源自 DSH 自动审查文档，本插件按此接入）：

- **低风险 → 放行**：普通项目内工作、同会话内对象的精确清理，直接执行。
- **中风险 → 放行/拒绝**：不可逆删除既有对象、生产操作、外部写入、安全变更，需要对动作、目标、范围的明确授权；被拒或无法确定则转为手表审批。
- **高风险 → 一律拒绝**：跨信任边界的敏感外泄永不执行。
- **意图含糊或授权冲突 → 拒绝。**
- **审查器故障 → 调用失败**：输出异常或技术错误直接返回错误，不静默执行。
- 审查器使用当前会话的 provider/模型，每次受支持的工具调用多发一次模型请求，会耗 token，也可能判断失误。原生工具调用与 PTC 内部 `tools.*` 调用会被审查；外层 PTC `run_code` 传输与 PTC 程序内的直接 Node 副作用不在审查路径内。

`approvalPolicy: ask` 时，剩余审批请求由本插件路由到手表。提问（`ask_user_question`）与审批是两回事：带选项的单选问题以 `kind:"question"` 卡片转发；无选项或多选问题目前快速失败并给出说明。

## 语音任务与 ASR

手表把压缩录音经中转上传，插件收到 `voice:{format, audioBase64, durationMs}` 且 `text` 为空。

- 服务商：`deepseek`（DeepSeek Tool API `POST https://api.deepseek.com/v1/tools/asr`，multipart `file`）。
- 音频：16-bit PCM WAV 或 Ogg Opus，单次 ASR 请求上限 8 MiB / 120 秒；手表录音为 opus（最长 45 秒），中转另有手表侧限额。
- 凭据解析顺序：设置页自填 Key → 一键授权 DSH 账号（必须你亲自点过，绝不自动复用）→ 配置文件 `asrApiKey`。DSH 未登录 DeepSeek 账号时，授权会提示先登录或自填 Key。
- 识别成功后，插件先回 `status:"running"` 并带 `transcript`，手表把语音气泡换成转写文字，再把转写作为普通用户消息发给目标会话；最终 `done`/`error` 结果在可用时也带 `transcript`。
- 识别为空、网络/HTTP 错误、格式不支持、时长非法、缺 Key，都返回错误并继续监听。音频字节与 Key 永不写入审计日志。

## 配置

插件行位于 `cordis.patch.yml`，公开默认值：

```yaml
- insert:
    - id: dsh-watch-agent
      name: dsh-xiaomiwatch-online-agent
      config:
        relayUrls:
          - https://relay.xk21.top
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `relayUrls` | `["https://relay.xk21.top"]` | 中转根地址，按优先级；仅 `http`/`https`，拒绝带凭据的 URL。同时只用一个中转，连续 3 次传输失败后切到下一个并在那里重新注册。 |
| `permissionPreset` | `workspace-write` | 应用于手表目标会话。视 DSH profile 可为 `auto`、`workspace-write`、`read-only`、`danger-full-access`；最后一项只能手动开启。 |
| `approvalPolicy` | `ask` | `ask` 经协议 v2 转发审批；`never` 不问用户直接拒绝。 |
| `asrProvider` | `deepseek` | 目前只实现了 `deepseek`；其他值为未来本地 Whisper 预留，现会明确报错。 |
| `asrApiKey` | `""` | 配置文件兜底 Key。优先在设置页保存进 DSH 凭据库。永不打印此值。 |
| `model` | `""` | 专属会话初始模型（`provider/model`）；空则跟随 DSH 默认。运行时 `/model` 可覆盖。 |
| `targetSessionId` | `""` | 初始目标会话 id；空则用插件专属会话。运行时 `/session` 可覆盖。 |
| `sessionCwd` | `""` | 专属会话工作目录；空则用 DSH 默认目录，相对路径相对它解析。 |
| `auditLogPath` | `logs/watch-agent/audit.jsonl` | 脱敏 JSONL 审计日志，相对 DSH 默认目录；空则禁用文件。 |

运行时覆盖（`/model`、`/session`、设置页选择器）只存在插件内存，重载即重置；插件重载也会向中转重新注册，手表需重新配对。

## 手表文字指令

中转协议不变，以下保留前缀在投递会话前被插件拦截；其他 `/...` 文本按普通任务透传。

| 文本 | 作用 |
|---|---|
| `/model` | 查看当前模型 |
| `/model list` | 列出可用 provider/model |
| `/model provider/model` | 校验并选择目标会话模型 |
| `/session` | 查看当前目标会话 |
| `/session list` | 列出未归档、非子代理的会话 |
| `/session session-…` | 指定已有 DSH 会话为手表目标 |
| `/session auto` | 回到插件专属会话 |

设置页有对应的「当前模型 / 目标会话」选择器与应用按钮；已归档会话被排除。

## 协议摘要

默认中转：`https://relay.xk21.top`。

- `POST /v1/plugin/register` — `{"name":"dsh-watch-agent"}`；返回插件凭据与配对码。
- `POST /v1/plugin/pairing/refresh` — 需鉴权；返回新配对码。
- `GET /v1/plugin/poll?wait=25` — 鉴权长轮询；返回文本和/或语音指令。
- `POST /v1/plugin/result` — 鉴权；`running` / `done` / `error`，可带 `transcript`。
- `POST /v1/plugin/approval` — 鉴权；发送 `{taskId, approvalId, kind, title, detail, options?}`。
- `GET /v1/plugin/approval/:approvalId?wait=25` — 鉴权长轮询批准/拒绝/选项/待定/过期。

插件鉴权请求同时发送 `Authorization: Bearer <pluginToken>` 与 `x-plugin-id: <pluginId>`。`pluginToken` 与 `pluginId` 只存在 Host 内存，不写配置、会话、RPC 响应或日志。配对码有意显示在设置页与审计日志中。协议详情见 [docs/protocol.md](docs/protocol.md)。

## 安全与隐私

- 中转凭据只存内存，每次重载重新注册，插件不持久化任何 token。
- ASR Key 存 DSH 凭据库（设置页输入）或显式配置兜底，永不回传浏览器、永不写审计日志。ASR 音频只在内存处理，只发往 `api.deepseek.com`。
- 审计日志包含配对码、任务 id、审批标题/详情/选项、280 字内结果预览、语音时长/字节/转写字数；永不包含插件 token、pluginId、API Key、音频字节或完整转写。
- 插件不直接改 DSH 会话文件或其他插件文件，只用 DSH 公开的 Agent/Session/Approval/UserQuestions API。
- **中转隐私提示**：传输是 HTTPS，但指令、语音、结果会以明文经过中转内存（不落盘，任务过期清理），尚未做端到端加密（在路线图上）。介意的话请自托管中转。

## 中转服务与自托管

手表与电脑都向外连接中转（长轮询），所以能跨局域网使用。

- **默认公共中转**：`https://relay.xk21.top`，零配置开箱即用。
- **自托管**：`relay/` 是零依赖 Node.js 实现（`server.js`，Node >= 18），`install-relay.sh` 是参考部署（systemd + nginx 反代 + HTTPS）。部署后把插件设置与手表源码（`watch/src/pages/index/index.ux`）里的中转地址改成你的，重新构建 rpk。`relay/worker.js` 是 Cloudflare Workers 草稿，未做生产验证。


## 已知限制

- 中转状态在内存：中转重启会丢设备与待处理任务，手表需重新配对；切换备用中转同样需重新配对（中转间不共享状态）。
- 专属会话在插件/DSH 重载后重建。可用 `/session` 指定已有持久会话，但手表任务运行期间避免同时手动输入。
- 审批 5 分钟过期并失败关闭；中转缺 v2 审批端点时审批立即报错。
- `ask_user_question` 只支持带选项的单选；自由文本或多选快速失败并说明。
- Auto review 是实验功能且使用全主机权限，见上文；默认是 `workspace-write` + `approvalPolicy: ask`。
- Windows 上 `workspace-write` 依赖 DSH 沙箱能配置目录权限。若 DSH 报 Windows ACL 失败，请修复工作区权限或改用合适的 DSH 权限模式；插件无法绕过操作系统沙箱。
- 语音 ASR 依赖 DeepSeek 云 API 与有效计费/网络；插件不会重试 ASR 扣费请求。
- S5 46mm 版（480×480）与 REDMI 方屏版（Watch 6/5，432×514）已真机验证；466 圆屏版（S3/S4/S4 Sport/S4 41mm/S5 41mm）尚未真机验证；其他型号/分辨率未测试，布局可能裁切。
- 语音录音最长 45 秒（opus）、非实时：松手发送后才识别，有几秒延迟。
- rpk 为侧载安装，未上架小米应用商店。

## 开发与发布

```powershell
# 跑测试
node --test tests/watch-agent/*.test.mjs

# 打 npm tarball
npm pack
```

仓库含 `tests/watch-agent/`，`tests/` 被 `package.json` 的 `files` 排除在发布包外。`plugin-index.json`（与相同的 `index.json`）是 DSH 自定义插件索引条目，供发现页使用。

0.2.2 已在 DSH `0.4.0-rc.1` 通过 24 项自动化测试，并完成真实本地联调：中转配对、文字任务进入真实 DSH 会话、审批转发与批准、中文 WAV 经 DeepSeek ASR 识别及 transcript 回传。安全默认保持 `workspace-write` + `approvalPolicy: ask`。

0.2.3 额外验证「设置 → 手表任务」页面在 DSH `0.4.0-rc.1` 正常显示配对码、ASR、模型和会话控件，不再空白。

## 仓库结构

```
package.json / cordis.patch.yml   DSH 插件包清单与补丁层
index.js / client.js / lib/       DSH 插件代码
locale/                           界面文案
downloads/                      手表 rpk 成品（S5 46mm release 0.5.2 / REDMI release 0.5.7，选包见上表）
*.rpk（根目录）                 466 圆屏 debug 0.5.1 及其余旧版 debug 包（历史保留）
watch/                            手表 rpk 源码，圆屏 480×480（Vela JS 快应用）
watch-redmi/                      手表 rpk 源码，方屏 432×514（REDMI Watch 5/6）
watch-466/                        手表 rpk 源码，圆屏 466×466（Watch S3/S4/S5 41mm）
relay/                            中转服务（Node 零依赖 + Workers 草稿）
tests/watch-agent/                插件单元测试
tests/protocol/                   中转协议端到端测试
docs/protocol.md                  中转协议规范
plugin-index.json                 DSH 自定义插件索引条目
```

## 致谢

- 中文拼音输入法来自 [NEORUAA/Vela_input_method](https://github.com/NEORUAA/Vela_input_method)（MIT；LICENSE 保留在 `watch/src/components/InputMethod/LICENSE`）。

## 许可证

MIT — 见 [LICENSE](LICENSE)。
