import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { afterEach, beforeEach } from 'node:test'
import { apply, decodeSessionKey, name, sessionKey } from '../src/index.js'
import { readArchiveStore } from '../src/archives.js'
import { startFakeDsh } from './fixtures/fake-dsh.mjs'

const fake = new URL('./fixtures/fake-pi.mjs', import.meta.url).pathname
const fakeCodex = new URL('./fixtures/fake-codex.mjs', import.meta.url).pathname
const fakeOpencode = new URL('./fixtures/fake-opencode.mjs', import.meta.url).pathname

// Never let a host test touch the real ~/.dsh bridge store.
let originalHome
let originalAutoConnect
let testHome
beforeEach(async () => {
  originalHome = process.env.DSH_HOME
  originalAutoConnect = process.env.BRIDGE_AUTO_CONNECT
  testHome = await mkdtemp(join(tmpdir(), 'bridge-plugin-env-'))
  process.env.DSH_HOME = testHome
  // Most tests drive routes directly; the auto-connect probe is covered by its
  // own test. Disabling it keeps unit tests from spawning agent processes.
  process.env.BRIDGE_AUTO_CONNECT = '0'
})
afterEach(async () => {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  if (originalAutoConnect === undefined) delete process.env.BRIDGE_AUTO_CONNECT
  else process.env.BRIDGE_AUTO_CONNECT = originalAutoConnect
  if (testHome !== undefined) await rm(testHome, { recursive: true, force: true })
})

function host() {
  const routes = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return async () => routes.delete(route.path)
        },
      },
    },
    effect(factory) {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  }
  return { ctx, routes, disposers }
}

async function fixtureSession() {
  const root = await mkdtemp(join(tmpdir(), 'bridge-plugin-'))
  const project = join(root, '--work--')
  await mkdir(project, { recursive: true })
  const file = join(project, 'session.jsonl')
  const lines = [
    { type: 'session', version: 3, id: 'session-x', timestamp: '2026-10-20T00:00:00.000Z', cwd: '/work' },
    {
      type: 'message',
      id: 'm1',
      parentId: null,
      timestamp: '2026-10-20T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'old question' }], timestamp: 1 },
    },
  ]
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  return { root, file }
}

function call(routes, path, init = {}) {
  const pathname = path.split('?', 1)[0]
  const route = routes.get(`/api/bridge/${pathname}`)
  assert.ok(route, `route ${pathname} registered`)
  return route.fetch(new Request(`http://127.0.0.1/api/bridge/${path}`, init))
}

function json(method, body) {
  return { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
}

const post = (body) => json('POST', body)
const put = (body) => json('PUT', body)
const del = (body) => json('DELETE', body)

async function settings(routes) {
  return (await call(routes, 'settings')).json()
}

/** Import every discovered session for a bridge through the public route. */
async function importAll(routes, bridge = 'pi-local') {
  const candidates = await (await call(routes, `imports?bridge=${encodeURIComponent(bridge)}`)).json()
  return (await call(routes, 'imports', post({
    bridge,
    sessionKeys: candidates.sessions.map((session) => session.key),
  }))).json()
}

test('registers the bridge-instance route table', () => {
  const { ctx, routes } = host()
  apply(ctx)
  assert.equal(name, 'bridge')
  assert.deepEqual([...routes.keys()].sort(), [
    '/api/bridge/abort',
    '/api/bridge/activity',
    '/api/bridge/archive',
    '/api/bridge/attach',
    '/api/bridge/bridges',
    '/api/bridge/capabilities',
    '/api/bridge/detach',
    '/api/bridge/directories',
    '/api/bridge/events',
    '/api/bridge/history-message',
    '/api/bridge/imports',
    '/api/bridge/models',
    '/api/bridge/prompt',
    '/api/bridge/session',
    '/api/bridge/sessions',
    '/api/bridge/settings',
    '/api/bridge/state',
    '/api/bridge/stats',
    '/api/bridge/status',
    '/api/bridge/tool-result',
    '/api/bridge/ui-response',
    '/api/bridge/workspaces',
  ])
})


test('lists and creates local directories for the workspace picker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-directories-home-'))
  const root = await mkdtemp(join(tmpdir(), 'bridge-directories-'))
  await mkdir(join(root, 'alpha'))
  await mkdir(join(root, '.hidden'))
  await writeFile(join(root, 'plain.txt'), 'x', 'utf8')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)

    const listed = await (await call(routes, `directories?path=${encodeURIComponent(root)}`)).json()
    assert.equal(listed.ok, true)
    assert.equal(listed.path, root)
    assert.deepEqual(listed.entries.map((entry) => entry.name), ['.hidden', 'alpha'])
    assert.equal(listed.entries.find((entry) => entry.name === '.hidden').hidden, true)

    const created = await (await call(routes, 'directories', post({ path: root, name: 'beta' }))).json()
    assert.equal(created.ok, true)
    assert.equal(created.path, join(root, 'beta'))
    const refreshed = await (await call(routes, `directories?path=${encodeURIComponent(root)}`)).json()
    assert.ok(refreshed.entries.some((entry) => entry.name === 'beta'))

    const conflict = await call(routes, 'directories', post({ path: root, name: 'beta' }))
    assert.equal(conflict.status, 409)
    const traversal = await call(routes, 'directories', post({ path: root, name: '../escape' }))
    assert.equal(traversal.status, 400)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('settings expose engines and one default bridge', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    const body = await settings(routes)
    assert.equal(body.ok, true)
    // Bridges no longer carry a CLI/Web transport mode; the engine alone
    // decides how a bridge connects.
    assert.equal(body.modes, undefined)
    for (const bridge of body.bridges) assert.equal('mode' in bridge, false)
    for (const engine of body.engines) assert.equal('mode' in engine, false)
    assert.deepEqual(body.engines.map((engine) => engine.id), ['pi', 'codex', 'opencode', 'dsh'])
    assert.equal(body.bridges.length, 1)
    assert.equal(body.bridges[0].id, 'pi-local')
    assert.equal(body.bridges[0].engine, 'pi')
    assert.equal(body.bridges[0].available, true)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('lists and reads Pi sessions through a configured bridge', async () => {
  const { root, file } = await fixtureSession()
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      const configured = await (await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root },
      }))).json()
      assert.equal(configured.bridges[0].config.sessionsRoot, root)
      await importAll(routes)

      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      assert.equal(listed.ok, true)
      assert.equal(listed.bridge.id, 'pi-local')
      assert.equal(listed.engine, 'pi')
      assert.equal(listed.sessions.length, 1)
      assert.equal(listed.sessions[0].id, 'session-x')
      assert.equal(listed.sessions[0].bridge, 'pi-local')
      assert.equal(listed.sessions[0].engine, 'pi')
      assert.equal(listed.workspaces.length, 1)
      assert.equal(listed.workspaces[0].path, '/work')
      assert.equal(listed.workspaces[0].name, 'work')
      assert.equal(listed.workspaces[0].sessionCount, 1)
      assert.equal(typeof listed.workspaces[0].id, 'string')

      const key = listed.sessions[0].key
      assert.notEqual(key, sessionKey(file))
      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.session.messages[0].content[0].text, 'old question')
      assert.equal(detail.session.path, file)
      assert.equal(detail.session.bridge, 'pi-local')
      assert.equal(detail.session.engine, 'pi')
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
  }
})

