/**
 * dsh-watch-agent — relay protocol and connection state machine.
 *
 * This module is deliberately independent from DSH's client and agent APIs:
 * `index.js` supplies `onCommand`, while this file owns the locked relay
 * protocol, authentication epochs, failover, backoff, and result delivery.
 *
 * Secrets (pluginToken/pluginId) live only in this closure. They are never
 * added to the public snapshot or to log data.
 */
import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'

export const DEFAULT_RELAY_URLS = Object.freeze(['https://relay.xk21.top'])
export const RELAY_PLUGIN_NAME = 'dsh-watch-agent'
export const POLL_WAIT_SECONDS = 25
export const MAX_RESULT_CHARS = 2000
export const BACKOFF_BASE_MS = 1000
export const BACKOFF_MAX_MS = 30000
export const FAILURES_BEFORE_FAILOVER = 3
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_POLL_RESPONSE_BYTES = 12 * 1024 * 1024
const PAIRING_CODE_RE = /^\d{6}$/
const ERROR_CODE_RE = /^[a-z0-9_-]{1,80}$/i

/** A failure controlled by the link itself (not a raw request or provider error). */
export class RelayLinkError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RelayLinkError'
    this.code = code
  }
}

/** Transport-level failure with a stable shape for retry decisions. */
class RelayRequestError extends Error {
  constructor(kind, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'RelayRequestError'
    this.kind = kind
    this.status = details.status
    this.code = details.code
  }
}

function abortedRequest() {
  return new RelayRequestError('aborted', '中转站请求已取消')
}

function requestError(error) {
  if (error instanceof RelayRequestError) return error
  const code = typeof error?.code === 'string' ? error.code : ''
  return new RelayRequestError(
    'network',
    `连接中转站失败${code ? `（${code}）` : ''}`,
    { code: code || undefined, cause: error },
  )
}

/** Return a token-free description suitable for logs and UI errors. */
export function describeFailure(error) {
  if (error instanceof RelayRequestError) return error.message
  if (error instanceof RelayLinkError) return error.message
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function failureCode(error) {
  if (error instanceof RelayLinkError) return error.code
  if (error?.status === 401) return 'unauthorized'
  if (error?.kind === 'network') return 'network'
  if (error?.kind === 'protocol') return 'protocol'
  if (error?.kind === 'aborted') return 'aborted'
  if (error?.kind === 'http') return `http_${error.status ?? 'error'}`
  return 'unknown'
}

/**
 * Request JSON without using environment proxy settings.
 *
 * The user's desktop may have a system proxy enabled for an unrelated route,
 * while the relay is reachable directly. Node's `http`/`https` modules do not
 * pick up HTTP_PROXY, so the plugin stays direct and independent of that
 * user-level setting. The relay URL itself never carries a token.
 */
function requestJson(target, options) {
  const {
    method = 'GET', headers = {}, body, timeoutMs = 15000, signal,
    maxResponseBytes = MAX_RESPONSE_BYTES,
  } = options
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(target)
    } catch {
      reject(new RelayRequestError('protocol', '中转站 URL 无效'))
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new RelayRequestError('protocol', '中转站 URL 仅支持 http/https'))
      return
    }
    if (signal?.aborted) {
      reject(abortedRequest())
      return
    }

    let settled = false
    let timer
    let onAbort
    let req
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }

    const requestHeaders = { accept: 'application/json', ...headers }
    if (body !== undefined) {
      requestHeaders['content-type'] = 'application/json; charset=utf-8'
      requestHeaders['content-length'] = String(Buffer.byteLength(body))
    }

    try {
      const transport = url.protocol === 'https:' ? https : http
      req = transport.request(url, { method, headers: requestHeaders }, response => {
        const chunks = []
        let received = 0
        response.on('data', chunk => {
          if (settled) return
          received += chunk.length
          if (received > maxResponseBytes) {
            finish(new RelayRequestError('protocol', '中转站响应超过大小限制'))
            response.destroy()
            req.destroy()
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          if (settled) return
          const status = response.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          if (status < 200 || status >= 300) {
            let data
            if (text.length > 0) {
              try {
                data = JSON.parse(text)
              } catch {
                // A proxy/old relay may answer 404/50x with HTML; keep the HTTP status.
              }
            }
            const code = typeof data?.error === 'string' && ERROR_CODE_RE.test(data.error)
              ? data.error
              : undefined
            finish(new RelayRequestError(
              'http',
              `中转站返回 HTTP ${status}${code ? `（${code}）` : ''}`,
              { status, code },
            ))
            return
          }
          let data = {}
          if (text.length > 0) {
            try {
              data = JSON.parse(text)
            } catch {
              finish(new RelayRequestError('protocol', '中转站响应不是有效 JSON'))
              return
            }
          }
          if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            finish(new RelayRequestError('protocol', '中转站响应格式无效'))
            return
          }
          finish(undefined, data)
        })
        response.on('error', error => finish(requestError(error)))
        response.on('aborted', () => finish(new RelayRequestError('network', '中转站连接被中断')))
      })
    } catch (error) {
      finish(requestError(error))
      return
    }

    req.on('error', error => {
      if (settled) return
      if (error?.name === 'AbortError' || signal?.aborted) finish(abortedRequest())
      else finish(requestError(error))
    })
    onAbort = () => {
      if (settled) return
      finish(abortedRequest())
      req.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      if (settled) return
      finish(new RelayRequestError('network', '中转站请求超时', { code: 'ETIMEDOUT' }))
      req.destroy()
    }, timeoutMs)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function assertRecord(value, what) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RelayRequestError('protocol', `${what}响应格式无效`)
  }
}

