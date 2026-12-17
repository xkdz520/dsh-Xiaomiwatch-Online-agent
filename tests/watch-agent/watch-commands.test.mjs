import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatModelSelection,
  parseModelRef,
  parseWatchDirective,
} from '../../lib/watch-commands.js'

test('only exact /model and /session leading commands are intercepted', () => {
  assert.deepEqual(parseWatchDirective(' normal task '), { type: 'task', text: 'normal task' })
  assert.deepEqual(parseWatchDirective('/unknown keep this'), { type: 'task', text: '/unknown keep this' })
  assert.deepEqual(parseWatchDirective('/model'), { type: 'control', command: 'model', arg: '' })
  assert.deepEqual(parseWatchDirective('/model deepseek-account/deepseek-flash'), {
    type: 'control', command: 'model', arg: 'deepseek-account/deepseek-flash',
  })
  assert.deepEqual(parseWatchDirective('/SESSION list'), {
    type: 'control', command: 'session', arg: 'list',
  })
  assert.deepEqual(parseWatchDirective('/session\ncontinue ordinary text'), {
    type: 'control', command: 'session', arg: '',
  })
  assert.deepEqual(parseWatchDirective('/modelling is not a command'), {
    type: 'task', text: '/modelling is not a command',
  })
})

test('model refs split on the first slash and reject empty parts', () => {
  assert.deepEqual(parseModelRef('deepseek-account/deepseek-flash'), {
    provider: 'deepseek-account', model: 'deepseek-flash',
  })
  assert.deepEqual(parseModelRef(' openrouter/vendor/model '), {
    provider: 'openrouter', model: 'vendor/model',
  })
  assert.equal(parseModelRef('deepseek-flash'), null)
  assert.equal(parseModelRef('/model'), null)
  assert.equal(parseModelRef('provider/'), null)
  assert.equal(formatModelSelection({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(formatModelSelection(null), '未选择')
})