test('keeps discovered sessions out of the sidebar until explicitly imported', async () => {
  const { root, file } = await fixtureSession()
  const secondFile = join(root, '--work--', 'session-y.jsonl')
  const lines = [
    { type: 'session', version: 3, id: 'session-y', timestamp: '2026-10-21T00:00:00.000Z', cwd: '/work' },
    {
      type: 'message',
      id: 'm2',
      parentId: null,
      timestamp: '2026-10-21T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'second question' }], timestamp: 2 },
    },
  ]
  await writeFile(secondFile, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root } }))

    const before = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.deepEqual(before.sessions, [])
    assert.deepEqual(before.workspaces, [])
    assert.deepEqual(before.importedKeys, [])

    const candidates = await (await call(routes, 'imports?bridge=pi-local')).json()
    assert.equal(candidates.ok, true)
    assert.equal(candidates.sessions.length, 2)
    assert.equal(candidates.sessions.every((session) => session.imported === false), true)
    assert.equal(candidates.workspaces.length, 1)
    assert.equal(candidates.workspaces[0].path, '/work')
    assert.equal(candidates.workspaces[0].imported, false)

    const chosen = candidates.sessions.find((session) => session.id === 'session-x')
    const imported = await (await call(routes, 'imports', post({
      bridge: 'pi-local',
      sessionKeys: [chosen.key],
    }))).json()
    assert.equal(imported.ok, true)
    assert.equal(imported.sessions.length, 1)
    assert.equal(imported.sessions[0].id, 'session-x')
    assert.deepEqual(imported.workspaces.map((workspace) => workspace.path), ['/work'])
    assert.equal(imported.workspaces[0].sessionCount, 1)

    const after = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.equal(after.sessions.length, 1)
    assert.equal(after.sessions[0].id, 'session-x')
    assert.equal(after.workspaces.length, 1)
    assert.equal(after.workspaces[0].sessionCount, 1)
    assert.deepEqual(after.importedKeys, [chosen.key])
    assert.equal(existsSync(file), true)
    assert.equal(existsSync(secondFile), true)

    // Re-import is idempotent, and the remaining candidate can be imported later.
    await call(routes, 'imports', post({ bridge: 'pi-local', sessionKeys: [chosen.key] }))
    const second = candidates.sessions.find((session) => session.id === 'session-y')
    await call(routes, 'imports', post({ bridge: 'pi-local', sessionKeys: [second.key] }))
    const complete = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.equal(complete.sessions.length, 2)
    assert.equal(complete.workspaces[0].sessionCount, 2)

    // Keys must belong to the discovered candidate set for this bridge.
    const foreign = await call(routes, 'imports', post({
      bridge: 'pi-local',
      sessionKeys: ['pi-local.foreign'],
    }))
    assert.equal(foreign.status, 400)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('creates a new Pi session inside a workspace', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root } }))
    await importAll(routes)

    const cwd = join(root, '--work--')
    const created = await (await call(routes, 'sessions', post({ bridge: 'pi-local', cwd }))).json()
    assert.equal(created.ok, true)
    assert.equal(created.session.cwd, cwd)
    assert.equal(created.session.name, undefined)
    assert.equal(created.session.bridge, 'pi-local')

    const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.equal(listed.sessions.length, 2)
    assert.ok(listed.sessions.some((session) => session.key === created.session.key))
    assert.equal(listed.workspaces.length, 2)
    assert.equal(listed.workspaces.find((workspace) => workspace.path === cwd).sessionCount, 1)

    const invalid = await call(routes, 'sessions', post({ bridge: 'pi-local', cwd: '/definitely/missing/workspace' }))
    assert.equal(invalid.status, 404)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('renames workspaces durably and soft-deletes without touching Pi data', async () => {
  const { root, file } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root } }))
    await importAll(routes)
    const initial = await (await call(routes, 'workspaces?bridge=pi-local')).json()
    const workspace = initial.workspaces[0]

    const renamed = await (await call(routes, 'workspaces', put({
      bridge: 'pi-local',
      id: workspace.id,
      name: 'Renamed workspace',
    }))).json()
    assert.equal(renamed.workspace.name, 'Renamed workspace')

    const afterRename = await (await call(routes, 'workspaces?bridge=pi-local')).json()
    assert.equal(afterRename.workspaces[0].name, 'Renamed workspace')

    const deleted = await (await call(routes, 'workspaces', del({ bridge: 'pi-local', id: workspace.id }))).json()
    assert.equal(deleted.deleted, true)
    assert.deepEqual(deleted.workspaces, [])

    // Re-querying the engine must not resurrect a tombstoned workspace.
    const afterDelete = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.deepEqual(afterDelete.workspaces, [])
    assert.deepEqual(afterDelete.removedWorkspacePaths, ['/work'])
    assert.equal(afterDelete.sessions.length, 1)
    assert.equal(typeof afterDelete.sessions[0].key, 'string')
    assert.equal(existsSync(file), true)
    assert.equal(existsSync(root), true)

    // A different folder can be added while the original tombstone remains;
    // the deleted path stays ungrouped instead of being discovered again.
    const readded = await (await call(routes, 'workspaces', post({ bridge: 'pi-local', path: join(root, '--work--') }))).json()
    assert.equal(readded.workspace.name, '--work--')
    assert.deepEqual(readded.removedWorkspacePaths, ['/work'])
    const finalList = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.equal(finalList.workspaces.length, 1)
    assert.equal(finalList.workspaces[0].path, join(root, '--work--'))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('workspace mutations also accept the path a stale sidebar sends as the id', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root } }))
    await importAll(routes)
    const initial = await (await call(routes, 'workspaces?bridge=pi-local')).json()
    const workspace = initial.workspaces[0]
    // Records carry their own uuid `id`, while the sidebar's grouping key is
    // the path. Older browsers sent that key and got "unknown workspace: <path>".
    assert.notEqual(workspace.id, workspace.path)

    const renamed = await (await call(routes, 'workspaces', put({
      bridge: 'pi-local',
      id: workspace.path,
      name: 'Renamed by path',
    }))).json()
    assert.equal(renamed.workspace.id, workspace.id)
    assert.equal(renamed.workspace.name, 'Renamed by path')

    const deleted = await (await call(routes, 'workspaces', del({ bridge: 'pi-local', id: workspace.path }))).json()
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.workspace.id, workspace.id)
    assert.deepEqual(deleted.workspaces, [])
    assert.deepEqual(deleted.removedWorkspacePaths, [workspace.path])

    const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.deepEqual(listed.workspaces, [])
    assert.deepEqual(listed.removedWorkspacePaths, [workspace.path])
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})


