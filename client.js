/**
 * dsh-watch-agent — Client half.
 *
 * Adds a Watch tasks page under Settings. The page reads only the token-free
 * local status over DSH's authenticated Connection RPC; refreshing the code
 * calls the plugin's owner-only refresh endpoint, which calls the locked relay
 * protocol.
 */
window.__ModuleLoader__.load({
  id: 'dsh-xiaomiwatch-online-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'watchAgent'

    const zh = {
      navLabel: '手表任务',
      title: 'Watch Agent',
      subtitle: '让小米手表通过中转站，给本机 DSH 的专用会话下达任务并接收结果。',
      pairTitle: '配对码',
      pairHint: '在小米手表上输入这 6 位数字。配对码 10 分钟内有效，仅可使用一次。',
      loadingCode: '正在获取配对码…',
      pairExpired: '配对码已过期，请刷新。',
      pairMaybeUsed: '配对码可能已用于配对，已失效；请刷新生成新码。',
      pairRemaining: '剩余有效时间',
      refresh: '刷新配对码',
      refreshing: '正在刷新…',
      refreshSuccess: '已生成新的配对码。',
      refreshNotReady: '尚未连接中转站，请稍候再试。',
      refreshUnauthorized: '配对凭据已失效，正在自动重新注册；新配对码稍后出现。',
      refreshNetwork: '网络请求失败，请稍后重试。',
      refreshProtocol: '中转站响应异常，请稍后重试。',
      refreshFailed: '刷新失败',
      resetConnection: '重置连接',
      resetting: '正在重置…',
      resetHint: '手表发送失败、连接异常时点「重置连接」：会清除当前配对并重新生成配对码，在手表上重新配对即可，无需重装插件。',
      resetSuccess: '连接已重置，请在手表上输入新的配对码重新配对。',
      resetTimeout: '已清除旧配对，正在重新注册；新配对码稍后出现在本页。',
      resetFailed: '重置失败',
      versionLabel: '插件版本',
      checkUpdate: '检查更新',
      checkingUpdate: '正在检查…',
      updateLatest: '已是最新版',
      updateAvailable: '发现新版',
      applyUpdate: '一键更新',
      applyingUpdate: '正在更新…',
      updateDone: '已更新，请重启 DSH 生效',
      updateFailed: '更新失败',
      updateHint: '更新从 GitHub Release 下载并校验后安装，不会静默自动更新。',
      statusLabel: '连接状态',
      'phase.starting': '正在启动插件…',
      'phase.registering': '正在连接中转站并注册…',
      'phase.online': '已连接，正在监听手表任务',
      'phase.connecting': '正在重新连接中转站…',
      'phase.backoff': '连接中断，稍后自动重试',
      'phase.reauthenticating': '中转站已重置，正在重新注册…',
      'phase.stopped': '插件已停止',
      'phase.error': '插件通信已停止',
      retryPrefix: '将在',
      retryUnit: '秒后重试',
      colon: '：',
      errorLabel: '最近错误',
      relayLabel: '当前中转站',
      sessionTitle: '会话投递',
      sessionDesc: '收到首条任务时新建一条专用会话，并在本次插件运行期间复用它；插件重载后重建。',
      sessionDescExisting: '当前使用指定的已有 DSH 会话；发送 /session auto 可回到插件专用会话。',
      sessionLabel: '目标会话',
      sessionNone: '尚未创建（收到首条任务时创建）',
      cwdLabel: '工作目录',
      presetLabel: 'Agent 预设',
      modelLabel: '当前模型',
      permissionLabel: '会话权限',
      loadingOptions: '正在读取可用模型和会话…',
      chooseModel: '请选择模型',
      applyModel: '应用模型',
      applySession: '应用目标会话',
      applying: '正在应用…',
      sessionAutoOption: '插件专用会话（自动创建）',
      untitledSession: '未命名会话',
      noModels: '没有读取到可用模型。',
      modelApplied: '模型选择已应用，下一个模型步骤生效。',
      sessionApplied: '目标会话已切换。',
      optionsFailed: '无法读取可用模型或会话。',
      asrLabel: '语音识别（ASR）',
      asrStatusLabel: 'ASR 状态',
      asrConfigured: '已配置',
      asrNotConfigured: '未配置',
      'asrSource.credential': '设置页保存的 Key',
      'asrSource.config': '配置项 asrApiKey',
      'asrSource.deepseek-account': 'DSH DeepSeek 账号',
      'asrSource.deepseek-api-key': 'DSH DeepSeek API Key',
      'asrSource.none': '无',
      'asrSource.error': '检测失败',
      authorizeAsrAccount: '一键授权 DSH 账号',
      authorizingAsr: '正在授权…',
      asrAccountAuthorized: '已授权使用 DSH 的 DeepSeek 账号进行语音识别。',
      asrKeyPlaceholder: '输入 DeepSeek API Key（sk-…）',
      saveAsrKey: '保存 ASR Key',
      saving: '正在保存…',
      asrKeySaved: 'ASR Key 已安全保存到 DSH 凭据存储。',
      asrKeyRequired: '请先填写 DeepSeek API Key。',
      asrHint: '点“一键授权 DSH 账号”可复用 DSH 已登录的 DeepSeek 账号/API Key，无需找 Key；也可以填自己的 Key。提交的 Key 只写入 DSH 凭据存储，不写配置或日志。未授权或未配置时语音任务会明确报错。',
      controlHint: '手表文本指令：/model 查看模型，/model list 列出，/model provider/model 切换；/session 查看目标，/session list 列出，/session <会话ID> 指定，/session auto 回到专用会话。',
      tasksTitle: '最近任务',
      tasksEmpty: '还没有收到任务。',
      taskLabel: '任务预览',
      replyLabel: '回复预览',
      replyLabelTruncated: '回复预览（已截断）',
      previewNote: '这里只显示预览；手表最多收到 2000 字符的最终回复。',
      deliveryNote: '“中转站已接收”表示回传请求成功，手表是否取回以手表端为准；不代表已读。',
      interactionNote: '需要审批的操作会转发到手表，由你批准或拒绝；不带选项或多选的 ask_user_question 目前无法转发。中转不支持审批接口时会直接拒绝并回传错误，不会卡住。',
      'taskStatus.running': '执行中',
      'taskStatus.done': '已完成',
      'taskStatus.error': '失败',
      'delivery.pending': '结果回传中',
      'delivery.delivered': '中转站已接收',
      'delivery.failed': '结果未送达',
      'delivery.auth_lost': '中转重置，未送达',
      loadFailed: '无法读取插件状态，正在重试。',
      footerNote: '中转站凭据只保存在插件内存中；停用或重载后会重新注册并显示新码。本地审计日志 logs/watch-agent/audit.jsonl 会保存配对码和回复预览，不记录 token 或 pluginId。',
    }

    const en = {
      navLabel: 'Watch tasks',
      title: 'Watch Agent',
      subtitle: 'Send tasks from a Xiaomi watch through a relay to a dedicated local DSH session and receive its reply.',
      pairTitle: 'Pairing code',
      pairHint: 'Enter this 6-digit code on the Xiaomi watch. It is valid for 10 minutes and can be used once.',
      loadingCode: 'Waiting for a pairing code…',
      pairExpired: 'The code expired. Refresh it to pair again.',
      pairMaybeUsed: 'This code may already have been used for pairing and is no longer valid. Refresh to generate a new code.',
      pairRemaining: 'Time remaining',
      refresh: 'Refresh pairing code',
      refreshing: 'Refreshing…',
      refreshSuccess: 'A new pairing code was generated.',
      refreshNotReady: 'Not connected to the relay yet. Try again shortly.',
      refreshUnauthorized: 'The pairing credential expired. The plugin is registering again; a new code will appear shortly.',
      refreshNetwork: 'The network request failed. Try again shortly.',
      refreshProtocol: 'The relay returned an unexpected response. Try again shortly.',
      refreshFailed: 'Refresh failed',
      resetConnection: 'Reset connection',
      resetting: 'Resetting…',
      resetHint: 'If the watch fails to send or the connection looks wedged, use Reset connection: it clears the current pairing and generates a new code. Pair again on the watch; no reinstall needed.',
      resetSuccess: 'Connection reset. Enter the new pairing code on the watch to pair again.',
      resetTimeout: 'Old pairing cleared; registering again. The new code will appear here shortly.',
      resetFailed: 'Reset failed',
      versionLabel: 'Plugin version',
      checkUpdate: 'Check for updates',
      checkingUpdate: 'Checking…',
      updateLatest: 'Up to date',
      updateAvailable: 'Update available',
      applyUpdate: 'Update now',
      applyingUpdate: 'Updating…',
      updateDone: 'Updated. Restart DSH to apply.',
      updateFailed: 'Update failed',
      updateHint: 'Updates are downloaded from GitHub Releases and verified before installing. Nothing updates silently.',
      statusLabel: 'Connection',
      'phase.starting': 'Starting the plugin…',
      'phase.registering': 'Connecting to the relay and registering…',
      'phase.online': 'Connected and listening for watch tasks',
      'phase.connecting': 'Reconnecting to the relay…',
      'phase.backoff': 'Connection interrupted; retrying automatically',
      'phase.reauthenticating': 'The relay was reset; registering again…',
      'phase.stopped': 'Plugin stopped',
      'phase.error': 'Plugin communication stopped',
      retryPrefix: 'Retrying in',
      retryUnit: 's',
      colon: ': ',
      errorLabel: 'Last error',
      relayLabel: 'Active relay',
      sessionTitle: 'Session delivery',
      sessionDesc: 'A dedicated session is created for the first task and reused for this plugin activation. Reloading the plugin creates a new one.',
      sessionDescExisting: 'The watch currently targets an existing DSH session. Send /session auto to return to the plugin-owned session.',
      sessionLabel: 'Target session',
      sessionNone: 'Not created yet (created for the first task)',
      cwdLabel: 'Working directory',
      presetLabel: 'Agent preset',
      modelLabel: 'Current model',
      permissionLabel: 'Session permission',
      loadingOptions: 'Loading available models and sessions…',
      chooseModel: 'Choose a model',
      applyModel: 'Apply model',
      applySession: 'Apply target session',
      applying: 'Applying…',
      sessionAutoOption: 'Plugin dedicated session (created automatically)',
      untitledSession: 'Untitled session',
      noModels: 'No models available.',
      modelApplied: 'Model selection applied; it takes effect at the next model step.',
      sessionApplied: 'Target session updated.',
      optionsFailed: 'Could not load available models or sessions.',
      asrLabel: 'Speech recognition (ASR)',
      asrStatusLabel: 'ASR status',
      asrConfigured: 'Configured',
      asrNotConfigured: 'Not configured',
      'asrSource.credential': 'key saved in Settings',
      'asrSource.config': 'config asrApiKey',
      'asrSource.deepseek-account': 'DSH DeepSeek account',
      'asrSource.deepseek-api-key': 'DSH DeepSeek API key',
      'asrSource.none': 'none',
      'asrSource.error': 'check failed',
      authorizeAsrAccount: 'Authorize DSH account',
      authorizingAsr: 'Authorizing…',
      asrAccountAuthorized: 'Authorized to use the DSH DeepSeek account for speech recognition.',
      asrKeyPlaceholder: 'Enter a DeepSeek API key (sk-…)',
      saveAsrKey: 'Save ASR key',
      saving: 'Saving…',
      asrKeySaved: 'The ASR key was saved securely in the DSH credential store.',
      asrKeyRequired: 'Enter a DeepSeek API key first.',
      asrHint: 'Authorize DSH account reuses the DeepSeek account/API key already signed in to DSH; no key search needed. You can also enter your own key. Submitted keys go only to the DSH credential store, never config files or logs. Voice tasks fail clearly until authorized or configured.',
      controlHint: 'Watch text commands: /model shows the model, /model list lists choices, /model provider/model switches; /session shows the target, /session list lists sessions, /session <session-id> selects one, /session auto returns to the dedicated session.',
      tasksTitle: 'Recent tasks',
      tasksEmpty: 'No tasks received yet.',
      taskLabel: 'Task preview',
      replyLabel: 'Reply preview',
      replyLabelTruncated: 'Reply preview (truncated)',
      previewNote: 'Only previews are shown here. The watch receives at most 2000 characters of the final reply.',
      deliveryNote: '"Relay accepted" only means the result POST succeeded. Delivery to or reading on the watch is not confirmed.',
      interactionNote: 'Actions that need approval are forwarded to the watch for approve/reject. ask_user_question items without options or with multi-select cannot be forwarded yet. If the relay lacks the approval API, approval fails closed immediately instead of hanging.',
      'taskStatus.running': 'Running',
      'taskStatus.done': 'Done',
      'taskStatus.error': 'Error',
      'delivery.pending': 'Sending result',
      'delivery.delivered': 'Relay accepted',
      'delivery.failed': 'Result not delivered',
      'delivery.auth_lost': 'Relay reset; not delivered',
      loadFailed: 'Could not read the plugin state. Retrying.',
      footerNote: 'Relay credentials stay in plugin memory only; disabling or reloading registers again and shows a new code. The local audit log logs/watch-agent/audit.jsonl stores pairing codes and reply previews, never tokens or pluginId.',
    }

    const CSS = [
      '.dwa-root{display:flex;flex-direction:column;gap:16px;max-width:760px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.55}',
      '.dwa-root *{box-sizing:border-box}',
      '.dwa-header{display:flex;flex-direction:column;gap:4px}',
      '.dwa-title{margin:0;font-size:20px;line-height:28px;font-weight:600}',
      '.dwa-subtitle{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.dwa-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:16px}',
      '.dwa-pair{display:flex;flex-direction:column;gap:14px}',
      '.dwa-pairHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.dwa-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.dwa-code{margin-top:4px;font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:40px;line-height:1.15;font-weight:600;letter-spacing:.18em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '.dwa-code--empty{margin-top:6px;font-size:15px;font-weight:400;letter-spacing:0;color:var(--dsw-alias-label-secondary);white-space:normal}',
      '.dwa-code--expired{color:var(--dsw-alias-label-secondary);text-decoration:line-through;text-decoration-thickness:2px}',
      '.dwa-status{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);padding-top:4px}',
      '.dwa-dot{width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-state-idle-primary);flex:none}',
      '.dwa-dot--success{background:var(--dsw-alias-state-success-primary)}',
      '.dwa-dot--warn{background:var(--dsw-alias-state-warn-primary)}',
      '.dwa-dot--error{background:var(--dsw-alias-state-error-primary)}',
      '.dwa-hint{font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dwa-expiry{font-size:13px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.dwa-expiry--expired{color:var(--dsw-alias-state-warn-primary)}',
      '.dwa-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.dwa-button{display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 14px;border:1px solid var(--dsw-alias-brand-primary);border-radius:8px;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:13px;font-weight:500;cursor:pointer}',
      '.dwa-button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.dwa-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.dwa-button:disabled{opacity:.5;cursor:not-allowed}',
      '.dwa-controls{display:grid;gap:12px;margin-top:16px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dwa-controlGroup{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dwa-controlRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dwa-select{min-width:0;flex:1 1 220px;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
      '.dwa-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.dwa-select:disabled{opacity:.55}',
      '.dwa-feedback{font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dwa-feedback--error{color:var(--dsw-alias-state-error-primary)}',
      '.dwa-note{padding:9px 12px;border-left:3px solid var(--dsw-alias-state-warn-primary);font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dwa-error{padding:9px 12px;border-left:3px solid var(--dsw-alias-state-error-primary);font-size:13px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}',
      '.dwa-sectionTitle{margin:0 0 4px;font-size:14px;font-weight:600}',
      '.dwa-sectionDesc{margin:0 0 14px;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.dwa-metaGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px 18px}',
      '.dwa-metaItem{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.dwa-metaValue{font-size:13px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dwa-mono{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:12px}',
      '.dwa-tasks{display:flex;flex-direction:column;gap:10px}',
      '.dwa-task{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:10px 12px;background:var(--dsw-alias-bg-base);display:flex;flex-direction:column;gap:5px}',
      '.dwa-taskHead{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.dwa-taskId{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dwa-badges{display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
      '.dwa-badge{font-size:11px;line-height:18px;padding:0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}',
      '.dwa-badge--success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.dwa-badge--error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.dwa-badge--warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.dwa-taskText{font-size:13px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dwa-taskResult{font-size:13px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;white-space:pre-wrap}',
      '.dwa-previewTag{display:inline-block;margin-right:6px;font-size:11px;line-height:17px;padding:0 5px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;color:var(--dsw-alias-label-secondary);vertical-align:1px}',
      '.dwa-sectionNote{margin-top:10px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.dwa-empty{font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dwa-footnote{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '@media(max-width:520px){.dwa-code{font-size:34px}.dwa-card{padding:14px}}',
    ].join('')

    function phaseTone(phase) {
      if (phase === 'online') return 'success'
      if (phase === 'backoff' || phase === 'reauthenticating') return 'warn'
      if (phase === 'error') return 'error'
      return 'idle'
    }

    function formatRemaining(milliseconds) {
      const seconds = Math.max(0, Math.ceil(milliseconds / 1000))
      const minutes = Math.floor(seconds / 60)
      return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
    }

    function refreshErrorText(code, t) {
      if (code === 'not_registered') return t('refreshNotReady')
      if (code === 'unauthorized') return t('refreshUnauthorized')
      if (code === 'network' || code === 'aborted') return t('refreshNetwork')
      if (code === 'protocol') return t('refreshProtocol')
      return `${t('refreshFailed')} (${code})`
    }

    function Badge({ label, tone }) {
      return h('span', {
        className: `dwa-badge${tone ? ` dwa-badge--${tone}` : ''}`,
      }, label)
    }

    function TaskRow({ task, t }) {
      const status = task.status === 'done' || task.status === 'error' ? task.status : 'running'
      const statusTone = status === 'done' ? 'success' : (status === 'error' ? 'error' : '')
      const deliveryTone = task.delivery === 'delivered' ? 'success'
        : (task.delivery === 'failed' || task.delivery === 'auth_lost' ? 'error' : 'warn')
      const shortId = task.taskId.length > 16 ? `${task.taskId.slice(0, 16)}…` : task.taskId
      return h('div', { className: 'dwa-task' },
        h('div', { className: 'dwa-taskHead' },
          h('span', { className: 'dwa-taskId', title: task.taskId }, shortId),
          h('div', { className: 'dwa-badges' },
            h(Badge, { label: t(`taskStatus.${status}`), tone: statusTone }),
            task.delivery && h(Badge, { label: t(`delivery.${task.delivery}`), tone: deliveryTone }),
          ),
        ),
        task.textPreview && h('div', { className: 'dwa-taskText' },
          h('span', { className: 'dwa-previewTag' }, t('taskLabel')), task.textPreview),
        task.resultPreview && h('div', { className: 'dwa-taskResult' },
          h('span', { className: 'dwa-previewTag' },
            task.truncated ? t('replyLabelTruncated') : t('replyLabel')),
          task.resultPreview),
      )
    }

    function WatchAgentPanel({ t: providedT, connection }) {
      const t = typeof providedT === 'function' ? providedT : key => key
      const rpc = connection.rpc
      const [snapshot, setSnapshot] = React.useState(null)
      const [loadFailed, setLoadFailed] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [resetting, setResetting] = React.useState(false)
      const [actionNotice, setActionNotice] = React.useState(null)
      const [actionError, setActionError] = React.useState(null)
      const [now, setNow] = React.useState(Date.now())
      const [options, setOptions] = React.useState(null)
      const [optionsError, setOptionsError] = React.useState(false)
      const [applying, setApplying] = React.useState(null)
      const [modelChoice, setModelChoice] = React.useState(null)
      const [sessionChoice, setSessionChoice] = React.useState(null)
      const [asrKeyInput, setAsrKeyInput] = React.useState('')
      const [savingAsr, setSavingAsr] = React.useState(false)
      const [authorizingAsr, setAuthorizingAsr] = React.useState(false)
      const [updateInfo, setUpdateInfo] = React.useState(null)
      const [checkingUpdate, setCheckingUpdate] = React.useState(false)
      const [applyingUpdate, setApplyingUpdate] = React.useState(false)

      React.useEffect(() => {
        let stopped = false
        let timer = null
        let activeController = null
        const load = async () => {
          if (stopped) return
          activeController = new AbortController()
          try {
            const result = await rpc.call('/watch-agent', 'status', null, activeController.signal)
            if (!result || result.ok !== true || !result.value || !result.value.snapshot) {
              throw new Error(result && result.error ? result.error.code : 'status failed')
            }
            if (!stopped) {
              setSnapshot(result.value.snapshot)
              setLoadFailed(false)
            }
          } catch (error) {
            if (!stopped && error && error.name !== 'AbortError') setLoadFailed(true)
          } finally {
            if (!stopped) timer = setTimeout(load, 2000)
          }
        }
        load()
        const clock = setInterval(() => setNow(Date.now()), 1000)
        return () => {
          stopped = true
          if (timer !== null) clearTimeout(timer)
          clearInterval(clock)
          if (activeController) activeController.abort()
        }
      }, [])

      React.useEffect(() => {
        if (!actionNotice) return undefined
        const timer = setTimeout(() => setActionNotice(null), 4000)
        return () => clearTimeout(timer)
      }, [actionNotice])

      React.useEffect(() => {
        if (!actionError) return undefined
        const timer = setTimeout(() => setActionError(null), 8000)
        return () => clearTimeout(timer)
      }, [actionError])

      React.useEffect(() => {
        let stopped = false
        const controller = new AbortController()
        const loadOptions = async () => {
          try {
            const result = await rpc.call('/watch-agent', 'options', null, controller.signal)
            if (!result || result.ok !== true || !result.value || !result.value.options) {
              throw new Error('options failed')
            }
            if (!stopped) {
              setOptions(result.value.options)
              setOptionsError(false)
            }
          } catch (error) {
            if (!stopped && error && error.name !== 'AbortError') setOptionsError(true)
          }
        }
        loadOptions()
        return () => {
          stopped = true
          controller.abort()
        }
      }, [rpc])

      const refresh = async () => {
        if (busy) return
        setBusy(true)
        setActionNotice(null)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'refreshPairing', null)
          if (!result || result.ok !== true) {
            setActionError(refreshErrorText(result && result.error ? result.error.code : 'unknown', t))
            return
          }
          if (result.value && result.value.snapshot) {
            setSnapshot(result.value.snapshot)
            setNow(Date.now())
          }
          setActionNotice(t('refreshSuccess'))
        } catch {
          setActionError(t('refreshNetwork'))
        } finally {
          setBusy(false)
        }
      }

      const resetConnection = async () => {
        if (resetting || busy) return
        setResetting(true)
        setActionNotice(null)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'resetConnection', null)
          if (!result || result.ok !== true) {
            const code = result && result.error ? result.error.code : 'unknown'
            if (code === 'reset_timeout') setActionNotice(t('resetTimeout'))
            else if (code === 'not_registered') setActionError(t('refreshNotReady'))
            else setActionError(result && result.error && result.error.message
              ? result.error.message
              : `${t('resetFailed')} (${code})`)
            return
          }
          if (result.value && result.value.snapshot) {
            setSnapshot(result.value.snapshot)
            setNow(Date.now())
          }
          setActionNotice(t('resetSuccess'))
        } catch {
          setActionError(t('refreshNetwork'))
        } finally {
          setResetting(false)
        }
      }

      const checkUpdate = async () => {
        if (checkingUpdate || applyingUpdate) return
        setCheckingUpdate(true)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'checkUpdate', null)
          if (!result || result.ok !== true || !result.value || !result.value.update) {
            setActionError(result && result.error && result.error.message
              ? result.error.message
              : `${t('updateFailed')} (${result && result.error ? result.error.code : 'unknown'})`)
            return
          }
          setUpdateInfo(result.value.update)
          if (!result.value.update.hasUpdate) setActionNotice(t('updateLatest'))
        } catch {
          setActionError(t('refreshNetwork'))
        } finally {
          setCheckingUpdate(false)
        }
      }

      const applyUpdateNow = async () => {
        if (applyingUpdate || checkingUpdate) return
        setApplyingUpdate(true)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'applyUpdate', null)
          if (!result || result.ok !== true || !result.value || !result.value.update) {
            setActionError(result && result.error && result.error.message
              ? result.error.message
              : `${t('updateFailed')} (${result && result.error ? result.error.code : 'unknown'})`)
            return
          }
          if (result.value.update.updated) {
            setActionNotice(`${t('updateDone')} (v${result.value.update.to})`)
            setUpdateInfo(null)
          } else {
            setActionNotice(t('updateLatest'))
          }
        } catch {
          setActionError(t('refreshNetwork'))
        } finally {
          setApplyingUpdate(false)
        }
      }

      const currentModel = snapshot && typeof snapshot.sessionModel === 'string' ? snapshot.sessionModel : ''
      const currentSession = snapshot && snapshot.sessionMode === 'existing' && typeof snapshot.sessionId === 'string'
        ? snapshot.sessionId
        : ''
      const selectedModel = modelChoice !== null ? modelChoice : currentModel
      const selectedSession = sessionChoice !== null ? sessionChoice : currentSession
      const modelOptions = options && Array.isArray(options.models) ? [...options.models] : []
      if (selectedModel && !modelOptions.some(item => item.value === selectedModel)) {
        modelOptions.unshift({ value: selectedModel, model: selectedModel, name: '', provider: '' })
      }
      const sessionOptions = options && Array.isArray(options.sessions)
        ? options.sessions.filter(item => !item.dedicated || item.id === selectedSession)
        : []
      if (selectedSession && !sessionOptions.some(item => item.id === selectedSession)) {
        sessionOptions.unshift({ id: selectedSession, title: '' })
      }

      const applyControl = async kind => {
        if (applying !== null) return
        const value = kind === 'model' ? selectedModel : selectedSession
        if (kind === 'model' && !value) {
          setActionError(t('chooseModel'))
          return
        }
        setApplying(kind)
        setActionNotice(null)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', kind === 'model' ? 'setModel' : 'setSession', { value })
          if (!result || result.ok !== true) {
            setActionError(result && result.error && result.error.message
              ? result.error.message
              : t('optionsFailed'))
            return
          }
          if (result.value && result.value.snapshot) {
            setSnapshot(result.value.snapshot)
            setNow(Date.now())
          }
          if (result.value && result.value.options) setOptions(result.value.options)
          if (kind === 'model') setModelChoice(null)
          else setSessionChoice(null)
          setActionNotice(kind === 'model' ? t('modelApplied') : t('sessionApplied'))
        } catch {
          setActionError(t('optionsFailed'))
        } finally {
          setApplying(null)
        }
      }

      const saveAsrKey = async () => {
        const value = asrKeyInput.trim()
        if (!value) {
          setActionError(t('asrKeyRequired'))
          return
        }
        setSavingAsr(true)
        setActionNotice(null)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'setAsrKey', { value })
          if (!result || result.ok !== true) {
            setActionError(result && result.error && result.error.message
              ? result.error.message
              : t('optionsFailed'))
            return
          }
          if (result.value && result.value.snapshot) {
            setSnapshot(result.value.snapshot)
            setNow(Date.now())
          }
          setAsrKeyInput('')
          setActionNotice(t('asrKeySaved'))
        } catch {
          setActionError(t('optionsFailed'))
        } finally {
          setSavingAsr(false)
        }
      }

      const authorizeAsrAccount = async () => {
        setAuthorizingAsr(true)
        setActionNotice(null)
        setActionError(null)
        try {
          const result = await rpc.call('/watch-agent', 'authorizeAsrAccount', {})
          if (!result || result.ok !== true) {
            setActionError(result && result.error && result.error.message
              ? result.error.message
              : t('optionsFailed'))
            return
          }
          if (result.value && result.value.snapshot) {
            setSnapshot(result.value.snapshot)
            setNow(Date.now())
          }
          setActionNotice(t('asrAccountAuthorized'))
        } catch {
          setActionError(t('optionsFailed'))
        } finally {
          setAuthorizingAsr(false)
        }
      }

      const phase = snapshot ? snapshot.phase : 'starting'
      const code = snapshot && typeof snapshot.pairingCode === 'string' ? snapshot.pairingCode : ''
      const expiresAt = snapshot && typeof snapshot.pairingExpiresAt === 'number' ? snapshot.pairingExpiresAt : null
      const expired = code.length > 0 && expiresAt !== null && expiresAt <= now
      const pairingUpdatedAt = snapshot && typeof snapshot.pairingUpdatedAt === 'number' ? snapshot.pairingUpdatedAt : 0
      const lastCommandAt = snapshot && typeof snapshot.lastCommandAt === 'number' ? snapshot.lastCommandAt : 0
      // The relay has no "code consumed" query. A task received after this
      // code was issued is evidence the code may have been used; a later
      // refresh gives a fresh timestamp and clears the warning.
      const possiblyUsed = code.length > 0 && lastCommandAt > 0 && lastCommandAt >= pairingUpdatedAt
      const inactive = expired || possiblyUsed
      const remaining = expiresAt !== null ? Math.max(0, expiresAt - now) : 0
      const retryRemaining = snapshot && typeof snapshot.nextRetryAt === 'number'
        ? Math.max(0, Math.ceil((snapshot.nextRetryAt - now) / 1000))
        : 0
      const phaseLabel = snapshot ? t(`phase.${phase}`) : t('phase.starting')
      const canRefresh = Boolean(snapshot && snapshot.connected && !busy && !resetting)
      const tasks = snapshot && Array.isArray(snapshot.tasks) ? snapshot.tasks.slice(0, 5) : []

      let codeNode
      if (!code) {
        codeNode = h('div', { className: 'dwa-code dwa-code--empty' }, t('loadingCode'))
      } else {
        codeNode = h('div', {
          className: `dwa-code${inactive ? ' dwa-code--expired' : ''}`,
        }, code)
      }

      return h('div', { className: 'dwa-root' },
        h('style', null, CSS),
        h('header', { className: 'dwa-header' },
          h('h2', { className: 'dwa-title' }, t('title')),
          h('p', { className: 'dwa-subtitle' }, t('subtitle')),
        ),
        loadFailed && h('div', { className: 'dwa-error', role: 'status' }, t('loadFailed')),
        h('section', { className: 'dwa-card dwa-pair', 'aria-label': t('pairTitle') },
          h('div', { className: 'dwa-pairHead' },
            h('div', null,
              h('div', { className: 'dwa-label' }, t('pairTitle')),
              codeNode,
            ),
            h('div', { className: 'dwa-status', role: 'status' },
              h('span', { className: `dwa-dot dwa-dot--${phaseTone(phase)}`, 'aria-hidden': true }),
              h('span', null, phaseLabel),
            ),
          ),
          (phase === 'backoff' || phase === 'reauthenticating') && snapshot && snapshot.nextRetryAt
            ? h('div', { className: 'dwa-expiry' }, `${t('retryPrefix')} ${retryRemaining} ${t('retryUnit')}`)
            : null,
          h('div', { className: 'dwa-hint' }, t('pairHint')),
          code && expiresAt !== null
            ? h('div', { className: `dwa-expiry${inactive ? ' dwa-expiry--expired' : ''}` },
                possiblyUsed
                  ? t('pairMaybeUsed')
                  : (expired ? t('pairExpired') : `${t('pairRemaining')} ${formatRemaining(remaining)}`))
            : null,
          h('div', { className: 'dwa-actions' },
            h('button', {
              type: 'button',
              className: 'dwa-button',
              disabled: !canRefresh,
              onClick: refresh,
            }, busy ? t('refreshing') : t('refresh')),
            h('button', {
              type: 'button',
              className: 'dwa-button',
              disabled: resetting || busy || !snapshot,
              onClick: resetConnection,
            }, resetting ? t('resetting') : t('resetConnection')),
            (actionNotice || actionError) ? h('span', {
              className: `dwa-feedback${actionError ? ' dwa-feedback--error' : ''}`,
              role: 'status',
              'aria-live': 'polite',
            }, actionError || actionNotice) : null,
          ),
          h('div', { className: 'dwa-hint' }, t('resetHint')),
          h('div', { className: 'dwa-actions' },
            h('span', { className: 'dwa-label' },
              `${t('versionLabel')}${t('colon')}v${snapshot && snapshot.version ? snapshot.version : '—'}`),
            h('button', {
              type: 'button',
              className: 'dwa-button',
              disabled: checkingUpdate || applyingUpdate || !snapshot,
              onClick: checkUpdate,
            }, checkingUpdate ? t('checkingUpdate') : t('checkUpdate')),
            updateInfo && updateInfo.hasUpdate
              ? h('button', {
                type: 'button',
                className: 'dwa-button',
                disabled: applyingUpdate || checkingUpdate,
                onClick: applyUpdateNow,
              }, applyingUpdate ? t('applyingUpdate') : `${t('applyUpdate')} v${updateInfo.latest}`)
              : null,
            updateInfo && updateInfo.hasUpdate
              ? h('span', { className: 'dwa-feedback', role: 'status' },
                `${t('updateAvailable')} v${updateInfo.latest}`)
              : null,
          ),
          h('div', { className: 'dwa-hint' }, t('updateHint')),
          snapshot && snapshot.lastError
            ? h('div', { className: 'dwa-error' }, `${t('errorLabel')}${t('colon')}${snapshot.lastError}`)
            : null,
          snapshot && snapshot.relayUrl
            ? h('div', { className: 'dwa-expiry' }, `${t('relayLabel')}${t('colon')}${snapshot.relayUrl}`)
            : null,
        ),
        h('section', { className: 'dwa-card', 'aria-label': t('sessionTitle') },
          h('h3', { className: 'dwa-sectionTitle' }, t('sessionTitle')),
          h('p', { className: 'dwa-sectionDesc' },
            snapshot && snapshot.sessionMode === 'existing' ? t('sessionDescExisting') : t('sessionDesc')),
          h('div', { className: 'dwa-metaGrid' },
            h('div', { className: 'dwa-metaItem' },
              h('span', { className: 'dwa-label' }, t('sessionLabel')),
              h('span', { className: 'dwa-metaValue dwa-mono' }, snapshot && snapshot.sessionId ? snapshot.sessionId : t('sessionNone')),
            ),
            h('div', { className: 'dwa-metaItem' },
              h('span', { className: 'dwa-label' }, t('cwdLabel')),
              h('span', { className: 'dwa-metaValue dwa-mono' }, snapshot && snapshot.sessionCwd ? snapshot.sessionCwd : '—'),
            ),
            h('div', { className: 'dwa-metaItem' },
              h('span', { className: 'dwa-label' }, t('presetLabel')),
              h('span', { className: 'dwa-metaValue' }, snapshot && snapshot.sessionPreset ? snapshot.sessionPreset : '—'),
            ),
            h('div', { className: 'dwa-metaItem' },
              h('span', { className: 'dwa-label' }, t('modelLabel')),
              h('span', { className: 'dwa-metaValue dwa-mono' }, snapshot && snapshot.sessionModel ? snapshot.sessionModel : '—'),
            ),
            h('div', { className: 'dwa-metaItem' },
              h('span', { className: 'dwa-label' }, t('permissionLabel')),
              h('span', { className: 'dwa-metaValue dwa-mono' },
                snapshot && snapshot.permissionPreset
                  ? `${snapshot.permissionPreset} / ${snapshot.approvalPolicy}`
                  : '—'),
            ),
          ),
          h('div', { className: 'dwa-controls' },
            h('div', { className: 'dwa-controlGroup' },
              h('label', { className: 'dwa-label', htmlFor: 'dwa-model-select' }, t('modelLabel')),
              h('div', { className: 'dwa-controlRow' },
                h('select', {
                  id: 'dwa-model-select',
                  className: 'dwa-select',
                  value: selectedModel,
                  disabled: options === null || applying !== null,
                  onChange: event => setModelChoice(event.target.value),
                },
                options === null
                  ? h('option', { value: '' }, t(optionsError ? 'optionsFailed' : 'loadingOptions'))
                  : modelOptions.length === 0
                    ? h('option', { value: '' }, t('noModels'))
                    : [
                        h('option', { key: 'empty', value: '' }, t('chooseModel')),
                        ...modelOptions.map(item => h('option', { key: item.value, value: item.value },
                          item.name && item.name !== item.model ? `${item.value} — ${item.name}` : item.value)),
                      ]),
                h('button', {
                  type: 'button',
                  className: 'dwa-button',
                  disabled: applying !== null || options === null || !selectedModel || modelOptions.length === 0,
                  onClick: () => applyControl('model'),
                }, applying === 'model' ? t('applying') : t('applyModel')),
              ),
            ),
            h('div', { className: 'dwa-controlGroup' },
              h('label', { className: 'dwa-label', htmlFor: 'dwa-session-select' }, t('sessionLabel')),
              h('div', { className: 'dwa-controlRow' },
                h('select', {
                  id: 'dwa-session-select',
                  className: 'dwa-select',
                  value: selectedSession,
                  disabled: options === null || applying !== null,
                  onChange: event => setSessionChoice(event.target.value),
                }, [
                  h('option', { key: 'auto', value: '' }, t('sessionAutoOption')),
                  ...sessionOptions.map(item => h('option', { key: item.id, value: item.id },
                    `${item.title || t('untitledSession')} · ${item.id}`)),
                ]),
                h('button', {
                  type: 'button',
                  className: 'dwa-button',
                  disabled: applying !== null || options === null,
                  onClick: () => applyControl('session'),
                }, applying === 'session' ? t('applying') : t('applySession')),
              ),
            ),
            h('div', { className: 'dwa-controlGroup' },
              h('label', { className: 'dwa-label', htmlFor: 'dwa-asr-key' }, t('asrLabel')),
              h('div', { className: 'dwa-controlRow' },
                h('input', {
                  id: 'dwa-asr-key',
                  type: 'password',
                  className: 'dwa-select',
                  value: asrKeyInput,
                  disabled: savingAsr,
                  autoComplete: 'off',
                  placeholder: t('asrKeyPlaceholder'),
                  onChange: event => setAsrKeyInput(event.target.value),
                }),
                h('button', {
                  type: 'button',
                  className: 'dwa-button',
                  disabled: savingAsr || asrKeyInput.trim().length === 0,
                  onClick: saveAsrKey,
                }, savingAsr ? t('saving') : t('saveAsrKey')),
                h('button', {
                  type: 'button',
                  className: 'dwa-button',
                  disabled: authorizingAsr,
                  onClick: authorizeAsrAccount,
                }, authorizingAsr ? t('authorizingAsr') : t('authorizeAsrAccount')),
              ),
              h('div', { className: 'dwa-sectionNote' },
                `${t('asrStatusLabel')}${t('colon')}${snapshot && snapshot.asrConfigured
                  ? `${t('asrConfigured')} (${t(`asrSource.${snapshot.asrSource || 'none'}`)} / ${snapshot.asrProvider || 'deepseek'})`
                  : t('asrNotConfigured')} · ${t('asrHint')}`),
            ),
            optionsError && h('div', { className: 'dwa-error', role: 'status' }, t('optionsFailed')),
          ),
          h('div', { className: 'dwa-sectionNote' }, t('controlHint')),
        ),
        h('section', { className: 'dwa-card', 'aria-label': t('tasksTitle') },
          h('h3', { className: 'dwa-sectionTitle' }, t('tasksTitle')),
          tasks.length === 0
            ? h('div', { className: 'dwa-empty' }, t('tasksEmpty'))
            : h('div', { className: 'dwa-tasks' }, tasks.map(task => h(TaskRow, { key: task.taskId, task, t }))),
          h('div', { className: 'dwa-sectionNote' }, t('previewNote')),
          h('div', { className: 'dwa-sectionNote' }, t('deliveryNote')),
          h('div', { className: 'dwa-sectionNote' }, t('interactionNote')),
        ),
        h('div', { className: 'dwa-footnote' }, t('footerNote')),
      )
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-watch-agent: dictionaries')
        const t = ctx.locale.bind(NS)
        const WatchAgentSection = props => h(WatchAgentPanel, {
          ...props,
          t: typeof props?.t === 'function' ? props.t : t,
          connection: ctx.connection,
        })
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'watch-agent',
          order: 90,
          label: () => t('navLabel'),
        }, WatchAgentSection))
      },
    }
  },
})
