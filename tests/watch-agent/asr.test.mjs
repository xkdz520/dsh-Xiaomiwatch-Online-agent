import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createRelayLink } from '../../lib/relay-link.js'
import {
  AsrError, authorizeAsr, decodeVoice, readAsrAccountConsent, requestAsr, saveAsrAccountConsent,
} from '../../lib/asr.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function startServer(handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) },
  }
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

test('voice decoding validates format, base64, size and duration', () => {
  const audio = Buffer.alloc(96, 0x11).toString('base64')
  const decoded = decodeVoice({ format: 'wav', audioBase64: audio, durationMs: 3200 })
  assert.equal(decoded.format, 'wav')
  assert.equal(decoded.audio.length, 96)
  assert.equal(decoded.durationMs, 3200)
  assert.equal(decodeVoice({ format: 'audio/ogg', audioBase64: audio, durationMs: 1 }).format, 'ogg')
  assert.throws(() => decodeVoice({ format: 'mp3', audioBase64: audio, durationMs: 10 }), /不支持的语音格式/u)
  assert.throws(() => decodeVoice({ format: 'wav', audioBase64: '', durationMs: 10 }), /没有音频/u)
  assert.throws(() => decodeVoice({ format: 'wav', audioBase64: audio, durationMs: 120001 }), /时长无效/u)
})

test('ASR key resolution: stored/config priority and explicit no-key case', async () => {
  const stored = await authorizeAsr({ storedApiKey: 'stored-key', configApiKey: 'config-key' })
  assert.equal(stored.source, 'credential')
  assert.equal(stored.headers.authorization, 'Bearer stored-key')
  const config = await authorizeAsr({ configApiKey: 'config-key' })
  assert.equal(config.source, 'config')
  assert.equal(config.headers.authorization, 'Bearer config-key')
  // Public package requires its own ASR key and never borrows DSH account credentials.
  const fakeDshAuth = { authorize: async () => ({ endpoint: 'https://account.example/asr', headers: {}, kind: 'account' }) }
  assert.equal((await authorizeAsr({})), undefined)
  // DSH credentials are ignored unless the user opted in through the one-click consent.
  assert.equal((await authorizeAsr({ storedApiKey: '', configApiKey: '', deepseekAuth: fakeDshAuth })), undefined)
})

test('one-click DSH account consent: explicit key wins; account reuse only after consent record exists', async () => {
  const records = new Map()
  const credentials = {
    readRecord: async key => records.get(key),
    modifyRecord: async (key, mutate) => { const next = await mutate(records.get(key)); if (next !== undefined) records.set(key, next); return next },
  }
  assert.equal(await readAsrAccountConsent(credentials), false)
  await saveAsrAccountConsent(credentials)
  assert.equal(await readAsrAccountConsent(credentials), true)

  const deepseekAuth = {
    authorize: async request => {
      if (request.billing !== 'account') return undefined
      assert.equal(request.destination.path, '/v1/tools/asr')
      return { kind: 'account', endpoint: 'https://account.example/v1/tools/asr', headers: { cookie: 'test-only' }, reject: async () => {} }
    },
  }
  const borrowed = await authorizeAsr({ deepseekAuth, useDshAccount: true })
  assert.equal(borrowed.source, 'deepseek-account')
  assert.equal(borrowed.endpoint, 'https://account.example/v1/tools/asr')
  const explicit = await authorizeAsr({ configApiKey: 'config-key', deepseekAuth, useDshAccount: true })
  assert.equal(explicit.source, 'config')
  assert.equal(explicit.headers.authorization, 'Bearer config-key')
  assert.equal((await authorizeAsr({ deepseekAuth, useDshAccount: false })), undefined)
})

test('DeepSeek ASR multipart success and failure responses', async () => {
  let received = null
  let mode = 'ok'
  const server = await startServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    received = { headers: request.headers, body: Buffer.concat(chunks).toString('latin1') }
    if (mode === 'ok') json(response, 200, { request_id: 'req-1', text: '  你好，手表。 ', duration_ms: 1600 })
    else if (mode === 'empty') json(response, 200, { request_id: 'req-2', text: '   ', duration_ms: 1600 })
    else json(response, 401, { error: { message: 'bad key' } })
  })
  const audio = Buffer.alloc(160, 0x22)
  const base = { audio, format: 'wav', authorization: { endpoint: `${server.endpoint}/v1/tools/asr`, headers: { authorization: 'Bearer test' } } }
  try {
    const ok = await requestAsr(base)
    assert.equal(ok.text, '你好，手表。')
    assert.equal(received.headers.authorization, 'Bearer test')
    assert.match(received.headers['content-type'], /^multipart\/form-data; boundary=/u)
    assert.match(received.body, /name="file"; filename="voice\.wav"/u)
    assert.equal(received.body.includes('abc'), false)
    assert.equal(received.body.length > audio.length, true)
    mode = 'empty'
    await assert.rejects(() => requestAsr(base), error => error instanceof AsrError && error.code === 'ASR_EMPTY')
    mode = 'auth'
    await assert.rejects(() => requestAsr(base), error => error instanceof AsrError && error.code === 'ASR_AUTH' && !error.message.includes('Bearer'))
  } finally {
    await server.close()
  }
})