test('archives sessions on the host per bridge and blocks opening them', async () => {
  const first = await fixtureSession()
  const second = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: first.root, binPath: fake },
      }))
      const created = await (await call(routes, 'bridges', post({
        name: 'Second Pi',
        engine: 'pi',
        config: { sessionsRoot: second.root, binPath: fake },
      }))).json()
      const secondBridge = created.bridges.find((bridge) => bridge.name === 'Second Pi')
      await importAll(routes)
      await importAll(routes, secondBridge.id)

      const firstList = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const secondList = await (await call(routes, `sessions?bridge=${encodeURIComponent(secondBridge.id)}`)).json()
      const key = firstList.sessions[0].key
      assert.deepEqual(firstList.archivedKeys, [])
      assert.equal(firstList.sessions[0].archived, false)

      const archived = await (await call(routes, 'archive', post({ key, archived: true }))).json()
      assert.equal(archived.ok, true)
      assert.deepEqual(archived.archivedKeys, [key])

      const afterArchive = await (await call(routes, 'sessions?bridge=pi-local')).json()
      assert.deepEqual(afterArchive.archivedKeys, [key])
      assert.equal(afterArchive.sessions[0].archived, true)
      assert.equal(afterArchive.sessions.length, 1)

      // Archive membership is bridge-scoped: the other bridge sees nothing.
      const otherList = await (await call(routes, `sessions?bridge=${encodeURIComponent(secondBridge.id)}`)).json()
      assert.deepEqual(otherList.archivedKeys, [])
      assert.equal(otherList.sessions[0].archived, false)

      const blocked = await call(routes, 'attach', post({ key }))
      assert.equal(blocked.status, 409)
      assert.match((await blocked.json()).error, /archived/)

      const store = readArchiveStore({ ...process.env, DSH_HOME: home })
      assert.deepEqual(store.bridges['pi-local'].sessionKeys, [decodeNativeKey(key, 'pi-local')])

      const restored = await (await call(routes, 'archive', post({ key, archived: false }))).json()
      assert.deepEqual(restored.archivedKeys, [])
      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)

      // Archiving an idle attached session closes the engine process; a later
      // state request must report no attachment.
      const archivedWhileAttached = await (await call(routes, 'archive', post({ key, archived: true }))).json()
      assert.deepEqual(archivedWhileAttached.archivedKeys, [key])
      const detachedByArchive = await call(routes, `state?key=${encodeURIComponent(key)}`)
      assert.equal(detachedByArchive.status, 409)

      await call(routes, 'archive', post({ key, archived: false }))

      // Deleting a bridge prunes its own archive set. Archive membership in
      // another bridge is independent and unaffected.
      await call(routes, 'archive', post({ key, archived: true }))
      await call(routes, 'bridges', del({ id: secondBridge.id }))
      const finalStore = readArchiveStore({ ...process.env, DSH_HOME: home })
      assert.equal(finalStore.bridges[secondBridge.id], undefined)
      assert.deepEqual(finalStore.bridges['pi-local'].sessionKeys, [decodeNativeKey(key, 'pi-local')])

    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

function decodeNativeKey(key, bridgeId) {
  const separator = key.lastIndexOf('.')
  assert.equal(key.slice(0, separator), bridgeId)
  return Buffer.from(key.slice(separator + 1), 'base64url').toString('utf8')
}

