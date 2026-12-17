// Protocol v2 approval forwarding e2e: relay + simulated plugin + simulated watch.
// Run: node tests/approval-e2e.js   (uses APPROVAL_TTL_MS=2500 to test expiry)
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PORT = 18788
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (cond, msg) => { if (!cond) throw new Error(msg); console.log('TEST', msg, ': OK') }

async function api(method, p, { token, pluginId, body } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (pluginId) headers['x-plugin-id'] = pluginId
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, data: await r.json().catch(() => ({})) }
}

async function makePair() {
  const reg = await api('POST', '/v1/plugin/register', { body: { name: 'test' } })
  const pair = await api('POST', '/v1/watch/pair', { body: { code: reg.data.pairingCode } })
  return { pluginId: reg.data.pluginId, pluginToken: reg.data.pluginToken, deviceToken: pair.data.deviceToken }
}
async function makeTask(pair, text) {
  const cmd = await api('POST', '/v1/watch/command', { token: pair.deviceToken, body: { text } })
  await api('GET', '/v1/plugin/poll?wait=0', { token: pair.pluginToken, pluginId: pair.pluginId })
  return cmd.data.taskId
}

let relay
try {
  relay = spawn('node', [path.join(root, 'relay/server.js')], {
    env: { ...process.env, PORT: String(PORT), APPROVAL_TTL_MS: '2500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  relay.stdout.on('data', (d) => process.stdout.write(`[relay] ${d}`))
  relay.stderr.on('data', (d) => process.stdout.write(`[relay!] ${d}`))
  for (let i = 0; i < 25; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break } catch {} await sleep(200) }

  const pair = await makePair()
  const other = await makePair() // for cross-device (越权) check

  // --- approve path ---
  const task1 = await makeTask(pair, '删掉旧文件')
  let r = await api('POST', '/v1/plugin/approval', {
    token: pair.pluginToken, pluginId: pair.pluginId,
    body: { taskId: task1, approvalId: 'appr-1', kind: 'approval', title: '删除文件', detail: 'rm -rf build/' },
  })
  assert(r.data.ok && r.data.expiresAt > Date.now(), 'plugin creates approval')

  r = await api('GET', `/v1/watch/task/${task1}`, { token: pair.deviceToken })
  assert(r.data.status === 'waiting_approval' && r.data.approval.approvalId === 'appr-1' && r.data.approval.title === '删除文件',
    'watch sees waiting_approval + approval payload')

  // cross-device decision must be rejected
  r = await api('POST', '/v1/watch/approval', {
    token: other.deviceToken, body: { taskId: task1, approvalId: 'appr-1', decision: 'approve' },
  })
  assert(r.status === 403, 'cross-device decision rejected (403)')

  // invalid decision rejected
  r = await api('POST', '/v1/watch/approval', {
    token: pair.deviceToken, body: { taskId: task1, approvalId: 'appr-1', decision: 'maybe' },
  })
  assert(r.status === 400, 'invalid decision rejected (400)')

  // plugin long-poll waits, watch approves, plugin gets decision
  const pollP = api('GET', '/v1/plugin/approval/appr-1?wait=10', { token: pair.pluginToken, pluginId: pair.pluginId })
  await sleep(300)
  r = await api('POST', '/v1/watch/approval', {
    token: pair.deviceToken, body: { taskId: task1, approvalId: 'appr-1', decision: 'approve' },
  })
  assert(r.data.ok, 'watch approves')
  const poll = await pollP
  assert(poll.data.decision === 'approve', 'plugin long-poll receives approve')
  r = await api('GET', `/v1/watch/task/${task1}`, { token: pair.deviceToken })
  assert(r.data.status === 'running' && !r.data.approval, 'task back to running after decision')

  // result cleans up approval
  await api('POST', '/v1/plugin/result', { token: pair.pluginToken, pluginId: pair.pluginId, body: { taskId: task1, status: 'done', result: '已删除' } })
  r = await api('GET', '/v1/plugin/approval/appr-1?wait=0', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.expired === true, 'approval cleaned after result')

  // --- reject path ---
  const task2 = await makeTask(pair, '改系统设置')
  await api('POST', '/v1/plugin/approval', {
    token: pair.pluginToken, pluginId: pair.pluginId,
    body: { taskId: task2, approvalId: 'appr-2', kind: 'approval', title: '修改系统设置', detail: 'registry' },
  })
  await api('POST', '/v1/watch/approval', { token: pair.deviceToken, body: { taskId: task2, approvalId: 'appr-2', decision: 'reject' } })
  r = await api('GET', '/v1/plugin/approval/appr-2?wait=0', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.decision === 'reject', 'reject path')

  // --- question path ---
  const task3 = await makeTask(pair, '选个方案')
  await api('POST', '/v1/plugin/approval', {
    token: pair.pluginToken, pluginId: pair.pluginId,
    body: { taskId: task3, approvalId: 'q-1', kind: 'question', title: '用哪个方案？', detail: '', options: [{ id: 'a', label: '方案A' }, { id: 'b', label: '方案B' }] },
  })
  r = await api('GET', `/v1/watch/task/${task3}`, { token: pair.deviceToken })
  assert(r.data.approval.kind === 'question' && r.data.approval.options.length === 2, 'question payload with options')
  await api('POST', '/v1/watch/approval', { token: pair.deviceToken, body: { taskId: task3, approvalId: 'q-1', decision: 'b' } })
  r = await api('GET', '/v1/plugin/approval/q-1?wait=0', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.decision === 'b', 'question option decision')

  // --- expiry path (TTL 2.5s) ---
  const task4 = await makeTask(pair, '超时测试')
  await api('POST', '/v1/plugin/approval', {
    token: pair.pluginToken, pluginId: pair.pluginId,
    body: { taskId: task4, approvalId: 'appr-exp', kind: 'approval', title: '超时', detail: '' },
  })
  r = await api('GET', '/v1/plugin/approval/appr-exp?wait=1', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.pending === true, 'pending before expiry')
  await sleep(2200)
  r = await api('GET', '/v1/plugin/approval/appr-exp?wait=5', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.expired === true, 'expired after TTL (plugin)')
  r = await api('POST', '/v1/watch/approval', { token: pair.deviceToken, body: { taskId: task4, approvalId: 'appr-exp', decision: 'approve' } })
  assert(r.status === 410, 'late decision rejected (410)')
  r = await api('GET', `/v1/watch/task/${task4}`, { token: pair.deviceToken })
  assert(r.data.status === 'running' && r.data.approvalExpired === true, 'watch task shows approvalExpired, back to running')

  // unknown approval -> expired (plugin), 404 (watch)
  r = await api('GET', '/v1/plugin/approval/nope?wait=0', { token: pair.pluginToken, pluginId: pair.pluginId })
  assert(r.data.expired === true, 'unknown approval -> expired for plugin')

  console.log('\nAPPROVAL E2E PASS: approve/reject/question/expiry/cross-device all work')
} finally {
  relay?.kill()
}
