// Self-test for dsh-unseal Host controller.
// Uses real icacls operations on temporary directories under etc/ and a mock
// Cordis context (agents + workspaceRegistry + webServer).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.join(here, '..', 'plugin')
const { __internals } = await import(new URL(`file://${path.join(pluginDir, 'index.js').replace(/\\/g, '/')}`).href)
const { createController, parseIntegrityOutput, desiredLabel, canonicalPath, isInside } = __internals

const stamp = `${Date.now()}-${process.pid}`
const tmpRoot = path.join(here, `.selftest-${stamp}`)
const homeDir = path.join(tmpRoot, 'dsh-home')
const wsA = path.join(tmpRoot, 'wsA')
const wsB = path.join(tmpRoot, 'wsB')
fs.mkdirSync(wsA, { recursive: true })
fs.mkdirSync(wsB, { recursive: true })
fs.mkdirSync(homeDir, { recursive: true })

function icacls(pathToCheck) {
  return execFileSync('icacls', [pathToCheck], { encoding: 'utf8', windowsHide: true })
}
function labelOf(pathToCheck) {
  const out = icacls(pathToCheck)
  if (/Low Mandatory Level/i.test(out)) return 'low'
  if (/Medium Mandatory Level/i.test(out)) return 'medium'
  // No explicit mandatory label means the Windows default, Medium.
  return 'medium'
}

function makeMock(wsAReg, wsBReg) {
  let agents = []
  const registry = {
    list: () => [
      { id: 'wsa', path: wsA, title: 'wsA', sessionIds: ['session-a1', 'session-a2'] },
      { id: 'wsb', path: wsB, title: 'wsB', sessionIds: ['session-b1', 'session-b2'] },
    ],
  }
  const sessions = {
    get: (id) => {
      const agent = agents.find((a) => a.id === id)
      return agent ? agent.session : undefined
    },
  }
  const ctx = {
    logger: { info: (...a) => process.stdout.write(`[info] ${a.join(' ')}\n`), warn: (...a) => process.stderr.write(`[warn] ${a.join(' ')}\n`) },
    get: (name) => {
      if (name === 'agents') return { get: (id) => agents.find((a) => a.id === id), list: () => agents }
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return sessions
      if (name === 'connection') return undefined
      if (name === 'webServer') return { register: () => () => {} }
      return undefined
    },
    on: () => () => {},
    effect: (fn) => { fn() },
  }
  return {
    ctx,
    setAgents(next) { agents = next },
    addAgent(id, cwd) {
      const agent = { id, status: 'idle', session: { header: { cwd } } }
      agents.push(agent)
      return agent
    },
  }
}

async function settle(controller, waitMs = 30) {
  for (let i = 0; i < 40; i++) {
    const pending = [...controller.__entries.values()].map((entry) => entry.promise).filter(Boolean)
    if (pending.length > 0) await Promise.allSettled(pending)
    await new Promise((resolve) => setTimeout(resolve, waitMs))
    const stillRunning = [...controller.__entries.values()].some((entry) => entry.running)
    if (!stillRunning) return
  }
}