test('supports multiple Pi bridges with independent session roots', async () => {
  const first = await fixtureSession()
  const second = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    const created = await (await call(routes, 'bridges', post({
      name: 'Second Pi',
      engine: 'pi',
      config: { sessionsRoot: second.root },
    }))).json()
    const secondBridge = created.bridges.find((bridge) => bridge.name === 'Second Pi')
    assert.ok(secondBridge)

    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: first.root } }))
    await importAll(routes)
    await importAll(routes, secondBridge.id)
    const firstList = await (await call(routes, 'sessions?bridge=pi-local')).json()
    const secondList = await (await call(routes, `sessions?bridge=${encodeURIComponent(secondBridge.id)}`)).json()
    assert.equal(firstList.sessions.length, 1)
    assert.equal(secondList.sessions.length, 1)
    assert.notEqual(firstList.sessions[0].key, secondList.sessions[0].key)
    assert.equal(firstList.sessions[0].bridge, 'pi-local')
    assert.equal(secondList.sessions[0].bridge, secondBridge.id)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('attaches a Pi child, prompts it, and detaches', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const previousHome = process.env.DSH_HOME
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  process.env.DSH_HOME = home
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root, binPath: fake },
      }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key

      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)
      assert.equal(attached.bridge, 'pi-local')
      assert.equal(attached.engine, 'pi')
      assert.equal(attached.state.sessionId, 'fake-session')

      const prompt = await (await call(routes, 'prompt', post({ key, message: 'ping' }))).json()
      assert.equal(prompt.ok, true)

      const state = await (await call(routes, `state?key=${encodeURIComponent(key)}`)).json()
      assert.equal(state.ok, true)
      assert.equal(state.state.sessionId, 'fake-session')

      const models = await (await call(routes, `models?key=${encodeURIComponent(key)}`)).json()
      assert.equal(models.ok, true)
      assert.equal(models.models.models.length, 2)
      assert.equal(models.models.models[1].name, 'Fake Two')

      const selected = await (await call(routes, 'models', post({
        key,
        provider: 'fake',
        model: 'fake-model-2',
      }))).json()
      assert.equal(selected.ok, true)
      assert.equal(selected.model.id, 'fake-model-2')

      const stats = await (await call(routes, `stats?key=${encodeURIComponent(key)}`)).json()
      assert.equal(stats.ok, true)
      assert.equal(stats.stats.tokens.input, 12)
      assert.equal(stats.stats.tokens.cacheRead, 30)
      assert.equal(stats.stats.totalMessages, 2)

      const blocked = await call(routes, 'bridges', put({ id: 'pi-local', config: { offline: false } }))
      assert.equal(blocked.status, 409)

      const detached = await (await call(routes, 'detach', post({ key }))).json()
      assert.deepEqual(detached, { ok: true, detached: true })

      const missing = await call(routes, `state?key=${encodeURIComponent(key)}`)
      assert.equal(missing.status, 409)
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('rejects unknown bridge keys and malformed keys', async () => {
  const { ctx, routes } = host()
  apply(ctx)
  const malformed = await call(routes, 'session?key=bm90LWEtc2Vzc2lvbg')
  assert.equal(malformed.status, 400)
  assert.match((await malformed.json()).error, /invalid session key/)

  const foreign = await call(routes, 'session?key=missing.bm90LWEtc2Vzc2lvbg')
  assert.equal(foreign.status, 404)
  assert.match((await foreign.json()).error, /unknown bridge/)
})

test('a remote DSH bridge lists, reads and drives a session on the other instance', async () => {
  const fakeDsh = await startFakeDsh({
    token: 'kit-token',
    sessions: [
      {
        id: 'remote-sess',
        title: 'Remote work',
        workingDirectory: '/work/remote',
        records: [
          { type: 'turn/start', seq: 0, data: { turn: 1 } },
          {
            type: 'user/message',
            seq: 1,
            data: { role: 'user', content: [{ type: 'text', text: 'hello remote' }], source: { kind: 'user' } },
          },
          {
            type: 'assistant/message',
            seq: 2,
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } },
          },
          { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        promptEvents: [
          { type: 'turn/start', data: { turn: 2 } },
          { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } } },
          { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        ],
      },
    ],
  })
  try {
    const { ctx, routes } = host()
    apply(ctx)
    const created = await (await call(routes, 'bridges', post({
      name: 'Remote DSH',
      engine: 'dsh',
      config: { baseUrl: fakeDsh.url, token: 'kit-token' },
    }))).json()
    const remote = created.bridges.find((bridge) => bridge.name === 'Remote DSH')
    assert.equal(remote.available, true)
    // The secret is stored so the adapter can use it, but never leaves the host
    // in a response: only the boolean `configured` flag does.
    assert.equal(remote.config.token, null)
    assert.equal(remote.configured.token, true)
    assert.equal(created.settings.bridges.find((bridge) => bridge.id === remote.id).config.token, null)

    // Import-first applies to a remote instance exactly as it does locally.
    const candidates = await (await call(routes, `imports?bridge=${encodeURIComponent(remote.id)}`)).json()
    assert.deepEqual(candidates.sessions.map((session) => session.name), ['Remote work'])
    await importAll(routes, remote.id)

    const listed = await (await call(routes, `sessions?bridge=${encodeURIComponent(remote.id)}`)).json()
    assert.equal(listed.ok, true)
    assert.equal(listed.available, true)
    assert.deepEqual(listed.sessions.map((session) => session.name), ['Remote work'])
    assert.deepEqual(listed.workspaces.map((workspace) => workspace.path), ['/work/remote'])

    const key = listed.sessions[0].key
    const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
    assert.equal(detail.ok, true)
    assert.deepEqual(detail.session.messages.map((message) => message.role), ['user', 'assistant'])
    // The remote row's durable model selection is readable while detached.
    assert.deepEqual(detail.session.model, { provider: 'fake-provider', id: 'fake-model' })

    const attached = await (await call(routes, 'attach', post({ key }))).json()
    assert.equal(attached.ok, true)
    assert.equal(attached.state.isStreaming, false)
    assert.equal(attached.state.cwd, '/work/remote')

    const prompted = await call(routes, 'prompt', post({ key, message: 'ping' }))
    assert.equal(prompted.status, 202)
    assert.equal((await prompted.json()).accepted, true)

    const stats = await (await call(routes, `stats?key=${encodeURIComponent(key)}`)).json()
    assert.equal(stats.ok, true)
    assert.equal(stats.stats.turns, 1)

    const detached = await (await call(routes, 'detach', post({ key }))).json()
    assert.equal(detached.ok, true)
  } finally {
    await fakeDsh.close()
  }
})

test('a remote DSH bridge reports its credential problem instead of a bare failure', async () => {
  const fakeDsh = await startFakeDsh({ token: 'kit-token' })
  try {
    const { ctx, routes } = host()
    apply(ctx)
    const created = await (await call(routes, 'bridges', post({
      name: 'Wrong token',
      engine: 'dsh',
      config: { baseUrl: fakeDsh.url, token: 'not-the-token' },
    }))).json()
    const remote = created.bridges.find((bridge) => bridge.name === 'Wrong token')

    const listed = await call(routes, `sessions?bridge=${encodeURIComponent(remote.id)}`)
    assert.equal(listed.status, 502)
    const body = await listed.json()
    assert.equal(body.ok, false)
    assert.match(body.error, /rejected the launch token/)

    // A host-side probe reports the same reason on the bridge's status dot.
    const status = await (await call(routes, 'status', post({ bridge: remote.id }))).json()
    const entry = status.bridges.find((bridge) => bridge.id === remote.id)
    assert.equal(entry.state, 'failed')
    assert.match(entry.error, /launch token/)
  } finally {
    await fakeDsh.close()
  }
})

