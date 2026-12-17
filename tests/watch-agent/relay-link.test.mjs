import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import {
  DEFAULT_RELAY_URLS,
  MAX_RESULT_CHARS,
  RelayLinkError,
  backoffDelay,
  createRelayLink,
  createRelayTransport,
  normalizeRelayUrls,
  truncateForWatch,
} from '../../lib/relay-link.js'

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

async function waitFor(predicate, message = 'condition', timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await wait(5)
  }
  throw new Error(`Timed out waiting for ${message}`)
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  return text.length === 0 ? undefined : JSON.parse(text)
}

async function startRelay(handler) {
  const server = http.createServer(async (request, response) => {
    try {
      const body = await readBody(request)
      await handler({
        method: request.method,
        url: new URL(request.url, 'http://relay.local'),
        headers: request.headers,
        body,
      }, response)
    } catch (error) {
      if (!response.headersSent) json(response, 500, { ok: false, error: String(error) })
      else response.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function authorized(request, expected) {
  return request.headers.authorization === `Bearer ${expected.token}`
    && request.headers['x-plugin-id'] === expected.pluginId
}

function assertNoSecret(value, secret, message) {
  assert.equal(JSON.stringify(value).includes(secret), false, message)
}

test('configuration, backoff, and UTF-16-safe truncation helpers', () => {
  assert.deepEqual(normalizeRelayUrls(undefined), [...DEFAULT_RELAY_URLS])
  assert.deepEqual(
    normalizeRelayUrls([' https://a.example/// ', 'https://a.example', 'http://b.example/base/']),
    ['https://a.example', 'http://b.example/base'],
  )
  assert.throws(() => normalizeRelayUrls([]), /非空/)
  assert.throws(() => normalizeRelayUrls(['ftp://a.example']), /http\/https/)
  assert.throws(() => normalizeRelayUrls(['https://user:pass@a.example']), /账号或密码/)
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map(n => backoffDelay(n)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000],
  )
  assert.equal(backoffDelay(5, 15, 60), 60)

  const long = '汉'.repeat(2500)
  const bounded = truncateForWatch(long)
  assert.equal(bounded.truncated, true)
  assert.equal(bounded.text.length, MAX_RESULT_CHARS)
  assert.equal(bounded.originalChars, 2500)
  assert.equal(bounded.text.endsWith('…'), true)

  const emoji = '😀'.repeat(1500)
  const emojiBounded = truncateForWatch(emoji)
  assert.equal(emojiBounded.text.length <= 2000, true)
  assert.equal(emojiBounded.text.length >= 1998, true)
  assert.equal(emojiBounded.text.endsWith('…'), true)
  assert.equal(Array.from(emojiBounded.text).at(-1), '…')
  assert.equal(emojiBounded.text.isWellFormed(), true)
})

test('happy path: empty poll continues immediately, running precedes execution, results are bounded and token-free', async () => {
  const seen = { registers: [], polls: [], results: [], refreshes: [], auth: [] }
  const token = 'SECRET_TOKEN_HAPPY_PATH_1234567890'
  const pluginId = 'SECRET_PLUGIN_ID_HAPPY_PATH'
  let pollCount = 0
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      assert.equal(request.method, 'POST')
      assert.deepEqual(request.body, { name: 'dsh-watch-agent' })
      seen.registers.push(Date.now())
      json(response, 200, {
        ok: true,
        pluginId,
        pluginToken: token,
        pairingCode: '111111',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      assert.equal(request.method, 'GET')
      assert.equal(request.url.searchParams.get('wait'), '25')
      assert.equal(authorized(request, { token, pluginId }), true)
      seen.auth.push({ endpoint: 'poll', ok: true })
      pollCount++
      seen.polls.push({ at: Date.now(), count: pollCount })
      if (pollCount === 1) {
        json(response, 200, { commands: [] })
        return
      }
      if (pollCount === 2) {
        json(response, 200, {
          commands: [
            { taskId: 'task-long', text: '请返回长结果', createdAt: Date.now() },
            { taskId: 'task-error', text: '请触发错误', createdAt: Date.now() },
          ],
        })
        return
      }
      await wait(20)
      if (!response.destroyed) json(response, 200, { commands: [] })
      return
    }
    if (request.url.pathname === '/v1/plugin/result') {
      assert.equal(request.method, 'POST')
      assert.equal(authorized(request, { token, pluginId }), true)
      seen.results.push({ ...request.body, at: Date.now() })
      json(response, 200, { ok: true })
      return
    }
    if (request.url.pathname === '/v1/plugin/pairing/refresh') {
      assert.equal(request.method, 'POST')
      assert.equal(authorized(request, { token, pluginId }), true)
      seen.refreshes.push(request.body)
      json(response, 200, { ok: true, pairingCode: '222222', pairingExpiresAt: Date.now() + 600000 })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })

  const logs = []
  const order = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    log: (event, data) => logs.push({ event, data }),
    onCommand: async command => {
      order.push(`start:${command.taskId}`)
      assert.equal(seen.results.some(item => item.taskId === command.taskId && item.status === 'running'), true)
      assert.equal(seen.results.some(item => item.taskId === command.taskId && item.status !== 'running'), false)
      if (command.taskId === 'task-error') throw new Error('simulated execution failure')
      await wait(5)
      return { status: 'done', result: `长回复${'内容'.repeat(1400)}` }
    },
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().tasks.some(task => task.taskId === 'task-error' && task.delivery === 'delivered'), 'both tasks delivered')
    await waitFor(() => link.getSnapshot().connected, 'online snapshot')

    const snap = link.getSnapshot()
    assert.equal(snap.registrationCount, 1)
    assert.equal(snap.pairingCode, '111111')
    assert.equal(snap.tasks.length, 2)
    const longTask = snap.tasks.find(task => task.taskId === 'task-long')
    assert.equal(longTask.status, 'done')
    assert.equal(longTask.truncated, true)
    assert.equal(longTask.resultChars, 2000)
    const errorTask = snap.tasks.find(task => task.taskId === 'task-error')
    assert.equal(errorTask.status, 'error')
    assert.equal(errorTask.resultPreview, 'simulated execution failure')

    const longResult = seen.results.find(item => item.taskId === 'task-long' && item.status === 'done')
    assert.equal(longResult.result.length, 2000)
    assert.equal(longResult.result.endsWith('…'), true)
    const errorResult = seen.results.find(item => item.taskId === 'task-error' && item.status === 'error')
    assert.equal(errorResult.result, 'simulated execution failure')
    assert.equal(seen.results.filter(item => item.taskId === 'task-long').length, 2)
    assert.equal(seen.results.filter(item => item.taskId === 'task-error').length, 2)
    assert.equal(seen.results.findIndex(item => item.taskId === 'task-long' && item.status === 'running') < seen.results.findIndex(item => item.taskId === 'task-long' && item.status === 'done'), true)
    assert.deepEqual(order, ['start:task-long', 'start:task-error'])

    // Poll 1 was empty, and poll 2 happened immediately without a backoff sleep.
    assert.equal(seen.polls[0].count, 1)
    assert.equal(seen.polls[1].count, 2)
    assert.equal(seen.polls[1].at - seen.polls[0].at < 150, true)

    const refreshed = await link.refreshPairing()
    assert.equal(refreshed.pairingCode, '222222')
    assert.equal(link.getSnapshot().pairingCode, '222222')
    assert.equal(seen.refreshes.length >= 1, true)

    assertNoSecret(snap, token, 'snapshot leaked token')
    assertNoSecret(snap, pluginId, 'snapshot leaked pluginId')
    assertNoSecret(logs, token, 'logs leaked token')
    assertNoSecret(logs, pluginId, 'logs leaked pluginId')
    assert.equal(logs.some(item => item.event === 'task_completed' && item.data.truncated === true), true)
    assert.equal(logs.some(item => item.event === 'result_delivered'), true)
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
  assert.equal(link.getSnapshot().phase, 'stopped')
})

test('poll 401 invalidates credentials, waits, re-registers, and shows the new pairing code', async () => {
  const seen = { registers: [], polls: [], results: [] }
  const firstToken = 'TOKEN_FIRST_EPOCH_123'
  const secondToken = 'TOKEN_SECOND_EPOCH_456'
  const firstId = 'ID_FIRST_EPOCH'
  const secondId = 'ID_SECOND_EPOCH'
  let pollCount = 0
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      seen.registers.push(Date.now())
      const first = seen.registers.length === 1
      json(response, 200, {
        ok: true,
        pluginId: first ? firstId : secondId,
        pluginToken: first ? firstToken : secondToken,
        pairingCode: first ? '111111' : '222222',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      pollCount++
      if (authorized(request, { token: firstToken, pluginId: firstId })) {
        seen.polls.push({ at: Date.now(), token: firstToken })
        json(response, 401, { ok: false, error: 'unauthorized' })
        return
      }
      assert.equal(authorized(request, { token: secondToken, pluginId: secondId }), true)
      seen.polls.push({ at: Date.now(), token: secondToken })
      if (pollCount === 2) {
        json(response, 200, { commands: [{ taskId: 'after-401', text: 'ping', createdAt: Date.now() }] })
      } else {
        await wait(20)
        if (!response.destroyed) json(response, 200, { commands: [] })
      }
      return
    }
    if (request.url.pathname === '/v1/plugin/result') {
      assert.equal(authorized(request, { token: secondToken, pluginId: secondId }), true)
      seen.results.push(request.body)
      json(response, 200, { ok: true })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })

  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    backoffBaseMs: 40,
    backoffMaxMs: 160,
    log: (event, data) => logs.push({ event, data }),
    onCommand: async () => ({ status: 'done', result: 'pong' }),
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().tasks.some(task => task.taskId === 'after-401' && task.delivery === 'delivered'), 'task after re-register')
    assert.equal(seen.registers.length, 2)
    assert.equal(seen.polls[0].token, firstToken)
    assert.equal(seen.polls[1].token, secondToken)
    assert.equal(seen.polls[1].at - seen.polls[0].at >= 28, true, 'first 401 must wait about 1s scaled base')
    assert.equal(link.getSnapshot().pairingCode, '222222')
    const registered = logs.filter(item => item.event === 'pairing_issued')
    assert.deepEqual(registered.map(item => item.data.pairingCode), ['111111', '222222'])
    assert.equal(logs.some(item => item.event === 'auth_rejected' && item.data.status === 401), true)
    assert.equal(logs.some(item => item.event === 'auth_invalidated'), true)
    assert.equal(seen.results.filter(item => item.taskId === 'after-401').length, 2)
    assertNoSecret(logs, firstToken, 'logs leaked first token')
    assertNoSecret(logs, secondToken, 'logs leaked second token')
    assertNoSecret(link.getSnapshot(), secondToken, 'snapshot leaked second token')
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
})

test('register 401 is retried with backoff and recovers without crashing', async () => {
  let attempts = 0
  const times = []
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      attempts++
      times.push(Date.now())
      if (attempts < 3) {
        json(response, 401, { ok: false, error: 'unauthorized' })
        return
      }
      json(response, 200, {
        ok: true,
        pluginId: 'reg-retry-id',
        pluginToken: 'REG_RETRY_TOKEN_NOT_LOGGED',
        pairingCode: '333333',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      await wait(20)
      if (!response.destroyed) json(response, 200, { commands: [] })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    backoffBaseMs: 30,
    backoffMaxMs: 120,
    log: (event, data) => logs.push({ event, data }),
    onCommand: async () => ({ status: 'done', result: 'unused' }),
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().pairingCode === '333333', 'recovered registration')
    assert.equal(attempts, 3)
    assert.equal(times[1] - times[0] >= 20, true)
    assert.equal(times[2] - times[1] >= 45, true)
    assert.equal(logs.filter(item => item.event === 'register_rejected').length, 2)
    assert.equal(logs.some(item => item.event === 'link_crashed'), false)
    assertNoSecret(logs, 'REG_RETRY_TOKEN_NOT_LOGGED', 'register token leaked')
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
})

test('repeated poll 401 grows backoff and does not hot-loop', async () => {
  const registerTimes = []
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      registerTimes.push(Date.now())
      const n = registerTimes.length
      json(response, 200, {
        ok: true,
        pluginId: `id-${n}`,
        pluginToken: `TOKEN-EPOCH-${n}`,
        pairingCode: String(100000 + n),
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      json(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    backoffBaseMs: 35,
    backoffMaxMs: 140,
    onCommand: async () => ({ status: 'done', result: 'unused' }),
  })
  const running = link.start(abort.signal)
  try {
    await wait(360)
    abort.abort()
    await running
    // Expected cadence is 0, 35, 105, 245ms (the cap is reached after that).
    // A hot loop would make hundreds of registrations in this window.
    assert.equal(registerTimes.length >= 3 && registerTimes.length <= 7, true,
      `unexpected registration count ${registerTimes.length}`)
    assert.equal(registerTimes[1] - registerTimes[0] >= 22, true)
    assert.equal(registerTimes[2] - registerTimes[1] >= 48, true)
    assert.equal(link.getSnapshot().phase, 'stopped')
  } finally {
    if (!abort.signal.aborted) abort.abort()
    await running
    await relay.close()
  }
})

test('three failed polls fail over to a backup relay, register there, and show its code', async () => {
  const primary = { polls: 0, registers: 0 }
  const backup = { polls: 0, registers: 0 }
  const primaryRelay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      primary.registers++
      json(response, 200, {
        ok: true,
        pluginId: 'primary-id',
        pluginToken: 'PRIMARY_SECRET_TOKEN',
        pairingCode: '444444',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      primary.polls++
      json(response, 503, { ok: false, error: 'unavailable' })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const backupRelay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      backup.registers++
      json(response, 200, {
        ok: true,
        pluginId: 'backup-id',
        pluginToken: 'BACKUP_SECRET_TOKEN',
        pairingCode: '555555',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      backup.polls++
      await wait(20)
      if (!response.destroyed) json(response, 200, { commands: [] })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [primaryRelay.baseUrl, backupRelay.baseUrl],
    backoffBaseMs: 15,
    backoffMaxMs: 60,
    failoverAfter: 3,
    log: (event, data) => logs.push({ event, data }),
    onCommand: async () => ({ status: 'done', result: 'unused' }),
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().relayUrl === backupRelay.baseUrl && link.getSnapshot().pairingCode === '555555', 'backup registration')
    assert.equal(primary.polls, 3)
    assert.equal(primary.registers, 1)
    assert.equal(backup.registers, 1)
    assert.equal(logs.filter(item => item.event === 'poll_failed').length, 3)
    const switched = logs.filter(item => item.event === 'relay_switched')
    assert.equal(switched.length, 1)
    assert.equal(switched[0].data.from, primaryRelay.baseUrl)
    assert.equal(switched[0].data.to, backupRelay.baseUrl)
    assertNoSecret(logs, 'PRIMARY_SECRET_TOKEN', 'primary token leaked')
    assertNoSecret(logs, 'BACKUP_SECRET_TOKEN', 'backup token leaked')
  } finally {
    abort.abort()
    await running
    await primaryRelay.close()
    await backupRelay.close()
  }
})

test('final result delivery retries transient 5xx with backoff before succeeding', async () => {
  const resultAttempts = []
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      json(response, 200, {
        ok: true,
        pluginId: 'result-retry-id',
        pluginToken: 'RESULT_RETRY_SECRET_TOKEN',
        pairingCode: '666666',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      if (!resultAttempts.some(item => item.status === 'running')) {
        json(response, 200, { commands: [{ taskId: 'retry-task', text: 'retry me', createdAt: Date.now() }] })
      } else {
        await wait(20)
        if (!response.destroyed) json(response, 200, { commands: [] })
      }
      return
    }
    if (request.url.pathname === '/v1/plugin/result') {
      resultAttempts.push({ ...request.body, at: Date.now() })
      if (request.body.status === 'done' && resultAttempts.filter(item => item.status === 'done').length < 3) {
        json(response, 503, { ok: false, error: 'unavailable' })
      } else {
        json(response, 200, { ok: true })
      }
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    backoffBaseMs: 20,
    backoffMaxMs: 80,
    log: (event, data) => logs.push({ event, data }),
    onCommand: async () => ({ status: 'done', result: '最终答复' }),
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().tasks.some(task => task.taskId === 'retry-task' && task.delivery === 'delivered'), 'retry task delivered')
    const doneAttempts = resultAttempts.filter(item => item.status === 'done')
    assert.equal(doneAttempts.length, 3)
    assert.equal(doneAttempts[2].result, '最终答复')
    assert.equal(doneAttempts[1].at - doneAttempts[0].at >= 12, true)
    assert.equal(doneAttempts[2].at - doneAttempts[1].at >= 24, true)
    assert.equal(logs.filter(item => item.event === 'result_post_failed').length, 2)
    assert.equal(logs.some(item => item.event === 'result_not_delivered'), false)
    assertNoSecret(logs, 'RESULT_RETRY_SECRET_TOKEN', 'result retry token leaked')
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
})

test('refresh 401 invalidates the token and triggers a new registration with a new code', async () => {
  let registerCount = 0
  let pollCount = 0
  const relay = await startRelay(async (request, response) => {
    if (request.url.pathname === '/v1/plugin/register') {
      registerCount++
      json(response, 200, {
        ok: true,
        pluginId: `refresh-id-${registerCount}`,
        pluginToken: `REFRESH_SECRET_${registerCount}`,
        pairingCode: registerCount === 1 ? '777777' : '888888',
        pairingExpiresAt: Date.now() + 600000,
      })
      return
    }
    if (request.url.pathname === '/v1/plugin/poll') {
      pollCount++
      if (pollCount === 1) json(response, 200, { commands: [] })
      else {
        await wait(20)
        if (!response.destroyed) json(response, 200, { commands: [] })
      }
      return
    }
    if (request.url.pathname === '/v1/plugin/pairing/refresh') {
      json(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    json(response, 404, { ok: false, error: 'not_found' })
  })
  const logs = []
  const abort = new AbortController()
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    backoffBaseMs: 25,
    backoffMaxMs: 100,
    log: (event, data) => logs.push({ event, data }),
    onCommand: async () => ({ status: 'done', result: 'unused' }),
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().pairingCode === '777777', 'first code')
    let failed
    try {
      await link.refreshPairing()
    } catch (error) {
      failed = error
    }
    assert.equal(failed instanceof RelayLinkError, true)
    assert.equal(failed.code, 'unauthorized')
    await waitFor(() => link.getSnapshot().pairingCode === '888888', 'new code after refresh 401')
    assert.equal(registerCount, 2)
    assert.equal(logs.some(item => item.event === 'auth_rejected' && item.data.source === 'refresh'), true)
    assertNoSecret(logs, 'REFRESH_SECRET_1', 'refresh epoch one token leaked')
    assertNoSecret(logs, 'REFRESH_SECRET_2', 'refresh epoch two token leaked')
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
})

test('refresh before registration returns a controlled not_registered error', async () => {
  const link = createRelayLink({
    relayUrls: ['http://127.0.0.1:1'],
    onCommand: async () => ({ status: 'done', result: 'unused' }),
  })
  await assert.rejects(() => link.refreshPairing(), error => error instanceof RelayLinkError && error.code === 'not_registered')
})

test('transport adds both auth headers and sanitizes an HTTP error without returning token in the message', async () => {
  let seenHeaders
  const relay = await startRelay(async (request, response) => {
    seenHeaders = { ...request.headers }
    json(response, 401, { ok: false, error: 'unauthorized', echo: 'SECRET_SHOULD_NOT_APPEAR' })
  })
  try {
    const transport = createRelayTransport()
    let error
    try {
      await transport.poll({ baseUrl: relay.baseUrl, pluginId: 'id-for-header', token: 'TOKEN_FOR_HEADER_ONLY' })
    } catch (caught) {
      error = caught
    }
    assert.equal(error.status, 401)
    assert.equal(seenHeaders.authorization, 'Bearer TOKEN_FOR_HEADER_ONLY')
    assert.equal(seenHeaders['x-plugin-id'], 'id-for-header')
    assert.equal(String(error.message).includes('TOKEN_FOR_HEADER_ONLY'), false)
    assert.equal(String(error.message).includes('SECRET_SHOULD_NOT_APPEAR'), false)
  } finally {
    await relay.close()
  }
})

