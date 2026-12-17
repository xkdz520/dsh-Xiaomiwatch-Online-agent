/** DeepSeek ASR (protocol v3 voice input); never logs audio or credentials. */
import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'

export const DEEPSEEK_ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr'
export const ASR_CREDENTIAL_KEY = 'dsh-watch-agent/asr-api-key'
export const ASR_ACCOUNT_CONSENT_KEY = 'dsh-watch-agent/asr-account-consent'
export const MAX_ASR_BYTES = 8 * 1024 * 1024
export const MAX_ASR_DURATION_MS = 120000

export class AsrError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'AsrError'
    this.code = code
  }
}

export async function readStoredAsrKey(credentials) {
  try {
    const record = await credentials.readRecord(ASR_CREDENTIAL_KEY)
    if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.trim()) {
      return record.key.trim()
    }
  } catch {
    // Fall through to config/DSH-managed credentials.
  }
  return ''
}

export async function readAsrAccountConsent(credentials) {
  try {
    const record = await credentials.readRecord(ASR_ACCOUNT_CONSENT_KEY)
    return record?.kind === 'grant' && record.payload?.allowAsr === true
  } catch {
    return false
  }
}

export async function saveAsrAccountConsent(credentials) {
  await credentials.modifyRecord(ASR_ACCOUNT_CONSENT_KEY, async () => ({
    kind: 'grant',
    payload: { version: 1, allowAsr: true },
  }))
}

export function decodeVoice(voice) {
  if (!voice || typeof voice !== 'object') throw new AsrError('ASR_NO_AUDIO', '语音指令缺少 audio 数据。')
  const rawFormat = String(voice.format ?? '').toLowerCase()
  const format = rawFormat.includes('wav') ? 'wav' : (rawFormat.includes('ogg') || rawFormat.includes('opus') ? 'ogg' : '')
  if (!format) throw new AsrError('ASR_FORMAT', `不支持的语音格式：${voice.format ?? '空'}`)
  if (typeof voice.audioBase64 !== 'string' || voice.audioBase64.length === 0) {
    throw new AsrError('ASR_NO_AUDIO', '语音指令没有音频内容。')
  }
  const audio = Buffer.from(voice.audioBase64, 'base64')
  if (audio.length === 0) throw new AsrError('ASR_NO_AUDIO', '语音音频解码为空。')
  if (audio.length > MAX_ASR_BYTES) throw new AsrError('ASR_AUDIO_TOO_LARGE', '语音超过 8MiB 上限。')
  const durationMs = Number(voice.durationMs)
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > MAX_ASR_DURATION_MS) {
    throw new AsrError('ASR_AUDIO_DURATION', '语音时长无效或超过 120 秒上限。')
  }
  return { audio, format, durationMs }
}