test('connection status starts idle, probes on demand, and reports per-bridge state', async () => {
  const { root } = await fixtureSession()
  const { ctx, routes } = host()
  apply(ctx)
  const initial = await (await call(routes, 'status')).json()
  assert.equal(initial.ok, true)
  assert.equal(initial.bridges.length, 1)
  assert.equal(initial.bridges[0].state, 'idle')

  await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root } }))
  const probed = await (await call(routes, 'status', post({}))).json()
  assert.equal(probed.bridges.length, 1)
  assert.equal(probed.bridges[0].state, 'connected')
  assert.equal(probed.bridges[0].engine, 'pi')
})

test('a failing connection probe reports a red state with the reason', async () => {
  const { ctx, routes } = host()
  apply(ctx)
  await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: '/definitely/missing/sessions' } }))
  const probed = await (await call(routes, 'status', post({}))).json()
  assert.equal(probed.bridges[0].state, 'failed')
  assert.match(probed.bridges[0].error, /does not exist/)
})

test('startup readiness probe connects without spawning an agent', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  process.env.DSH_HOME = home
  process.env.BRIDGE_AUTO_CONNECT = '1'
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    await call(routes, 'bridges', put({
      id: 'pi-local',
      config: { sessionsRoot: root, binPath: fake },
    }))
    // The startup effect schedules its work on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 150))
    const status = await (await call(routes, 'status')).json()
    assert.equal(status.bridges[0].state, 'connected')
    assert.equal(status.bridges[0].detail.sessionsRoot, root)
    const capabilities = await (await call(routes, 'capabilities')).json()
    assert.deepEqual(capabilities.attachments, [])
    for (const dispose of disposers.reverse()) await dispose?.()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
  }
})

test('lazy attach: prompt starts the agent and agent-settled closes it', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  process.env.DSH_HOME = home
  process.env.BRIDGE_AUTO_CONNECT = '0'
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root, binPath: fake },
      }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key
      assert.equal(listed.sessions[0].activity.state, 'unknown')

      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.attached, false)

      const prompted = await (await call(routes, 'prompt', post({ key, message: 'ping' }))).json()
      assert.equal(prompted.ok, true)
      // The fake agent settles immediately, so this may already be idle.
      assert.ok(['running', 'idle'].includes(prompted.activity.state))

      await new Promise((resolve) => setTimeout(resolve, 700))
      const activity = await (await call(routes, 'activity?bridge=pi-local')).json()
      assert.equal(activity.activity.length, 1)
      assert.equal(activity.activity[0].state, 'idle')

      // The settled-turn timer closes the per-turn Pi process.
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const after = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(after.attached, false)
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
  }
})

test('model selection without a live agent is stored and applied on attach', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  process.env.DSH_HOME = home
  process.env.BRIDGE_AUTO_CONNECT = '0'
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root, binPath: fake },
      }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key

      const pending = await (await call(routes, 'models', post({
        key,
        provider: 'fake',
        model: 'fake-model-2',
      }))).json()
      assert.equal(pending.ok, true)
      assert.equal(pending.pending, true)

      // Attaching applies the remembered choice before the first prompt.
      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)
      assert.equal(attached.state.model.id, 'fake-model-2')
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
  }
})

test('model catalog falls back to a short-lived engine query when detached', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  process.env.DSH_HOME = home
  process.env.BRIDGE_AUTO_CONNECT = '0'
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({
      id: 'pi-local',
      config: { sessionsRoot: root, binPath: fake },
    }))
    await importAll(routes)
    const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
    const key = listed.sessions[0].key
    const catalog = await (await call(routes, `models?key=${encodeURIComponent(key)}`)).json()
    assert.equal(catalog.ok, true)
    assert.equal(catalog.source, 'catalog')
    assert.equal(catalog.cached, false)
    assert.equal(catalog.models[0].id, 'fake-model')
    // A second read is served from the per-bridge cache.
    const warm = await (await call(routes, `models?key=${encodeURIComponent(key)}`)).json()
    assert.equal(warm.cached, true)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
  }
})

