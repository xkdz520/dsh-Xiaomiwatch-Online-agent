/**
 * dsh-watch-agent — Host half.
 *
 * Registers with the relay through lib/relay-link.js and delivers each watch
 * command as a normal user follow-up into one dedicated DSH Agent/Session.
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'
import {
  MAX_RESULT_CHARS,
  POLL_WAIT_SECONDS,
  createRelayLink,
  normalizeRelayUrls,
} from './lib/relay-link.js'
import {
  formatModelSelection,
  parseModelRef,
  parseWatchDirective,
} from './lib/watch-commands.js'
import {
  approvalOutcome,
  buildApprovalForward,
  buildQuestionForward,
  resolveQuestionChoice,
} from './lib/watch-approval.js'
import {
  ASR_CREDENTIAL_KEY,
  AsrError,
  authorizeAsr,
  decodeVoice,
  readAsrAccountConsent,
  readStoredAsrKey,
  requestAsr,
  saveAsrAccountConsent,
} from './lib/asr.js'
import { applyUpdate, checkForUpdate } from './lib/update.js'

export const name = 'dsh-watch-agent'
export const inject = [
  'agents', 'agentDefaultModel', 'agentPresets', 'approval', 'connection', 'credentials', 'deepseekAuth', 'llm',
  'permissionPresets', 'sessionController', 'sessionTitle', 'webServer', 'workingDirectory', 'workspaceRegistry',
]

const PLUGIN_VERSION = '0.2.5'
const DEFAULT_AUDIT_LOG = 'logs/watch-agent/audit.jsonl'
const RPC_CHANNEL = '/watch-agent'

/**
 * DSH loads bundled packages from its installation. A local, linked plugin has
 * no node_modules of its own, so load the same Schemastery copy from the
 * running installation. If the environment is absent (for example when a
 * test imports this file), Config is omitted and apply still validates the two
 * fields itself.
 */
let Config
let configSchemaDiagnostic = 'loaded'

/**
 * Find the Schemastery copy that belongs to this running DSH. A linked plugin
 * has no own node_modules, and the Desktop Host does not export
 * DSH_INSTALL_DIR to plugin code. The packaged app exposes resourcesPath, so
 * the installation anchor is available without a machine-specific absolute
 * path. A normal bare import is still attempted first for npm installations.
 */
function findDshModule(specifier) {
  const anchors = []
  anchors.push(import.meta.url)
  if (process.env.DSH_INSTALL_DIR) {
    anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  }
  if (process.resourcesPath) {
    anchors.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  if (process.execPath) {
    anchors.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const anchor of anchors) {
    try {
      const requireFromAnchor = createRequire(anchor)
      return requireFromAnchor.resolve(specifier)
    } catch {
      // Try the next installation anchor.
    }
  }
  return undefined
}

function findSchemastery() {
  return findDshModule('@deepseek-ai/schemastery')
}

try {
  const schemaPath = findSchemastery()
  if (!schemaPath) throw Object.assign(new Error('Schemastery not found'), { code: 'MODULE_NOT_FOUND' })
  const schemaModule = await import(pathToFileURL(schemaPath).href)
  const Schema = schemaModule.default
  Config = Schema.object({
    relayUrls: Schema.array(Schema.string())
      .default(['https://relay.xk21.top'])
      .description('Relay base URLs in priority order. The plugin uses one at a time and fails over after three consecutive transport failures.'),
    auditLogPath: Schema.string()
      .default(DEFAULT_AUDIT_LOG)
      .description('Sanitized JSONL audit log path, relative to the default DSH working directory. The log contains pairing codes but never plugin tokens.'),
    sessionCwd: Schema.string()
      .default('')
      .description('Working directory for the dedicated session. Empty uses the DSH default working directory; relative paths resolve against it.'),
    permissionPreset: Schema.string()
      .default('workspace-write')
      .description('Permission preset applied to the watch target session. Default workspace-write keeps file writes inside the workspace; approvals are forwarded through protocol v2. Auto and danger-full-access remain manual options.'),
    approvalPolicy: Schema.union(['never', 'ask'])
      .default('ask')
      .description('Approval policy applied after the permission preset. Default ask forwards watch-target approvals through relay protocol v2; if the relay lacks approval endpoints the bridge fails closed immediately. Set never to reject all approvals without forwarding.'),
    model: Schema.string()
      .default('')
      .description('Optional initial model for the dedicated watch session, as provider/model. Empty follows DSH current default; it can also be changed at runtime with /model.'),
    targetSessionId: Schema.string()
      .default('')
      .description('Optional existing DSH session id to target initially. Empty uses the plugin-owned dedicated session. It can also be changed at runtime with /session.'),
    asrProvider: Schema.string()
      .default('deepseek')
      .description('Speech recognition provider. deepseek uses the DeepSeek Tool API; other providers are reserved for future local Whisper support.'),
    asrApiKey: Schema.string()
      .default('')
      .description('Optional DeepSeek API key fallback for speech recognition. Leave empty and save the key in Settings for secure DSH credential storage.'),
  })
} catch (error) {
  configSchemaDiagnostic = `load_failed:${error?.code || error?.name || 'Error'}`
  Config = undefined
}
export { Config }

let installModelSelection
try {
  const agentModulePath = findDshModule('@deepseek-ai/dsh-agent')
  if (agentModulePath) {
    const agentModule = await import(pathToFileURL(agentModulePath).href)
    if (typeof agentModule.installModelSelection === 'function') {
      installModelSelection = agentModule.installModelSelection
    }
  }
} catch {
  installModelSelection = undefined
}

function safeLogData(value, depth = 0) {
  if (depth > 4) return '[depth-limited]'
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 40).map(item => safeLogData(item, depth + 1))
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (/token|authorization|secret|password|api[-_]?key/i.test(key)) {
      result[key] = '[REDACTED]'
    } else {
      result[key] = safeLogData(entry, depth + 1)
    }
  }
  return result
}