/** Resolve an explicit key first, then optionally reuse DSH's DeepSeek account after user consent. */
export async function authorizeAsr({
  storedApiKey = '', configApiKey = '', deepseekAuth, useDshAccount = false, signal,
}) {
  const explicit = String(storedApiKey || configApiKey || '').trim()
  if (explicit) {
    return {
      endpoint: DEEPSEEK_ASR_ENDPOINT,
      headers: { authorization: `Bearer ${explicit}` },
      source: storedApiKey ? 'credential' : 'config',
    }
  }
  if (useDshAccount && typeof deepseekAuth?.authorize === 'function') {
    for (const billing of ['account', 'api-key']) {
      try {
        const auth = await deepseekAuth.authorize({
          consumer: 'dsh-watch-agent',
          accepts: ['account', 'api-key'],
          billing,
          destination: { path: '/v1/tools/asr' },
        }, signal)
        if (auth) {
          return {
            endpoint: auth.endpoint,
            headers: { ...auth.headers },
            source: `deepseek-${auth.kind}`,
            ...(typeof auth.reject === 'function' ? { reject: auth.reject } : {}),
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        // A missing/unresolved kind must not block trying the other.
      }
    }
  }
  return undefined
}

function multipart(audio, format) {
  const boundary = `----dshwatch${randomUUID().replace(/-/gu, '')}`
  const filename = format === 'ogg' ? 'voice.ogg' : 'voice.wav'
  const type = format === 'ogg' ? 'audio/ogg' : 'audio/wav'
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
    'utf8',
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  return { body: Buffer.concat([head, audio, tail]), contentType: `multipart/form-data; boundary=${boundary}` }
}

/** POST canonical audio as the single multipart field file. */
export function requestAsr({ audio, format, authorization, signal, timeoutMs = 45000 }) {
  const { body, contentType } = multipart(audio, format)
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(authorization.endpoint)
    } catch {
      reject(new AsrError('ASR_ENDPOINT', '语音识别接口地址无效。'))
      return
    }
    if (!['https:', 'http:'].includes(url.protocol)) {
      reject(new AsrError('ASR_ENDPOINT', '语音识别接口只支持 http/https。'))
      return
    }
    if (signal?.aborted) {
      reject(new AsrError('ASR_CANCELLED', '语音识别已取消。'))
      return
    }
    let done = false
    let timer
    let onAbort
    const finish = (error, value) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST',
      headers: {
        ...authorization.headers,
        accept: 'application/json',
        'content-type': contentType,
        'content-length': String(body.length),
      },
    }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        if (done) return
        size += chunk.length
        if (size > 2 * 1024 * 1024) {
          finish(new AsrError('ASR_RESPONSE', '语音识别响应过大。'))
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        if (done) return
        const status = response.statusCode ?? 0
        const text = Buffer.concat(chunks).toString('utf8')
        let data = {}
        try {
          data = text ? JSON.parse(text) : {}
        } catch {
          finish(new AsrError('ASR_RESPONSE', `语音识别返回了无法解析的响应（HTTP ${status}）。`))
          return
        }
        if (status < 200 || status >= 300) {
          const detail = typeof data?.error?.message === 'string'
            ? data.error.message.slice(0, 160)
            : ''
          const messages = {
            400: '音频格式无效（HTTP 400）。',
            401: '语音识别鉴权失败（HTTP 401），请检查 asrApiKey 或 DeepSeek 登录状态。',
            402: '语音识别额度不足或账户余额不足（HTTP 402）。',
            404: '语音识别服务不可用（HTTP 404）。',
            408: '语音识别超时（HTTP 408）。',
            413: '音频超过服务器上限（HTTP 413）。',
            429: '语音识别请求过于频繁或已达限额（HTTP 429）。',
            503: '语音识别服务繁忙（HTTP 503）。',
            504: '语音识别网关超时（HTTP 504）。',
          }
          const code = status === 401 ? 'ASR_AUTH' : (status === 402 ? 'ASR_QUOTA' : 'ASR_HTTP')
          finish(new AsrError(code, `${messages[status] ?? `语音识别服务返回 HTTP ${status}。`}${detail ? ` ${detail}` : ''}`))
          return
        }
        const transcript = typeof data.text === 'string' ? data.text.trim() : ''
        if (!transcript) {
          finish(new AsrError('ASR_EMPTY', '语音识别没有返回文字，请靠近麦克风重试。'))
          return
        }
        finish(undefined, {
          text: transcript,
          durationMs: typeof data.duration_ms === 'number' ? data.duration_ms : undefined,
          requestId: typeof data.request_id === 'string' ? data.request_id : undefined,
        })
      })
      response.on('error', error => finish(new AsrError('ASR_NETWORK', `语音识别网络错误：${error.code || error.name}`)))
    })
    request.on('error', error => {
      if (signal?.aborted) finish(new AsrError('ASR_CANCELLED', '语音识别已取消。'))
      else finish(new AsrError('ASR_NETWORK', `语音识别网络错误：${error.code || error.name}`))
    })
    onAbort = () => {
      finish(new AsrError('ASR_CANCELLED', '语音识别已取消。'))
      request.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      finish(new AsrError('ASR_TIMEOUT', '语音识别超时，请重试。'))
      request.destroy()
    }, timeoutMs)
    request.end(body)
  })
}