test('creates, edits, redacts and deletes bridges through the manager route', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    const created = await (await call(routes, 'bridges', post({
      name: 'Remote DSH',
      engine: 'dsh',
      config: { baseUrl: 'https://dsh.example.com', token: 'secret-token' },
    }))).json()
    const remote = created.bridges.find((bridge) => bridge.name === 'Remote DSH')
    assert.equal(remote.config.token, null)
    assert.equal(remote.configured.token, true)
    assert.equal(created.settings.bridges.find((bridge) => bridge.id === remote.id).config.token, null)

    const updated = await (await call(routes, 'bridges', put({
      id: remote.id,
      name: 'Remote DSH 2',
      config: { token: '' },
    }))).json()
    assert.equal(updated.bridges.find((bridge) => bridge.id === remote.id).name, 'Remote DSH 2')
    assert.equal(updated.bridges.find((bridge) => bridge.id === remote.id).configured.token, true)

    const deleted = await (await call(routes, 'bridges', del({ id: remote.id }))).json()
    assert.equal(deleted.bridges.some((bridge) => bridge.id === remote.id), false)

    const rejected = await call(routes, 'bridges', post({ name: 'Bad', engine: 'pi', config: { nope: 1 } }))
    assert.equal(rejected.status, 400)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('a configured sessions root gates session keys', async () => {
  const first = await fixtureSession()
  const second = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, routes } = host()
    apply(ctx)
    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: first.root } }))
    await importAll(routes)
    const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
    assert.equal(listed.sessions.length, 1)
    const key = listed.sessions[0].key

    await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: second.root } }))
    const response = await call(routes, `session?key=${encodeURIComponent(key)}`)
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /outside the Pi sessions root/)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('viewing a finished session clears its completion activity', async () => {
  const { root } = await fixtureSession()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  const previousSettle = process.env.FAKE_PI_SETTLE_DELAY_MS
  process.env.DSH_HOME = home
  process.env.BRIDGE_AUTO_CONNECT = '0'
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root, binPath: fake },
      }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key

      // Run one turn so the session ends as "idle/completed".
      await call(routes, 'prompt', post({ key, message: 'ping' }))
      const deadline = Date.now() + 5000
      let activity
      while (Date.now() < deadline) {
        activity = (await (await call(routes, `activity?bridge=pi-local`)).json()).activity[0]
        if (activity?.state === 'idle') break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(activity.state, 'idle')

      // Opening the session acknowledges it.
      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.activity.state, 'unknown')
      const after = await (await call(routes, 'activity?bridge=pi-local')).json()
      assert.deepEqual(after.activity, [])

      // A running turn is never cleared by an ack. The fake settles a turn
      // synchronously by default, so hold the settle briefly: without it this
      // assertion races the child and only passes when attach is slow.
      //
      // The delay is read when the fixture starts, so the previous attach must
      // be gone first: otherwise its still-live child (spawned before the env
      // was set) would settle instantly and the ack would race a finished turn.
      await call(routes, 'detach', post({ key }))
      process.env.FAKE_PI_SETTLE_DELAY_MS = '1500'
      try {
        await call(routes, 'prompt', post({ key, message: 'ping' }))
        const acked = await (await call(routes, 'activity', post({ key }))).json()
        assert.equal(acked.cleared, false)
        assert.equal(acked.activity.state, 'running')
      } finally {
        delete process.env.FAKE_PI_SETTLE_DELAY_MS
      }
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousSettle === undefined) delete process.env.FAKE_PI_SETTLE_DELAY_MS
    else process.env.FAKE_PI_SETTLE_DELAY_MS = previousSettle
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
  }
})

/** One Codex rollout under a temp sessions root, in the real date tree. */
async function codexFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-plugin-codex-'))
  const threadId = options.threadId ?? '019e0b6d-c972-72e2-8107-b2df9c0f32e7'
  const cwd = options.cwd ?? '/tmp/codex-work'
  const day = join(root, '2026', '01', '02')
  await mkdir(day, { recursive: true })
  const file = join(day, `rollout-2026-01-02T10-00-00-${threadId}.jsonl`)
  const records = [
    {
      timestamp: '2026-01-02T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: threadId,
        id: threadId,
        timestamp: '2026-01-02T10:00:00.000Z',
        cwd,
        originator: 'dsh-bridge',
        cli_version: '0.162.1',
        source: 'cli',
        model_provider: 'openai',
      },
    },
    {
      timestamp: '2026-01-02T10:00:01.000Z',
      type: 'turn_context',
      payload: { cwd, approval_policy: 'never' },
    },
    {
      timestamp: '2026-01-02T10:00:02.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old codex question' }] },
    },
    {
      timestamp: '2026-01-02T10:00:04.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'old codex answer' }] },
    },
  ]
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8')
  return { root, file, threadId }
}