function parsePairing(data, what) {
  assertRecord(data, what)
  if (typeof data.pairingCode !== 'string' || !PAIRING_CODE_RE.test(data.pairingCode)) {
    throw new RelayRequestError('protocol', `${what}响应中的 pairingCode 无效`)
  }
  if (typeof data.pairingExpiresAt !== 'number' || !Number.isFinite(data.pairingExpiresAt)) {
    throw new RelayRequestError('protocol', `${what}响应中的 pairingExpiresAt 无效`)
  }
  return { pairingCode: data.pairingCode, pairingExpiresAt: data.pairingExpiresAt }
}

function validateRegister(data) {
  assertRecord(data, 'register ')
  if (typeof data.pluginId !== 'string' || data.pluginId.length === 0
    || typeof data.pluginToken !== 'string' || data.pluginToken.length === 0) {
    throw new RelayRequestError('protocol', 'register 响应缺少插件凭据')
  }
  return {
    pluginId: data.pluginId,
    pluginToken: data.pluginToken,
    ...parsePairing(data, 'register '),
  }
}

function validateCommands(data) {
  assertRecord(data, 'poll ')
  if (!Array.isArray(data.commands)) {
    throw new RelayRequestError('protocol', 'poll 响应缺少 commands 数组')
  }
  const commands = []
  let invalid = 0
  for (const item of data.commands) {
    const voice = item && typeof item.voice === 'object' && item.voice !== null
      && typeof item.voice.format === 'string'
      && typeof item.voice.audioBase64 === 'string'
      && item.voice.audioBase64.length > 0
      && typeof item.voice.durationMs === 'number'
      && Number.isFinite(item.voice.durationMs)
      ? {
          format: item.voice.format,
          audioBase64: item.voice.audioBase64,
          durationMs: item.voice.durationMs,
        }
      : undefined
    const text = typeof item?.text === 'string' ? item.text : ''
    if (item === null || typeof item !== 'object'
      || typeof item.taskId !== 'string' || item.taskId.length === 0
      || (text.trim().length === 0 && voice === undefined)) {
      invalid++
      continue
    }
    commands.push({
      taskId: item.taskId,
      text,
      ...(voice === undefined ? {} : { voice }),
      ...(typeof item.createdAt === 'number' ? { createdAt: item.createdAt } : {}),
    })
  }
  return { commands, invalid }
}

function authHeaders(auth) {
  // The deployed relay's pluginAuth also selects the plugin record by this
  // header. Both values come from register's response and stay in memory.
  return {
    authorization: `Bearer ${auth.token}`,
    'x-plugin-id': auth.pluginId,
  }
}

