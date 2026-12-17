// End-to-end local test: relay + mock DSH plugin + simulated watch (HTTP).
// Run: node tests/e2e.js
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PORT = 18787
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function start(cmd, args, env, tag) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  p.stdout.on('data', (d) => process.stdout.write(`[${tag}] ${d}`))
  p.stderr.on('data', (d) => process.stdout.write(`[${tag}!] ${d}`))
  return p
}

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const v = await Promise.resolve().then(fn).catch(() => null)
    if (v) return v
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}`)
}

let relay, mock
try {
  relay = start('node', [path.join(root, 'relay/server.js')], { PORT: String(PORT) }, 'relay')
  await waitFor(async () => (await fetch(`${BASE}/health`)).ok, 5000, 'relay health')

  let pairingCode = ''
  mock = spawn('node', [path.join(root, 'dsh-plugin/mock.js')], {
    env: { ...process.env, RELAY_URLS: BASE }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  mock.stdout.on('data', (d) => {
    process.stdout.write(`[mock] ${d}`)
    const m = String(d).match(/PAIRING_CODE=(\d{6})/)
    if (m) pairingCode = m[1]
  })
  mock.stderr.on('data', (d) => process.stdout.write(`[mock!] ${d}`))
  await waitFor(() => pairingCode, 5000, 'pairing code')
  console.log(`TEST pairing code: ${pairingCode}`)

  // Wrong code must fail
  const bad = await fetch(`${BASE}/v1/watch/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairingCode === '000000' ? '111111' : '000000' }),
  })
  if (bad.ok) throw new Error('wrong pairing code was accepted')
  console.log('TEST wrong code rejected: OK')

  // Pair as watch
  const pairRes = await fetch(`${BASE}/v1/watch/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairingCode }),
  })
  const pair = await pairRes.json()
  if (!pair.ok || !pair.deviceToken) throw new Error(`pair failed: ${JSON.stringify(pair)}`)
  console.log('TEST watch paired: OK')

  // Code is single-use
  const reuse = await fetch(`${BASE}/v1/watch/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairingCode }),
  })
  if (reuse.ok) throw new Error('pairing code reuse was accepted')
  console.log('TEST pairing code single-use: OK')

  // Unauthenticated command must fail
  const unauth = await fetch(`${BASE}/v1/watch/command`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer bogus' },
    body: JSON.stringify({ text: 'hi' }),
  })
  if (unauth.status !== 401) throw new Error(`expected 401, got ${unauth.status}`)
  console.log('TEST unauthenticated command rejected: OK')

  // Send command as watch
  const cmdRes = await fetch(`${BASE}/v1/watch/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${pair.deviceToken}` },
    body: JSON.stringify({ text: '汇报当前项目状态' }),
  })
  const cmd = await cmdRes.json()
  if (!cmd.ok || !cmd.taskId) throw new Error(`command failed: ${JSON.stringify(cmd)}`)
  console.log(`TEST command queued: ${cmd.taskId}`)

  // Poll task until done
  const done = await waitFor(async () => {
    const r = await fetch(`${BASE}/v1/watch/task/${cmd.taskId}`, {
      headers: { authorization: `Bearer ${pair.deviceToken}` },
    })
    const t = await r.json()
    return t.status === 'done' ? t : null
  }, 10000, 'task done')
  console.log(`TEST task done, result: ${done.result}`)
  if (!done.result.includes('汇报当前项目状态')) throw new Error('result does not echo command')

  console.log('\nE2E PASS: pairing -> command -> mock DSH -> result round trip works')
} finally {
  relay?.kill()
  mock?.kill()
}
