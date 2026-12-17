# dsh-Xiaomiwatch-Online-agent

A DeepSeek Harness (DSH) plugin that turns a Xiaomi watch into a remote control for a local DSH session: text or voice tasks, live watch approvals, model switching, and session targeting.

Repository: [xkdz520/dsh-Xiaomiwatch-Online-agent](https://github.com/xkdz520/dsh-Xiaomiwatch-Online-agent)  
npm package name (lowercase): `dsh-xiaomiwatch-online-agent`  
Version: `0.2.1`  
DSH compatibility: `^0.3.0-rc.3` (verified on `0.3.0-rc.3`; the range intentionally stays on the 0.3 line)

The repository root is the plugin package. No clone or build is required for installation.

## Install

### 1. DSH CLI from GitHub

```powershell
dsh plugin --profile web add github:xkdz520/dsh-Xiaomiwatch-Online-agent
```

This installs the root package from the default branch.

**One-click prompt** — copy this to your DSH agent / creative mode and let it install the plugin for you:

```text
帮我安装 Watch Agent 插件：执行 dsh plugin --profile web add github:xkdz520/dsh-Xiaomiwatch-Online-agent，安装后重启/重载并启用，在设置页确认出现『手表任务』并生成配对码，把配对码告诉我。默认权限保持 workspace-write + 手表审批，不要改成完全权限。语音识别优先在插件设置页点『一键授权 DSH 账号』（复用已登录的 DeepSeek 账号，无需找 API Key）；也可以自填 DeepSeek API Key（自填优先）。提醒我操作，不要替我填 Key。
```

### 2. Desktop client from a GitHub Release `.tgz`

1. Download the versioned asset from GitHub Releases, for example `dsh-xiaomiwatch-online-agent-0.2.1.tgz`.
2. Open **Settings → Plugins → Add plugin**.
3. Paste the **direct GitHub Release asset URL** (the `.tgz` link) and confirm.

Do not paste the release page URL; use the actual `.tgz` asset URL.

### From a downloaded/local tarball (for testing)

```powershell
dsh plugin --profile web add .\dsh-xiaomiwatch-online-agent-0.2.1.tgz
```

### Uninstall

```powershell
dsh plugin --profile web remove dsh-xiaomiwatch-online-agent
```

Or disable/remove it in **Settings → Plugins**. Uninstalling stops polling and removes the bundle from the profile; DSH session history and the relay's in-memory records are not rewritten by the plugin.

## Watch app (rpk)

Download the `.rpk` for your watch model from [Releases](https://github.com/xkdz520/dsh-Xiaomiwatch-Online-agent/releases), then sideload it:

| Watch | Screen | Package |
|---|---|---|
| Xiaomi Watch S5 46mm | 480x480 round | `com.xkdz.watchagent.debug.0.5.0.rpk` |
| REDMI Watch 6 / REDMI Watch 5 | 432x514 rectangular | `com.xkdz.watchagent.debug.0.5.0-redmi.rpk` |
| Xiaomi Watch S3 / S4 / S4 Sport / S4 41mm / S5 41mm | 466x466 round | `com.xkdz.watchagent.debug.0.5.0-466.rpk` |

> The REDMI rectangular build and the 466x466 round build are layout-adapted but **not yet verified on a real device**; feedback welcome.

1. Open AstroBox on your phone or computer and connect your Xiaomi watch. (Mi Fitness / 小米运动健康 does not support installing third-party rpk apps — use AstroBox.)
2. Go to the device page → Install app / local install （安装应用 / 本地安装）.
3. Pick the downloaded `.rpk` file and wait for the transfer and installation to finish.
4. Open 腕上Agent on the watch.

> Note: binary image assets (keyboard/icon PNGs) are not included in this repository snapshot; use the Release `.rpk` to install. The watch sources under `watch/` (round) and `watch-redmi/` (rectangular) are for reference and further development.

## Pairing

1. Enable the plugin and restart/refresh DSH if the client was already open.
2. Open **Settings → Watch tasks** (Chinese UI: **设置 → 手表任务**).
3. The page shows a 6-digit pairing code, expiry countdown, relay URL, permissions, ASR status, model/session selectors, and recent tasks.
4. Enter the code in the watch app. The code is valid for 10 minutes and is single-use.
5. Send a task. The dedicated session is created on the first task and reused during this plugin activation; `/session` can target an existing DSH session instead.

The code can be refreshed with **Refresh pairing code** or `POST /v1/plugin/pairing/refresh` on the relay. A plugin reload or DSH restart registers again and produces a new code; a relay restart clears in-memory state, so the plugin re-registers automatically on 401 and the watch must pair again.

## Permissions and approvals

Default safety posture:

```yaml
permissionPreset: workspace-write
approvalPolicy: ask
```

- File writes are confined to the workspace by the DSH sandbox.

- When a tool call needs approval, DSH raises an approval request. The plugin forwards it to the watch through relay protocol v2 (`POST /v1/plugin/approval` + long-polling `GET /v1/plugin/approval/:id?wait=25`).
- Approve: the tool may proceed once. Reject or expiration (5 minutes): the tool is denied and the session is told the user rejected it; the task continues or returns an error.
- If the relay has not been upgraded and approval endpoints return 404/405/501, the plugin fails closed immediately instead of hanging.
- `danger-full-access` is **not** the default. It remains an explicit manual option in plugin config.

### Optional DSH Auto review integration

Set `permissionPreset: auto` to let DSH's `@deepseek-ai/dsh-experimental-auto-review` evaluate each tool call before the watch is involved. Under Auto, only denied calls that DSH turns into approval requests go to the watch. Auto's official design uses full host access with a per-call reviewer, so this is less restrictive than `workspace-write`; it is not the default. Auto review is opt-in only: enabling it means you trust its per-call judgment. If you do not trust it, leave it off — the default `workspace-write` + watch approval flow remains fully available.

Auto review rules (from DSH's auto-review documentation, as used by this plugin):

- **Low risk → allow**: ordinary project-local work and exact cleanup of objects created in the same session execute automatically.
- **Medium risk → allow/deny**: irreversible deletion of pre-existing objects, production operations, external writes, and security changes require explicit authorization for the action, target, and scope. If denied or unresolved, the call becomes an approval request to the watch.
- **High risk → always deny**: sensitive exfiltration across a trust boundary is never executed.
- **Ambiguous effects or conflicting authorization → deny.**
- **Reviewer failure → fail the call**: malformed reviewer output or technical failure returns an error without executing the tool body; it does not silently run.
- The reviewer uses the current session's provider/model and makes one additional model request per supported tool call, so it can spend tokens and can make mistakes. Native tool calls and inner PTC `tools.*` calls are reviewed; the outer PTC `run_code` transport and direct Node effects inside a PTC program are outside that review path.

With `approvalPolicy: ask`, the remaining approval requests are routed by this plugin to the watch. Asking a question (`ask_user_question`) is separate from approval: single-select option questions are forwarded as `kind:"question"` cards; questions without options or with multi-select currently fail fast with an explanatory error.

## Voice tasks and ASR

The watch uploads compressed recording metadata through the relay; the plugin receives `voice:{format, audioBase64, durationMs}` with empty `text`.

- Supported provider: `deepseek` (DeepSeek Tool API `POST https://api.deepseek.com/v1/tools/asr`, multipart `file`).
- Supported audio: 16-bit PCM WAV or Ogg Opus, up to 8 MiB and 120 seconds per ASR request. Watch recordings are expected to be WAV 16 kHz mono and at most 60 seconds; the relay enforces watch limits.
- **ASR credentials (two options).** Recommended: in **Settings → Watch tasks → Speech recognition (ASR)**, click **一键授权 DSH 账号 (One-click authorize DSH account)** to reuse the DeepSeek account already signed in to DSH — no API key to find. Or fill in your own DeepSeek API key and click **Save ASR key** (a self-filled key takes priority over account authorization). Credentials are stored in DSH's credential store, not in the plugin config or logs. Alternatively set `asrApiKey` in config as a fallback.
- Resolution order: self-filled key saved from Settings → one-click DSH account authorization (only after you explicitly click it; never reused automatically without consent) → config `asrApiKey`. If DSH is not signed in to a DeepSeek account, authorization prompts you to sign in first or fill a key. If neither is configured, a voice task returns `status:"error"` with a clear message and does not hang.
- On recognition success, the plugin first sends `status:"running"` with `transcript` so the watch can replace its voice bubble, then sends the transcript as a normal user message to the target session. Final `done`/`error` results also carry `transcript` when available.
- Recognition empty, network/HTTP errors, unsupported format, invalid duration, and missing key all return an error and continue listening. Audio bytes and keys are never written to audit logs.

DeepSeek ASR is a paid cloud API billed to the account that owns the API key; check DeepSeek's current pricing and terms before use.

## Configuration

The plugin row lives in `cordis.patch.yml`; the public defaults are:

```yaml
- insert:
    - id: dsh-watch-agent
      name: dsh-xiaomiwatch-online-agent
      config:
        relayUrls:
          - https://relay.xk21.top
```

| Field | Default | Meaning |
|---|---|---|
| `relayUrls` | `["https://relay.xk21.top"]` | Relay root URLs in priority order. `http`/`https` only; credentials in URLs are rejected. One relay is active at a time; after 3 consecutive transport failures the plugin switches to the next URL and registers there. |
| `permissionPreset` | `workspace-write` | Applied to the watch target session. `auto`, `workspace-write`, `read-only`, or `danger-full-access` depending on your DSH profile. `danger-full-access` is manual-only. |
| `approvalPolicy` | `ask` | `ask` forwards approvals via protocol v2; `never` rejects without asking the user. |
| `asrProvider` | `deepseek` | Only `deepseek` is implemented; other values are reserved for future local Whisper support and currently fail explicitly. |
| `asrApiKey` | `""` | Optional config-file fallback for the ASR key. Prefer saving the key in Settings so it goes to DSH's credential store. Never log or print this value. |
| `model` | `""` | Initial model for the dedicated session (`provider/model`); empty follows DSH's default. Runtime `/model` overrides it. |
| `targetSessionId` | `""` | Initial target DSH session id; empty uses the plugin-owned session. Runtime `/session` overrides it. |
| `sessionCwd` | `""` | Working directory for the dedicated session. Empty uses DSH's default working directory; relative paths resolve against it. |
| `auditLogPath` | `logs/watch-agent/audit.jsonl` | Sanitized JSONL audit log, relative to DSH's default working directory. Empty disables the file. |

Runtime overrides (`/model`, `/session`, and the Settings selects) live in plugin memory and reset on reload. A plugin reload also re-registers with the relay, so the watch must pair again.

## Watch text controls

The relay protocol stays unchanged; reserved leading text commands are intercepted before session delivery. Other `/...` text passes through as a task.

| Text | Action |
|---|---|
| `/model` | Show current model |
| `/model list` | List available provider/model pairs |
| `/model provider/model` | Validate and select the model for the target session |
| `/session` | Show current target session |
| `/session list` | List non-archived, non-subagent sessions |
| `/session session-…` | Resume/select an existing DSH session as the watch target |
| `/session auto` | Return to the plugin-owned dedicated session |

The Settings page has matching **Current model** / **Target session** selects and **Apply** buttons. Archived sessions are excluded.

## Protocol summary

Relay base default: `https://relay.xk21.top`.

- `POST /v1/plugin/register` — `{"name":"dsh-watch-agent"}`; returns plugin credentials and pairing code.
- `POST /v1/plugin/pairing/refresh` — authenticated; returns a new pairing code.
- `GET /v1/plugin/poll?wait=25` — authenticated long poll; returns text and/or voice commands.
- `POST /v1/plugin/result` — authenticated; `running` / `done` / `error` with optional `transcript`.
- `POST /v1/plugin/approval` — authenticated; sends `{taskId, approvalId, kind, title, detail, options?}`.
- `GET /v1/plugin/approval/:approvalId?wait=25` — authenticated long poll for approve/reject/optionId/pending/expired.

Authenticated plugin requests send `Authorization: Bearer <pluginToken>` and `x-plugin-id: <pluginId>`, as required by the deployed relay's `pluginAuth()`. `pluginToken` and `pluginId` stay in Host memory only; they are not written to config, session, RPC responses, or logs. Pairing codes are intentionally visible on the Settings page and in audit logs.

## Security and privacy

- The relay credentials are memory-only and are re-registered after every reload; no token is persisted by the plugin.
- ASR keys are stored either in DSH's credential store (Settings input) or the explicit `asrApiKey` config fallback. They are never returned to the browser or written to audit logs. ASR audio is processed in memory and sent only to `api.deepseek.com`.
- The audit log contains pairing codes, task ids, approval titles/details/option labels, result previews up to 280 characters, and voice duration/byte/transcript-character counts. It never contains plugin tokens, pluginId, API keys, audio bytes, or full transcripts.
- The plugin does not modify DSH session files or other plugins' files directly; it uses DSH's public Agent/Session/Approval/UserQuestions APIs.

## Relay server

Watch and computer both connect out to a relay (long polling), so it works beyond the LAN.

- **Default public relay**: `https://relay.xk21.top`, zero configuration. **Privacy note**: transport is HTTPS, but commands, voice audio, and results pass through relay memory in plaintext (not written to disk; tasks expire). If that bothers you, self-host.
- **Self-host**: `relay/` is a zero-dependency Node.js implementation (`server.js`, Node >= 18); `install-relay.sh` is a reference deployment (systemd + nginx reverse proxy + HTTPS). After deploying, point the plugin settings and the relay address in the watch source (`watch/src/pages/index/index.ux`) at your relay and rebuild the rpk. A Cloudflare Workers draft (`relay/worker.js`) is included but not production-verified.
- End-to-end encryption is not implemented yet; it is on the roadmap. Protocol details: [docs/protocol.md](docs/protocol.md).

## Known limitations

- Relay state is in memory. A relay restart drops devices and pending tasks; the watch must pair again. Backup relay switching also requires re-pairing because relays share no state.
- The dedicated session is recreated after a plugin/DSH reload. Use `/session` to target an existing persisted session, but avoid sending concurrent manual input while a watch task is running.
- Approval expiry is 5 minutes and fails closed. If the relay lacks v2 approval endpoints, approval fails immediately with an error.
- `ask_user_question` supports single-select questions with options only; free-text or multi-select questions fail fast with an explanatory error.
- Auto review is experimental and uses full host access; see its rules above. `workspace-write` + `approvalPolicy: ask` is the default.
- Windows `workspace-write` depends on DSH's sandbox being able to provision directory permissions. If DSH reports a Windows ACL failure, fix the workspace permissions or use an appropriate DSH permission mode; the plugin cannot bypass the operating-system sandbox.
- Voice ASR depends on DeepSeek's cloud API and valid billing/network access; the plugin does not retry ASR charges.

- The round watch app is verified on **Xiaomi Watch S5 46mm (480x480)**. The rectangular build targets **REDMI Watch 6 / Watch 5 (432x514)** and the 466 round build targets **Watch S3 / S4 / S4 Sport / S4 41mm / S5 41mm (466x466)**; neither is yet verified on a real device; other models/resolutions are untested and the layout may clip.
- Voice recording is at most 45 seconds (opus) and non-realtime: recognition happens after you release and send, with a few seconds of latency.
- The rpk is sideloaded; it is not listed in Xiaomi's app store.

## Development and release

```powershell
# run tests
node --test tests/watch-agent/*.test.mjs

# build the npm-pack tarball
npm pack
```

The repository includes `tests/watch-agent/` and `tests/` is excluded from the published package by `package.json` `files`. See `plugin-index.json` (and the identical `index.json`) for the DSH custom plugin index entry used by the Discover page.

## Repository layout

```
package.json / cordis.patch.yml   DSH plugin bundle manifest and patch layer
index.js / client.js / lib/       DSH plugin code
locale/                           UI strings
watch/                            Watch rpk source, round 480x480 (Vela JS quick app)
watch-redmi/                      Watch rpk source, rectangular 432x514 (REDMI Watch 5/6)
watch-466/                        Watch rpk source, round 466x466 (Watch S3/S4/S5 41mm)
relay/                            Relay server (Node zero-dependency + Workers draft)
tests/watch-agent/                Plugin unit tests
tests/protocol/                   Relay protocol end-to-end tests
docs/protocol.md                  Relay protocol specification
plugin-index.json                 DSH custom plugin index entry
```

## Credits

- Chinese pinyin input method from [NEORUAA/Vela_input_method](https://github.com/NEORUAA/Vela_input_method) (MIT; LICENSE kept at `watch/src/components/InputMethod/LICENSE`).

## License

MIT — see [LICENSE](LICENSE).