/** HTTP operations for the locked plugin side of the relay protocol. */
export function createRelayTransport(options = {}) {
  const requestTimeoutMs = options.requestTimeoutMs ?? 15000
  const pollTimeoutMs = options.pollTimeoutMs ?? 40000
  const pollWaitSeconds = options.pollWaitSeconds ?? POLL_WAIT_SECONDS
  return {
    async register(baseUrl, signal) {
      const data = await requestJson(`${baseUrl}/v1/plugin/register`, {
        method: 'POST',
        body: JSON.stringify({ name: RELAY_PLUGIN_NAME }),
        timeoutMs: requestTimeoutMs,
        signal,
      })
      return validateRegister(data)
    },
    async poll(auth, signal) {
      const data = await requestJson(
        `${auth.baseUrl}/v1/plugin/poll?wait=${encodeURIComponent(String(pollWaitSeconds))}`,
        { headers: authHeaders(auth), timeoutMs: pollTimeoutMs, signal, maxResponseBytes: MAX_POLL_RESPONSE_BYTES },
      )
      return validateCommands(data)
    },
    async refresh(auth, signal) {
      const data = await requestJson(`${auth.baseUrl}/v1/plugin/pairing/refresh`, {
        method: 'POST',
        headers: authHeaders(auth),
        body: '{}',
        timeoutMs: requestTimeoutMs,
        signal,
      })
      return parsePairing(data, 'pairing refresh ')
    },
    async result(auth, payload, signal) {
      const data = await requestJson(`${auth.baseUrl}/v1/plugin/result`, {
        method: 'POST',
        headers: authHeaders(auth),
        body: JSON.stringify(payload),
        timeoutMs: requestTimeoutMs,
        signal,
      })
      assertRecord(data, 'result ')
      return data
    },
    async approvalPost(auth, payload, signal) {
      const data = await requestJson(`${auth.baseUrl}/v1/plugin/approval`, {
        method: 'POST',
        headers: authHeaders(auth),
        body: JSON.stringify(payload),
        timeoutMs: requestTimeoutMs,
        signal,
      })
      assertRecord(data, 'approval ')
      return data
    },
    async approvalWait(auth, approvalId, signal) {
      const data = await requestJson(
        `${auth.baseUrl}/v1/plugin/approval/${encodeURIComponent(approvalId)}?wait=${encodeURIComponent(String(pollWaitSeconds))}`,
        { headers: authHeaders(auth), timeoutMs: pollTimeoutMs, signal },
      )
      assertRecord(data, 'approval decision ')
      return data
    },
  }
}

/** Accept non-empty http/https relay URLs and remove duplicate trailing slashes. */
export function normalizeRelayUrls(input) {
  const raw = input === undefined ? [...DEFAULT_RELAY_URLS] : input
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError('dsh-watch-agent: relayUrls 必须是非空字符串数组')
  }
  const urls = []
  for (const value of raw) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new TypeError('dsh-watch-agent: relayUrls 只能包含非空 URL 字符串')
    }
    let url
    try {
      url = new URL(value.trim())
    } catch {
      throw new TypeError('dsh-watch-agent: relayUrls 包含无效 URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new TypeError('dsh-watch-agent: relayUrls 仅支持 http/https URL')
    }
    if (url.username || url.password) {
      throw new TypeError('dsh-watch-agent: relayUrls 不允许在 URL 中携带账号或密码')
    }
    url.search = ''
    url.hash = ''
    const normalized = url.href.replace(/\/+$/u, '')
    if (!urls.includes(normalized)) urls.push(normalized)
  }
  if (urls.length === 0) {
    throw new TypeError('dsh-watch-agent: relayUrls 至少需要一个有效中转站')
  }
  return urls
}

/** Exponential backoff: 1s, 2s, 4s, ... capped at 30s by default. */
export function backoffDelay(failureNumber, baseMs = BACKOFF_BASE_MS, maxMs = BACKOFF_MAX_MS) {
  if (!Number.isFinite(failureNumber) || failureNumber <= 1) return Math.min(baseMs, maxMs)
  if (failureNumber > 30) return maxMs
  return Math.min(maxMs, baseMs * (2 ** (failureNumber - 1)))
}

/**
 * Bound a text result by UTF-16 code units, never splitting a surrogate pair.
 * The returned `text.length` is at most `maxChars`.
 */