test('lists, reads and drives a Codex session through the bridge routes', async () => {
  const { root, threadId } = await codexFixture()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const codexHome = await mkdtemp(join(tmpdir(), 'bridge-plugin-codex-home-'))
  const previousHome = process.env.DSH_HOME
  const previousCodexHome = process.env.CODEX_HOME
  process.env.DSH_HOME = home
  process.env.CODEX_HOME = codexHome
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      const created = await (await call(routes, 'bridges', post({
        name: 'Local Codex',
        engine: 'codex',
        config: { sessionsRoot: root, binPath: fakeCodex },
      }))).json()
      const bridge = created.bridges.find((entry) => entry.name === 'Local Codex')
      assert.equal(bridge.available, true)
      assert.equal(bridge.config.sessionsRoot, root)
      assert.equal(bridge.config.skipApprovals, true)

      // Import-first admission gate, same as every other engine.
      const candidates = await (await call(routes, `imports?bridge=${encodeURIComponent(bridge.id)}`)).json()
      assert.equal(candidates.sessions.length, 1)
      assert.equal(candidates.sessions[0].id, threadId)
      assert.equal(candidates.sessions[0].cwd, '/tmp/codex-work')

      await call(routes, 'imports', post({ bridge: bridge.id, sessionKeys: [candidates.sessions[0].key] }))
      const listed = await (await call(routes, `sessions?bridge=${encodeURIComponent(bridge.id)}`)).json()
      assert.equal(listed.available, true)
      assert.equal(listed.engine, 'codex')
      assert.equal(listed.sessions.length, 1)
      assert.equal(listed.workspaces[0].path, '/tmp/codex-work')

      const key = listed.sessions[0].key
      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.session.bridge, bridge.id)
      assert.equal(detail.session.engine, 'codex')
      assert.deepEqual(detail.session.messages.map((message) => message.role), ['user', 'assistant'])
      assert.equal(detail.session.messages[0].content[0].text, 'old codex question')

      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)
      assert.equal(attached.engine, 'codex')
      assert.equal(attached.state.sessionId, threadId)
      assert.equal(attached.state.isStreaming, false)

      const models = await (await call(routes, `models?key=${encodeURIComponent(key)}`)).json()
      assert.equal(models.ok, true)
      assert.deepEqual(models.models.map((model) => model.id), ['fake-model'])

      const prompt = await (await call(routes, 'prompt', post({ key, message: 'hello codex' }))).json()
      assert.equal(prompt.ok, true)
      assert.equal(prompt.activity.state, 'running')

      // The turn settles on its own; the host records the completion.
      const deadline = Date.now() + 5000
      let activity
      while (Date.now() < deadline) {
        activity = (await (await call(routes, `activity?bridge=${encodeURIComponent(bridge.id)}`)).json())
          .activity.find((entry) => entry.key === key)
        if (activity?.state === 'idle') break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(activity.state, 'idle')

      const detached = await (await call(routes, 'detach', post({ key }))).json()
      assert.deepEqual(detached, { ok: true, detached: true })
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    await rm(home, { recursive: true, force: true })
    await rm(codexHome, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('creates a new Codex session that the bridge can attach to', async () => {
  const { root } = await codexFixture()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const codexHome = await mkdtemp(join(tmpdir(), 'bridge-plugin-codex-home-'))
  const workspace = await mkdtemp(join(tmpdir(), 'bridge-plugin-codex-ws-'))
  const previousHome = process.env.DSH_HOME
  const previousCodexHome = process.env.CODEX_HOME
  const previousAuto = process.env.BRIDGE_AUTO_CONNECT
  process.env.DSH_HOME = home
  process.env.CODEX_HOME = codexHome
  process.env.BRIDGE_AUTO_CONNECT = '0'
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      const created = await (await call(routes, 'bridges', post({
        name: 'Local Codex',
        engine: 'codex',
        config: { sessionsRoot: root, binPath: fakeCodex },
      }))).json()
      const bridge = created.bridges.find((entry) => entry.name === 'Local Codex')

      const session = await (await call(routes, 'sessions', post({
        bridge: bridge.id,
        cwd: workspace,
      }))).json()
      assert.equal(session.ok, true)
      assert.equal(session.engine, 'codex')
      assert.equal(session.session.cwd, workspace)
      // The Bridge writes the resumable header itself, so the key exists before
      // the first turn and the new session is already imported.
      const createdFile = decodeSessionKey(session.session.key).nativeKey
      assert.equal(existsSync(Buffer.from(createdFile, 'base64url').toString('utf8')), true)

      const listed = await (await call(routes, `sessions?bridge=${encodeURIComponent(bridge.id)}`)).json()
      assert.equal(listed.sessions.some((entry) => entry.key === session.session.key), true)

      const attached = await (await call(routes, 'attach', post({ key: session.session.key }))).json()
      assert.equal(attached.ok, true)
      assert.equal(attached.state.sessionId, session.session.id)
      await call(routes, 'detach', post({ key: session.session.key }))
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    if (previousAuto === undefined) delete process.env.BRIDGE_AUTO_CONNECT
    else process.env.BRIDGE_AUTO_CONNECT = previousAuto
    await rm(home, { recursive: true, force: true })
    await rm(codexHome, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * Minimal OpenCode data directory: one v2 session with a real transcript.
 *
 * The plugin integration test only needs the columns the adapter selects; the
 * engine's own store test covers the full 1.19.5 schema and both generations.
 */
async function opencodeFixture() {
  const { DatabaseSync } = await import('node:sqlite')
  const dataDir = await mkdtemp(join(tmpdir(), 'bridge-plugin-opencode-'))
  const dbPath = join(dataDir, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  const sessionId = 'ses_bridgefixture0000000001'
  db.exec(`
    create table session_v2 (
      id text primary key, project_id text, parent_id text, slug text, directory text,
      title text, version text, agent text, model text, time_created integer,
      time_updated integer, time_archived integer
    );
    create table session_message (
      id text primary key, session_id text, type text, seq integer,
      time_created integer, time_updated integer, data text
    );
  `)
  const created = Date.parse('2026-01-02T10:00:00.000Z')
  const updated = Date.parse('2026-01-02T10:05:00.000Z')
  db.prepare(
    'insert into session_v2 (id, project_id, directory, title, version, agent, model, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    sessionId, 'global', '/work/oc-demo', 'OpenCode demo', '1.19.5', 'build',
    JSON.stringify({ id: 'glm-5.2', providerID: 'fake-provider' }), created, updated,
  )
  const insertMessage = db.prepare(
    'insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)',
  )
  insertMessage.run('msg_oc_user_1', sessionId, 'user', 1, created, created, JSON.stringify({
    time: { created }, text: 'old opencode question',
  }))
  insertMessage.run('msg_oc_assistant_1', sessionId, 'assistant', 2, created + 1000, created + 1000, JSON.stringify({
    time: { created: created + 1000, completed: created + 2000 },
    model: { id: 'glm-5.2', providerID: 'fake-provider' },
    content: [
      { type: 'text', text: 'old opencode answer' },
      { type: 'tool', id: 'call_oc_1', name: 'bash', state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi\n' } },
    ],
    finish: 'stop',
  }))
  db.close()
  return { dataDir, dbPath, sessionId }
}

test('lists, reads and drives an OpenCode session through the bridge routes', async () => {
  const { dataDir } = await opencodeFixture()
  const home = await mkdtemp(join(tmpdir(), 'bridge-plugin-home-'))
  const previousHome = process.env.DSH_HOME
  const previousDataHome = process.env.XDG_DATA_HOME
  process.env.DSH_HOME = home
  // Point the default data directory at the fixture so the bridge config stays
  // minimal, exactly as a user with a stock install would have it.
  process.env.XDG_DATA_HOME = dataDir
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      const created = await (await call(routes, 'bridges', post({
        name: 'Local OpenCode',
        engine: 'opencode',
        config: { sessionsRoot: dataDir, binPath: fakeOpencode },
      }))).json()
      const bridge = created.bridges.find((entry) => entry.name === 'Local OpenCode')
      assert.equal(bridge.available, true)
      assert.equal(bridge.config.autoApprove, true)
      assert.equal(bridge.engineLabel, 'OpenCode')

      const candidates = await (await call(routes, `imports?bridge=${encodeURIComponent(bridge.id)}`)).json()
      assert.equal(candidates.sessions.length, 1)
      assert.equal(candidates.sessions[0].cwd, '/work/oc-demo')
      assert.equal(candidates.sessions[0].name, 'OpenCode demo')

      await call(routes, 'imports', post({ bridge: bridge.id, sessionKeys: [candidates.sessions[0].key] }))
      const listed = await (await call(routes, `sessions?bridge=${encodeURIComponent(bridge.id)}`)).json()
      assert.equal(listed.available, true)
      assert.equal(listed.engine, 'opencode')
      assert.equal(listed.sessions.length, 1)
      assert.equal(listed.workspaces[0].path, '/work/oc-demo')

      const key = listed.sessions[0].key
      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.session.bridge, bridge.id)
      assert.equal(detail.session.engine, 'opencode')
      assert.deepEqual(detail.session.messages.map((message) => message.role), ['user', 'assistant', 'toolResult'])
      assert.equal(detail.session.messages[0].content[0].text, 'old opencode question')
      // Tool calls use the client's narrow vocabulary, not OpenCode's own names.
      const toolCall = detail.session.messages[1].content.find((block) => block.type === 'toolCall')
      assert.equal(toolCall.name, 'bash')

      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)
      assert.equal(attached.engine, 'opencode')
      assert.equal(typeof attached.state.sessionId, 'string')

      const models = await (await call(routes, `models?key=${encodeURIComponent(key)}`)).json()
      assert.equal(models.ok, true)
      assert.ok(Array.isArray(models.models))
      assert.ok(models.models.length > 0)

      const prompt = await (await call(routes, 'prompt', post({ key, message: 'hello opencode' }))).json()
      assert.equal(prompt.ok, true)

      const deadline = Date.now() + 8000
      let activity
      while (Date.now() < deadline) {
        activity = (await (await call(routes, `activity?bridge=${encodeURIComponent(bridge.id)}`)).json())
          .activity.find((entry) => entry.key === key)
        if (activity?.state === 'idle') break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(activity.state, 'idle')

      const detached = await (await call(routes, 'detach', post({ key }))).json()
      assert.deepEqual(detached, { ok: true, detached: true })
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('SSE snapshot carries the session header, not the transcript', async () => {
  const { root } = await fixtureSession()
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({
        id: 'pi-local',
        config: { sessionsRoot: root, binPath: fake },
      }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key

      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.ok(detail.session.messages.length > 0)

      const attached = await (await call(routes, 'attach', post({ key }))).json()
      assert.equal(attached.ok, true)

      // Every SSE (re)connect sends one snapshot frame. The transcript already
      // travelled over GET /session, and text/event-stream never gets gzipped,
      // so the snapshot must not duplicate the megabyte-scale history.
      const events = await call(routes, `events?key=${encodeURIComponent(key)}`)
      assert.equal(events.status, 200)
      const reader = events.body.getReader()
      const decoder = new TextDecoder()
      let buffered = ''
      let snapshot = null
      const deadline = Date.now() + 8000
      while (snapshot === null && Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done) break
        buffered += decoder.decode(value, { stream: true })
        let boundary
        while ((boundary = buffered.indexOf('\n\n')) !== -1) {
          const frame = buffered.slice(0, boundary)
          buffered = buffered.slice(boundary + 2)
          if (!frame.startsWith('event: snapshot')) continue
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '))
          snapshot = JSON.parse(dataLine.slice('data: '.length))
        }
      }
      await reader.cancel()
      assert.ok(snapshot, 'snapshot frame arrived')
      assert.equal(snapshot.ok, true)
      assert.equal(snapshot.bridge, 'pi-local')
      assert.equal(typeof snapshot.sequence, 'number')
      assert.ok(Array.isArray(snapshot.recentEvents))
      // Header subset only: identity for reconciliation, no history payload.
      assert.ok(snapshot.session)
      assert.equal(snapshot.session.key, key)
      assert.equal(snapshot.session.id, 'session-x')
      assert.equal(snapshot.session.cwd, '/work')
      assert.equal('messages' in snapshot.session, false)
      assert.equal('tools' in snapshot.session, false)
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
  }
})

test('session history ships without signature/tools and serves full tool output on demand', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-plugin-wire-'))
  const project = join(root, '--work--')
  await mkdir(project, { recursive: true })
  const file = join(project, 'session.jsonl')
  const longOutput = 'head-'.repeat(1200) + 'middle'.repeat(3000) + '-tail'.repeat(300)
  const lines = [
    { type: 'session', version: 3, id: 'session-wire', timestamp: '2026-10-20T00:00:00.000Z', cwd: '/work' },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-20T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'run it' }], timestamp: 1 } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-10-20T00:00:02.000Z',
      message: { role: 'assistant', timestamp: 2, content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig'.repeat(20_000) },
        { type: 'toolCall', id: 'call-9', name: 'bash', arguments: { command: 'cat big' } },
      ] } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-10-20T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'call-9', toolName: 'bash', isError: false, timestamp: 3,
        content: [{ type: 'text', text: longOutput }] } },
  ]
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    const { ctx, routes, disposers } = host()
    apply(ctx)
    try {
      await call(routes, 'bridges', put({ id: 'pi-local', config: { sessionsRoot: root, binPath: fake } }))
      await importAll(routes)
      const listed = await (await call(routes, 'sessions?bridge=pi-local')).json()
      const key = listed.sessions[0].key

      const detail = await (await call(routes, `session?key=${encodeURIComponent(key)}`)).json()
      assert.equal(detail.ok, true)
      // The opaque provider blob never travels.
      const thinking = detail.session.messages[1].content.find((block) => block.type === 'thinking')
      assert.equal(thinking.thinking, 'plan')
      assert.equal('thinkingSignature' in thinking, false)
      // The tools array duplicates toolCall blocks; it is gone from the wire.
      assert.equal('tools' in detail.session, false)
      // The long tool output is clipped with an honest gap marker.
      const resultText = detail.session.messages[2].content[0].text
      assert.ok(resultText.length < longOutput.length)
      assert.ok(resultText.includes('omitted — expand to load the full output'))

      // The full text is one on-demand request away.
      const full = await (await call(routes, `tool-result?key=${encodeURIComponent(key)}&toolCallId=call-9`)).json()
      assert.equal(full.ok, true)
      assert.equal(full.toolCallId, 'call-9')
      assert.equal(full.content[0].text, longOutput)
      assert.equal(full.isError, false)

      const missing = await call(routes, `tool-result?key=${encodeURIComponent(key)}&toolCallId=nope`)
      assert.equal(missing.status, 404)
      const badKey = await call(routes, 'tool-result?key=bogus&toolCallId=call-9')
      assert.equal(badKey.status, 400)
    } finally {
      for (const dispose of disposers.reverse()) await dispose?.()
    }
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    await rm(root, { recursive: true, force: true })
  }
})
