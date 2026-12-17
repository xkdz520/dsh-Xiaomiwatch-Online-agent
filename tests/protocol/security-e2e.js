// Security hardening e2e: pair rate limit + code voiding, register limit,
// plugin cap, idle cleanup, voice rate limit / in-progress guard.
// Run: node tests/security-e2e.js
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0
const ok = (cond, label) => { if (!cond) throw new Error('FAIL: ' + label); passed++; console.log('PASS', label) }

async function startRelay(port, env = {}) {
  const relay = spawn('node', [path.join(root, 'relay/server.js')], {
    env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break } catch {} await sleep(100) }
  return relay
}

function client(port) {
  return async (method, p, { token, pluginId, body, ip } = {}) => {
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    if (pluginId) headers['x-plugin-id'] = pluginId
    if (ip) headers['x-forwarded-for'] = ip
    const res = await fetch(`http://127.0.0.1:${port}` + p, { method, headers, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, data: await res.json().catch(() => ({})) }
  }
}

const relays = []
try {
  // ---- instance A: default limits ----
  relays.push(await startRelay(18790))
  const req = client(18790)

  const reg = await req('POST', '/v1/plugin/register', { body: {}, ip: '10.0.0.1' })
  ok(reg.status === 200 && reg.data.pairingCode, 'register ok')
  const { pluginId, pluginToken, pairingCode } = reg.data
  const wrong = pairingCode === '000000' ? '111111' : '000000'

  // 5 wrong guesses from one IP: all plain 404 (no existence leak)
  for (let i = 0; i < 5; i++) {
    const r = await req('POST', '/v1/watch/pair', { body: { code: wrong }, ip: '10.0.0.2' })
    ok(r.status === 404 && r.data.error === 'invalid_or_expired_code', `wrong guess ${i + 1} -> 404`)
  }
  // 6th attempt within the minute: rate limited
  let r = await req('POST', '/v1/watch/pair', { body: { code: wrong }, ip: '10.0.0.2' })
  ok(r.status === 429 && r.data.error === 'pair_rate_limited', 'pair rate limit triggers (5/min/IP)')

  // code voided after 5 failures: even the correct code from a fresh IP fails
  r = await req('POST', '/v1/watch/pair', { body: { code: pairingCode }, ip: '10.0.0.3' })
  ok(r.status === 404 && r.data.error === 'invalid_or_expired_code', 'code voided after 5 failed guesses')

  // owner refreshes -> pairing works again
  const refreshed = await req('POST', '/v1/plugin/pairing/refresh', { token: pluginToken, pluginId, body: {} })
  ok(refreshed.status === 200 && refreshed.data.pairingCode, 'pairing refresh ok')
  const pair = await req('POST', '/v1/watch/pair', { body: { code: refreshed.data.pairingCode }, ip: '10.0.0.3' })
  ok(pair.status === 200 && pair.data.deviceToken, 'pair with refreshed code ok')
  const deviceToken = pair.data.deviceToken

  // register limit: 10/hour/IP
  for (let i = 0; i < 10; i++) {
    const rr = await req('POST', '/v1/plugin/register', { body: {}, ip: '10.0.0.9' })
    if (rr.status !== 200) throw new Error('FAIL: register ' + (i + 1) + ' -> ' + rr.status)
  }
  ok(true, '10 registrations from one IP ok')
  r = await req('POST', '/v1/plugin/register', { body: {}, ip: '10.0.0.9' })
  ok(r.status === 429 && r.data.error === 'register_rate_limited', 'register rate limit triggers (10/hour/IP)')

  // voice: one unfinished at a time, then 10/min/device
  const audio = { audioBase64: Buffer.from('fake-opus').toString('base64'), format: 'opus', durationMs: 1000 }
  const completeVoice = async (taskId) => {
    await req('GET', '/v1/plugin/poll?wait=1', { token: pluginToken, pluginId })
    await req('POST', '/v1/plugin/result', { token: pluginToken, pluginId, body: { taskId, status: 'done', result: 'ok' } })
  }
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: audio })
  ok(r.status === 200 && r.data.taskId, 'voice 1 queued')
  const firstVoice = r.data.taskId
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: audio })
  ok(r.status === 429 && r.data.error === 'voice_in_progress', 'second voice while unfinished -> 429 voice_in_progress')
  await completeVoice(firstVoice)
  for (let i = 2; i <= 10; i++) {
    r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: audio })
    if (r.status !== 200) throw new Error(`FAIL: voice ${i} -> ${r.status} ${r.data.error}`)
    await completeVoice(r.data.taskId)
  }
  ok(true, '10 voice tasks within a minute ok')
  r = await req('POST', '/v1/watch/voice', { token: deviceToken, body: audio })
  ok(r.status === 429 && r.data.error === 'voice_rate_limited', 'voice rate limit triggers (10/min/device)')

  // text command still works after all that
  r = await req('POST', '/v1/watch/command', { token: deviceToken, body: { text: 'hi' } })
  ok(r.status === 200 && r.data.taskId, 'text command unaffected')

  // ---- instance B: cap + idle cleanup with short TTLs ----
  relays.push(await startRelay(18791, { MAX_PLUGINS: '2', PLUGIN_TTL_MS: '1500', DEVICE_TTL_MS: '1500', SWEEP_INTERVAL_MS: '200' }))
  const reqB = client(18791)
  const b1 = await reqB('POST', '/v1/plugin/register', { body: {}, ip: '10.1.0.1' })
  const b2 = await reqB('POST', '/v1/plugin/register', { body: {}, ip: '10.1.0.2' })
  ok(b1.status === 200 && b2.status === 200, 'cap instance: 2 registrations ok')
  r = await reqB('POST', '/v1/plugin/register', { body: {}, ip: '10.1.0.3' })
  ok(r.status === 503 && r.data.error === 'relay_full', 'plugin cap -> 503 relay_full')

  const pairB = await reqB('POST', '/v1/watch/pair', { body: { code: b1.data.pairingCode }, ip: '10.1.0.1' })
  ok(pairB.status === 200 && pairB.data.deviceToken, 'cap instance: pair ok')
  await sleep(2200) // > TTL, sweep runs every 200ms
  r = await reqB('GET', '/v1/plugin/poll?wait=0', { token: b1.data.pluginToken, pluginId: b1.data.pluginId })
  ok(r.status === 401, 'idle plugin cleaned up (poll -> 401)')
  r = await reqB('POST', '/v1/watch/command', { token: pairB.data.deviceToken, body: { text: 'hi' } })
  ok(r.status === 401, 'idle device cleaned up with plugin (command -> 401)')
  r = await reqB('POST', '/v1/plugin/register', { body: {}, ip: '10.1.0.4' })
  ok(r.status === 200, 'registration works again after cleanup freed the cap')

  console.log(`SECURITY E2E PASS (${passed} assertions)`)
} finally {
  for (const relay of relays) relay.kill()
}
