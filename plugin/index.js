/**
 * dsh-unseal — Host half.
 *
 * Manages the Windows mandatory integrity label of DSH workspace roots:
 *   - force-low:    always Low
 *   - auto:         Low while any agent is running in the workspace, Medium when idle
 *   - force-medium: always Medium
 *
 * The browser half (`client.js`, declared via package.json `dsh.client`) calls
 * the `/dsh-unseal` HTTP bridge for status and mode changes.
 */

import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-unseal'
export const inject = ['agents', 'webServer']

const PLUGIN_ID = 'dsh-unseal'
const ROUTE_PREFIX = '/dsh-unseal'
const MODE_VALUES = new Set(['force-low', 'auto', 'force-medium'])
const DEFAULT_MODE = 'auto'
const CACHE_TTL_MS = 400
const MAX_BODY_BYTES = 64 * 1024
const ICACLS_TIMEOUT_MS = 5 * 60 * 1000

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Canonical absolute path; realpath when it exists, plain resolve otherwise. */
export function canonicalPath(input) {
  if (typeof input !== 'string' || input.trim() === '') return ''
  let resolved = path.resolve(input)
  try {
    resolved = fs.realpathSync.native(resolved)
  } catch {
    // missing / unreadable path: keep the resolved lexical path
  }
  // Normalize drive letter casing so `c:\x` and `C:\X` compare equal via key().
  return resolved
}

function samePath(a, b) {
  return canonicalPath(a).toLowerCase() === canonicalPath(b).toLowerCase()
}

function pathKey(input) {
  const canon = canonicalPath(input)
  if (canon === '') return ''
  return canon.toLowerCase()
}

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function parseIntegrityOutput(text) {
  const source = String(text ?? '')
  if (/Low Mandatory Level/i.test(source)) return 'low'
  if (/Medium Mandatory Level/i.test(source)) return 'medium'
  return 'medium'
}

function desiredLabel(mode, activeAgents) {
  if (mode === 'force-low') return 'low'
  if (mode === 'force-medium') return 'medium'
  return activeAgents > 0 ? 'low' : 'medium'
}

function validMode(value) {
  return typeof value === 'string' && MODE_VALUES.has(value) ? value : DEFAULT_MODE
}

function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)
}

function currentUserName() {
  const user = process.env.USERNAME
  if (typeof user !== 'string' || user === '') return ''
  const domain = process.env.USERDOMAIN
  return typeof domain === 'string' && domain !== '' ? `${domain}\\${user}` : user
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        fail(new Error('request body too large'))
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = raw === '' ? {} : JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('invalid json object'))
          return
        }
        resolve(parsed)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', fail)
  })
}

// ---------------------------------------------------------------------------
// Controller (one per plugin apply)
// ---------------------------------------------------------------------------

