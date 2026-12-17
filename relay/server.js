// watch-agent relay — zero-dependency Node.js (>=18) HTTP relay.
// Protocol (all JSON):
//   POST /v1/plugin/register        {name?}            -> {pluginId, pluginToken, pairingCode, pairingExpiresAt}
//   POST /v1/plugin/pairing/refresh (plugin auth)      -> {pairingCode, pairingExpiresAt}
//   POST /v1/watch/pair             {code}             -> {deviceToken, pluginId}
//   POST /v1/watch/command          (device auth) {text} -> {taskId, status}
//   POST /v1/watch/voice            (device auth) {audioBase64,format,durationMs?} -> {taskId, status}
//   GET  /v1/plugin/poll?wait=25    (plugin auth)      -> {commands:[{taskId,text,createdAt}]}
//   POST /v1/plugin/result          (plugin auth) {taskId,status,result?} -> {ok}
//   GET  /v1/watch/task/:id         (device auth)      -> {taskId,status,result?,updatedAt,approval?}
//   POST /v1/plugin/approval        (plugin auth) {taskId,approvalId,kind,title,detail,options?} -> {ok,expiresAt}
//   POST /v1/watch/approval         (device auth) {taskId,approvalId,decision} -> {ok}
//   GET  /v1/plugin/approval/:id?wait=25 (plugin auth) -> {decision} | {pending:true} | {expired:true}
//   GET  /health                                       -> {ok:true}
// Auth: Authorization: Bearer <token>. Tokens are stored only as SHA-256 hashes.
// State is in-memory: restarting the relay drops pairings (devices must re-pair).
import { createServer } from 'node:http'
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto'

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'
const MAX_BODY = 16 * 1024
const MAX_VOICE_BODY = 2 * 1024 * 1024
const MAX_AUDIO_BYTES = 1536 * 1024 // 1.5MB decoded
const PAIRING_TTL_MS = 10 * 60 * 1000
const TASK_TTL_MS = 60 * 60 * 1000
const MAX_POLL_WAIT_S = 30
const APPROVAL_TTL_MS = Number(process.env.APPROVAL_TTL_MS || 5 * 60 * 1000)
// Security limits (pre-release hardening; all env-tunable)
const PAIR_RATE_LIMIT = Number(process.env.PAIR_RATE_LIMIT || 5)          // pair attempts / min / IP
const PAIR_MAX_FAILURES = Number(process.env.PAIR_MAX_FAILURES || 5)      // failed guesses before a code is voided
const REGISTER_RATE_LIMIT = Number(process.env.REGISTER_RATE_LIMIT || 10) // registrations / hour / IP
const MAX_PLUGINS = Number(process.env.MAX_PLUGINS || 10000)              // hard cap on registered plugins
const PLUGIN_TTL_MS = Number(process.env.PLUGIN_TTL_MS || 7 * 24 * 3600 * 1000) // idle plugin cleanup
const DEVICE_TTL_MS = Number(process.env.DEVICE_TTL_MS || 7 * 24 * 3600 * 1000) // idle device cleanup
const VOICE_RATE_LIMIT = Number(process.env.VOICE_RATE_LIMIT || 10)       // voice tasks / min / device
const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS || 60000)

const plugins = new Map() // pluginId -> {tokenHash, queue:[], waiters:Set, pairingCode, pairingExpiresAt, pairingFailures, lastSeen}
const devices = new Map() // tokenHash -> {pluginId, lastSeen}
const tasks = new Map()   // taskId -> {pluginId, status, result, createdAt, updatedAt, voice?, deviceKey?}
const rate = new Map()    // ip -> {count, resetAt}
const buckets = new Map() // "kind:key" -> {count, resetAt} for pair/register/voice limits
const approvals = new Map() // approvalId -> {taskId,pluginId,kind,title,detail,options,decision,createdAt,expiresAt,waiters:Set}

const hash = (s) => createHash('sha256').update(s).digest('hex')
const newToken = () => randomBytes(24).toString('base64url')
const newId = () => randomBytes(9).toString('base64url')
const newCode = () => String(randomInt(0, 1000000)).padStart(6, '0')

function rateLimited(ip) {
  const now = Date.now()
  const r = rate.get(ip)
  if (!r || now > r.resetAt) { rate.set(ip, { count: 1, resetAt: now + 60000 }); return false }
  return ++r.count > 300 // 300 req/min/IP
}

