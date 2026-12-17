/**
 * Reserved watch-text directives.
 *
 * The relay protocol is fixed to {taskId,text,createdAt}, so runtime controls
 * travel as reserved leading text commands. Anything not matching /model or
 * /session is delivered to the target session unchanged.
 */
export function parseWatchDirective(text) {
  const raw = String(text ?? '').trim()
  if (!raw.startsWith('/')) return { type: 'task', text: raw }
  const firstLine = raw.split(/\r?\n/u, 1)[0].trim()
  const match = /^\/(model|session)(?:\s+([\s\S]*))?$/iu.exec(firstLine)
  if (!match) return { type: 'task', text: raw }
  return {
    type: 'control',
    command: match[1].toLowerCase(),
    arg: (match[2] ?? '').trim(),
  }
}

/** Split the first slash as provider/model; model ids may contain slashes. */
export function parseModelRef(value) {
  const raw = String(value ?? '').trim()
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash === raw.length - 1) return null
  const provider = raw.slice(0, slash).trim()
  const model = raw.slice(slash + 1).trim()
  if (!provider || !model) return null
  return { provider, model }
}

export function formatModelSelection(selection) {
  if (!selection || !selection.provider || !selection.model) return '未选择'
  return `${selection.provider}/${selection.model}`
}
