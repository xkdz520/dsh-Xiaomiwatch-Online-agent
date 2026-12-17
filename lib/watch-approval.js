/**
 * Pure translation between DSH interaction requests and relay v2 cards.
 * No network, DSH context, filesystem, or secrets are used here.
 */

/** Bound text by Unicode code points for the watch's large card display. */
export function clipWatchText(value, maxChars = 200) {
  const chars = Array.from(String(value ?? '').replace(/\r\n?/gu, '\n').trim())
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

function localizedReason(request) {
  const display = request.displayReason
  if (display && typeof display === 'object') {
    for (const key of ['zh-CN', 'zh', 'en']) {
      if (typeof display[key] === 'string' && display[key].trim()) return display[key]
    }
    for (const value of Object.values(display)) {
      if (typeof value === 'string' && value.trim()) return value
    }
  }
  return typeof request.reason === 'string' ? request.reason : ''
}

/** Build the locked relay v2 approval card from an approval/request event. */
export function buildApprovalForward(request, toolArguments = '') {
  const reason = localizedReason(request)
  const firstLine = reason.split('\n').find(line => line.trim())?.trim() ?? ''
  const title = clipWatchText(firstLine || `工具 ${request.toolName || '未知工具'} 请求批准`, 200)
  const parts = []
  if (reason && reason.trim() !== title) parts.push(reason)
  if (typeof toolArguments === 'string' && toolArguments.trim()) parts.push(`参数：${toolArguments}`)
  if (request.callId) parts.push(`调用：${request.callId}`)
  parts.push(`工具：${request.toolName || 'unknown'}`)
  return {
    kind: 'approval',
    title,
    detail: clipWatchText(parts.join('\n'), 200),
  }
}

/**
 * Build a single-select options question card. Unsupported shapes (no options
 * or multi-select) throw before any network request so the caller fails fast.
 */
export function buildQuestionForward(question, index = 0) {
  if (!Array.isArray(question?.options) || question.options.length === 0) {
    throw new Error('该 ask_user_question 没有可选项，协议 v2 只能转发带选项的问题。')
  }
  if (question.multiSelect === true) {
    throw new Error('该 ask_user_question 是多选题，协议 v2 只能回传一个选项。')
  }
  const payload = {
    kind: 'question',
    title: clipWatchText(question.header || question.question || `问题 ${index + 1}`, 200),
    detail: clipWatchText([
      question.question,
      question.detail,
    ].filter(Boolean).join('\n'), 200),
    options: question.options.map((option, optionIndex) => ({
      id: `opt-${index}-${optionIndex}`,
      label: clipWatchText(option.label, 200),
    })),
  }
  return {
    payload,
    optionIds: payload.options.map(option => option.id),
  }
}

/** Translate the relay decision result into the DSH approval outcome. */
export function approvalOutcome(result) {
  if (result?.outcome === 'approve') return 'allowed-once'
  if (result?.outcome === 'cancelled') return 'cancelled'
  return 'rejected'
}

/**
 * Translate a question card decision into DSH AskUserQuestionAnswerItem.
 * Explicit generic approve/reject also maps to an approval-intent option label
 * so both watch UI styles work with the same v2 response shape.
 */
export function resolveQuestionChoice(question, optionIds, result, index = 0) {
  const make = label => ({ id: question.id, selected: [label] })
  if (result?.outcome === 'option') {
    const optionIndex = optionIds.indexOf(result.decision)
    if (optionIndex < 0) throw new Error('手表返回了无效的选项 ID。')
    return make(question.options[optionIndex].label)
  }
  if (result?.outcome === 'approve') {
    const approved = typeof question.intent?.approve === 'string'
      ? question.intent.approve
      : question.options[0]?.label
    if (typeof approved === 'string') return make(approved)
  }
  if (result?.outcome === 'reject') {
    if (question.intent?.kind === 'approval' && typeof question.intent.reject === 'string') {
      return make(question.intent.reject)
    }
    throw new Error('手表用户拒绝回答该问题。')
  }
  if (result?.outcome === 'expired') throw new Error('等待手表回答超时，按拒绝处理。')
  if (result?.outcome === 'cancelled') throw new Error('等待手表回答已取消。')
  if (result?.outcome === 'unsupported' || result?.outcome === 'unavailable') {
    throw new Error(`手表审批通道不可用：${result.reason || '中转站暂不支持协议 v2'}`)
  }
  throw new Error(`无法识别手表回答（问题 ${index + 1}）。`)
}
