// Minimal loader test for plugin/client.js without a browser.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'plugin', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')

let loadedId = null
let factory = null
const window = {
  __ModuleLoader__: {
    load(entry) {
      loadedId = entry.id
      factory = entry.factory
    },
  },
}

const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useState: (initial) => [initial, () => {}],
}

const requireStub = (name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
}

new Function('window', 'require', source)(window, requireStub)
assert.equal(loadedId, 'dsh-unseal')
assert.equal(typeof factory, 'function')
const mod = factory(requireStub)
assert.equal(mod.name, 'dsh-unseal')
assert.deepEqual(mod.inject, ['slots'])
assert.equal(typeof mod.apply, 'function')
assert.equal(typeof mod.UnsealMenu, 'function')
assert.equal(typeof mod.UnsealPanel, 'function')

let registered = null
let injectedSlot = null
const ctx = {
  effect: (fn) => fn(),
  slots: {
    inject(name, callback) {
      injectedSlot = name
      return callback()
    },
    register(definition, component) {
      registered = { definition, component }
      return () => {}
    },
  },
}
mod.apply(ctx)
assert.equal(injectedSlot, 'conversation.input.right')
assert.equal(registered.definition.name, 'conversation.input.right')
assert.equal(registered.definition.id, 'dsh-unseal')
assert.equal(registered.definition.order, 75)
assert.equal(typeof registered.definition.inject, 'function')
assert.deepEqual(registered.definition.inject('session-x'), { unsealSessionId: 'session-x' })
assert.equal(registered.component, mod.UnsealMenu)

// No-session props must render nothing without issuing requests.
const rendered = mod.UnsealMenu({ session: { sessionId: '' } })
assert.equal(rendered, null)

// Compact trigger abbreviations: FL/AL/AM/FM.
assert.equal(mod.__modeAbbr('force-low', 'medium'), 'FL')
assert.equal(mod.__modeAbbr('auto', 'low'), 'AL')
assert.equal(mod.__modeAbbr('auto', 'medium'), 'AM')
assert.equal(mod.__modeAbbr('force-medium', 'low'), 'FM')

console.log('CLIENT SELFTEST PASSED')