export function truncateForWatch(input, maxChars = MAX_RESULT_CHARS) {
  const original = String(input ?? '').trim()
  if (original.length <= maxChars) {
    return { text: original, truncated: false, originalChars: original.length }
  }
  let output = ''
  const budget = Math.max(0, maxChars - 1)
  for (const char of original) {
    if (output.length + char.length > budget) break
    output += char
  }
  return { text: `${output}…`, truncated: true, originalChars: original.length }
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let onAbort
    const timer = setTimeout(() => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Create one relay connection.
 *
 * `onCommand(command, context)` must return `{status: 'done'|'error', result}`.
 * This link sends `running` before calling it and reports the truncated result
 * afterwards. Calls run one at a time in poll order; a 401 invalidates the
 * current auth epoch and the outer loop waits before registering again.
 */
export function createRelayLink(options) {
  const relayUrls = normalizeRelayUrls(options?.relayUrls)
  const onCommand = options.onCommand
  if (typeof onCommand !== 'function') throw new TypeError('createRelayLink: onCommand is required')
  const log = typeof options.log === 'function' ? options.log : () => {}
  const backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS
  const backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS
  const failoverAfter = options.failoverAfter ?? FAILURES_BEFORE_FAILOVER
  const maxResultChars = options.maxResultChars ?? MAX_RESULT_CHARS
  const approvalTimeoutMs = options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS
  const transport = options.transport ?? createRelayTransport({
    pollWaitSeconds: options.pollWaitSeconds ?? POLL_WAIT_SECONDS,
    pollTimeoutMs: options.pollTimeoutMs ?? 40000,
    requestTimeoutMs: options.requestTimeoutMs ?? 15000,
  })

  const state = {
    phase: 'starting',
    connected: false,
    relayUrl: relayUrls[0],
    pairingCode: null,
    pairingExpiresAt: null,
    pairingUpdatedAt: null,
    hasReceivedCommand: false,
    registrationCount: 0,
    startedAt: Date.now(),
    lastPollAt: null,
    lastCommandAt: null,
    nextRetryAt: null,
    lastError: null,
    tasks: [],
  }

  let activeIndex = 0
  let auth = null
  let failureStreak = 0
  let failuresOnRelay = 0
  let delayMs = 0
  let stopSignal = null
  let runPromise = null
  let refreshPromise = null
  let resetPromise = null
  // Aborting the epoch interrupts the in-flight register/poll/backoff so a
  // manual reset re-registers immediately instead of waiting out the 25s
  // long poll. Command handling keeps the stop signal only, so a reset
  // does not cancel a task that is already executing.
  let epochController = new AbortController()
  const epochSignal = stop => (typeof AbortSignal.any === 'function'
    ? AbortSignal.any([stop, epochController.signal])
    : epochController.signal)

  const update = patch => { Object.assign(state, patch) }
  const snapshot = () => JSON.parse(JSON.stringify(state))
  const upsertTask = (taskId, patch) => {
    let task = state.tasks.find(item => item.taskId === taskId)
    if (task === undefined) {
      task = { taskId, status: 'running', receivedAt: Date.now() }
      state.tasks.unshift(task)
      if (state.tasks.length > 8) state.tasks.length = 8
    }
    Object.assign(task, patch, { updatedAt: Date.now() })
  }

  const invalidateAuth = source => {
    auth = null
    failuresOnRelay = 0
    update({
      connected: false,
      pairingCode: null,
      pairingExpiresAt: null,
      hasReceivedCommand: false,
      phase: 'reauthenticating',
    })
    log('auth_invalidated', { source })
  }

  async function reportResult(requestAuth, payload, label, signal) {
    const maxAttempts = label === 'running' ? 3 : 6
    let lastError
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) return { ok: false, authLost: false, error: abortedRequest() }
      try {
        await transport.result(requestAuth, payload, signal)
        return { ok: true, authLost: false }
      } catch (error) {
        lastError = error
        if (signal.aborted) return { ok: false, authLost: false, error }
        if (auth === requestAuth && error?.status === 401) {
          failureStreak++
          failuresOnRelay++
          log('auth_rejected', {
            source: `result:${payload.status}`,
            relayUrl: requestAuth.baseUrl,
            status: 401,
            attempt: failureStreak,
          })
          invalidateAuth(`result:${payload.status}`)
          delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
          update({
            nextRetryAt: Date.now() + delayMs,
            lastError: '中转站鉴权失效，正在重新注册并生成新的配对码…',
          })
          return { ok: false, authLost: true, error }
        }
        const retryable = error?.kind === 'network'
          || (error?.kind === 'http' && (error.status === 429 || error.status >= 500))
        log('result_post_failed', {
          taskId: payload.taskId,
          status: payload.status,
          attempt,
          maxAttempts,
          retryable,
          error: describeFailure(error),
        })
        if (!retryable || attempt === maxAttempts) {
          return { ok: false, authLost: false, error }
        }
        await sleep(backoffDelay(attempt, backoffBaseMs, backoffMaxMs), signal)
      }
    }
    return { ok: false, authLost: false, error: lastError }
  }

  /**
   * Forward one DSH approval/question card through relay protocol v2 and wait
   * for the watch decision. Any unavailable/unsupported/failed path returns a
   * terminal outcome so the DSH answerer can fail closed without hanging.
   */
  async function requestApproval(taskId, requestAuth, request, signal) {
    const approvalId = randomUUID()
    const kind = request?.kind === 'question' ? 'question' : 'approval'
    const title = String(request?.title ?? '').trim().slice(0, 200) || '需要你的决定'
    const detail = String(request?.detail ?? '').trim().slice(0, 200)
    const payload = { taskId, approvalId, kind, title, detail }
    if (kind === 'question' && Array.isArray(request?.options)) {
      payload.options = request.options
        .filter(option => option && typeof option.id === 'string' && option.id.length > 0)
        .map(option => ({
          id: option.id.slice(0, 80),
          label: String(option.label ?? option.id).slice(0, 200),
        }))
    }
    log('approval_requested', {
      taskId,
      approvalId,
      kind,
      title,
      detail,
      ...(payload.options ? { optionLabels: payload.options.map(option => option.label) } : {}),
    })
    const decided = (outcome, extra = {}) => {
      log('approval_decision', { taskId, approvalId, kind, outcome, ...extra })
      return { approvalId, kind, outcome, ...extra }
    }
    const authLost = () => {
      failureStreak++
      failuresOnRelay++
      log('auth_rejected', {
        source: 'approval',
        relayUrl: requestAuth.baseUrl,
        status: 401,
        attempt: failureStreak,
      })
      invalidateAuth('approval')
      delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
      update({
        phase: 'reauthenticating',
        nextRetryAt: Date.now() + delayMs,
        lastError: '中转站鉴权失效，正在重新注册并生成新的配对码…',
      })
    }
    if (signal?.aborted) return decided('cancelled')
    try {
      await transport.approvalPost(requestAuth, payload, signal)
    } catch (error) {
      if (signal?.aborted) return decided('cancelled')
      if (error?.status === 401) {
        authLost()
        return decided('unavailable', { reason: '中转站鉴权已失效', status: 'auth_lost' })
      }
      if (error?.status === 404 || error?.status === 405 || error?.status === 501) {
        return decided('unsupported', {
          reason: `中转站暂不支持审批接口（HTTP ${error.status}）`,
          status: 'unsupported',
        })
      }
      log('approval_post_failed', { taskId, approvalId, kind, error: describeFailure(error) })
      return decided('unavailable', { reason: describeFailure(error), status: 'post_failed' })
    }
    log('approval_waiting', { taskId, approvalId, kind })
    const deadline = Date.now() + approvalTimeoutMs
    while (!signal?.aborted) {
      if (Date.now() >= deadline) {
        return decided('expired', { reason: '等待手表决定超时，按拒绝处理', status: 'timeout' })
      }
      let data
      try {
        data = await transport.approvalWait(requestAuth, approvalId, signal)
      } catch (error) {
        if (signal?.aborted) return decided('cancelled')
        if (error?.status === 401) {
          authLost()
          return decided('unavailable', { reason: '中转站鉴权已失效', status: 'auth_lost' })
        }
        if (error?.status === 404 || error?.status === 405 || error?.status === 501) {
          return decided('unsupported', {
            reason: `中转站暂不支持审批状态接口（HTTP ${error.status}）`,
            status: 'unsupported',
          })
        }
        log('approval_wait_failed', { taskId, approvalId, kind, error: describeFailure(error) })
        return decided('unavailable', { reason: describeFailure(error), status: 'wait_failed' })
      }
      if (signal?.aborted) return decided('cancelled')
      if (data.pending === true) continue
      if (data.expired === true) {
        return decided('expired', { reason: '手表等待超时，按拒绝处理', status: 'expired' })
      }
      if (typeof data.decision === 'string' && data.decision.length > 0 && data.decision.length <= 200) {
        if (data.decision === 'approve') {
          return decided('approve', { decision: data.decision, status: 'approved' })
        }
        if (data.decision === 'reject') {
          return decided('reject', { decision: data.decision, status: 'rejected' })
        }
        return decided('option', { decision: data.decision, status: 'answered' })
      }
      return decided('unavailable', { reason: '中转站返回了无效的审批决定', status: 'protocol_error' })
    }
    return decided('cancelled')
  }

  async function handleCommand(command, requestAuth, signal) {
    const { taskId, text, voice } = command
    const textPreview = text.slice(0, 160)
    update({ hasReceivedCommand: true, lastCommandAt: Date.now() })
    upsertTask(taskId, {
      status: 'running',
      textPreview,
      resultPreview: '',
      delivery: 'pending',
    })
    log('task_received', {
      taskId,
      textChars: text.length,
      ...(voice ? { voiceFormat: voice.format, voiceDurationMs: voice.durationMs } : {}),
    })

    const running = await reportResult(requestAuth, { taskId, status: 'running' }, 'running', signal)
    if (running.authLost) {
      upsertTask(taskId, {
        status: 'error',
        delivery: 'auth_lost',
        resultPreview: '中转站鉴权重置，任务未执行。',
      })
      log('task_dropped', { taskId, reason: 'auth_lost' })
      return
    }
    if (signal.aborted) return
    if (!running.ok) {
      log('task_progress_not_delivered', {
        taskId,
        error: running.error ? describeFailure(running.error) : 'unknown',
      })
    }

    let outcome
    try {
      const commandContext = {
        signal,
        requestApproval: (request, approvalSignal) => requestApproval(
          taskId,
          requestAuth,
          request,
          approvalSignal ?? signal,
        ),
        transcript: undefined,
        setTranscript: value => { commandContext.transcript = value },
        reportRunning: async extra => {
          const payload = { taskId, status: 'running', ...(extra && typeof extra === 'object' ? extra : {}) }
          const result = await reportResult(requestAuth, payload, 'running', signal)
          if (typeof payload.transcript === 'string' && payload.transcript.trim().length > 0) {
            upsertTask(taskId, { textPreview: payload.transcript.trim().slice(0, 160) })
          }
          return result
        },
      }
      outcome = await onCommand(command, commandContext)
      if (typeof outcome?.transcript !== 'string' && typeof commandContext.transcript === 'string') {
        outcome = { ...outcome, transcript: commandContext.transcript }
      }
    } catch (error) {
      outcome = { status: 'error', result: describeFailure(error) }
    }
    if (signal.aborted) return

    let status = outcome?.status === 'done' ? 'done' : 'error'
    let rawResult = typeof outcome?.result === 'string' ? outcome.result : ''
    if (status === 'done' && rawResult.trim().length === 0) {
      status = 'error'
      rawResult = '模型已完成会话，但没有返回可回传的文本回复。'
    }
    if (status === 'error' && rawResult.trim().length === 0) rawResult = '任务执行失败。'

    const bounded = truncateForWatch(rawResult, maxResultChars)
    const transcript = typeof outcome?.transcript === 'string' && outcome.transcript.trim().length > 0
      ? outcome.transcript.trim()
      : undefined
    const preview = bounded.text.slice(0, 280)
    upsertTask(taskId, {
      status,
      resultPreview: preview,
      resultChars: bounded.text.length,
      truncated: bounded.truncated,
      ...(transcript ? { textPreview: transcript.slice(0, 160), transcriptChars: transcript.length } : {}),
    })
    log(status === 'done' ? 'task_completed' : 'task_failed', {
      taskId,
      resultChars: bounded.text.length,
      originalChars: bounded.originalChars,
      truncated: bounded.truncated,
      preview,
    })

    const delivered = await reportResult(
      requestAuth,
      { taskId, status, result: bounded.text, ...(transcript ? { transcript } : {}) },
      status,
      signal,
    )
    if (signal.aborted) return
    if (delivered.ok) {
      upsertTask(taskId, { delivery: 'delivered' })
      log('result_delivered', {
        taskId,
        status,
        resultChars: bounded.text.length,
        ...(transcript ? { transcriptChars: transcript.length } : {}),
      })
    } else {
      upsertTask(taskId, { delivery: delivered.authLost ? 'auth_lost' : 'failed' })
      log('result_not_delivered', {
        taskId,
        status,
        reason: delivered.authLost ? 'auth_lost' : (delivered.error ? describeFailure(delivered.error) : 'unknown'),
      })
    }
  }

  async function run(signal) {
    log('link_starting', { relayUrls: [...relayUrls], pollWaitSeconds: options.pollWaitSeconds ?? POLL_WAIT_SECONDS })
    try {
      while (!signal.aborted) {
        const linkSignal = epochSignal(signal)
        if (delayMs > 0) {
          const delay = delayMs
          update({ nextRetryAt: Date.now() + delay })
          await sleep(delay, linkSignal)
          if (signal.aborted) break
          if (linkSignal.aborted) continue
          delayMs = 0
          update({ nextRetryAt: null })
        }

        if (auth === null) {
          const baseUrl = relayUrls[activeIndex]
          update({
            relayUrl: baseUrl,
            phase: 'registering',
            connected: false,
            pairingCode: null,
            pairingExpiresAt: null,
            hasReceivedCommand: false,
            nextRetryAt: null,
          })
          try {
            const registered = await transport.register(baseUrl, linkSignal)
            if (signal.aborted) break
            if (linkSignal.aborted) continue
            auth = {
              baseUrl,
              pluginId: registered.pluginId,
              token: registered.pluginToken,
            }
            update({
              phase: 'online',
              connected: true,
              pairingCode: registered.pairingCode,
              pairingExpiresAt: registered.pairingExpiresAt,
              pairingUpdatedAt: Date.now(),
              hasReceivedCommand: false,
              registrationCount: state.registrationCount + 1,
              lastError: null,
              nextRetryAt: null,
              relayUrl: baseUrl,
            })
            log('pairing_issued', {
              relayUrl: baseUrl,
              pairingCode: registered.pairingCode,
              pairingExpiresAt: registered.pairingExpiresAt,
              registrationCount: state.registrationCount,
            })
          } catch (error) {
            if (signal.aborted) break
            if (linkSignal.aborted) continue
            failureStreak++
            failuresOnRelay++
            if (error?.status === 401) {
              log('register_rejected', { relayUrl: baseUrl, status: 401, attempt: failureStreak })
            } else {
              log('register_failed', {
                relayUrl: baseUrl,
                error: describeFailure(error),
                attempt: failureStreak,
              })
            }
            if (error?.status !== 401 && failuresOnRelay >= failoverAfter && relayUrls.length > 1) {
              const from = relayUrls[activeIndex]
              activeIndex = (activeIndex + 1) % relayUrls.length
              failuresOnRelay = 0
              log('relay_switched', { from, to: relayUrls[activeIndex], reason: 'register_failed' })
              update({ relayUrl: relayUrls[activeIndex] })
            }
            delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
            update({
              phase: 'backoff',
              connected: false,
              lastError: describeFailure(error),
              nextRetryAt: Date.now() + delayMs,
            })
            continue
          }
          // A registration is only useful when followed by a poll. Keeping the
          // failure streak until a poll succeeds also spaces repeated 401s.
          continue
        }

        const requestAuth = auth
        if (!state.connected) update({ phase: 'connecting' })
        try {
          const result = await transport.poll(requestAuth, linkSignal)
          if (signal.aborted) break
          if (linkSignal.aborted || auth !== requestAuth) continue
          const wasConnected = state.connected
          failureStreak = 0
          failuresOnRelay = 0
          update({
            connected: true,
            phase: 'online',
            lastError: null,
            nextRetryAt: null,
            lastPollAt: Date.now(),
          })
          if (!wasConnected) log('relay_online', { relayUrl: requestAuth.baseUrl })
          if (result.invalid > 0) log('commands_ignored', { count: result.invalid })
          for (const command of result.commands) {
            if (signal.aborted) break
            if (auth === null) break
            await handleCommand(command, requestAuth, signal)
          }
          continue
        } catch (error) {
          if (signal.aborted) break
          if (linkSignal.aborted || auth !== requestAuth) continue
          if (error?.status === 401) {
            failureStreak++
            failuresOnRelay++
            log('auth_rejected', {
              source: 'poll',
              relayUrl: requestAuth.baseUrl,
              status: 401,
              attempt: failureStreak,
            })
            invalidateAuth('poll')
            delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
            update({
              nextRetryAt: Date.now() + delayMs,
              lastError: '中转站鉴权失效，正在重新注册并生成新的配对码…',
            })
            continue
          }
          failureStreak++
          failuresOnRelay++
          log('poll_failed', {
            relayUrl: requestAuth.baseUrl,
            error: describeFailure(error),
            attempt: failureStreak,
          })
          if (failuresOnRelay >= failoverAfter && relayUrls.length > 1) {
            const from = relayUrls[activeIndex]
            activeIndex = (activeIndex + 1) % relayUrls.length
            failuresOnRelay = 0
            auth = null
            log('relay_switched', {
              from,
              to: relayUrls[activeIndex],
              reason: 'poll_failed',
            })
            update({
              relayUrl: relayUrls[activeIndex],
              pairingCode: null,
              pairingExpiresAt: null,
              hasReceivedCommand: false,
            })
          }
          delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
          update({
            phase: 'backoff',
            connected: false,
            lastError: describeFailure(error),
            nextRetryAt: Date.now() + delayMs,
          })
          continue
        }
      }
    } catch (error) {
      log('link_crashed', { error: describeFailure(error) })
      update({ phase: 'error', connected: false, lastError: describeFailure(error), nextRetryAt: null })
    } finally {
      if (signal.aborted) {
        update({ phase: 'stopped', connected: false, nextRetryAt: null })
        log('link_stopped')
      }
    }
  }

  function start(signal) {
    if (runPromise !== null) return runPromise
    stopSignal = signal
    update({ startedAt: Date.now() })
    runPromise = run(signal)
    return runPromise
  }

  async function refreshPairing() {
    if (refreshPromise !== null) return refreshPromise
    if (auth === null) {
      throw new RelayLinkError('not_registered', '中转站尚未连接，请稍候再试。')
    }
    const requestAuth = auth
    refreshPromise = (async () => {
      try {
        const updated = await transport.refresh(requestAuth, stopSignal ?? undefined)
        if (auth !== requestAuth) {
          throw new RelayLinkError('unauthorized', '中转站连接已重置，新配对码稍后自动出现。')
        }
        update({
          pairingCode: updated.pairingCode,
          pairingExpiresAt: updated.pairingExpiresAt,
          pairingUpdatedAt: Date.now(),
          lastError: state.connected ? null : state.lastError,
        })
        log('pairing_refreshed', {
          relayUrl: requestAuth.baseUrl,
          pairingCode: updated.pairingCode,
          pairingExpiresAt: updated.pairingExpiresAt,
        })
        return snapshot()
      } catch (error) {
        if (error?.status === 401 && auth === requestAuth) {
          failureStreak++
          failuresOnRelay++
          log('auth_rejected', {
            source: 'refresh',
            relayUrl: requestAuth.baseUrl,
            status: 401,
            attempt: failureStreak,
          })
          invalidateAuth('refresh')
          delayMs = backoffDelay(failureStreak, backoffBaseMs, backoffMaxMs)
          update({
            nextRetryAt: Date.now() + delayMs,
            lastError: '中转站鉴权失效，正在重新注册并生成新的配对码…',
          })
          throw new RelayLinkError('unauthorized', '配对凭据已失效，正在自动重新注册并生成新码。')
        }
        if (error instanceof RelayLinkError) throw error
        const message = describeFailure(error)
        log('pairing_refresh_failed', { relayUrl: requestAuth.baseUrl, error: message })
        throw new RelayLinkError(failureCode(error), message, { cause: error })
      } finally {
        refreshPromise = null
      }
    })()
    return refreshPromise
  }

  /**
   * Manual one-click reset for a wedged pairing state (watch reports send
   * failures while commands still reach the relay): drop the in-memory
   * credential, interrupt the current poll/backoff, and let the run loop
   * register again for a fresh pairing code. Idempotent while in flight.
   * Resolves with the snapshot once the new code is issued; rejects with
   * code 'reset_timeout' if re-registration takes too long (the loop keeps
   * retrying and the settings page poll will show the code when it lands).
   */
  async function resetConnection() {
    if (resetPromise !== null) return resetPromise
    if (runPromise === null) {
      throw new RelayLinkError('not_registered', '插件尚未启动，请稍候再试。')
    }
    resetPromise = (async () => {
      try {
        const registrationsBefore = state.registrationCount
        failureStreak = 0
        failuresOnRelay = 0
        delayMs = 0
        const previousEpoch = epochController
        epochController = new AbortController()
        previousEpoch.abort()
        invalidateAuth('manual_reset')
        update({ phase: 'registering', lastError: null, nextRetryAt: null })
        log('connection_reset', {})
        const deadline = Date.now() + 20000
        while (Date.now() < deadline) {
          if (stopSignal?.aborted) {
            throw new RelayLinkError('stopped', '插件已停止，重置未完成。')
          }
          if (state.registrationCount > registrationsBefore && state.pairingCode) {
            return snapshot()
          }
          await sleep(100)
        }
        throw new RelayLinkError(
          'reset_timeout',
          '已清除旧配对，但重新注册超时；插件会继续重试，新配对码稍后出现在本页。',
        )
      } finally {
        resetPromise = null
      }
    })()
    return resetPromise
  }

  return { start, refreshPairing, resetConnection, getSnapshot: snapshot }
}

export const __test = { failureCode, RelayRequestError }