function check(label, condition, details = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${details ? `  (${details})` : ''}`)
  assert.ok(condition, `${label}${details ? `: ${details}` : ''}`)
}

try {
  // ---- pure helpers ------------------------------------------------------
  check('parse Low', parseIntegrityOutput('Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)') === 'low')
  check('parse Medium', parseIntegrityOutput('Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)') === 'medium')
  check('parse none as medium', parseIntegrityOutput('Everyone:(F)') === 'medium')
  check('desired force-low', desiredLabel('force-low', 0) === 'low')
  check('desired force-medium', desiredLabel('force-medium', 5) === 'medium')
  check('desired auto idle', desiredLabel('auto', 0) === 'medium')
  check('desired auto running', desiredLabel('auto', 2) === 'low')
  check('canonical path', canonicalPath(wsA).toLowerCase() === wsA.toLowerCase())
  check('isInside', isInside(wsA, tmpRoot) === true && isInside(tmpRoot, wsA) === false)

  // ---- controller --------------------------------------------------------
  const mock = makeMock()
  const a1 = mock.addAgent('session-a1', wsA)
  const a2 = mock.addAgent('session-a2', wsA)
  const b1 = mock.addAgent('session-b1', wsB)
  const b2 = mock.addAgent('session-b2', wsB)
  const controller = createController(mock.ctx, { homeDir })
  controller.start()
  await settle(controller)

  check('startup idle wsA medium', labelOf(wsA) === 'medium', labelOf(wsA))
  check('startup idle wsB medium', labelOf(wsB) === 'medium', labelOf(wsB))
  check('statusFor wsA supported/auto/medium', await (async () => {
    const s = await controller.statusFor(wsA, 'session-a1')
    return s.supported === true && s.mode === 'auto' && s.label === 'medium' && s.activeAgents === 0
  })())

  // auto: a1 running -> Low + inheritance
  a1.status = 'running'
  controller.onAgentEvent({ agent: a1, status: 'running' })
  await settle(controller)
  check('auto a1 running -> wsA low', labelOf(wsA) === 'low', labelOf(wsA))
  check('statusFor wsA activeAgents=1 desired low', await (async () => {
    const s = await controller.statusFor(wsA, 'session-a1')
    return s.label === 'low' && s.activeAgents === 1 && s.desiredLabel === 'low'
  })())

  const childDir = path.join(wsA, 'nested')
  fs.mkdirSync(childDir, { recursive: true })
  const childFile = path.join(childDir, 'new-file.txt')
  fs.writeFileSync(childFile, 'hello')
  check('new child dir inherits low', labelOf(childDir) === 'low', labelOf(childDir))
  check('new child file inherits low', labelOf(childFile) === 'low', labelOf(childFile))

  // second agent same workspace starts, first stops -> still low
  a2.status = 'running'
  controller.onAgentEvent({ agent: a2, status: 'running' })
  await settle(controller)
  a1.status = 'idle'
  controller.onAgentEvent({ agent: a1, status: 'idle' })
  await settle(controller)
  check('wsA one of two agents idle -> still low', labelOf(wsA) === 'low', labelOf(wsA))
  check('statusFor wsA activeAgents=1', await (async () => (await controller.statusFor(wsA)).activeAgents === 1)())

  // second workspace running concurrently; wsA last agent stops -> wsA medium, wsB low
  b1.status = 'running'
  controller.onAgentEvent({ agent: b1, status: 'running' })
  await settle(controller)
  check('wsB b1 running -> low', labelOf(wsB) === 'low', labelOf(wsB))
  check('wsA still low while b1 runs', labelOf(wsA) === 'low', labelOf(wsA))

  a2.status = 'idle'
  controller.onAgentEvent({ agent: a2, status: 'idle' })
  await settle(controller)
  check('wsA last agent idle -> medium', labelOf(wsA) === 'medium', labelOf(wsA))
  check('existing child file after medium', labelOf(childFile) === 'medium', labelOf(childFile))
  check('wsB unaffected still low', labelOf(wsB) === 'low', labelOf(wsB))

  b2.status = 'running'
  controller.onAgentEvent({ agent: b2, status: 'running' })
  b1.status = 'idle'
  controller.onAgentEvent({ agent: b1, status: 'idle' })
  await settle(controller)
  check('wsB one of two idle -> still low', labelOf(wsB) === 'low', labelOf(wsB))
  b2.status = 'idle'
  controller.onAgentEvent({ agent: b2, status: 'idle' })
  await settle(controller)
  check('wsB last agent idle -> medium', labelOf(wsB) === 'medium', labelOf(wsB))

  // block built-in label (default on): simulate DSH workspace-write touching wsA
  // while idle in auto mode, then a tool result arrives -> revert to Medium.
  check('blockBuiltin default on', controller.blockBuiltinOf(wsA) === true)
  execFileSync('icacls', [wsA, '/setintegritylevel', '(OI)(CI)Low'], { encoding: 'utf8', windowsHide: true })
  check('simulated built-in low applied', labelOf(wsA) === 'low', labelOf(wsA))
  controller.onToolResult({ agent: a1 })
  await settle(controller)
  check('blockBuiltin on: post-tool reconcile reverts built-in low -> medium', labelOf(wsA) === 'medium', labelOf(wsA))

  // blockBuiltin off: built-in low is left alone by the interception hooks.
  controller.setBlockBuiltinForWorkspace(wsA, false)
  check('blockBuiltin persisted off', controller.blockBuiltinOf(wsA) === false)
  execFileSync('icacls', [wsA, '/setintegritylevel', '(OI)(CI)Low'], { encoding: 'utf8', windowsHide: true })
  controller.onToolResult({ agent: a1 })
  await settle(controller)
  check('blockBuiltin off: post-tool hook leaves built-in low', labelOf(wsA) === 'low', labelOf(wsA))
  // turn it back on: behaviour restores
  controller.setBlockBuiltinForWorkspace(wsA, true)
  await controller.scheduleReconcile(wsA)
  await settle(controller)
  check('blockBuiltin on again: idle low -> medium', labelOf(wsA) === 'medium', labelOf(wsA))

  // force-low: stays low even idle; then agent transitions do not lift it
  controller.setModeForWorkspace(wsA, 'force-low')
  await controller.scheduleReconcile(wsA)
  await settle(controller)
  check('force-low wsA -> low', labelOf(wsA) === 'low', labelOf(wsA))
  a1.status = 'running'
  controller.onAgentEvent({ agent: a1, status: 'running' })
  await settle(controller)
  a1.status = 'idle'
  controller.onAgentEvent({ agent: a1, status: 'idle' })
  await settle(controller)
  check('force-low wsA idle -> still low', labelOf(wsA) === 'low', labelOf(wsA))

  // force-medium overrides auto/active immediately
  controller.setModeForWorkspace(wsA, 'force-medium')
  await controller.scheduleReconcile(wsA)
  await settle(controller)
  check('force-medium wsA -> medium', labelOf(wsA) === 'medium', labelOf(wsA))
  a1.status = 'running'
  controller.onAgentEvent({ agent: a1, status: 'running' })
  await settle(controller)
  check('force-medium wsA with running agent -> medium', labelOf(wsA) === 'medium', labelOf(wsA))
  const beforeTool = controller.beforeTool({ agent: a1 })
  a1.status = 'idle'
  await beforeTool
  check('force-medium beforeTool keeps medium', labelOf(wsA) === 'medium', labelOf(wsA))
  controller.onAgentEvent({ agent: a1, status: 'idle' })
  await settle(controller)

  // auto + tool hook ensures low before tool
  controller.setModeForWorkspace(wsA, 'auto')
  await controller.scheduleReconcile(wsA)
  await settle(controller)
  a1.status = 'running'
  await controller.beforeTool({ agent: a1 })
  check('auto beforeTool with running agent -> low', labelOf(wsA) === 'low', labelOf(wsA))
  const progressStatus = await controller.statusFor(wsA, 'session-a1')
  check('progress snapshot idle after change', progressStatus.progress && progressStatus.progress.active === false && progressStatus.progress.finished === progressStatus.progress.total, JSON.stringify(progressStatus.progress))
  a1.status = 'idle'
  controller.onAgentEvent({ agent: a1, status: 'idle' })
  await settle(controller)
  check('auto idle after tool -> medium', labelOf(wsA) === 'medium', labelOf(wsA))

  // persistence: wsB force-low, new controller sees saved mode
  controller.setModeForWorkspace(wsB, 'force-low')
  await controller.scheduleReconcile(wsB)
  await settle(controller)
  const controller2 = createController(mock.ctx, { homeDir })
  check('persisted mode force-low for wsB', controller2.modeOf(wsB) === 'force-low', controller2.modeOf(wsB))
  check('default mode auto for wsA', controller2.modeOf(wsA) === 'auto', controller2.modeOf(wsA))

  // stop cleanup: auto wsA low due running agent -> restored medium; force-low wsB stays low
  controller.setModeForWorkspace(wsA, 'auto')
  a1.status = 'running'
  controller.onAgentEvent({ agent: a1, status: 'running' })
  await settle(controller)
  check('before stop wsA low', labelOf(wsA) === 'low', labelOf(wsA))
  await controller.stop()
  check('after stop auto wsA restored medium', labelOf(wsA) === 'medium', labelOf(wsA))
  check('after stop force-low wsB remains low', labelOf(wsB) === 'low', labelOf(wsB))

  console.log('\nALL SELFTESTS PASSED')
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch (error) {
    console.error('cleanup failed:', error)
  }
}
