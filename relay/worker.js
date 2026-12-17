// watch-agent relay — Cloudflare Workers version (BACKUP node).
// UNTESTED on real Cloudflare: written to the same protocol as relay/server.js.
// State lives in module globals, which Workers may reset between isolates;
// for production backup use, move state into a Durable Object (one DO per
// pluginId holding queue/waiters) — the route handlers below map 1:1 onto it.
// Deploy: wrangler deploy worker.js  (bind a custom domain; *.workers.dev is
// unreliable from mainland China).

const plugins = new Map()
const devices = new Map()
const tasks = new Map()
const approvals = new Map()
const buckets = new Map() // "kind:key" -> {count, resetAt}
// Security limits (mirror relay/server.js; override via Worker env bindings)
let LIMITS = { pairRate: 5, pairMaxFailures: 5, registerRate: 10, maxPlugins: 10000,
  pluginTtlMs: 7 * 24 * 3600 * 1000, deviceTtlMs: 7 * 24 * 3600 * 1000, voiceRate: 10 }
function bucketLimited(key, limit, windowMs) {
  const now = Date.now(); const b = buckets.get(key)
  if (!b || now > b.resetAt) { buckets.set(key, { count: 1, resetAt: now + windowMs }); return false }
  return ++b.count > limit
}
function clientIp(req) {
  return req.headers.get('cf-connecting-ip') || String(req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
}
function removePlugin(pluginId) {
  plugins.delete(pluginId)
  for (const [k, d] of devices) if (d.pluginId === pluginId) devices.delete(k)
  for (const [id, t] of tasks) if (t.pluginId === pluginId) tasks.delete(id)
  for (const [id, a] of approvals) if (a.pluginId === pluginId) { wakeApproval(a); approvals.delete(id) }
}
function sweep() { // lazy cleanup (Workers have no reliable interval)
  const now = Date.now()
  for (const [k, b] of buckets) if (now > b.resetAt) buckets.delete(k)
  for (const [k, d] of devices) if (now - (d.lastSeen || 0) > LIMITS.deviceTtlMs) devices.delete(k)
  for (const [id, p] of plugins) if (now - (p.lastSeen || 0) > LIMITS.pluginTtlMs) removePlugin(id)
}
const PAIRING_TTL_MS = 10 * 60 * 1000
const MAX_BODY = 16 * 1024
const MAX_VOICE_BODY = 2 * 1024 * 1024
const MAX_AUDIO_BYTES = 1536 * 1024
const APPROVAL_TTL_MS = 5 * 60 * 1000

const enc = new TextEncoder()
async function hash(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(s))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const newToken = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
const newId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const newCode = () => String(Math.floor(Math.random() * 1000000)).padStart(6, '0')
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

async function readJson(req, maxBody = MAX_BODY) {
  const text = await req.text()
  if (text.length > maxBody) throw Object.assign(new Error('payload_too_large'), { status: 413 })
  return text ? JSON.parse(text) : {}
}
const bearer = (req) => (req.headers.get('authorization') || '').replace(/^Bearer /, '')

async function pluginAuth(req) {
  const id = req.headers.get('x-plugin-id')
  const plugin = id ? plugins.get(id) : undefined
  if (!plugin) return null
  if ((await hash(bearer(req))) !== plugin.tokenHash) return null
  plugin.lastSeen = Date.now()
  return { id, plugin }
}
async function deviceAuth(req) {
  const key = await hash(bearer(req))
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

const approvalView = (a) => ({ approvalId: a.approvalId, kind: a.kind, title: a.title, detail: a.detail, options: a.options, expiresAt: a.expiresAt, expiresInMs: Math.max(0, a.expiresAt - Date.now()) })
function wakeApproval(a) { for (const r of a.waiters) r(); a.waiters.clear() }
function expireApproval(a) { if (!a.expired) { a.expired = true; wakeApproval(a) } }

export default {
  async fetch(req, env) {
    if (env) LIMITS = { ...LIMITS,
      pairRate: Number(env.PAIR_RATE_LIMIT || LIMITS.pairRate),
      pairMaxFailures: Number(env.PAIR_MAX_FAILURES || LIMITS.pairMaxFailures),
      registerRate: Number(env.REGISTER_RATE_LIMIT || LIMITS.registerRate),
      maxPlugins: Number(env.MAX_PLUGINS || LIMITS.maxPlugins),
      pluginTtlMs: Number(env.PLUGIN_TTL_MS || LIMITS.pluginTtlMs),
      deviceTtlMs: Number(env.DEVICE_TTL_MS || LIMITS.deviceTtlMs),
      voiceRate: Number(env.VOICE_RATE_LIMIT || LIMITS.voiceRate) }
    const url = new URL(req.url)
    const ip = clientIp(req)
    try {
      if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true })

      if (req.method === 'POST' && url.pathname === '/v1/plugin/register') {
        if (bucketLimited('register:' + ip, LIMITS.registerRate, 3600 * 1000)) return json(429, { ok: false, error: 'register_rate_limited' })
        sweep()
        if (plugins.size >= LIMITS.maxPlugins) return json(503, { ok: false, error: 'relay_full' })
        await readJson(req)
        const pluginId = newId()
        const pluginToken = newToken()
        const plugin = { tokenHash: await hash(pluginToken), queue: [], waiters: new Set(), pairingCode: '', pairingExpiresAt: 0, pairingFailures: 0, lastSeen: Date.now() }
        plugins.set(pluginId, plugin)
        return json(200, { ok: true, pluginId, pluginToken, ...issuePairing(plugin) })
      }

      if (req.method === 'POST' && url.pathname === '/v1/plugin/pairing/refresh') {
        const auth = await pluginAuth(req)
        if (!auth) return json(401, { ok: false, error: 'unauthorized' })
        await readJson(req)
        return json(200, { ok: true, ...issuePairing(auth.plugin) })
      }

      if (req.method === 'POST' && url.pathname === '/v1/watch/pair') {
        if (bucketLimited('pair:' + ip, LIMITS.pairRate, 60000)) return json(429, { ok: false, error: 'pair_rate_limited' })
        const body = await readJson(req)
        const now = Date.now()
        for (const [pluginId, plugin] of plugins) {
          if (plugin.pairingCode && plugin.pairingCode === String(body.code || '') && now < plugin.pairingExpiresAt) {
            plugin.pairingCode = ''
            plugin.pairingFailures = 0
            const deviceToken = newToken()
            devices.set(await hash(deviceToken), { pluginId, lastSeen: now })
            return json(200, { ok: true, deviceToken, pluginId })
          }
        }
        // Failed guess counts against every live code; void after max failures.
        // Response stays invalid_or_expired_code so existence is not leaked.
        for (const plugin of plugins.values()) {
          if (plugin.pairingCode && now < plugin.pairingExpiresAt) {
            plugin.pairingFailures = (plugin.pairingFailures || 0) + 1
            if (plugin.pairingFailures >= LIMITS.pairMaxFailures) { plugin.pairingCode = ''; plugin.pairingFailures = 0 }
          }
        }
        return json(404, { ok: false, error: 'invalid_or_expired_code' })
      }

      if (req.method === 'POST' && url.pathname === '/v1/watch/command') {
        const device = await deviceAuth(req)
        if (!device) return json(401, { ok: false, error: 'unauthorized' })
        const body = await readJson(req)
        const text = String(body.text || '').trim().slice(0, 2000)
        if (!text) return json(400, { ok: false, error: 'empty_text' })
        const plugin = plugins.get(device.pluginId)
        if (!plugin) return json(410, { ok: false, error: 'plugin_gone_repair_needed' })
        const taskId = newId()
        const now = Date.now()
        tasks.set(taskId, { pluginId: device.pluginId, status: 'queued', result: '', createdAt: now, updatedAt: now })
        plugin.queue.push({ taskId, text, createdAt: now })
        for (const resolve of plugin.waiters) resolve()
        plugin.waiters.clear()
        return json(200, { ok: true, taskId, status: 'queued' })
      }


      if (req.method === 'POST' && url.pathname === '/v1/watch/voice') {
        const device = await deviceAuth(req)
        if (!device) return json(401, { ok: false, error: 'unauthorized' })
        const body = await readJson(req, MAX_VOICE_BODY)
        const format = String(body.format || '')
        if (!['wav', 'opus'].includes(format)) return json(400, { ok: false, error: 'invalid_format' })
        const audioBase64 = String(body.audioBase64 || '')
        if (!audioBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) return json(400, { ok: false, error: 'invalid_audio' })
        let decodedLen = 0
        try { decodedLen = atob(audioBase64).length } catch { return json(400, { ok: false, error: 'invalid_audio' }) }
        if (!decodedLen) return json(400, { ok: false, error: 'invalid_audio' })
        if (decodedLen > MAX_AUDIO_BYTES) return json(413, { ok: false, error: 'audio_too_large' })
        const plugin = plugins.get(device.pluginId)
        if (!plugin) return json(410, { ok: false, error: 'plugin_gone_repair_needed' })
        if (plugin.queue.length >= 20) return json(429, { ok: false, error: 'queue_full' })
        for (const t of tasks.values()) {
          if (t.voice && t.deviceKey === device.deviceKey && ['queued', 'running', 'waiting_approval'].includes(t.status)) {
            return json(429, { ok: false, error: 'voice_in_progress' })
          }
        }
        if (bucketLimited('voice:' + device.deviceKey, LIMITS.voiceRate, 60000)) return json(429, { ok: false, error: 'voice_rate_limited' })
        const taskId = newId()
        const now = Date.now()
        const durationMs = Math.min(Math.max(Number(body.durationMs) || 0, 0), 120000)
        tasks.set(taskId, { pluginId: device.pluginId, status: 'queued', result: '', createdAt: now, updatedAt: now, voice: true, deviceKey: device.deviceKey })
        plugin.queue.push({ taskId, text: '', voice: { format, audioBase64, durationMs }, createdAt: now })
        for (const resolve of plugin.waiters) resolve()
        plugin.waiters.clear()
        return json(200, { ok: true, taskId, status: 'queued' })
      }

      if (req.method === 'GET' && url.pathname === '/v1/plugin/poll') {
        const auth = await pluginAuth(req)
        if (!auth) return json(401, { ok: false, error: 'unauthorized' })
        const waitS = Math.min(Math.max(Number(url.searchParams.get('wait') || 0), 0), 25)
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
        return json(200, { ok: true, commands })
      }

      if (req.method === 'POST' && url.pathname === '/v1/plugin/result') {
        const auth = await pluginAuth(req)
        if (!auth) return json(401, { ok: false, error: 'unauthorized' })
        const body = await readJson(req)
        const task = tasks.get(String(body.taskId || ''))
        if (!task || task.pluginId !== auth.id) return json(404, { ok: false, error: 'task_not_found' })
        task.status = ['running', 'done', 'error'].includes(body.status) ? body.status : 'done'
        if (typeof body.result === 'string') task.result = body.result.slice(0, 4000)
        if (typeof body.transcript === 'string') task.transcript = body.transcript.slice(0, 2000)
        task.updatedAt = Date.now()
        if (task.status === 'done' || task.status === 'error') {
          for (const [aid, a] of approvals) if (a.taskId === String(body.taskId || '')) { wakeApproval(a); approvals.delete(aid) }
          task.approvalId = ''
        }
        return json(200, { ok: true })
      }

      if (req.method === 'POST' && url.pathname === '/v1/plugin/approval') {
        const auth = await pluginAuth(req)
        if (!auth) return json(401, { ok: false, error: 'unauthorized' })
        const body = await readJson(req)
        const taskId = String(body.taskId || '')
        const approvalId = String(body.approvalId || '')
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(approvalId)) return json(400, { ok: false, error: 'invalid_approval_id' })
        const task = tasks.get(taskId)
        if (!task || task.pluginId !== auth.id) return json(404, { ok: false, error: 'task_not_found' })
        if (task.status === 'done' || task.status === 'error') return json(409, { ok: false, error: 'task_finished' })
        const existing = approvals.get(approvalId)
        if (existing) {
          if (existing.pluginId !== auth.id || existing.taskId !== taskId) return json(409, { ok: false, error: 'approval_id_conflict' })
          return json(200, { ok: true, approvalId, expiresAt: existing.expiresAt })
        }
        const kind = body.kind === 'question' ? 'question' : 'approval'
        const options = Array.isArray(body.options) ? body.options.slice(0, 8).map((o) => ({
          id: String((o && o.id) || '').slice(0, 64), label: String((o && o.label) || '').slice(0, 100),
        })).filter((o) => o.id && o.label) : []
        if (kind === 'question' && options.length === 0) return json(400, { ok: false, error: 'options_required' })
        const now = Date.now()
        const a = { approvalId, taskId, pluginId: auth.id, kind, title: String(body.title || '').slice(0, 200), detail: String(body.detail || '').slice(0, 2000), options, decision: '', expired: false, createdAt: now, expiresAt: now + APPROVAL_TTL_MS, waiters: new Set() }
        approvals.set(approvalId, a)
        task.status = 'waiting_approval'; task.approvalId = approvalId; task.updatedAt = now
        return json(200, { ok: true, approvalId, expiresAt: a.expiresAt })
      }

      if (req.method === 'POST' && url.pathname === '/v1/watch/approval') {
        const device = await deviceAuth(req)
        if (!device) return json(401, { ok: false, error: 'unauthorized' })
        const body = await readJson(req)
        const a = approvals.get(String(body.approvalId || ''))
        if (!a || a.taskId !== String(body.taskId || '')) return json(404, { ok: false, error: 'approval_not_found' })
        const task = tasks.get(a.taskId)
        if (!task || task.pluginId !== device.pluginId || a.pluginId !== device.pluginId) return json(403, { ok: false, error: 'forbidden' })
        if (a.decision) return json(200, { ok: true, decision: a.decision })
        if (Date.now() > a.expiresAt) { expireApproval(a); return json(410, { ok: false, error: 'approval_expired' }) }
        const decision = String(body.decision || '').slice(0, 64)
        const valid = a.kind === 'approval' ? (decision === 'approve' || decision === 'reject') : a.options.some((o) => o.id === decision)
        if (!valid) return json(400, { ok: false, error: 'invalid_decision' })
        a.decision = decision; a.decidedAt = Date.now()
        task.status = 'running'; task.updatedAt = Date.now()
        wakeApproval(a)
        return json(200, { ok: true, decision })
      }

      const am = url.pathname.match(/^\/v1\/plugin\/approval\/([A-Za-z0-9_-]+)$/)
      if (req.method === 'GET' && am) {
        const auth = await pluginAuth(req)
        if (!auth) return json(401, { ok: false, error: 'unauthorized' })
        const a = approvals.get(am[1])
        if (!a || a.pluginId !== auth.id) return json(200, { ok: true, expired: true })
        const waitS = Math.min(Math.max(Number(url.searchParams.get('wait') || 0), 0), 25)
        if (!a.decision && Date.now() <= a.expiresAt && waitS > 0) {
          const waitMs = Math.min(waitS * 1000, Math.max(0, a.expiresAt - Date.now()))
          await new Promise((resolve) => { const timer = setTimeout(resolve, waitMs); a.waiters.add(() => { clearTimeout(timer); resolve() }) })
        }
        if (a.decision) return json(200, { ok: true, decision: a.decision })
        if (Date.now() > a.expiresAt) { expireApproval(a); return json(200, { ok: true, expired: true }) }
        return json(200, { ok: true, pending: true })
      }

      const m = url.pathname.match(/^\/v1\/watch\/task\/([A-Za-z0-9_-]+)$/)
      if (req.method === 'GET' && m) {
        const device = await deviceAuth(req)
        if (!device) return json(401, { ok: false, error: 'unauthorized' })
        const task = tasks.get(m[1])
        if (!task || task.pluginId !== device.pluginId) return json(404, { ok: false, error: 'task_not_found' })
        const out = { ok: true, taskId: m[1], status: task.status, result: task.result, updatedAt: task.updatedAt }
        if (task.transcript) out.transcript = task.transcript
        if (task.status === 'waiting_approval' && task.approvalId) {
          const a = approvals.get(task.approvalId)
          if (a && !a.decision && Date.now() <= a.expiresAt) out.approval = approvalView(a)
          else if (a && !a.decision) { expireApproval(a); task.status = 'running'; task.updatedAt = Date.now(); out.status = 'running'; out.approvalExpired = true }
        }
        return json(200, out)
      }

      return json(404, { ok: false, error: 'not_found' })
    } catch (err) {
      return json(err.status || 500, { ok: false, error: err.message || 'internal' })
    }
  },
}