// Fixed-window bucket: returns true when `key` exceeds `limit` within `windowMs`.
function bucketLimited(key, limit, windowMs) {
  const now = Date.now()
  const b = buckets.get(key)
  if (!b || now > b.resetAt) { buckets.set(key, { count: 1, resetAt: now + windowMs }); return false }
  return ++b.count > limit
}

// Behind nginx every socket peer is 127.0.0.1; the real client IP is the
// first X-Forwarded-For entry. Only trust it from a loopback peer.
function clientIp(req) {
  const peer = req.socket.remoteAddress || 'unknown'
  if (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (xff) return xff
  }
  return peer
}

function send(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readJson(req, maxBody = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= maxBody) chunks.push(chunk) // drain oversized bodies to avoid socket reset
  }
  if (size > maxBody) throw Object.assign(new Error('payload_too_large'), { status: 413 })
  if (size === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('invalid_json'), { status: 400 }) }
}

function bearer(req) {
  const a = req.headers.authorization || ''
  return a.startsWith('Bearer ') ? a.slice(7) : ''
}

function pluginAuth(req) {
  const id = req.headers['x-plugin-id']
  const p = typeof id === 'string' ? plugins.get(id) : undefined
  if (!p) return null
  const given = Buffer.from(hash(bearer(req)))
  const expected = Buffer.from(p.tokenHash)
  if (!(given.length === expected.length && timingSafeEqual(given, expected))) return null
  p.lastSeen = Date.now()
  return { id, plugin: p }
}

function deviceAuth(req) {
  const key = hash(bearer(req))
  const d = devices.get(key)
  if (!d) return null
  d.lastSeen = Date.now()
  return { ...d, deviceKey: key }
}

function issuePairing(plugin) {
  plugin.pairingCode = newCode()
  plugin.pairingExpiresAt = Date.now() + PAIRING_TTL_MS
  plugin.pairingFailures = 0
  return { pairingCode: plugin.pairingCode, pairingExpiresAt: plugin.pairingExpiresAt }
}

function wake(plugin) {
  for (const resolve of plugin.waiters) resolve()
  plugin.waiters.clear()
}

function approvalView(a) {
  return { approvalId: a.approvalId, kind: a.kind, title: a.title, detail: a.detail, options: a.options, expiresAt: a.expiresAt, expiresInMs: Math.max(0, a.expiresAt - Date.now()) }
}
function wakeApproval(a) { for (const r of a.waiters) r(); a.waiters.clear() }
function expireApproval(a) {
  if (!a.expired) { a.expired = true; wakeApproval(a) }
}

function removePlugin(pluginId) {
  plugins.delete(pluginId)
  for (const [key, d] of devices) if (d.pluginId === pluginId) devices.delete(key)
  for (const [id, t] of tasks) if (t.pluginId === pluginId) tasks.delete(id)
  for (const [id, a] of approvals) if (a.pluginId === pluginId) { wakeApproval(a); approvals.delete(id) }
}