async function startVoiceRelay(voiceCommand, asrServer) {
  const seen = { results: [], polls: 0 }
  const relay = await startServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    const url = new URL(request.url, 'http://relay.test')
    if (url.pathname === '/v1/plugin/register') {
      json(response, 200, { ok: true, pluginId: 'voice-plugin', pluginToken: 'VOICE_SECRET_TOKEN', pairingCode: '123456', pairingExpiresAt: Date.now() + 600000 })
    } else if (url.pathname === '/v1/plugin/poll') {
      seen.polls++
      if (seen.polls === 1) json(response, 200, { commands: [voiceCommand] })
      else { await wait(15); if (!response.destroyed) json(response, 200, { commands: [] }) }
    } else if (url.pathname === '/v1/plugin/result') {
      seen.results.push(body)
      json(response, 200, { ok: true })
    } else json(response, 404, { ok: false, error: 'not_found' })
  })
  return { relay, seen, asrServer }
}

test('voice task success: ASR -> transcript in running update and final done result', async () => {
  const asrServer = await startServer(async (request, response) => {
    for await (const chunk of request) { /* consume multipart */ }
    json(response, 200, { request_id: 'r-voice', text: '把任务进度告诉我', duration_ms: 2400 })
  })
  const audio = Buffer.alloc(200000, 0x33)
  const { relay, seen } = await startVoiceRelay({
    taskId: 'voice-task', text: '', durationMs: 4100,
    voice: { format: 'wav', audioBase64: audio.toString('base64'), durationMs: 4100 },
  }, asrServer)
  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.endpoint],
    log: (event, data) => logs.push({ event, data }),
    onCommand: async (command, context) => {
      assert.equal(command.voice.audioBase64.length > 260000, true)
      const decoded = decodeVoice(command.voice)
      const auth = await authorizeAsr({ configApiKey: 'test-key' })
      const asr = await requestAsr({ audio: decoded.audio, format: decoded.format, authorization: { ...auth, endpoint: `${asrServer.endpoint}/v1/tools/asr` }, signal: context.signal })
      context.setTranscript(asr.text)
      await context.reportRunning({ transcript: asr.text })
      return { status: 'done', result: '进度正常。' }
    },
  })
  const running = link.start(abort.signal)
  try {
    for (let i = 0; i < 400 && !link.getSnapshot().tasks.some(task => task.delivery === 'delivered'); i++) await wait(10)
    assert.equal(link.getSnapshot().tasks[0].delivery, 'delivered')
    assert.deepEqual(seen.results.map(item => item.status), ['running', 'running', 'done'])
    assert.equal(seen.results[0].transcript, undefined)
    assert.equal(seen.results[1].transcript, '把任务进度告诉我')
    assert.equal(seen.results[2].transcript, '把任务进度告诉我')
    assert.equal(seen.results[2].result, '进度正常。')
    assert.equal(link.getSnapshot().tasks[0].textPreview, '把任务进度告诉我')
    assert.equal(logs.some(item => item.event === 'task_received' && item.data.voiceDurationMs === 4100), true)
    assert.equal(JSON.stringify(logs).includes('VOICE_SECRET_TOKEN'), false)
  } finally {
    abort.abort()
    await running
    await relay.close()
    await asrServer.close()
  }
})

test('voice ASR failure and no-key path return explanatory error without hanging', async () => {
  const asrServer = await startServer(async (request, response) => {
    for await (const chunk of request) { /* consume */ }
    json(response, 503, { error: { message: 'busy now' } })
  })
  const audio = Buffer.alloc(64, 0x44)
  try {
    await assert.rejects(
      () => requestAsr({ audio, format: 'wav', authorization: { endpoint: `${asrServer.endpoint}/v1/tools/asr`, headers: { authorization: 'Bearer x' } } }),
      error => error instanceof AsrError && error.code === 'ASR_HTTP' && /HTTP 503/u.test(error.message),
    )
    const noKey = await authorizeAsr({ configApiKey: '', storedApiKey: '' })
    assert.equal(noKey, undefined)

    const { relay, seen } = await startVoiceRelay({
      taskId: 'voice-fail', text: '',
      voice: { format: 'wav', audioBase64: audio.toString('base64'), durationMs: 1000 },
    }, asrServer)
    const abort = new AbortController()
    const link = createRelayLink({
      relayUrls: [relay.endpoint],
      onCommand: async command => {
        const decoded = decodeVoice(command.voice)
        const auth = await authorizeAsr({ configApiKey: 'key' })
        try {
          await requestAsr({ audio: decoded.audio, format: decoded.format, authorization: { ...auth, endpoint: `${asrServer.endpoint}/v1/tools/asr` } })
          return { status: 'done', result: 'unexpected' }
        } catch (error) {
          return { status: 'error', result: `语音识别失败：${error.message}` }
        }
      },
    })
    const running = link.start(abort.signal)
    try {
      for (let i = 0; i < 400 && !link.getSnapshot().tasks.some(task => task.delivery === 'delivered'); i++) await wait(10)
      assert.equal(seen.results.at(-1).status, 'error')
      assert.match(seen.results.at(-1).result, /语音识别失败：.*HTTP 503/u)
      assert.equal(seen.results.at(-1).transcript, undefined)
    } finally {
      abort.abort()
      await running
      await relay.close()
    }
  } finally {
    await asrServer.close()
  }
})
