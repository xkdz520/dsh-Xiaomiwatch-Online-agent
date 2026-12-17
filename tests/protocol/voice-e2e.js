// Voice command e2e: watch voice -> plugin poll (with audio) -> result+transcript -> watch.
// Run: node tests/voice-e2e.js
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PORT = 18789
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let relay, passed = 0
const ok = (cond, label) => { if (!cond) throw new Error('FAIL: ' + label); passed++; console.log('PASS', label) }

async function req(method, p, { token, pluginId, body } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (pluginId) headers['x-plugin-id'] = pluginId
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, data: await res.json().catch(() => ({})) }
}

try {
  relay = spawn('node', [path.join(root, 'relay/server.js')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) break } catch {} await sleep(100) }

  const reg = await req('POST', '/v1/plugin/register', { body: { name: 'voice-test' } })
  const { pluginId, pluginToken, pairingCode } = reg.data
  const pair = await req('POST', '/v1/watch/pair', { body: { code: pairingCode } })
  const deviceToken = pair.data.deviceToken
  ok(deviceToken, 'pair')

  // invalid format
  let r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: { audioBase64: Buffer.from('x').toString('base64'), format: 'mp3' } })
  ok(r.status === 400 && r.data.error === 'invalid_format', 'invalid format rejected')

  // invalid base64
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: { audioBase64: '!!!', format: 'wav' } })
  ok(r.status === 400, 'invalid base64 rejected')

  // unauthorized
  r = await req('POST', '/v1/watch/voice', { body: { audioBase64: 'AAAA', format: 'wav' } })
  ok(r.status === 401, 'unauthorized rejected')

  // oversized audio (>1.5MB decoded, body <2MB base64 ~2.1MB... use 1.6MB decoded)
  const big = Buffer.alloc(1600 * 1024, 1).toString('base64')
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: { audioBase64: big, format: 'wav', durationMs: 60000 } })
  ok(r.status === 413, 'oversized audio rejected: ' + r.status + ' ' + r.data.error)

  // happy path: fake wav bytes
  const audio = Buffer.concat([Buffer.from('RIFF....WAVEfmt '), Buffer.alloc(32000, 7)])
  const audioBase64 = audio.toString('base64')
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: { audioBase64, format: 'wav', durationMs: 2000 } })
  ok(r.status === 200 && r.data.taskId && r.data.status === 'queued', 'voice queued')
  const taskId = r.data.taskId

  const poll = await req('GET', '/v1/plugin/poll?wait=2', { token: pluginToken, pluginId })
  const cmd = poll.data.commands && poll.data.commands[0]
  ok(cmd && cmd.taskId === taskId, 'poll got voice command')
  ok(cmd.text === '' && cmd.voice && cmd.voice.format === 'wav' && cmd.voice.durationMs === 2000, 'voice fields present')
  ok(cmd.voice.audioBase64 === audioBase64, 'audio round-trips intact')

  // text command still has no voice field
  await req('POST', '/v1/watch/command', { token: deviceToken, body: { text: 'hi' } })
  const poll2 = await req('GET', '/v1/plugin/poll?wait=2', { token: pluginToken, pluginId })
  ok(poll2.data.commands[0].text === 'hi' && !poll2.data.commands[0].voice, 'text command unchanged')

  // result with transcript
  r = await req('POST', '/v1/plugin/result', { token: pluginToken, pluginId, body: { taskId, status: 'done', result: '好的，已处理', transcript: '帮我看看项目状态' } })
  ok(r.status === 200, 'result accepted')
  const t = await req('GET', '/v1/watch/task/' + taskId, { token: deviceToken })
  ok(t.data.status === 'done' && t.data.result === '好的，已处理', 'watch sees result')
  ok(t.data.transcript === '帮我看看项目状态', 'watch sees transcript')

  console.log(`VOICE E2E PASS (${passed} assertions)`)
} finally {
  if (relay) relay.kill()
}