function assistantText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const relayUrls = normalizeRelayUrls(config.relayUrls)
  const auditRelative = config.auditLogPath === undefined ? DEFAULT_AUDIT_LOG : config.auditLogPath
  if (typeof auditRelative !== 'string') {
    throw new TypeError('dsh-watch-agent: auditLogPath 必须是字符串')
  }

  const defaultDirectory = ctx.workingDirectory.defaultDirectory
  if (config.sessionCwd !== undefined && typeof config.sessionCwd !== 'string') {
    throw new TypeError('dsh-watch-agent: sessionCwd 必须是字符串')
  }
  const configuredCwd = typeof config.sessionCwd === 'string' ? config.sessionCwd.trim() : ''
  const sessionCwd = configuredCwd.length > 0
    ? path.resolve(defaultDirectory, configuredCwd)
    : defaultDirectory
  const permissionPreset = typeof config.permissionPreset === 'string' && config.permissionPreset.trim().length > 0
    ? config.permissionPreset.trim()
    : 'workspace-write'
  const approvalPolicy = config.approvalPolicy === 'never' ? 'never' : 'ask'
  if (config.approvalPolicy !== undefined && !['ask', 'never'].includes(config.approvalPolicy)) {
    throw new TypeError('dsh-watch-agent: approvalPolicy 只能是 ask 或 never')
  }
  if (config.model !== undefined && typeof config.model !== 'string') {
    throw new TypeError('dsh-watch-agent: model 必须是 provider/model 字符串')
  }
  const configuredModel = parseModelRef(config.model)
  if (typeof config.model === 'string' && config.model.trim().length > 0 && configuredModel === null) {
    throw new TypeError('dsh-watch-agent: model 必须写成 provider/model')
  }
  if (config.targetSessionId !== undefined && typeof config.targetSessionId !== 'string') {
    throw new TypeError('dsh-watch-agent: targetSessionId 必须是字符串')
  }
  const asrProvider = typeof config.asrProvider === 'string' && config.asrProvider.trim().length > 0
    ? config.asrProvider.trim().toLowerCase()
    : 'deepseek'
  if (config.asrApiKey !== undefined && typeof config.asrApiKey !== 'string') {
    throw new TypeError('dsh-watch-agent: asrApiKey 必须是字符串')
  }
  const configuredAsrKey = typeof config.asrApiKey === 'string' ? config.asrApiKey.trim() : ''
  let asrStatus = { configured: false, source: 'none' }
  let asrAccountConsent = false
  let pendingDedicatedModel = configuredModel
  let selectedTargetId = typeof config.targetSessionId === 'string' && config.targetSessionId.trim().length > 0
    ? config.targetSessionId.trim()
    : null
  const auditPath = auditRelative.trim().length === 0
    ? null
    : path.resolve(defaultDirectory, auditRelative.trim())

  let auditChain = Promise.resolve()
  let auditWarningShown = false
  const logSink = (level, event, data = {}) => {
    const clean = safeLogData(data)
    const record = { ts: new Date().toISOString(), level, event, ...clean }
    const line = JSON.stringify(record)
    const logger = ctx.logger
    if (level === 'error' && typeof logger?.error === 'function') logger.error(`[dsh-watch-agent] ${line}`)
    else if (level === 'warn' && typeof logger?.warn === 'function') logger.warn(`[dsh-watch-agent] ${line}`)
    else if (typeof logger?.info === 'function') logger.info(`[dsh-watch-agent] ${line}`)
    if (auditPath !== null) {
      auditChain = auditChain.then(async () => {
        await mkdir(path.dirname(auditPath), { recursive: true })
        await appendFile(auditPath, `${line}\n`, 'utf8')
      }).catch(error => {
        if (!auditWarningShown) {
          auditWarningShown = true
          ctx.logger?.warn?.(`[dsh-watch-agent] audit log write failed: ${errorText(error)}`)
        }
      })
    }
  }
  const audit = (event, data) => logSink('info', event, data)
  const auditWarn = (event, data) => logSink('warn', event, data)
  const auditError = (event, data) => logSink('error', event, data)

  async function resolveAsrAuthorization(signal) {
    const storedApiKey = await readStoredAsrKey(ctx.credentials)
    asrAccountConsent = await readAsrAccountConsent(ctx.credentials)
    return authorizeAsr({
      storedApiKey,
      configApiKey: configuredAsrKey,
      deepseekAuth: ctx.deepseekAuth,
      useDshAccount: asrAccountConsent,
      signal,
    })
  }

  async function refreshAsrStatus() {
    try {
      const auth = await resolveAsrAuthorization(new AbortController().signal)
      asrStatus = auth
        ? { configured: true, source: auth.source }
        : { configured: false, source: 'none' }
    } catch (error) {
      asrStatus = { configured: false, source: 'error' }
      auditWarn('asr_status_failed', { error: errorText(error) })
    }
  }

  async function transcribeWatchVoice(voice, signal) {
    if (asrProvider !== 'deepseek') {
      throw new AsrError('ASR_PROVIDER', `暂不支持的语音识别 provider：${asrProvider}（目前仅支持 deepseek）`)
    }
    const decoded = decodeVoice(voice)
    const authorization = await resolveAsrAuthorization(signal)
    if (!authorization) {
      throw new AsrError('ASR_NO_KEY', '未配置语音识别 API Key；请在设置 → 手表任务填写 asrApiKey，或配置插件项 asrApiKey。')
    }
    let result
    try {
      result = await requestAsr({
        audio: decoded.audio,
        format: decoded.format,
        authorization,
        signal,
      })
    } catch (error) {
      if (error?.code === 'ASR_AUTH' && typeof authorization.reject === 'function') {
        try { await authorization.reject() } catch { /* credential rejection is best-effort */ }
      }
      throw error
    }
    return {
      text: result.text,
      durationMs: result.durationMs ?? decoded.durationMs,
      provider: asrProvider,
      source: authorization.source,
      audioBytes: decoded.audio.length,
    }
  }

  async function saveAsrKey(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new AsrError('ASR_KEY_REQUIRED', '请填写 DeepSeek API Key。')
    }
    if (value.trim().length > 512) throw new AsrError('ASR_KEY_INVALID', 'API Key 过长。')
    await ctx.credentials.modifyRecord(ASR_CREDENTIAL_KEY, async () => ({
      kind: 'api-key',
      key: value.trim(),
    }))
    await refreshAsrStatus()
    audit('asr_key_updated', { configured: asrStatus.configured, source: asrStatus.source })
    return asrStatus
  }

  async function authorizeAsrAccount() {
    if (asrProvider !== 'deepseek') {
      throw new AsrError('ASR_PROVIDER', `暂不支持的语音识别 provider：${asrProvider}`)
    }
    const auth = await authorizeAsr({
      deepseekAuth: ctx.deepseekAuth,
      useDshAccount: true,
      signal: new AbortController().signal,
    })
    if (!auth) {
      throw new AsrError(
        'ASR_ACCOUNT_UNAVAILABLE',
        '未检测到已登录的 DeepSeek 账号或 DSH DeepSeek API Key；请先在账号菜单登录 DeepSeek，再回来点授权，或直接填写 ASR Key。',
      )
    }
    await saveAsrAccountConsent(ctx.credentials)
    await refreshAsrStatus()
    audit('asr_account_authorized', { source: auth.source, configured: asrStatus.configured })
    return asrStatus
  }

  void refreshAsrStatus()

  const controller = new AbortController()
  let agentHandle = null
  let agentMeta = null
  let agentCreation = null
  let link = null
  let activeWatchTask = null
  const permissionsApplied = new WeakSet()

  function activeTargetAgent() {
    return selectedTargetId !== null
      ? (ctx.agents.get(selectedTargetId) ?? null)
      : (agentHandle?.agent ?? null)
  }

  function archivedSessionIdSet() {
    try {
      const value = ctx.workspaceRegistry.archivedSessionIds
      return new Set(Array.isArray(value) ? value.map(String) : [])
    } catch {
      return new Set()
    }
  }

  function assertSessionNotArchived(sessionId) {
    if (archivedSessionIdSet().has(String(sessionId))) {
      throw new Error(`目标会话已归档，无法用于手表任务：${sessionId}`)
    }
  }

  /** Apply the configured unattended permission bundle to a watch target. */
  function applyWatchPermissions(agent) {
    if (permissionsApplied.has(agent)) return
    const beforePreset = ctx.permissionPresets.current(agent.session)
    const beforeApproval = ctx.approval.overrideOf(agent.session) ?? null
    let changed = false
    if (beforePreset !== permissionPreset) {
      ctx.permissionPresets.set(agent.session, permissionPreset)
      changed = true
    }
    if ((ctx.approval.overrideOf(agent.session) ?? null) !== approvalPolicy) {
      ctx.approval.setPolicy(agent, approvalPolicy)
      changed = true
    }
    if (changed) {
      const effectivePreset = ctx.permissionPresets.current(agent.session)
      audit('permission_applied', {
        sessionId: agent.id,
        beforePreset,
        beforeApproval,
        preset: permissionPreset,
        approvalPolicy,
        effectivePreset,
      })
    }
    permissionsApplied.add(agent)
  }

  async function validateModelSelection(selection) {
    const providers = ctx.llm.listProviders()
    if (!providers.some(item => item.id === selection.provider)) {
      throw new Error(`未知 provider：${selection.provider}。可用：${providers.map(item => item.id).join('、') || '无'}`)
    }
    let models
    try {
      models = await ctx.llm.listModels(selection.provider)
    } catch (error) {
      throw new Error(`无法读取 ${selection.provider} 的模型目录：${errorText(error)}`)
    }
    if (!models.some(item => item.id === selection.model)) {
      throw new Error(`provider ${selection.provider} 没有模型 ${selection.model}。发送 /model list 查看可用模型。`)
    }
    return { provider: selection.provider, model: selection.model }
  }

  async function modelListText() {
    const providers = ctx.llm.listProviders()
    const lines = ['可用模型（发送 /model provider/model 切换）：']
    let count = 0
    for (const provider of providers) {
      try {
        const models = await ctx.llm.listModels(provider.id)
        for (const model of models) {
          if (count >= 80) break
          lines.push(`${provider.id}/${model.id}${model.name && model.name !== model.id ? ` — ${model.name}` : ''}`)
          count++
        }
      } catch (error) {
        lines.push(`${provider.id}：模型目录不可用（${errorText(error)}）`)
      }
      if (count >= 80) break
    }
    if (count === 0) lines.push('（没有可列出的模型）')
    return lines.join('\n')
  }

  async function controlOptions() {
    const currentId = selectedTargetId ?? agentHandle?.agent.id ?? null
    const live = ctx.agents.list().filter(agent => agent.session.header.origin !== 'subagent')
    const liveById = new Map(live.map(agent => [agent.id, agent]))
    let persisted = []
    try {
      const listed = await ctx.sessionController.list({}, new AbortController().signal)
      if (Array.isArray(listed?.items)) persisted = listed.items
    } catch (error) {
      auditWarn('session_list_failed', { error: errorText(error) })
    }
    const sessions = []
    const seen = new Set()
    const archived = archivedSessionIdSet()
    const addSession = (summary, agent) => {
      if (seen.has(summary.sessionId) || summary.origin === 'subagent' || archived.has(summary.sessionId)) return
      seen.add(summary.sessionId)
      let title = typeof summary.projections?.values?.title === 'string'
        ? summary.projections.values.title
        : ''
      if (agent) {
        try {
          const value = ctx.sessionTitle.get(agent.session)?.title
          if (typeof value === 'string') title = value
        } catch {
          // A missing title still leaves the session id selectable.
        }
      }
      sessions.push({
        id: summary.sessionId,
        title,
        cwd: summary.cwd ?? null,
        running: typeof summary.running === 'boolean' ? summary.running : agent?.status === 'running',
        updatedAt: summary.updatedAt ?? null,
        current: summary.sessionId === currentId,
        dedicated: agentHandle?.agent.id === summary.sessionId,
      })
    }
    for (const summary of persisted) {
      const agent = liveById.get(summary.sessionId)
      if (summary.blank && !agent) continue
      addSession(summary, agent)
    }
    for (const agent of live) {
      addSession({
        sessionId: agent.id,
        cwd: ctx.workingDirectory.get(agent.session) ?? agent.session.header.cwd,
        running: agent.status === 'running',
        updatedAt: agent.session.header.createdAt,
      }, agent)
    }
    sessions.sort((a, b) => Number(b.current) - Number(a.current))
    const models = []
    const providerErrors = []
    for (const provider of ctx.llm.listProviders()) {
      try {
        for (const model of await ctx.llm.listModels(provider.id)) {
          if (models.length >= 100) break
          models.push({
            provider: provider.id,
            model: model.id,
            name: model.name,
            value: `${provider.id}/${model.id}`,
          })
        }
      } catch (error) {
        providerErrors.push(`${provider.id}: ${errorText(error)}`)
      }
      if (models.length >= 100) break
    }
    return { sessions: sessions.slice(0, 80), models, providerErrors }
  }

  function sessionLabelOf(agent) {
    try {
      const title = ctx.sessionTitle.get(agent.session)?.title
      if (typeof title === 'string' && title.length > 0) return `${agent.id} — ${title}`
    } catch {
      // Title is optional presentation; the id alone is still actionable.
    }
    return agent.id
  }

  async function resolveTargetAgent() {
    if (selectedTargetId === null) return ensureAgent()
    assertSessionNotArchived(selectedTargetId)
    let agent = ctx.agents.get(selectedTargetId)
    if (!agent) {
      let resolved
      try {
        resolved = await ctx.sessionController.resolveAgent(selectedTargetId)
      } catch (error) {
        throw new Error(`无法打开目标会话 ${selectedTargetId}：${errorText(error)}`)
      }
      if (resolved?.error) {
        throw new Error(`无法打开目标会话 ${selectedTargetId}：${resolved.error.message || resolved.error.code}`)
      }
      agent = resolved.agent
    }
    applyWatchPermissions(agent)
    return agent
  }

  async function handleControl(command, arg) {
    if (command === 'model') {
      if (arg === 'list') return { status: 'done', result: await modelListText() }
      if (arg.length === 0) {
        const agent = activeTargetAgent()
        const current = agent ? agent.model.current() : pendingDedicatedModel
        return {
          status: 'done',
          result: `当前模型：${formatModelSelection(current)}\n发送 /model provider/model 切换；/model list 查看可用模型。`,
        }
      }
      const parsed = parseModelRef(arg)
      if (parsed === null) {
        return { status: 'error', result: '用法：/model provider/model，例如 /model deepseek-account/deepseek-flash' }
      }
      const selection = await validateModelSelection(parsed)
      pendingDedicatedModel = selection
      const agent = activeTargetAgent()
      if (agent) {
        const current = agent.model.current()
        const nextSelection = { ...selection }
        if (current?.provider === selection.provider
          && current?.model === selection.model
          && current?.reasoningEffort !== undefined) {
          nextSelection.reasoningEffort = current.reasoningEffort
        }
        agent.model.select(nextSelection)
        if (agentHandle?.agent === agent && agentMeta !== null) {
          agentMeta = { ...agentMeta, provider: selection.provider, model: selection.model }
        }
      }
      audit('model_changed', {
        sessionId: agent?.id ?? null,
        model: formatModelSelection(selection),
        applied: Boolean(agent),
      })
      return {
        status: 'done',
        result: `已切换模型：${formatModelSelection(selection)}${agent ? '（当前会话，下一个模型步骤生效）' : '（下一次创建专用会话时生效）'}`,
      }
    }

    if (arg.length === 0) {
      const agent = activeTargetAgent()
      const mode = selectedTargetId === null ? '插件专用会话' : '指定会话'
      return {
        status: 'done',
        result: `当前目标：${mode}${agent ? ` ${sessionLabelOf(agent)}` : (selectedTargetId ? ` ${selectedTargetId}（尚未恢复）` : '（收到首条任务时创建）')}\n` +
          '发送 /session <会话ID> 指定；/session list 查看；/session auto 回到专用会话。',
      }
    }
    const lower = arg.toLowerCase()
    if (lower === 'auto' || lower === 'dedicated') {
      selectedTargetId = null
      audit('target_session_changed', { mode: 'dedicated', sessionId: agentHandle?.agent.id ?? null })
      return { status: 'done', result: '已切换回插件专用会话。' }
    }
    if (lower === 'list') {
      const list = await controlOptions()
      const agents = list.sessions
      const lines = ['可选择的目标会话（发送 /session <会话ID>）：']
      const max = 30
      for (const item of agents.slice(0, max)) {
        const marker = item.current ? ' [当前]' : ''
        const dedicated = item.dedicated ? ' [专用]' : ''
        const title = item.title ? ` — ${item.title}` : ''
        lines.push(`${item.id}${title}${marker}${dedicated}`)
      }
      if (agents.length > max) lines.push(`…另有 ${agents.length - max} 条，未全部列出`)
      lines.push('/session auto 回到插件专用会话。')
      return { status: 'done', result: lines.join('\n') }
    }
    if (!/^session-[A-Za-z0-9-]+$/u.test(arg)) {
      return { status: 'error', result: '会话 ID 格式应为 session-…。发送 /session list 查看当前可用会话。' }
    }
    let resolved
    try {
      resolved = await ctx.sessionController.resolveAgent(arg)
    } catch (error) {
      return { status: 'error', result: `无法打开目标会话 ${arg}：${errorText(error)}` }
    }
    if (resolved?.error) {
      return { status: 'error', result: `无法打开目标会话 ${arg}：${resolved.error.message || resolved.error.code}` }
    }
    assertSessionNotArchived(resolved.agent.id)
    applyWatchPermissions(resolved.agent)
    selectedTargetId = resolved.agent.id
    audit('target_session_changed', { mode: 'existing', sessionId: selectedTargetId })
    return { status: 'done', result: `已将手表任务目标切换为：${sessionLabelOf(resolved.agent)}` }
  }

  function activeWatchFor(agent) {
    return activeWatchTask !== null && agent && activeWatchTask.agentId === agent.id
      ? activeWatchTask
      : null
  }

  function toolCallArguments(session, callId) {
    if (!callId) return ''
    try {
      const events = session.snapshotEvents()
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (event.type === 'tool/call' && event.data.callId === callId) {
          return typeof event.data.arguments === 'string'
            ? event.data.arguments
            : JSON.stringify(event.data.arguments ?? '')
        }
      }
    } catch {
      // The card can still carry the approval reason and tool name.
    }
    return ''
  }

  async function forwardApproval(request, next) {
    const watchTask = activeWatchFor(request?.agent)
    if (watchTask === null) return next()
    const payload = buildApprovalForward(
      request,
      toolCallArguments(request.agent.session, request.callId),
    )
    let forwarded
    try {
      forwarded = await watchTask.requestApproval(payload, request.signal)
    } catch (error) {
      auditWarn('approval_bridge_error', { taskId: watchTask.taskId, error: errorText(error) })
      return 'rejected'
    }
    const outcome = approvalOutcome(forwarded)
    audit('approval_dsh_outcome', {
      taskId: watchTask.taskId,
      approvalId: forwarded?.approvalId ?? null,
      toolName: request.toolName,
      outcome,
    })
    return outcome
  }

  async function forwardQuestion(request, next) {
    const agent = request?.agent ?? ctx.agents.currentInitiator()
    const watchTask = activeWatchFor(agent)
    if (watchTask === null) return next()
    let cards
    try {
      cards = request.questions.map((question, index) => buildQuestionForward(question, index))
    } catch (error) {
      auditWarn('question_unsupported', { taskId: watchTask.taskId, error: errorText(error) })
      throw error
    }
    const answers = []
    for (let index = 0; index < request.questions.length; index++) {
      const card = cards[index]
      const forwarded = await watchTask.requestApproval(card.payload, request.signal)
      answers.push(resolveQuestionChoice(request.questions[index], card.optionIds, forwarded, index))
    }
    audit('question_answered', { taskId: watchTask.taskId, answers: answers.length })
    return { answers }
  }

  // Answerer waterfalls are scoped to the active watch target only. A
  // prepended registration claims the request before the desktop UI answerer;
  // every other Agent falls through to DSH's normal local UI.
  ctx.on('approval/request', forwardApproval, { prepend: true })
  ctx.on('user-questions/request', forwardQuestion, { prepend: true })

  audit('plugin_started', {
    version: PLUGIN_VERSION,
    relayUrls,
    pollWaitSeconds: POLL_WAIT_SECONDS,
    maxResultChars: MAX_RESULT_CHARS,
    auditLogPath: auditPath,
    workingDirectory: defaultDirectory,
    sessionCwd,
    permissionPreset,
    approvalPolicy,
    configuredModel: configuredModel ? formatModelSelection(configuredModel) : null,
    targetSessionId: selectedTargetId,
    asrProvider,
    asrAccountConsent,
    configSchema: Config !== undefined,
    configSchemaDiagnostic,
  })

  /**
   * Lazily create the one dedicated session for this plugin activation. It is
   * reused for every watch command until the plugin unloads or is reloaded.
   */
  async function ensureAgent() {
    if (agentHandle !== null) {
      if (ctx.agents.get(agentHandle.agent.id) === agentHandle.agent) return agentHandle.agent
      try {
        await agentHandle.dispose()
      } catch (error) {
        auditWarn('agent_stale_dispose_failed', { error: errorText(error) })
      }
      agentHandle = null
      agentMeta = null
    }
    if (agentCreation !== null) return agentCreation

    agentCreation = (async () => {
      const presetService = ctx.agentPresets
      const preset = await presetService.resolve()
      if (typeof preset?.broken === 'string' && preset.broken.length > 0) {
        throw new Error(`默认 Agent 预设不可用：${preset.broken}`)
      }
      const selected = pendingDedicatedModel !== null
        ? await validateModelSelection(pendingDedicatedModel)
        : ctx.agentDefaultModel.currentSelection()
      if (!selected?.provider || !selected?.model) {
        throw new Error('DSH 尚未配置默认模型，无法执行手表任务。')
      }

      let cwd = sessionCwd
      await mkdir(cwd, { recursive: true })
      const agentOptions = { provider: selected.provider, model: selected.model }
      if (selected.reasoningEffort !== undefined) {
        agentOptions.reasoningEffort = selected.reasoningEffort
      }
      const sessionId = `session-${randomUUID()}`
      const setup = async agentCtx => {
        if (installModelSelection) installModelSelection(agentCtx)
        await presetService.mount(agentCtx, preset.id)
      }

      audit('agent_creating', {
        sessionId,
        agentPreset: preset.id,
        cwd,
        provider: selected.provider,
        model: selected.model,
      })
      const handle = await ctx.agents.create({
        sessionId,
        agentOptions,
        meta: { cwd, agentPreset: preset.id },
        setup,
      })
      try {
        applyWatchPermissions(handle.agent)
      } catch (error) {
        await handle.dispose().catch(() => {})
        throw error
      }
      agentHandle = handle
      agentMeta = {
        sessionId: handle.agent.id,
        agentPreset: preset.id,
        cwd,
        provider: selected.provider,
        model: selected.model,
      }
      audit('agent_created', agentMeta)
      return handle.agent
    })()

    try {
      return await agentCreation
    } catch (error) {
      auditError('agent_create_failed', { error: errorText(error) })
      throw error
    } finally {
      agentCreation = null
    }
  }

  /** Deliver one watch text as a normal user message to the dedicated Agent. */
  async function executeTask(command, { signal, requestApproval, reportRunning, setTranscript }) {
    if (signal.aborted) throw new Error('插件正在停止，任务未执行。')
    const directive = parseWatchDirective(command.text)
    if (directive.type === 'control') {
      audit('control_received', {
        taskId: command.taskId,
        command: directive.command,
        argChars: directive.arg.length,
      })
      try {
        return await handleControl(directive.command, directive.arg)
      } catch (error) {
        auditWarn('control_failed', { taskId: command.taskId, command: directive.command, error: errorText(error) })
        return { status: 'error', result: errorText(error) }
      }
    }
    let transcript = ''
    if (command.text.trim().length === 0 && command.voice) {
      audit('voice_received', {
        taskId: command.taskId,
        format: command.voice.format,
        durationMs: command.voice.durationMs,
      })
      try {
        const recognized = await transcribeWatchVoice(command.voice, signal)
        transcript = recognized.text
        setTranscript?.(transcript)
        audit('voice_transcribed', {
          taskId: command.taskId,
          provider: recognized.provider,
          source: recognized.source,
          durationMs: recognized.durationMs,
          transcriptChars: transcript.length,
          audioBytes: recognized.audioBytes,
        })
      } catch (error) {
        auditWarn('voice_asr_failed', { taskId: command.taskId, error: errorText(error) })
        return { status: 'error', result: `语音识别失败：${errorText(error)}` }
      }
      if (typeof reportRunning === 'function') {
        try {
          await reportRunning({ transcript })
        } catch (error) {
          auditWarn('transcript_progress_failed', { taskId: command.taskId, error: errorText(error) })
        }
      }
    }
    const taskText = transcript || command.text
    const agent = await resolveTargetAgent()
    if (signal.aborted) throw new Error('插件正在停止，任务未执行。')
    if (agent.status === 'running') await agent.whenIdle()
    if (signal.aborted) throw new Error('插件正在停止，任务未执行。')

    const beforeSeq = agent.session.seq
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: taskText }],
      source: { kind: 'user' },
    }
    audit('task_dispatched', {
      taskId: command.taskId,
      sessionId: agent.id,
      targetMode: selectedTargetId === null ? 'dedicated' : 'existing',
      textChars: taskText.length,
      ...(transcript ? { transcript: true, voiceDurationMs: command.voice.durationMs } : {}),
    })
    const watchTask = { agentId: agent.id, taskId: command.taskId, requestApproval }
    activeWatchTask = watchTask
    try {
      agent.followup(message)
      await agent.whenIdle()
    } finally {
      if (activeWatchTask === watchTask) activeWatchTask = null
    }
    if (signal.aborted) throw new Error('插件正在停止，任务未完成。')

    const events = agent.session.snapshotEvents(beforeSeq)
    let currentTurn = null
    let turn = null
    for (const event of events) {
      if (event.type === 'turn/start') currentTurn = event.data.turn
      if (event.type === 'user/message' && event.data.id === message.id) turn = currentTurn
    }
    if (turn === null) {
      throw new Error('会话没有开始执行该任务（可能被前置策略拒绝）。')
    }
    let end
    for (const event of events) {
      if (event.type === 'turn/end' && event.data.turn === turn) end = event
    }
    if (!end) throw new Error('会话任务没有正常结束。')

    const reason = end.data.reason
    if (reason?.kind === 'completed') {
      let finalText = ''
      for (const event of events) {
        if (event.type === 'assistant/message' && event.data.turn === turn) {
          finalText = assistantText(event.data.message)
        }
      }
      if (!finalText) throw new Error('模型已完成任务，但没有返回可回传的文本回复。')
      return { status: 'done', result: finalText }
    }

    if (reason?.kind === 'error') {
      const failure = reason.error
      const detail = typeof failure?.message === 'string' && failure.message.length > 0
        ? failure.message
        : '未知模型错误'
      const code = typeof failure?.code === 'string' && failure.code.length > 0 ? ` [${failure.code}]` : ''
      throw new Error(`模型请求失败：${detail}${code}`)
    }
    if (reason?.kind === 'aborted') {
      const cause = reason.reason?.kind ?? 'unknown'
      const extra = cause === 'hook' && typeof reason.reason?.reason === 'string'
        ? `：${reason.reason.reason}`
        : ''
      throw new Error(`任务已中止（${cause}${extra}）。`)
    }
    if (reason?.kind === 'max-tokens') {
      throw new Error('模型输出达到长度上限，任务未能完成。')
    }
    if (reason?.kind === 'blocked') {
      throw new Error('任务被阻止，会话没有执行。')
    }
    if (reason?.kind === 'interrupted') {
      throw new Error('任务在执行过程中被中断。')
    }
    throw new Error(`任务未完成（${reason?.kind ?? 'unknown'}）。`)
  }

  link = createRelayLink({
    relayUrls,
    onCommand: executeTask,
    log: (event, data) => {
      if (event === 'result_post_failed' || event === 'commands_ignored') auditWarn(event, data)
      else if (event === 'link_crashed') auditError(event, data)
      else audit(event, data)
    },
  })

  function publicSnapshot() {
    const agent = activeTargetAgent()
    let sessionId = selectedTargetId ?? agentMeta?.sessionId ?? null
    let sessionPreset = agentMeta?.agentPreset ?? null
    let cwd = agentMeta?.cwd ?? sessionCwd
    let sessionModel = agentMeta
      ? formatModelSelection(agentMeta)
      : (pendingDedicatedModel ? formatModelSelection(pendingDedicatedModel) : null)
    if (agent) {
      sessionId = agent.id
      sessionPreset = ctx.agentPresets.presetForSession(agent.session) ?? sessionPreset
      cwd = ctx.workingDirectory.get(agent.session) || cwd
      try {
        const selected = agent.model.current()
        if (selected) sessionModel = formatModelSelection(selected)
      } catch {
        // Keep the last known label when a custom model source is unavailable.
      }
    }
    return {
      ...link.getSnapshot(),
      version: PLUGIN_VERSION,
      sessionId,
      sessionMode: selectedTargetId === null ? 'dedicated' : 'existing',
      sessionPreset,
      sessionCwd: cwd,
      sessionModel,
      permissionPreset,
      approvalPolicy,
      asrProvider,
      asrConfigured: asrStatus.configured,
      asrSource: asrStatus.source,
      pollWaitSeconds: POLL_WAIT_SECONDS,
      maxResultChars: MAX_RESULT_CHARS,
    }
  }

  // Use DSH's authenticated generic Connection RPC channel rather than a raw
  // web route. This works for both the browser carrier and Electron's
  // file:// + IPC carrier, and inherits the host's Peer/source checks.
  ctx.effect(() => ctx.connection.rpc.handle(RPC_CHANNEL, async (endpoint, payload, _signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return {
        ok: false,
        error: { code: 'forbidden', message: 'Watch Agent local RPC is owner-only.', details: {} },
      }
    }
    try {
      if (endpoint === 'status') {
        return { ok: true, value: { snapshot: publicSnapshot() } }
      }
      if (endpoint === 'refreshPairing') {
        await link.refreshPairing()
        return { ok: true, value: { snapshot: publicSnapshot() } }
      }
      if (endpoint === 'resetConnection') {
        await link.resetConnection()
        audit('connection_reset_requested', { version: PLUGIN_VERSION })
        return { ok: true, value: { snapshot: publicSnapshot() } }
      }
      if (endpoint === 'options') {
        return { ok: true, value: { options: await controlOptions(), snapshot: publicSnapshot() } }
      }
      if (endpoint === 'setModel' || endpoint === 'setSession') {
        const value = payload && typeof payload === 'object' && typeof payload.value === 'string'
          ? payload.value.trim()
          : ''
        const outcome = endpoint === 'setModel'
          ? await handleControl('model', value)
          : await handleControl('session', value.length > 0 ? value : 'auto')
        if (outcome.status !== 'done') {
          return {
            ok: false,
            error: { code: 'invalid_request', message: outcome.result, details: {} },
          }
        }
        return {
          ok: true,
          value: {
            snapshot: publicSnapshot(),
            message: outcome.result,
            options: await controlOptions(),
          },
        }
      }
      if (endpoint === 'checkUpdate') {
        return { ok: true, value: { update: await checkForUpdate(PLUGIN_VERSION), snapshot: publicSnapshot() } }
      }
      if (endpoint === 'applyUpdate') {
        audit('update_requested', { version: PLUGIN_VERSION })
        const result = await applyUpdate(PLUGIN_VERSION)
        audit('update_finished', { from: result.from, to: result.to, updated: result.updated })
        return { ok: true, value: { update: result, snapshot: publicSnapshot() } }
      }
      if (endpoint === 'authorizeAsrAccount') {
        await authorizeAsrAccount()
        return { ok: true, value: { snapshot: publicSnapshot() } }
      }
      if (endpoint === 'setAsrKey') {
        const value = payload && typeof payload === 'object' && typeof payload.value === 'string'
          ? payload.value
          : ''
        if (value.trim().length === 0) {
          return {
            ok: false,
            error: { code: 'ASR_KEY_REQUIRED', message: '请填写 DeepSeek API Key。', details: {} },
          }
        }
        await saveAsrKey(value)
        return { ok: true, value: { snapshot: publicSnapshot() } }
      }
      return {
        ok: false,
        error: { code: 'not_found', message: `Unknown Watch Agent endpoint: ${endpoint}`, details: {} },
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'refresh_failed',
          message: errorText(error),
          details: {},
        },
      }
    }
  }), 'dsh-watch-agent: local RPC channel')

  ctx.effect(() => {
    const running = link.start(controller.signal)
    return async () => {
      controller.abort()
      if (agentHandle !== null) {
        try {
          await agentHandle.dispose()
        } catch (error) {
          auditWarn('agent_dispose_failed', { error: errorText(error) })
        }
        agentHandle = null
        agentMeta = null
      }
      await running
      audit('plugin_stopped', { version: PLUGIN_VERSION })
      await auditChain
    }
  }, 'dsh-watch-agent: relay lifecycle')
}