export function createController(ctx, options = {}) {
  const isWindows = options.isWindows ?? (process.platform === 'win32')
  const homeDir = options.homeDir
    || (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : path.join(os.homedir(), '.dsh'))
  const stateDir = options.stateDir || path.join(homeDir, PLUGIN_ID)
  const stateFile = path.join(stateDir, 'state.json')
  const labelCache = new Map() // key -> { value, at }
  const entries = new Map() // key -> { workspacePath, running, dirty, promise, lastError }
  const timers = new Set()
  const logger = ctx?.logger

  let state = loadState()
  let started = false
  let stopped = false
  // Global permission-change progress wave: counts actual icacls label
  // rewrites currently queued/running across all workspaces.
  let progressTotal = 0
  let progressFinished = 0
  let progressActive = 0

  function beginChange() {
    if (progressActive === 0 && progressFinished >= progressTotal) {
      progressTotal = 0
      progressFinished = 0
    }
    progressActive += 1
    progressTotal += 1
  }

  function endChange() {
    if (progressActive > 0) progressActive -= 1
    progressFinished += 1
    if (progressFinished > progressTotal) progressFinished = progressTotal
  }

  function progressSnapshot() {
    return {
      active: progressActive > 0,
      finished: progressFinished,
      total: progressTotal,
    }
  }

  function warn(...args) {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn('dsh-unseal:', ...args)
    } catch { /* ignore logger failures */ }
  }

  function info(...args) {
    try {
      if (logger && typeof logger.info === 'function') logger.info('dsh-unseal:', ...args)
    } catch { /* ignore logger failures */ }
  }

  function getService(serviceName) {
    try {
      if (ctx && typeof ctx.get === 'function') {
        const value = ctx.get(serviceName)
        if (value !== undefined) return value
      }
      return ctx ? ctx[serviceName] : undefined
    } catch {
      return undefined
    }
  }

  function agentsService() {
    return getService('agents')
  }

  function listAgents() {
    try {
      const agents = agentsService()
      const list = agents && typeof agents.list === 'function' ? agents.list() : []
      return Array.isArray(list) ? list : []
    } catch (error) {
      warn('agents.list failed:', String(error?.message ?? error))
      return []
    }
  }

  function listRegistry() {
    try {
      const registry = getService('workspaceRegistry')
      const list = registry && typeof registry.list === 'function' ? registry.list() : []
      return Array.isArray(list) ? list : []
    } catch (error) {
      warn('workspaceRegistry.list failed:', String(error?.message ?? error))
      return []
    }
  }

  // --- state file ---------------------------------------------------------

  function loadState() {
    const fallback = { version: 1, workspaces: {} }
    try {
      if (!fs.existsSync(stateFile)) return fallback
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return fallback
      const workspaces = parsed.workspaces
      if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) return fallback
      return { version: 1, workspaces: { ...workspaces } }
    } catch (error) {
      warn('failed to read state:', String(error?.message ?? error))
      return fallback
    }
  }

  function saveState() {
    try {
      fs.mkdirSync(stateDir, { recursive: true })
      const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      try {
        fs.renameSync(tmp, stateFile)
      } catch {
        try { fs.rmSync(stateFile, { force: true }) } catch { /* ignore */ }
        fs.renameSync(tmp, stateFile)
      }
    } catch (error) {
      warn('failed to write state:', String(error?.message ?? error))
    }
  }

  function modeOf(workspacePath) {
    const key = pathKey(workspacePath)
    const record = state.workspaces[key]
    return validMode(record?.mode)
  }

  function blockBuiltinOf(workspacePath) {
    const key = pathKey(workspacePath)
    const record = state.workspaces[key]
    return record?.blockBuiltin !== false
  }

  function writeWorkspaceRecord(workspacePath, patch) {
    const canon = canonicalPath(workspacePath)
    if (canon === '') throw new Error('empty workspace path')
    const key = pathKey(canon)
    const previous = state.workspaces[key]
    const mode = patch.mode !== undefined ? validMode(patch.mode) : validMode(previous?.mode)
    if (patch.mode !== undefined && mode !== patch.mode) throw new Error(`invalid mode: ${String(patch.mode)}`)
    const blockBuiltin = patch.blockBuiltin !== undefined
      ? patch.blockBuiltin !== false
      : previous?.blockBuiltin !== false
    state.workspaces[key] = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      path: canon,
      mode,
      blockBuiltin,
      updatedAt: new Date().toISOString(),
    }
    saveState()
    return { mode, blockBuiltin }
  }

  function setMode(workspacePath, mode) {
    return writeWorkspaceRecord(workspacePath, { mode }).mode
  }

  function setBlockBuiltin(workspacePath, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('blockBuiltin must be a boolean')
    return writeWorkspaceRecord(workspacePath, { blockBuiltin: enabled }).blockBuiltin
  }

  // --- workspace / session resolution ------------------------------------

  function resolutionWorkspaces() {
    const seen = new Map()
    const add = (value) => {
      if (typeof value !== 'string' || value === '') return
      const canon = canonicalPath(value)
      if (canon === '') return
      const key = canon.toLowerCase()
      if (!seen.has(key)) seen.set(key, canon)
    }
    for (const workspace of listRegistry()) add(workspace?.path)
    for (const record of Object.values(state.workspaces)) add(record?.path)
    for (const agent of listAgents()) add(agent?.session?.header?.cwd)
    return [...seen.values()]
  }

  function resolveWorkspacePath(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return ''
    const canonCwd = canonicalPath(cwd)
    if (canonCwd === '') return ''
    const workspaces = resolutionWorkspaces()
    let exact = ''
    let ancestor = ''
    for (const workspace of workspaces) {
      if (samePath(workspace, canonCwd)) {
        exact = workspace
        break
      }
      if (isInside(canonCwd, workspace) && (ancestor === '' || workspace.length > ancestor.length)) {
        ancestor = workspace
      }
    }
    return exact || ancestor || canonCwd
  }

  function sessionCwd(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    try {
      const agent = agentsService()?.get?.(sessionId)
      const cwd = agent?.session?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
    } catch { /* ignore */ }
    try {
      const sessions = getService('sessions')
      const session = sessions?.get?.(sessionId)
      const cwd = session?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
    } catch { /* ignore */ }
    try {
      const workspace = listRegistry().find((item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId))
      if (workspace && typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
    } catch { /* ignore */ }
    return ''
  }

  function resolveWorkspaceForSession(sessionId) {
    const cwd = sessionCwd(sessionId)
    if (cwd === '') return ''
    return resolveWorkspacePath(cwd)
  }

  function countRunningAgents(workspacePath) {
    let count = 0
    for (const agent of listAgents()) {
      if (!agent || agent.status !== 'running') continue
      const cwd = agent.session?.header?.cwd
      if (typeof cwd !== 'string' || cwd === '') continue
      const resolved = resolveWorkspacePath(cwd)
      if (resolved !== '' && samePath(resolved, workspacePath)) count += 1
    }
    return count
  }

  // --- icacls -------------------------------------------------------------

  function runIcacls(args, { timeout = ICACLS_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
      execFile('icacls', args, {
        windowsHide: true,
        encoding: 'utf8',
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error && typeof error.code === 'number' ? error.code : (error ? 1 : 0),
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          error,
        })
      })
    })
  }

  function runIcaclsSync(args, { timeout = ICACLS_TIMEOUT_MS } = {}) {
    try {
      const stdout = execFileSync('icacls', args, {
        windowsHide: true,
        encoding: 'utf8',
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      })
      return { ok: true, code: 0, stdout: String(stdout ?? ''), stderr: '' }
    } catch (error) {
      return {
        ok: false,
        code: error && typeof error.status === 'number' ? error.status : 1,
        stdout: error && error.stdout ? String(error.stdout) : '',
        stderr: error && error.stderr ? String(error.stderr) : String(error?.message ?? error),
      }
    }
  }

  async function readLabel(workspacePath, { fresh = false } = {}) {
    const canon = canonicalPath(workspacePath)
    const key = pathKey(canon)
    if (!fresh) {
      const cached = labelCache.get(key)
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
    }
    if (!isWindows || canon === '' || !fs.existsSync(canon)) {
      const value = 'unknown'
      labelCache.set(key, { value, at: Date.now() })
      return value
    }
    const result = await runIcacls([canon])
    const value = result.ok ? parseIntegrityOutput(`${result.stdout}\n${result.stderr}`) : 'unknown'
    labelCache.set(key, { value, at: Date.now() })
    return value
  }

  function readLabelSync(workspacePath) {
    const canon = canonicalPath(workspacePath)
    if (!isWindows || canon === '' || !fs.existsSync(canon)) return 'unknown'
    const result = runIcaclsSync([canon])
    return result.ok ? parseIntegrityOutput(`${result.stdout}\n${result.stderr}`) : 'unknown'
  }

  async function applyLabel(workspacePath, level) {
    const canon = canonicalPath(workspacePath)
    if (!isWindows) return
    if (canon === '' || !fs.existsSync(canon)) throw new Error(`workspace does not exist: ${workspacePath}`)
    beginChange()
    try {
      const word = level === 'low' ? 'Low' : 'Medium'
      const args = [canon, '/setintegritylevel', `(OI)(CI)${word}`]
      let result = await runIcacls(args)
      if (!result.ok) {
        const combined = `${result.stdout}\n${result.stderr}`
        const denied = /access is denied|拒绝访问/i.test(combined) || result.code === 5
        if (denied) {
          const user = currentUserName()
          if (user !== '') {
            const grant = await runIcacls([canon, '/grant', `${user}:(OI)(CI)(F)`])
            if (grant.ok) result = await runIcacls(args)
          }
        }
      }
      if (!result.ok) {
        const detail = (result.stderr || result.stdout || '').trim()
        throw new Error(`icacls /setintegritylevel ${word} failed for ${canon}: ${detail || `exit ${result.code}`}`)
      }
      labelCache.set(pathKey(canon), { value: level, at: Date.now() })
    } finally {
      endChange()
    }
  }

  function applyLabelSync(workspacePath, level) {
    const canon = canonicalPath(workspacePath)
    if (!isWindows) return
    if (canon === '' || !fs.existsSync(canon)) return
    const word = level === 'low' ? 'Low' : 'Medium'
    const args = [canon, '/setintegritylevel', `(OI)(CI)${word}`]
    let result = runIcaclsSync(args)
    if (!result.ok) {
      const combined = `${result.stdout}\n${result.stderr}`
      const denied = /access is denied|拒绝访问/i.test(combined) || result.code === 5
      if (denied) {
        const user = currentUserName()
        if (user !== '') {
          const grant = runIcaclsSync([canon, '/grant', `${user}:(OI)(CI)(F)`])
          if (grant.ok) result = runIcaclsSync(args)
        }
      }
    }
    if (!result.ok) {
      throw new Error(`icacls /setintegritylevel ${word} failed for ${canon}: ${(result.stderr || result.stdout || '').trim() || `exit ${result.code}`}`)
    }
    labelCache.set(pathKey(canon), { value: level, at: Date.now() })
  }

  // --- per-workspace reconcile queue -------------------------------------

  function entryOf(workspacePath) {
    const canon = canonicalPath(workspacePath)
    const key = pathKey(canon)
    let entry = entries.get(key)
    if (!entry) {
      entry = { workspacePath: canon, running: false, dirty: false, promise: null, lastError: null }
      entries.set(key, entry)
    } else {
      entry.workspacePath = canon
    }
    return entry
  }

  async function reconcileOnce(workspacePath) {
    if (!isWindows || stopped) return
    const canon = canonicalPath(workspacePath)
    if (canon === '' || !fs.existsSync(canon)) return
    const mode = modeOf(canon)
    const activeAgents = countRunningAgents(canon)
    const target = desiredLabel(mode, activeAgents)
    const actual = await readLabel(canon, { fresh: true })
    if (actual === target) return
    await applyLabel(canon, target)
    info(`workspace ${canon}: ${actual} -> ${target} (mode=${mode}, activeAgents=${activeAgents})`)
  }

  function scheduleReconcile(workspacePath) {
    if (!isWindows) return Promise.resolve()
    const canon = canonicalPath(workspacePath)
    if (canon === '') return Promise.resolve()
    const entry = entryOf(canon)
    entry.dirty = true
    if (entry.running) return entry.promise || Promise.resolve()
    entry.running = true
    entry.promise = (async () => {
      try {
        while (entry.dirty && !stopped) {
          entry.dirty = false
          try {
            await reconcileOnce(canon)
            entry.lastError = null
          } catch (error) {
            entry.lastError = String(error?.message ?? error)
            warn(`reconcile ${canon} failed:`, entry.lastError)
          }
        }
      } finally {
        entry.running = false
        entry.promise = null
      }
    })()
    return entry.promise
  }

  function knownWorkspaces() {
    const map = new Map()
    const add = (value) => {
      if (typeof value !== 'string' || value === '') return
      const canon = canonicalPath(value)
      if (canon === '') return
      const key = pathKey(canon)
      if (!map.has(key)) map.set(key, canon)
    }
    for (const record of Object.values(state.workspaces)) add(record?.path)
    for (const workspace of listRegistry()) add(workspace?.path)
    for (const agent of listAgents()) {
      const cwd = agent?.session?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') add(resolveWorkspacePath(cwd))
    }
    return map
  }

  function reconcileKnown() {
    for (const workspacePath of knownWorkspaces().values()) {
      void scheduleReconcile(workspacePath)
    }
  }

  // --- lifecycle / events ------------------------------------------------

  function start() {
    if (started) return
    started = true
    if (!isWindows) return
    reconcileKnown()
    // workspaceRegistry may finish loading just after plugin activation;
    // a couple of delayed passes make sure those workspaces are reconciled.
    for (const delay of [1500, 5000]) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!stopped) reconcileKnown()
      }, delay)
      if (typeof timer.unref === 'function') timer.unref()
      timers.add(timer)
    }
  }

  async function stop() {
    if (stopped) return
    stopped = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    // Let any in-flight reconcile finish first, then restore every auto
    // workspace to Medium; force-low and force-medium keep their chosen level.
    const pending = [...entries.values()].map((entry) => entry.promise).filter(Boolean)
    await Promise.allSettled(pending)
    if (!isWindows) return
    for (const [key, workspacePath] of knownWorkspaces()) {
      try {
        if (modeOf(workspacePath) !== 'auto') continue
        if (!fs.existsSync(workspacePath)) continue
        const actual = readLabelSync(workspacePath)
        if (actual === 'low') applyLabelSync(workspacePath, 'medium')
        labelCache.delete(key)
      } catch (error) {
        warn(`stop cleanup ${workspacePath} failed:`, String(error?.message ?? error))
      }
    }
  }

  function onAgentEvent(payload) {
    const agent = payload && typeof payload === 'object' ? payload.agent : undefined
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') return
    const workspacePath = resolveWorkspacePath(cwd)
    if (workspacePath !== '') void scheduleReconcile(workspacePath)
  }

  function scheduleDelayed(workspacePath, delay) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!stopped) void scheduleReconcile(workspacePath)
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    timers.add(timer)
  }

  /**
   * Built-in `workspace-write` sandbox materializes Low while a confined tool
   * runs. With "阻止内置标签添加" enabled (default), reconcile right after the
   * tool / permission switch so the workspace returns to the plugin's desired
   * label (Medium unless auto+active requires Low).
   */
  function onToolResult(exec) {
    if (!isWindows || stopped) return
    const agent = exec?.agent
    const cwd = agent?.session?.header?.cwd || (agent?.id ? sessionCwd(agent.id) : '')
    if (typeof cwd !== 'string' || cwd === '') return
    const workspacePath = resolveWorkspacePath(cwd)
    if (workspacePath === '' || !blockBuiltinOf(workspacePath)) return
    void scheduleReconcile(workspacePath)
  }

  function onSessionEvent(session, event) {
    if (!isWindows || stopped) return
    const type = event && typeof event === 'object' ? event.type : ''
    if (type !== 'sandbox/mode' && type !== 'permission/preset') return
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') return
    const workspacePath = resolveWorkspacePath(cwd)
    if (workspacePath === '' || !blockBuiltinOf(workspacePath)) return
    // DSH may apply the built-in label during the mode switch or shortly
    // before/after the next tool; cover both windows.
    scheduleDelayed(workspacePath, 0)
    scheduleDelayed(workspacePath, 300)
    scheduleDelayed(workspacePath, 1200)
  }

  async function beforeTool(exec) {
    if (!isWindows || stopped) return
    const agent = exec?.agent
    if (!agent) return
    const cwd = agent.session?.header?.cwd || sessionCwd(agent.id)
    if (typeof cwd !== 'string' || cwd === '') return
    const workspacePath = resolveWorkspacePath(cwd)
    if (workspacePath === '') return
    if (modeOf(workspacePath) === 'force-medium') return
    await scheduleReconcile(workspacePath)
  }

  async function statusFor(workspacePath, sessionId = null) {
    const canon = canonicalPath(workspacePath)
    const mode = modeOf(canon)
    const activeAgents = countRunningAgents(canon)
    const target = desiredLabel(mode, activeAgents)
    const label = await readLabel(canon)
    const entry = entries.get(pathKey(canon))
    return {
      ok: true,
      supported: isWindows,
      sessionId,
      workspacePath: canon,
      workspaceName: canon === '' ? '' : (path.basename(canon) || canon),
      label,
      mode,
      activeAgents,
      desiredLabel: target,
      blockBuiltin: blockBuiltinOf(canon),
      lastError: entry ? entry.lastError : null,
      progress: progressSnapshot(),
    }
  }

  async function listWorkspaceStatuses() {
    const list = []
    for (const workspacePath of knownWorkspaces().values()) {
      list.push(await statusFor(workspacePath, null))
    }
    list.sort((a, b) => a.workspacePath.localeCompare(b.workspacePath))
    return list
  }

  // --- HTTP ---------------------------------------------------------------

  async function handleHttp(req, res) {
    const send = (statusCode, payload) => {
      if (res.writableEnded) return
      const body = JSON.stringify(payload)
      res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(body)
    }
    try {
      // DSH 0.2.x compatibility: connection may expose its own rejection; on
      // 0.3.x WebServer's `auth: 'required'` has already admitted the request.
      const connection = getService('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        if (rejection !== undefined) {
          send(rejection, { ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' })
          return
        }
      }
      if (!isLoopbackHost(req.headers?.host)) {
        send(403, { ok: false, error: 'forbidden' })
        return
      }

      const url = new URL(req.url ?? '/', 'http://localhost')
      const tail = url.pathname.slice(ROUTE_PREFIX.length) || '/'
      const method = req.method || 'GET'

      if (tail === '/status') {
        if (method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
        const sessionId = url.searchParams.get('sessionId') || ''
        if (sessionId === '') return send(400, { ok: false, error: 'sessionId is required' })
        const workspacePath = resolveWorkspaceForSession(sessionId)
        if (workspacePath === '') return send(404, { ok: false, error: 'session workspace not found' })
        return send(200, await statusFor(workspacePath, sessionId))
      }

      if (tail === '/mode') {
        if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          return send(400, { ok: false, error: `invalid body: ${String(error?.message ?? error)}` })
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') return send(400, { ok: false, error: 'sessionId is required' })
        if (typeof body.mode !== 'string' || !MODE_VALUES.has(body.mode)) {
          return send(400, { ok: false, error: 'mode must be one of force-low, auto, force-medium' })
        }
        const workspacePath = resolveWorkspaceForSession(sessionId)
        if (workspacePath === '') return send(404, { ok: false, error: 'session workspace not found' })
        setMode(workspacePath, body.mode)
        await scheduleReconcile(workspacePath)
        return send(200, await statusFor(workspacePath, sessionId))
      }

      if (tail === '/block-builtin') {
        if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          return send(400, { ok: false, error: `invalid body: ${String(error?.message ?? error)}` })
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') return send(400, { ok: false, error: 'sessionId is required' })
        if (typeof body.enabled !== 'boolean') return send(400, { ok: false, error: 'enabled must be a boolean' })
        const workspacePath = resolveWorkspaceForSession(sessionId)
        if (workspacePath === '') return send(404, { ok: false, error: 'session workspace not found' })
        setBlockBuiltin(workspacePath, body.enabled)
        if (body.enabled) await scheduleReconcile(workspacePath)
        return send(200, await statusFor(workspacePath, sessionId))
      }

      if (tail === '/workspaces') {
        if (method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
        return send(200, {
          ok: true,
          supported: isWindows,
          workspaces: await listWorkspaceStatuses(),
        })
      }

      return send(404, { ok: false, error: 'not found' })
    } catch (error) {
      warn('http error:', String(error?.stack ?? error))
      send(500, { ok: false, error: String(error?.message ?? error) })
    }
  }

  return {
    start,
    stop,
    scheduleReconcile,
    reconcileKnown,
    knownWorkspaces,
    onAgentEvent,
    onToolResult,
    onSessionEvent,
    beforeTool,
    statusFor,
    listWorkspaceStatuses,
    handleHttp,
    setModeForWorkspace: (workspacePath, mode) => setMode(workspacePath, mode),
    setBlockBuiltinForWorkspace: (workspacePath, enabled) => setBlockBuiltin(workspacePath, enabled),
    blockBuiltinOf,
    modeOf,
    resolveWorkspaceForSession,
    resolveWorkspacePath,
    // test hooks
    __state: state,
    __entries: entries,
  }
}

// ---------------------------------------------------------------------------
// Cordis plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const controller = createController(ctx)

  ctx.effect(() => {
    controller.start()
    return () => controller.stop()
  }, 'dsh-unseal: lifecycle')

  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      throw new Error('dsh-unseal: webServer service is unavailable')
    }
    const dispose = webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      auth: 'required',
      handler: (req, res) => controller.handleHttp(req, res),
    })
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }, 'dsh-unseal: bridge route')

  ctx.effect(
    () => ctx.on('agent/status', (payload) => controller.onAgentEvent(payload)),
    'dsh-unseal: agent/status',
  )
  ctx.effect(
    () => ctx.on('agent/created', (payload) => controller.onAgentEvent(payload)),
    'dsh-unseal: agent/created',
  )
  ctx.effect(
    () => ctx.on('agent/disposed', (payload) => controller.onAgentEvent(payload)),
    'dsh-unseal: agent/disposed',
  )
  ctx.effect(
    () => ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        await controller.beforeTool(exec)
      } catch (error) {
        // Never let label maintenance block tool execution; log and continue.
        try { ctx.logger?.warn?.('dsh-unseal: beforeTool failed:', String(error?.message ?? error)) } catch { /* ignore */ }
      }
      return next()
    }),
    'dsh-unseal: tools/pre-execute',
  )
  ctx.effect(
    () => ctx.on('tools/result', (exec) => {
      try { controller.onToolResult(exec) } catch { /* ignore */ }
    }),
    'dsh-unseal: tools/result',
  )
  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      try { controller.onSessionEvent(session, event) } catch { /* ignore */ }
    }),
    'dsh-unseal: session/event',
  )
}

export const __internals = {
  canonicalPath,
  pathKey,
  isInside,
  parseIntegrityOutput,
  desiredLabel,
  validMode,
  isLoopbackHost,
  createController,
  MODE_VALUES,
  DEFAULT_MODE,
}
