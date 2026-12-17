import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createRelayLink } from '../../lib/relay-link.js'
import {
  approvalOutcome,
  buildApprovalForward,
  buildQuestionForward,
  resolveQuestionChoice,
} from '../../lib/watch-approval.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, message = 'condition', timeoutMs = 2500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await wait(5)
  }
  throw new Error(`Timed out waiting for ${message}`)
}

function reply(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

async function startRelay(behavior) {
  const seen = { approvals: [], waits: [], results: [], posts: [] }
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : undefined
    const url = new URL(request.url, 'http://relay.test')
    const id = 'approval-test-id'
    const token = 'APPROVAL_TEST_SECRET_TOKEN'
    if (url.pathname === '/v1/plugin/register') {
      reply(response, 200, { ok: true, pluginId: 'approval-test-plugin', pluginToken: token, pairingCode: '123456', pairingExpiresAt: Date.now() + 600000 })
      return
    }
    if (url.pathname === '/v1/plugin/poll') {
      seen.posts.push('poll')
      if (seen.posts.filter(item => item === 'poll').length === 1) {
        reply(response, 200, { commands: [{ taskId: 'task-approval', text: 'needs interaction', createdAt: Date.now() }] })
      } else {
        await wait(15)
        if (!response.destroyed) reply(response, 200, { commands: [] })
      }
      return
    }
    if (url.pathname === '/v1/plugin/result') {
      seen.results.push(body)
      reply(response, 200, { ok: true })
      return
    }
    if (url.pathname === '/v1/plugin/approval' && request.method === 'POST') {
      assert.equal(request.headers.authorization, `Bearer ${token}`)
      assert.equal(request.headers['x-plugin-id'], 'approval-test-plugin')
      seen.approvals.push(body)
      if (behavior.postStatus && behavior.postStatus !== 200) {
        reply(response, behavior.postStatus, { ok: false, error: 'unsupported' })
      } else {
        reply(response, 200, { ok: true })
      }
      return
    }
    if (url.pathname.startsWith('/v1/plugin/approval/') && request.method === 'GET') {
      assert.equal(request.headers.authorization, `Bearer ${token}`)
      assert.equal(url.searchParams.get('wait'), '25')
      seen.waits.push({ id: decodeURIComponent(url.pathname.split('/').pop()), at: Date.now() })
      const next = behavior.replies.shift()
      if (next) reply(response, 200, next)
      else {
        await wait(20)
        if (!response.destroyed) reply(response, 200, { pending: true })
      }
      return
    }
    reply(response, 404, { ok: false, error: 'not_found' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    seen,
    token: 'APPROVAL_TEST_SECRET_TOKEN',
    close: async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) },
  }
}

async function runScenario(behavior, request, signal = undefined) {
  const relay = await startRelay(behavior)
  const logs = []
  const abort = new AbortController()
  let outcome
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    log: (event, data) => logs.push({ event, data }),
    onCommand: async (_command, { requestApproval, signal: taskSignal }) => {
      outcome = await requestApproval(request, signal ?? taskSignal)
      if (outcome.outcome === 'approve') return { status: 'done', result: 'approved' }
      if (outcome.outcome === 'option') return { status: 'done', result: `option:${outcome.decision}` }
      return { status: 'error', result: `not-approved:${outcome.outcome}` }
    },
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => link.getSnapshot().tasks.some(task => task.taskId === 'task-approval' && task.delivery === 'delivered'))
    return { outcome, logs, seen: relay.seen, snapshot: link.getSnapshot(), relay }
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
}

test('protocol v2 approve: posts the card, keeps pending polling, then succeeds', async () => {
  const result = await runScenario(
    { replies: [{ pending: true }, { decision: 'approve' }] },
    { kind: 'approval', title: '写入工作区外文件', detail: '命令：echo test > C:\\Temp\\x' },
  )
  assert.equal(result.outcome.outcome, 'approve')
  assert.equal(result.seen.approvals.length, 1)
  const card = result.seen.approvals[0]
  assert.deepEqual(Object.keys(card).sort(), ['approvalId', 'detail', 'kind', 'taskId', 'title'])
  assert.equal(card.taskId, 'task-approval')
  assert.equal(card.kind, 'approval')
  assert.equal(card.title, '写入工作区外文件')
  assert.equal(typeof card.approvalId, 'string')
  assert.equal(result.seen.waits.length >= 2, true)
  assert.equal(result.seen.waits.every(item => item.id === card.approvalId), true)
  assert.deepEqual(result.seen.results.map(item => item.status), ['running', 'done'])
  assert.equal(result.seen.results[1].result, 'approved')
  assert.equal(result.logs.some(item => item.event === 'approval_requested' && item.data.approvalId === card.approvalId), true)
  assert.equal(result.logs.some(item => item.event === 'approval_waiting'), true)
  assert.equal(result.logs.some(item => item.event === 'approval_decision' && item.data.outcome === 'approve'), true)
  assert.equal(JSON.stringify(result.logs).includes(result.relay.token), false)
})