function sweep() { // prune expired tasks/approvals and idle plugins/devices
  const now = Date.now()
  for (const [id, t] of tasks) if (now - t.createdAt > TASK_TTL_MS) tasks.delete(id)
  for (const [ip, r] of rate) if (now > r.resetAt) rate.delete(ip)
  for (const [key, b] of buckets) if (now > b.resetAt) buckets.delete(key)
  for (const [id, a] of approvals) {
    if (now > a.expiresAt && !a.decision) expireApproval(a)
    if (now > a.expiresAt + 10 * 60 * 1000) approvals.delete(id)
  }
  for (const [key, d] of devices) if (now - (d.lastSeen || 0) > DEVICE_TTL_MS) devices.delete(key)
  for (const [id, p] of plugins) if (now - (p.lastSeen || 0) > PLUGIN_TTL_MS) removePlugin(id)
}
setInterval(sweep, SWEEP_INTERVAL_MS).unref()

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://relay')
  const ip = clientIp(req)
  try {
    if (rateLimited(ip)) return send(res, 429, { ok: false, error: 'rate_limited' })

    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true })

    if (req.method === 'POST' && url.pathname === '/v1/plugin/register') {
      if (bucketLimited('register:' + ip, REGISTER_RATE_LIMIT, 3600 * 1000)) return send(res, 429, { ok: false, error: 'register_rate_limited' })
      sweep() // lazy cleanup so the cap below reflects live plugins
      if (plugins.size >= MAX_PLUGINS) return send(res, 503, { ok: false, error: 'relay_full' })
      await readJson(req)
      const pluginId = newId()
      const pluginToken = newToken()
      const plugin = { tokenHash: hash(pluginToken), queue: [], waiters: new Set(), pairingCode: '', pairingExpiresAt: 0, pairingFailures: 0, lastSeen: Date.now() }
      plugins.set(pluginId, plugin)
      return send(res, 200, { ok: true, pluginId, pluginToken, ...issuePairing(plugin) })
    }

    if (req.method === 'POST' && url.pathname === '/v1/plugin/pairing/refresh') {
      const auth = pluginAuth(req)
      if (!auth) return send(res, 401, { ok: false, error: 'unauthorized' })
      await readJson(req)
      return send(res, 200, { ok: true, ...issuePairing(auth.plugin) })
    }

    if (req.method === 'POST' && url.pathname === '/v1/watch/pair') {
      if (bucketLimited('pair:' + ip, PAIR_RATE_LIMIT, 60000)) return send(res, 429, { ok: false, error: 'pair_rate_limited' })
      const body = await readJson(req)
      const code = String(body.code || '')
      const now = Date.now()
      for (const [pluginId, plugin] of plugins) {
        if (plugin.pairingCode && plugin.pairingCode === code && now < plugin.pairingExpiresAt) {
          plugin.pairingCode = '' // single use
          plugin.pairingFailures = 0
          const deviceToken = newToken()
          devices.set(hash(deviceToken), { pluginId, lastSeen: now })
          return send(res, 200, { ok: true, deviceToken, pluginId })
        }
      }
      // Failed guess: count it against every live code (the guesser does not
      // know which code exists, and the response must not reveal it). After
      // PAIR_MAX_FAILURES the code is voided; the owner refreshes in DSH.
      for (const plugin of plugins.values()) {
        if (plugin.pairingCode && now < plugin.pairingExpiresAt) {
          plugin.pairingFailures = (plugin.pairingFailures || 0) + 1
          if (plugin.pairingFailures >= PAIR_MAX_FAILURES) { plugin.pairingCode = ''; plugin.pairingFailures = 0 }
        }
      }
      return send(res, 404, { ok: false, error: 'invalid_or_expired_code' })
    }

    if (req.method === 'POST' && url.pathname === '/v1/watch/command') {
      const device = deviceAuth(req)
      if (!device) return send(res, 401, { ok: false, error: 'unauthorized' })
      const body = await readJson(req)
      const text = String(body.text || '').trim().slice(0, 2000)
      if (!text) return send(res, 400, { ok: false, error: 'empty_text' })
      const plugin = plugins.get(device.pluginId)
      if (!plugin) return send(res, 410, { ok: false, error: 'plugin_gone_repair_needed' })
      if (plugin.queue.length >= 20) return send(res, 429, { ok: false, error: 'queue_full' })
      const taskId = newId()
      const now = Date.now()
      tasks.set(taskId, { pluginId: device.pluginId, status: 'queued', result: '', createdAt: now, updatedAt: now })
      plugin.queue.push({ taskId, text, createdAt: now })
      wake(plugin)
      return send(res, 200, { ok: true, taskId, status: 'queued' })
    }


    if (req.method === 'POST' && url.pathname === '/v1/watch/voice') {
      const device = deviceAuth(req)
      if (!device) return send(res, 401, { ok: false, error: 'unauthorized' })
      const body = await readJson(req, MAX_VOICE_BODY)
      const format = String(body.format || '')
      if (!['wav', 'opus'].includes(format)) return send(res, 400, { ok: false, error: 'invalid_format' })
      const audioBase64 = String(body.audioBase64 || '')
      if (!audioBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) return send(res, 400, { ok: false, error: 'invalid_audio' })
      const decoded = Buffer.from(audioBase64, 'base64')
      if (decoded.length === 0) return send(res, 400, { ok: false, error: 'invalid_audio' })
      if (decoded.length > MAX_AUDIO_BYTES) return send(res, 413, { ok: false, error: 'audio_too_large' })
      const plugin = plugins.get(device.pluginId)
      if (!plugin) return send(res, 410, { ok: false, error: 'plugin_gone_repair_needed' })
      if (plugin.queue.length >= 20) return send(res, 429, { ok: false, error: 'queue_full' })
      for (const t of tasks.values()) {
        if (t.voice && t.deviceKey === device.deviceKey && ['queued', 'running', 'waiting_approval'].includes(t.status)) {
          return send(res, 429, { ok: false, error: 'voice_in_progress' })
        }
      }
      if (bucketLimited('voice:' + device.deviceKey, VOICE_RATE_LIMIT, 60000)) return send(res, 429, { ok: false, error: 'voice_rate_limited' })
      const taskId = newId()
      const now = Date.now()
      const durationMs = Math.min(Math.max(Number(body.durationMs) || 0, 0), 120000)
      tasks.set(taskId, { pluginId: device.pluginId, status: 'queued', result: '', createdAt: now, updatedAt: now, voice: true, deviceKey: device.deviceKey })
      plugin.queue.push({ taskId, text: '', voice: { format, audioBase64, durationMs }, createdAt: now })
      wake(plugin)
      return send(res, 200, { ok: true, taskId, status: 'queued' })
    }

    if (req.method === 'GET' && url.pathname === '/v1/plugin/poll') {
      const auth = pluginAuth(req)
      if (!auth) return send(res, 401, { ok: false, error: 'unauthorized' })
      const waitS = Math.min(Math.max(Number(url.searchParams.get('wait') || 0), 0), MAX_POLL_WAIT_S)
      if (auth.plugin.queue.length === 0 && waitS > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitS * 1000)
          auth.plugin.waiters.add(() => { clearTimeout(timer); resolve() })
        })
      }
      const commands = auth.plugin.queue.splice(0)
      for (const c of commands) {
        const t = tasks.get(c.taskId)
        if (t && t.status === 'queued') { t.status = 'running'; t.updatedAt = Date.now() }
      }
      return send(res, 200, { ok: true, commands })
    }

    if (req.method === 'POST' && url.pathname === '/v1/plugin/result') {
      const auth = pluginAuth(req)
      if (!auth) return send(res, 401, { ok: false, error: 'unauthorized' })
      const body = await readJson(req)
      const task = tasks.get(String(body.taskId || ''))
      if (!task || task.pluginId !== auth.id) return send(res, 404, { ok: false, error: 'task_not_found' })
      const status = ['running', 'done', 'error'].includes(body.status) ? body.status : 'done'
      task.status = status
      if (typeof body.result === 'string') task.result = body.result.slice(0, 4000)
      if (typeof body.transcript === 'string') task.transcript = body.transcript.slice(0, 2000)
      task.updatedAt = Date.now()
      if (status === 'done' || status === 'error') {
        for (const [aid, a] of approvals) if (a.taskId === body.taskId) { wakeApproval(a); approvals.delete(aid) }
        task.approvalId = ''
      }
      return send(res, 200, { ok: true })
    }

    if (req.method === 'POST' && url.pathname === '/v1/plugin/approval') {
      const auth = pluginAuth(req)
      if (!auth) return send(res, 401, { ok: false, error: 'unauthorized' })
      const body = await readJson(req)
      const taskId = String(body.taskId || '')
      const approvalId = String(body.approvalId || '')
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(approvalId)) return send(res, 400, { ok: false, error: 'invalid_approval_id' })
      const task = tasks.get(taskId)
      if (!task || task.pluginId !== auth.id) return send(res, 404, { ok: false, error: 'task_not_found' })
      if (task.status === 'done' || task.status === 'error') return send(res, 409, { ok: false, error: 'task_finished' })
      const existing = approvals.get(approvalId)
      if (existing) {
        if (existing.pluginId !== auth.id || existing.taskId !== taskId) return send(res, 409, { ok: false, error: 'approval_id_conflict' })
        return send(res, 200, { ok: true, approvalId, expiresAt: existing.expiresAt })
      }
      const kind = body.kind === 'question' ? 'question' : 'approval'
      const options = Array.isArray(body.options) ? body.options.slice(0, 8).map((o) => ({
        id: String((o && o.id) || '').slice(0, 64), label: String((o && o.label) || '').slice(0, 100),
      })).filter((o) => o.id && o.label) : []
      if (kind === 'question' && options.length === 0) return send(res, 400, { ok: false, error: 'options_required' })
      const now = Date.now()
      const a = {
        approvalId, taskId, pluginId: auth.id, kind,
        title: String(body.title || '').slice(0, 200),
        detail: String(body.detail || '').slice(0, 2000),
        options, decision: '', expired: false, createdAt: now, expiresAt: now + APPROVAL_TTL_MS, waiters: new Set(),
      }
      approvals.set(approvalId, a)
      task.status = 'waiting_approval'
      task.approvalId = approvalId
      task.updatedAt = now
      console.log(`approval requested task=${taskId} approval=${approvalId} kind=${kind}`)
      return send(res, 200, { ok: true, approvalId, expiresAt: a.expiresAt })
    }

    if (req.method === 'POST' && url.pathname === '/v1/watch/approval') {
      const device = deviceAuth(req)
      if (!device) return send(res, 401, { ok: false, error: 'unauthorized' })
      const body = await readJson(req)
      const a = approvals.get(String(body.approvalId || ''))
      if (!a || a.taskId !== String(body.taskId || '')) return send(res, 404, { ok: false, error: 'approval_not_found' })
      const task = tasks.get(a.taskId)
      if (!task || task.pluginId !== device.pluginId || a.pluginId !== device.pluginId) return send(res, 403, { ok: false, error: 'forbidden' })
      if (a.decision) return send(res, 200, { ok: true, decision: a.decision })
      if (Date.now() > a.expiresAt) { expireApproval(a); return send(res, 410, { ok: false, error: 'approval_expired' }) }
      const decision = String(body.decision || '').slice(0, 64)
      const valid = a.kind === 'approval'
        ? (decision === 'approve' || decision === 'reject')
        : a.options.some((o) => o.id === decision)
      if (!valid) return send(res, 400, { ok: false, error: 'invalid_decision' })
      a.decision = decision
      a.decidedAt = Date.now()
      task.status = 'running'
      task.updatedAt = Date.now()
      console.log(`approval decided task=${a.taskId} approval=${a.approvalId} decision=${decision}`)
      wakeApproval(a)
      return send(res, 200, { ok: true, decision })
    }

    const approvalMatch = url.pathname.match(/^\/v1\/plugin\/approval\/([A-Za-z0-9_-]+)$/)
    if (req.method === 'GET' && approvalMatch) {
      const auth = pluginAuth(req)
      if (!auth) return send(res, 401, { ok: false, error: 'unauthorized' })
      const a = approvals.get(approvalMatch[1])
      if (!a || a.pluginId !== auth.id) return send(res, 200, { ok: true, expired: true })
      const waitS = Math.min(Math.max(Number(url.searchParams.get('wait') || 0), 0), MAX_POLL_WAIT_S)
      if (!a.decision && Date.now() <= a.expiresAt && waitS > 0) {
        const waitMs = Math.min(waitS * 1000, Math.max(0, a.expiresAt - Date.now()))
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs)
          a.waiters.add(() => { clearTimeout(timer); resolve() })
        })
      }
      if (a.decision) return send(res, 200, { ok: true, decision: a.decision })
      if (Date.now() > a.expiresAt) { expireApproval(a); return send(res, 200, { ok: true, expired: true }) }
      return send(res, 200, { ok: true, pending: true })
    }

    const taskMatch = url.pathname.match(/^\/v1\/watch\/task\/([A-Za-z0-9_-]+)$/)
    if (req.method === 'GET' && taskMatch) {
      const device = deviceAuth(req)
      if (!device) return send(res, 401, { ok: false, error: 'unauthorized' })
      const task = tasks.get(taskMatch[1])
      if (!task || task.pluginId !== device.pluginId) return send(res, 404, { ok: false, error: 'task_not_found' })
      const out = { ok: true, taskId: taskMatch[1], status: task.status, result: task.result, updatedAt: task.updatedAt }
      if (task.transcript) out.transcript = task.transcript
      if (task.status === 'waiting_approval' && task.approvalId) {
        const a = approvals.get(task.approvalId)
        if (a && !a.decision && Date.now() <= a.expiresAt) out.approval = approvalView(a)
        else if (a && !a.decision) { expireApproval(a); task.status = 'running'; task.updatedAt = Date.now(); out.status = 'running'; out.approvalExpired = true }
      }
      return send(res, 200, out)
    }

    return send(res, 404, { ok: false, error: 'not_found' })
  } catch (err) {
    return send(res, err.status || 500, { ok: false, error: err.message || 'internal' })
  }
})

server.listen(PORT, HOST, () => console.log(`watch-agent relay listening on http://${HOST}:${PORT}`))