test('protocol v2 reject: returns rejected and still posts the final result', async () => {
  const result = await runScenario(
    { replies: [{ decision: 'reject' }] },
    { kind: 'approval', title: '删除文件', detail: '路径：D:\\Temp\\a.txt' },
  )
  assert.equal(result.outcome.outcome, 'reject')
  assert.equal(result.seen.results.at(-1).status, 'error')
  assert.equal(result.seen.results.at(-1).result, 'not-approved:reject')
  assert.equal(result.logs.some(item => item.event === 'approval_decision' && item.data.status === 'rejected'), true)
})

test('protocol v2 expired and local timeout: both fail closed as expired', async () => {
  const expired = await runScenario(
    { replies: [{ expired: true }] },
    { kind: 'approval', title: '超时测试', detail: '等待 5 分钟后过期' },
  )
  assert.equal(expired.outcome.outcome, 'expired')
  assert.equal(expired.seen.results.at(-1).status, 'error')

  const relay = await startRelay({ replies: Array.from({ length: 200 }, () => ({ pending: true })) })
  const abort = new AbortController()
  let localOutcome
  const link = createRelayLink({
    relayUrls: [relay.baseUrl],
    approvalTimeoutMs: 35,
    onCommand: async (_command, { requestApproval, signal }) => {
      localOutcome = await requestApproval({ kind: 'approval', title: '本地超时', detail: '短超时测试' }, signal)
      return { status: 'error', result: 'local-timeout' }
    },
  })
  const running = link.start(abort.signal)
  try {
    await waitFor(() => localOutcome !== undefined)
    assert.equal(localOutcome.outcome, 'expired')
    assert.equal(localOutcome.status, 'timeout')
  } finally {
    abort.abort()
    await running
    await relay.close()
  }
})

test('protocol v2 question options: posts options and returns selected option id', async () => {
  const question = {
    kind: 'question',
    title: '选择口味',
    detail: '今晚想吃什么？',
    options: [{ id: 'opt-0-0', label: '面' }, { id: 'opt-0-1', label: '饭' }],
  }
  const result = await runScenario({ replies: [{ decision: 'opt-0-1' }] }, question)
  assert.equal(result.outcome.outcome, 'option')
  assert.equal(result.outcome.decision, 'opt-0-1')
  assert.deepEqual(result.seen.approvals[0].options, question.options)
  assert.equal(result.seen.results.at(-1).status, 'done')
  assert.equal(result.seen.results.at(-1).result, 'option:opt-0-1')
  assert.equal(result.logs.some(item => item.event === 'approval_requested' && item.data.kind === 'question'), true)
})

test('protocol v2 unsupported relay (404): fail closed immediately without hanging or GET polling', async () => {
  const result = await runScenario(
    { postStatus: 404, replies: [] },
    { kind: 'approval', title: '写入工作区外文件', detail: '旧中转没有审批接口' },
  )
  assert.equal(result.outcome.outcome, 'unsupported')
  assert.equal(result.seen.waits.length, 0)
  assert.equal(result.seen.results.at(-1).status, 'error')
  assert.equal(result.logs.some(item => item.event === 'approval_decision' && item.data.status === 'unsupported'), true)
  assert.equal(result.logs.some(item => item.event === 'approval_waiting'), false)
})

test('DSH bridge payload and decision mapping helpers', () => {
  const approval = buildApprovalForward({
    toolName: 'pwsh',
    callId: 'call-1',
    reason: 'escalate sandbox to danger-full-access: write outside workspace',
    displayReason: { en: 'Escalate to full access', 'zh-CN': '写入工作区外文件' },
  }, '{"command":"Set-Content C:\\\\Temp\\\\x.txt"}')
  assert.equal(approval.kind, 'approval')
  assert.equal(approval.title, '写入工作区外文件')
  assert.match(approval.detail, /Set-Content/u)
  assert.equal(Array.from(approval.detail).length <= 200, true)
  assert.equal(approvalOutcome({ outcome: 'approve' }), 'allowed-once')
  assert.equal(approvalOutcome({ outcome: 'reject' }), 'rejected')
  assert.equal(approvalOutcome({ outcome: 'unsupported' }), 'rejected')
  assert.equal(approvalOutcome({ outcome: 'cancelled' }), 'cancelled')

  const question = {
    id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }],
  }
  const card = buildQuestionForward(question, 0)
  assert.deepEqual(card.payload.options, [{ id: 'opt-0-0', label: '继续' }, { id: 'opt-0-1', label: '停止' }])
  assert.deepEqual(resolveQuestionChoice(question, card.optionIds, { outcome: 'option', decision: 'opt-0-1' }), { id: 'q1', selected: ['停止'] })
  assert.throws(() => resolveQuestionChoice(question, card.optionIds, { outcome: 'expired' }), /超时/u)
  assert.throws(() => buildQuestionForward({ id: 'q', question: '自由回答' }), /没有可选项/u)
  assert.throws(() => buildQuestionForward({ id: 'q', question: '多选', multiSelect: true, options: [{ label: 'A' }] }), /多选题/u)
})

