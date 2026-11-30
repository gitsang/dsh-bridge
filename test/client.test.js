import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

/**
 * The browser half ships as a ModuleLoader bundle. This harness provides the
 * React and primitive surface it consumes so registration and helpers can be
 * exercised without a browser.
 */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
  Fragment: Symbol('Fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
}

/** Stand-in for every dsh primitive the bundle imports. */
const fakePrimitives = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === '__esModule') return undefined
      return () => null
    },
  },
)

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      loaded = definition
    },
  },
}
globalThis.document = undefined

await import('../src/client.js')

function moduleExports() {
  return loaded.factory((id) => {
    if (id === 'react') return fakeReact
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives
    throw new Error(`unexpected require ${id}`)
  })
}

/** Minimal sessions/workspaces faces for apply(): the anchor only subscribes at registration time. */
function fakeSessionFaces() {
  return {
    sessions: {
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
      create: async () => 'session-anchor',
      retain: () => ({ release() {} }),
    },
    workspaces: { create: async ({ path }) => ({ workspaceId: `ws:${path}`, path }) },
    uiSession: { adapter: { current: { getSnapshot: () => ({}), subscribe: () => () => {} } } },
    uiWorkspace: { openSession() {}, selection: { getSnapshot: () => ({}), subscribe: () => () => {} } },
  }
}

test('registers the Bridge conversation shadow, brand switcher, settings overlay, and sidebar', () => {
  const exports = moduleExports()
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots', 'locale', 'layout', 'sessions', 'workspaces', 'uiSession', 'uiWorkspace'])

  const registered = []
  const dictionaries = []
  let panelId = null
  const panelListeners = new Set()
  const ctx = {
    effect(factory) {
      return factory()
    },
    locale: {
      register(namespace, dict) {
        dictionaries.push({ namespace, dict })
      },
      bind() {
        return (key) => key
      },
    },
    layout: {
      selectPanel(id) { panelId = id },
      panelInfo: {
        getSnapshot: () => ({ activePanelId: panelId }),
        subscribe(listener) {
          panelListeners.add(listener)
          return () => panelListeners.delete(listener)
        },
      },
    },
    ...fakeSessionFaces(),
    slots: {
      inject(name, factory) {
        factory()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  exports.apply(ctx)

  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].namespace, 'bridge')

  const bySlot = Object.fromEntries(registered.map((entry) => [entry.options.name, entry.options]))
  // The Bridge page shadows `main.conversation` (the shell beneath the stock
  // Conversation main entry) instead of re-declaring the keyed `main` cell:
  // activePanelId stays null so dsh's right sidebar (files/terminal) keeps
  // working beside the bridge transcript. No bridge is selected in this
  // harness, so the conversation seat stays unregistered and the stock
  // Conversation shows through.
  assert.equal(bySlot.main, undefined)
  assert.equal(bySlot['main.conversation'], undefined)
  assert.equal(bySlot['sidebar.panellist'], undefined)
  assert.equal(bySlot['sidebar.brand.mark'].name, 'sidebar.brand.mark')
  assert.equal(bySlot['shell.overlay'].id, 'bridge-settings')
  assert.equal(bySlot['settings.section'], undefined)
  // No bridge selected yet: the workspace browser occupant stays unregistered.
  assert.equal(bySlot['sidebar.workspaces'], undefined)
  assert.equal(registered.length, 2)
})

test('the sidebar anchor keeps one blank dsh session per cwd and yields to stock navigation', async () => {
  const exports = moduleExports()
  const { createSidebarAnchor } = exports.__test

  const created = []
  const retained = []
  const released = []
  const rows = {}
  const listListeners = new Set()
  let activePanelId = null
  const panelListeners = new Set()
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: rows }),
      subscribe(listener) {
        listListeners.add(listener)
        return () => listListeners.delete(listener)
      },
    },
    async create(opts) {
      created.push(opts)
      // Mirror ui-session: an existing sessionId is reused idempotently.
      return opts.sessionId ?? `session-${opts.workspaceId.replace(/^ws:/, '')}`
    },
    retain(id, opts) {
      retained.push({ id, source: opts.source })
      rows[id] = { sessionId: id, retainedBy: { mainView: 1 } }
      return { release() { released.push(id); delete rows[id] } }
    },
  }
  const workspaces = { create: async ({ path }) => ({ workspaceId: `ws:${path}`, path }) }
  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe(listener) {
        panelListeners.add(listener)
        return () => panelListeners.delete(listener)
      },
    },
  }
  // uiWorkspace.openSession is what actually rebinds the main view; record it.
  const opened = []
  let selection = {}
  const selectionListeners = new Set()
  const uiWorkspace = {
    openSession(id) {
      opened.push(id)
      selection = { sessionId: id }
      for (const listener of selectionListeners) listener()
    },
    selection: {
      getSnapshot: () => selection,
      subscribe(listener) {
        selectionListeners.add(listener)
        return () => selectionListeners.delete(listener)
      },
    },
  }
  let boundKey
  const bindingListeners = new Set()
  const mainBinding = {
    getSnapshot: () => ({ key: boundKey }),
    subscribe(listener) {
      bindingListeners.add(listener)
      return () => bindingListeners.delete(listener)
    },
  }

  // The foreign-navigation guard only acts while a bridge is on screen.
  exports.__test.bridgeUi.set({ bridge: { id: 'pi-local' } })
  const anchor = createSidebarAnchor(sessions, workspaces, layout, uiWorkspace, mainBinding)
  await anchor.ensure('/work/a')
  assert.equal(anchor.current().cwd, '/work/a')
  assert.deepEqual(created, [{ workspaceId: 'ws:/work/a' }])
  assert.deepEqual(opened, ['session-/work/a'])
  assert.deepEqual(retained, [{ id: 'session-/work/a', source: 'mainView' }])

  // Same cwd again: no second create, no second open, no second retain.
  await anchor.ensure('/work/a')
  assert.equal(created.length, 1)
  assert.equal(opened.length, 1)
  assert.equal(retained.length, 1)

  // A different cwd switches the anchor: open+retain the new one, release the old.
  await anchor.ensure('/work/b')
  assert.equal(anchor.current().sessionId, 'session-/work/b')
  assert.deepEqual(released, ['session-/work/a'])

  // A rapid A→B switch must not let the stale A answer win.
  const first = anchor.ensure('/work/a')
  const second = anchor.ensure('/work/b')
  await Promise.all([first, second])
  assert.equal(anchor.current().cwd, '/work/b')
  const latestId = anchor.current().sessionId

  // A background mainView retention that is NOT the uiWorkspace selection (stock
  // startup restoration) must not evict the bridge page.
  rows['session-restored'] = { sessionId: 'session-restored', retainedBy: { mainView: 1 } }
  boundKey = 'session-restored'
  for (const listener of bindingListeners) listener()
  assert.notEqual(anchor.current(), null)

  // Stock dsh navigation that selects another session (uiWorkspace selection and
  // the main binding agree on a foreign session) steps the anchor aside so the
  // stock Conversation can render.
  rows['session-stock'] = { sessionId: 'session-stock', retainedBy: { mainView: 1 } }
  selection = { sessionId: 'session-stock' }
  boundKey = 'session-stock'
  for (const listener of bindingListeners) listener()
  assert.equal(anchor.current(), null)
  assert.ok(released.includes(latestId))

  anchor.dispose()
  exports.__test.bridgeUi.set({ bridge: null })
  assert.equal(listListeners.size, 0)
  assert.equal(panelListeners.size, 0)
  assert.equal(bindingListeners.size, 0)
})

test('the conversation shadow falls through to stock main.conversation with no bridge', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  // The plugin injects into the shipped `main.conversation` shell rather than
  // re-declaring it, and only registers its priority -1 seat while a bridge is
  // selected — Local keeps the exact stock Conversation otherwise.
  assert.match(source, /ctx\.slots\.inject\('main\.conversation'/)
  assert.match(source, /const active = bridgeUi\.state\.bridge !== null/)
  assert.match(source, /\{ name: 'main\.conversation', locale: NS, priority: -1 \}/)
  assert.match(source, /else if \(!active && dispose !== undefined\)/)
  // The anchor follows the open session's cwd, or the hero's picked workspace.
  assert.match(source, /const anchorCwd = selectedKey !== null/)
  assert.match(source, /void anchor\.ensure\(anchorCwd\)/)
})

test('workspace rows expose new-session, rename, and soft-delete actions', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /IconNewChatOutlineRegular/)
  assert.match(source, /newSessionIn/)
  assert.match(source, /beginWorkspaceAction\('rename'/)
  assert.match(source, /beginWorkspaceAction\('delete'/)
  assert.match(source, /api\('sessions', \{\s*method: 'POST'/)
  assert.match(source, /cwd: workspace\.path \?\? workspace\.cwd/)
  assert.match(source, /api\('workspaces', \{\s*method: 'PUT'/)
  assert.match(source, /api\('workspaces', \{\s*method: 'DELETE'/)
  assert.match(source, /bridgeUi\.selectSession\(body\.session\.key\)/)
})

test('workspace rows target the durable record id, never the grouping path key', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  // `groups[].key` is the workspace path; the host's rename/delete route expects
  // the stored record id, so the action target must carry that id.
  assert.doesNotMatch(source, /workspaceId: workspace\.key/)
  assert.match(source, /workspaceId: workspace\.workspaceId/)
  assert.match(source, /id: workspaceAction\.target\.workspaceId, name/)
})

test('archive state is host-owned and archived rows are not openable', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /api\('archive', \{\s*method: 'POST'/)
  assert.match(source, /archivedKeys: Array\.isArray\(body\.archivedKeys\)/)
  assert.match(source, /archivedNotOpenable/)
  assert.doesNotMatch(source, /archivedKeys: state\.archivedKeys/)
  assert.doesNotMatch(source, /stored\.archivedKeys/)
})

test('bridge dictionaries describe bridges as saved instances, not engines', () => {
  const exports = moduleExports()
  const dictionaries = []
  exports.apply({
    effect: (factory) => factory(),
    layout: {
      selectPanel() {},
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    },
    locale: { register: (namespace, dict) => dictionaries.push(dict), bind: () => (key) => key },
    ...fakeSessionFaces(),
    slots: { inject: () => {}, register: () => () => {} },
  })
  assert.equal(dictionaries[0].zh.panel, 'Bridge')
  assert.equal(dictionaries[0].en.panel, 'Bridge')
  assert.equal(dictionaries[0].zh.manageBridges, '管理桥接')
  assert.equal(dictionaries[0].zh.local, '本机')
  assert.equal(dictionaries[0].zh.addBridge, '新增桥接')
  assert.equal(dictionaries[0].zh.groupByWorkspaceTree, '按工作区树')
  assert.equal(dictionaries[0].zh.groupByFlat, '单列表')
  assert.equal(dictionaries[0].zh.orderByManual, '手动排序')
  assert.equal(dictionaries[0].zh.orderByUpdated, '最近更新')
  assert.equal(dictionaries[0].zh.filterBy, '筛选会话')
  assert.equal(dictionaries[0].zh.folderNew, '新建文件夹')
  assert.equal(dictionaries[0].en.bridgeEngine, 'Engine')
  assert.equal(dictionaries[0].zh.backendPi, undefined)
  assert.doesNotMatch(dictionaries[0].en.emptyHint, /\bpi\b/i)
})

test('sending lazily attaches and the explicit connect button is gone', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /const ensureAttached = useCallback/)
  assert.match(source, /if \(!attached\) \{\s*const ready = await ensureAttached\(selectedKey\)/)
  assert.doesNotMatch(source, /t\('attach'\)/)
  assert.match(source, /dshBridge_row_spinner/)
  assert.match(source, /dshBridge_row_doneDot/)
})

test('browser bundle has no Pi-specific route, env, or runtime coupling', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\/api\/pi-bridge/)
  assert.doesNotMatch(source, /PI_OFFLINE|PI_CODING_AGENT|PI_BIN/)
  assert.doesNotMatch(source, /pi --mode rpc/)
  assert.doesNotMatch(source, /new PiAttachment|PiAttachment/)
})

test('helper text extraction and formatting are safe', () => {
  const exports = moduleExports()
  const { textOf, formatTime, formatBytes, safeJson } = exports.__test
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(textOf('plain'), 'plain')
  assert.equal(formatTime(undefined), '')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB')
  const cyclic = {}
  cyclic.self = cyclic
  assert.match(safeJson(cyclic), /circular/i)
  assert.equal(safeJson({ a: 1 }), '{\n  "a": 1\n}')
})

test('workspace helpers mirror dsh labels, tree parents, and ordering', () => {
  const exports = moduleExports()
  const {
    workspaceLabel,
    owningParentFolder,
    compareSessionsByUpdated,
    reconcileSessionOrder,
    pathCrumbs,
  } = exports.__test

  assert.equal(workspaceLabel('/home/sang/src/dsh-bridge/'), 'dsh-bridge')
  assert.equal(workspaceLabel('C:\\work\\dsh-bridge'), 'dsh-bridge')
  assert.equal(owningParentFolder('/work/app/packages/ui', ['/work', '/work/app']), '/work/app')
  assert.equal(owningParentFolder('/work', ['/work']), undefined)

  const sessions = [
    { key: 'old', modified: '2026-10-20T00:00:00.000Z' },
    { key: 'new', modified: '2026-10-21T00:00:00.000Z' },
    { key: 'middle', modified: '2026-10-20T12:00:00.000Z' },
  ]
  assert.deepEqual(sessions.slice().sort(compareSessionsByUpdated).map((session) => session.key), ['new', 'middle', 'old'])
  assert.deepEqual(reconcileSessionOrder(sessions, ['old', 'missing'], new Map()), ['old', 'new', 'middle'])

  assert.deepEqual(pathCrumbs('/home/sang/src/dsh-bridge', '/home/sang', 'Home').map((crumb) => crumb.name), ['Home', 'src', 'dsh-bridge'])
  assert.deepEqual(pathCrumbs('/tmp/work', '/home/sang', 'Home').map((crumb) => crumb.name), ['/', 'tmp', 'work'])
})

test('relative time uses dsh-style compact labels', () => {
  const exports = moduleExports()
  const labels = {
    timeNow: 'now',
    timeAgo: '{t} ago',
    timeMinutes: '{n}min',
    timeHours: '{n}h',
    timeDays: '{n}d',
    timeMonths: '{n}mo',
    timeYears: '{n}y',
  }
  const t = (key) => labels[key]
  const now = Date.parse('2026-10-21T12:00:00.000Z')
  assert.equal(exports.__test.relativeTime('2026-10-21T11:59:30.000Z', now, t), 'now')
  assert.equal(exports.__test.relativeTime('2026-10-21T11:30:00.000Z', now, t), '30min ago')
  assert.equal(exports.__test.relativeTime('2026-10-20T12:00:00.000Z', now, t), '1d ago')
  assert.equal(exports.__test.relativeTime('invalid', now, t), '')
})

test('statusline helpers normalize Pi statistics and stay projection-free', () => {
  const exports = moduleExports()
  const {
    compactTokens,
    exactTokens,
    normalizeBridgeStats,
    deriveBridgeStats,
    bridgeCacheHitPercent,
    statsVisible,
  } = exports.__test

  assert.equal(compactTokens(517), '517')
  assert.equal(compactTokens(12_250), '12.3K')
  assert.equal(compactTokens(1_250_000), '1.3M')
  assert.equal(exactTokens(1234567), '1,234,567')

  const stats = normalizeBridgeStats({
    userMessages: 3,
    assistantMessages: 5,
    toolCalls: 2,
    totalMessages: 10,
    tokens: { input: 100, output: 40, cacheRead: 300, cacheWrite: 0, total: 440 },
    contextUsage: { tokens: 23_000, contextWindow: 1_000_000, percent: 2.3 },
  })
  assert.deepEqual(stats, {
    turns: 3,
    steps: 5,
    toolCalls: 2,
    totalMessages: 10,
    tokens: { uncachedInput: 100, cacheRead: 300, cacheWrite: 0, output: 40, total: 440 },
    context: { used: 23_000, window: 1_000_000, percent: 2.3 },
  })
  assert.equal(bridgeCacheHitPercent(stats.tokens), '75')
  assert.equal(statsVisible(stats), true)
  assert.equal(statsVisible(normalizeBridgeStats(null)), false)

  const derived = deriveBridgeStats([
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'toolCall', id: 't1' }], usage: { input: 10, output: 3, cacheRead: 20, cacheWrite: 0 } },
  ])
  assert.equal(derived.turns, 1)
  assert.equal(derived.steps, 1)
  assert.equal(derived.toolCalls, 1)
  assert.equal(derived.tokens.total, 33)
  assert.equal(derived.context, null)
})

test('model catalog helpers keep provider and id pairs stable', () => {
  const exports = moduleExports()
  const { normalizeModelCatalog, modelIdOf } = exports.__test
  const models = normalizeModelCatalog({
    models: [
      { id: 'alpha', provider: 'p', name: 'Alpha', reasoning: true },
      { model: 'beta', provider: 'q' },
      { id: '', provider: 'p' },
    ],
  })
  assert.equal(models.length, 2)
  assert.deepEqual(models[0], { id: 'alpha', provider: 'p', name: 'Alpha', contextWindow: 0, reasoning: true })
  assert.equal(modelIdOf(models[1]), 'q/beta')
})

test('browser bundle wires the model seat and statusline into the composer', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /BridgeModelSelect/)
  assert.match(source, /BridgeStatusline/)
  assert.match(source, /data-composer-stats/)
  assert.match(source, /models\?key=/)
  assert.match(source, /stats\?key=/)
  assert.match(source, /dshBridge_contextRing/)
})

test('the composer send control is dsh web\'s own blue circle button', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  // Same 34px info-blue circle, static white glyph, -2px seat.
  assert.match(source, /\.dshBridge_send\{[^}]*width:34px;height:34px[^}]*border-radius:999px/)
  assert.match(source, /\.dshBridge_send\{[^}]*background:var\(--dsw-alias-button-info-fill/)
  assert.match(source, /\.dshBridge_send\{[^}]*color:#fff/)
  assert.match(source, /\.dshBridge_send\{[^}]*transform:translateY\(-2px\)/)
  // The shell's global superellipse corner-shape must not square the circle off.
  assert.match(source, /\.dshBridge_send\{[^}]*corner-shape:round/)
  // Glyphs are the shell's own: filled up arrow, rounded-square stop.
  assert.match(source, /function SendGlyph/)
  assert.match(source, /function StopGlyph/)
  assert.match(source, /M8\.3125 0\.980183/)
  assert.match(source, /x: 3, y: 3, width: 10, height: 10, rx: 3/)
  // Stop swaps the glyph only; the fill stays the send blue.
  assert.match(source, /\.dshBridge_send\[data-stop="true"\]\{background:var\(--dsw-alias-button-info-fill/)
  assert.doesNotMatch(source, /\.dshBridge_send\[data-stop="true"\]\{background:var\(--dsw-alias-state-error-primary/)
  assert.doesNotMatch(source, /IconPauseOutlineRegular/)
  assert.doesNotMatch(source, /IconSendOutlineRegular/)
})

test('Bridge settings stay a standalone overlay, not a native Settings section', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /ctx\.slots\.inject\('shell\.overlay'/)
  assert.match(source, /id: 'bridge-settings'/)
  assert.doesNotMatch(source, /ctx\.slots\.inject\('settings\.section'/)
  assert.doesNotMatch(source, /name: 'settings\.section'/)
  assert.match(source, /function BridgeSettingsOverlay/)
  assert.match(source, /className: 'dshBridge_settingsOverlay'/)
  assert.match(source, /className: 'dshBridge_settingsPanel'/)
})

test('the brand menu is the only entry to the standalone settings page', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /window\.dispatchEvent\(new CustomEvent\(SETTINGS_EVENT\)\)/)
  assert.match(source, /window\.addEventListener\(SETTINGS_EVENT, onOpen\)/)
  assert.match(source, /openBridgeSettings\(\)/)
  assert.doesNotMatch(source, /button\[aria-haspopup="dialog"\]/)
  // The page header carries the refresh action only; settings moved out of it.
  const header = source.slice(
    source.indexOf("className: 'dshBridge_head'"),
    source.indexOf("streamState === 'disconnected'"),
  )
  assert.match(header, /t\('refresh'\)/)
  assert.doesNotMatch(header, /t\('settings'\)/)
})

test('Bridge settings rows and editors follow the dsh Models section rhythm', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /\.dshBridge_settingsSection\{[^}]*max-width:720px/)
  assert.match(source, /\.dshBridge_settingsRowCard\{[^}]*border:\.5px solid var\(--dsw-alias-settings-card-stroke/)
  assert.match(source, /\.dshBridge_settingsRowCard\{[^}]*background:var\(--dsw-alias-settings-card-fill/)
  assert.match(source, /\.dshBridge_settingsRowCard\{[^}]*border-radius:var\(--dsw-radius-xl\)/)
  assert.match(source, /\.dshBridge_settingsEditor\{[^}]*border-radius:var\(--dsw-radius-lg\)/)
  assert.match(source, /\.dshBridge_settingsEditor\{[^}]*background:var\(--dsw-alias-bg-module-platform/)
  assert.match(source, /\.dshBridge_settingsPrimaryButton[^}]*height:36px[^}]*border-radius:var\(--dsw-radius-md\)/)
  assert.match(source, /\.dshBridge_settingsAddButton\{[^}]*border:1px dashed var\(--dsw-alias-border-l3\)/)
  assert.match(source, /className: 'dshBridge_settingsDangerButton'/)
  assert.match(source, /className: 'dshBridge_settingsSaved'/)
  assert.match(source, /h\(Switch, \{/)
})

test('the bridge menu leads with run status and ends with a connection capsule', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const switcher = source.indexOf('function BridgeBrandSwitcher(')
  const menu = source.slice(switcher, source.indexOf("if (bridges.length === 0", switcher))
  assert.doesNotMatch(menu, /engineLabel/)

  // The leading icon is the run badge: spinner while running, green core for
  // finished work. Connection never paints a dot, it renders a text capsule.
  assert.match(menu, /icon: runs \|\| finished/)
  assert.match(menu, /h\(BridgeRunBadge, \{/)
  assert.match(menu, /h\(ConnectionPill, \{/)
  assert.match(menu, /state: connection\.state/)
  assert.match(menu, /label: connection\.pillLabel/)
  assert.doesNotMatch(menu, /StatusDot|statusDot/)

  assert.match(source, /className: 'dshBridge_runBadge'/)
  assert.match(source, /className: 'dshBridge_runRing'/)
  assert.match(source, /className: 'dshBridge_runCore'/)
  assert.match(source, /className: 'dshBridge_connPill'/)
  assert.match(source, /\.dshBridge_runRing\[data-spinning="true"\]\{[^}]*animation:dshBridgeSpin/)
  assert.match(source, /\.dshBridge_runCore\{[^}]*border-radius:999px;background:var\(--dsw-alias-state-success-primary/)
  assert.match(source, /\.dshBridge_connPill\{[^}]*border-radius:999px/)
  assert.match(source, /\.dshBridge_connPill\[data-state="connected"\]/)
  // The dot vocabulary is gone from the switcher CSS entirely.
  assert.doesNotMatch(source, /\.dshBridge_statusDot/)
})

test('the brand mark reports activity from every bridge', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  // One shell-wide poll feeds the brand mark, so it stays live with the menu
  // closed and with no Bridge panel mounted.
  assert.match(source, /function useBridgeActivity/)
  assert.match(source, /api\('activity'\)/)
  assert.match(source, /setInterval\(tick, ACTIVITY_POLL_MS\)/)
  assert.match(source, /const activity = useBridgeActivity\(\)/)
  assert.match(source, /const totals = sumActivityByBridge\(activity\)/)
  // The badge rides the brand mark's corner without replacing the fish.
  assert.match(source, /className: 'dshBridge_brandRun'/)
  assert.match(source, /h\(FishLogo, \{ size \}\)/)

  const exports = moduleExports()
  const {
    bridgeIdOfSessionKey,
    activityByBridge,
    sumActivityByBridge,
    runBadgeLabel,
    finishedCount,
    connectionState,
  } = exports.__test

  assert.equal(bridgeIdOfSessionKey('pi-local.c2Vzc2lvbg'), 'pi-local')
  assert.equal(bridgeIdOfSessionKey('no-separator'), '')
  assert.equal(bridgeIdOfSessionKey(undefined), '')

  const grouped = activityByBridge([
    { key: 'pi-local.a', state: 'running', completedAt: null },
    { key: 'pi-local.b', state: 'connecting', completedAt: null },
    { key: 'pi-local.c', state: 'idle', completedAt: 1 },
    { key: 'codex-local.a', state: 'idle', completedAt: 2 },
    // Attached but never ran a turn: that is not finished work.
    { key: 'codex-local.b', state: 'idle', completedAt: null },
    // A failed turn finished too, but it must not read as a success.
    { key: 'opencode-local.a', state: 'failed', completedAt: 3 },
  ])
  assert.deepEqual(grouped['pi-local'], { running: 2, completed: 1, failed: 0 })
  assert.deepEqual(grouped['codex-local'], { running: 0, completed: 1, failed: 0 })
  assert.deepEqual(grouped['opencode-local'], { running: 0, completed: 0, failed: 1 })
  assert.deepEqual(sumActivityByBridge(grouped), { running: 2, completed: 2, failed: 1 })
  assert.deepEqual(sumActivityByBridge({}), { running: 0, completed: 0, failed: 0 })
  assert.equal(finishedCount({ running: 0, completed: 2, failed: 1 }), 3)
  assert.equal(finishedCount(undefined), 0)
  assert.deepEqual(activityByBridge(null), {})
  assert.deepEqual(activityByBridge([{ state: 'running' }]), {})

  const labels = {
    activityRunning: 'running',
    activityCompleted: 'completed',
    activityCompletedFailed: 'finished-failed',
    activityRunningAndCompleted: 'running+completed',
    activityIdle: 'idle',
    connectionConnected: '已连接',
    connectionDisconnected: '未连接',
    connectionConnecting: '正在连接',
    connectionFailed: '连接失败',
    connectionIdle: '未检测',
  }
  const t = (key) => labels[key]
  assert.equal(runBadgeLabel({ running: 1, completed: 0, failed: 0 }, t), 'running')
  assert.equal(runBadgeLabel({ running: 0, completed: 1, failed: 0 }, t), 'completed')
  assert.equal(runBadgeLabel({ running: 0, completed: 0, failed: 1 }, t), 'finished-failed')
  assert.equal(runBadgeLabel({ running: 0, completed: 1, failed: 1 }, t), 'completed')
  assert.equal(runBadgeLabel({ running: 1, completed: 1, failed: 0 }, t), 'running+completed')
  assert.equal(runBadgeLabel({ running: 1, completed: 0, failed: 1 }, t), 'running+completed')
  assert.equal(runBadgeLabel({ running: 0, completed: 0, failed: 0 }, t), 'idle')

  // The capsule only asks "connected or not"; the detail stays in the tooltip.
  assert.equal(connectionState({ connection: { state: 'connected' } }, t).pillLabel, '已连接')
  assert.equal(connectionState({ connection: { state: 'connecting' } }, t).pillLabel, '未连接')
  assert.equal(connectionState({ connection: { state: 'failed' } }, t).pillLabel, '未连接')
  assert.equal(connectionState({ connection: { state: 'idle' } }, t).pillLabel, '未连接')
  assert.equal(connectionState({ connection: { state: 'failed', error: 'boom' } }, t).label, '连接失败')
})

test('the run badge spins only for running work and cores only for finished work', () => {
  const exports = moduleExports()
  const { BridgeRunBadge, ConnectionPill } = exports.__test
  const collect = (node) => {
    const found = []
    const walk = (entry) => {
      if (entry === null || entry === undefined || typeof entry !== 'object') return
      if (entry.type !== undefined) found.push(entry)
      for (const child of entry.props?.children ?? []) walk(child)
    }
    walk(node)
    return found
  }

  const idle = collect(BridgeRunBadge({ running: false, completed: false, size: 16, label: 'idle' }))
  assert.equal(idle[0].props['data-running'], 'false')
  assert.equal(idle[0].props['data-completed'], 'false')
  assert.equal(idle[0].props['aria-label'], 'idle')
  // No core without finished work; the ring is present but static.
  assert.equal(idle.some((node) => node.props.className === 'dshBridge_runCore'), false)
  assert.equal(idle.find((node) => node.props.className === 'dshBridge_runRing').props['data-spinning'], 'false')

  const running = collect(BridgeRunBadge({ running: true, completed: false, size: 16, label: 'running' }))
  assert.equal(running[0].props['data-running'], 'true')
  assert.equal(running.find((node) => node.props.className === 'dshBridge_runRing').props['data-spinning'], 'true')
  assert.equal(running.some((node) => node.props.className === 'dshBridge_runCore'), false)

  const both = collect(BridgeRunBadge({ running: true, completed: true, size: 16, label: 'both' }))
  assert.equal(both.find((node) => node.props.className === 'dshBridge_runRing').props['data-spinning'], 'true')
  const core = both.find((node) => node.props.className === 'dshBridge_runCore')
  assert.ok(core !== undefined)
  assert.equal(core.props.style.width, core.props.style.height)

  const done = collect(BridgeRunBadge({ running: false, completed: true, size: 16, label: 'done' }))
  assert.equal(done.find((node) => node.props.className === 'dshBridge_runRing').props['data-spinning'], 'false')
  assert.ok(done.some((node) => node.props.className === 'dshBridge_runCore'))
  assert.equal(done.find((node) => node.props.className === 'dshBridge_runCore').props['data-failed'], 'false')

  // A failure-only finish still gets a core, but it is not painted green.
  const failed = collect(BridgeRunBadge({ running: false, completed: false, failed: true, size: 16, label: 'failed' }))
  assert.equal(failed[0].props['data-completed'], 'true')
  assert.equal(failed[0].props['data-failed'], 'true')
  assert.equal(failed.find((node) => node.props.className === 'dshBridge_runCore').props['data-failed'], 'true')
  // Mixed outcomes prefer the success reading.
  const mixed = collect(BridgeRunBadge({ running: false, completed: true, failed: true, size: 16, label: 'mixed' }))
  assert.equal(mixed[0].props['data-failed'], 'false')
  assert.equal(mixed.find((node) => node.props.className === 'dshBridge_runCore').props['data-failed'], 'false')

  // Connection is a text capsule, never a dot.
  const pill = collect(ConnectionPill({ state: 'connected', label: '已连接' }))
  assert.equal(pill.length, 1)
  assert.equal(pill[0].props.className, 'dshBridge_connPill')
  assert.equal(pill[0].props['data-state'], 'connected')
  assert.deepEqual(pill[0].props.children, ['已连接'])
  assert.equal(collect(ConnectionPill({ state: 'failed', label: '未连接' }))[0].props['data-state'], 'disconnected')
})

test('Bridge conversations share dsh Web content-width handles', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /className: 'wSkVaW_widthHandle'/)
  assert.match(source, /'data-side': side/)
  assert.match(source, /'data-width-handle': side/)
  assert.match(source, /\['left', 'right'\]\.map\(\(side\) => h\(BridgeWidthHandle/)
  assert.match(source, /setPointerCapture\(event\.pointerId\)/)
  assert.match(source, /writeContentWidthPreference/)
  assert.match(source, /dsh\.conversation\.contentWidth/)
  assert.match(source, /\.dshBridge_column\{[^}]*max-width:var\(--dsh-chat-content-width/)
  assert.match(source, /\.wSkVaW_widthHandle\[data-side=left\]\{right:calc\(50% \+ var\(--dsh-chat-content-width\) \/ 2 \+ 24px\)\}/)

  const exports = moduleExports()
  assert.equal(exports.__test.resolveContentWidth(1200, null), 768)
  assert.equal(exports.__test.resolveContentWidth(1200, 1000), 1000)
  assert.equal(exports.__test.resolveContentWidth(1200, 100), 640)
  assert.equal(exports.__test.resolveContentWidth(1200, 5000), 1024)
})

test('Bridge sidebar imports sessions through a tree/list dialog', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /function BridgeImportDialog/)
  assert.match(source, /importSessionsTitle/)
  // dsh-web-mobile treats generic modal shapes as settings sheets on phones.
  // Its exclusion gate is `:not(:has([class*="ZuhsRW"]))` — a DESCENDANT test,
  // so the marker must sit on the body inside the dialog, never on the
  // dialog's own className (a marker there matches nothing and the sheet
  // rules keep hiding the header and scrambling the layout).
  assert.match(source, /dshBridge_import_body ZuhsRW_bridgeImportBody/)
  assert.match(source, /className: 'dshBridge_import_dialog',/)
  assert.match(source, /api\(`imports\?bridge=\$\{encodeURIComponent\(bridgeId\)\}`\)/)
  assert.match(source, /api\('imports', \{\s*method: 'POST'/)
  assert.match(source, /setMode\('tree'\)/)
  assert.match(source, /setMode\('list'\)/)
  assert.match(source, /dshBridge_import_tree/)
  assert.match(source, /dshBridge_import_list/)
  assert.match(source, /aria-label': t\('importSessions'\)/)
  assert.match(source, /onImported: handleImported/)
  assert.match(source, /sessionKeys: \[\.\.\.selected\]/)
  assert.match(source, /workspacePaths: selectedWorkspacePaths/)

  const exports = moduleExports()
  const dictionaries = []
  exports.apply({
    effect: (factory) => factory(),
    layout: {
      selectPanel() {},
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    },
    locale: { register: (namespace, dict) => dictionaries.push(dict), bind: () => (key) => key },
    ...fakeSessionFaces(),
    slots: { inject: () => {}, register: () => () => {} },
  })
  assert.equal(dictionaries[0].zh.importSessions, '导入会话')
  assert.equal(dictionaries[0].zh.importTree, '树视图')
  assert.equal(dictionaries[0].zh.importList, '列表视图')
  assert.equal(dictionaries[0].en.importConfirm, 'Import')
})

test('transcript process rows copy the shipped chat row vocabulary', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

  // One row per call/reasoning block: variant icon, localized title, dot, summary.
  assert.match(source, /function bridgeToolVariant/)
  assert.match(source, /function deriveToolSummary/)
  assert.match(source, /h\(DisclosureRow, \{\s*icon: bridgeToolIcon\(variant\)/)
  assert.match(source, /dshBridge_processSep/)
  assert.match(source, /dshBridge_processSummary/)
  for (const icon of [
    'IconBrowseOutlineRegular',
    'IconSearchOutlineRegular',
    'IconApiOutlineRegular',
    'IconEditOutlineRegular',
    'IconCodeOutlineRegular',
    'IconSparkleRegular',
    'IconThinkOutlineRegular',
  ]) {
    assert.match(source, new RegExp(icon))
  }

  // Status words belong to the row state, never to the visible title.
  assert.doesNotMatch(source, /title: `\$\{item\.name/)
  assert.doesNotMatch(source, /t\('toolDone'\)/)

  // Per-variant expanded bodies: terminal for shell calls, diff for edits.
  assert.match(source, /h\(TerminalBlock, \{/)
  assert.match(source, /h\(DiffBlock, \{/)
  assert.match(source, /function toolDiffEntries/)
  assert.match(source, /dshBridge_diffAdded/)
  assert.match(source, /dshBridge_diffRemoved/)

  // The user turn is a right-aligned bubble; answers have no role header.
  assert.match(source, /\.dshBridge_userRow\{display:flex;flex-direction:column;align-items:flex-end/)
  assert.match(source, /\.dshBridge_bubble\{[^}]*background:var\(--dsw-specific-bubble/)
  assert.match(source, /className: 'dshBridge_answer'/)
  assert.doesNotMatch(source, /dshBridge_turnHead/)
  assert.doesNotMatch(source, /dshBridge_turnRole/)

  // Consecutive process items fold into one block with dsh's 6px rhythm.
  assert.match(source, /function renderTranscriptFlow/)
  assert.match(source, /\.dshBridge_processGroup\{display:flex;flex-direction:column;gap:6px/)

  const exports = moduleExports()
  const { bridgeToolVariant, deriveToolSummary, toolDiffTotals } = exports.__test
  assert.equal(bridgeToolVariant('read'), 'read')
  assert.equal(bridgeToolVariant('grep'), 'search')
  assert.equal(bridgeToolVariant('pwsh'), 'bash')
  assert.equal(bridgeToolVariant('TaskCreate'), 'others')
  assert.equal(
    deriveToolSummary('read', { file_path: '/w/src/client.js' }, '/w'),
    'src/client.js',
  )
  assert.equal(deriveToolSummary('bash', { command: 'ls -la\ngit status' }, '/w'), 'ls -la')
  assert.equal(deriveToolSummary('grep', { pattern: 'openBridgeSettings' }, '/w'), 'openBridgeSettings')
  assert.equal(deriveToolSummary('read', { file_path: '/home/me/src/a.js' }, '/w', '/home/me'), '~/src/a.js')
  assert.equal(exports.__test.abbreviateHomePath('/home/me', '/home/me'), '~')
  assert.equal(exports.__test.abbreviateHomePath('/home/memo/a', '/home/me'), '/home/memo/a')
  // Totals come from a minimal line-edit script, not from both whole sides.
  assert.deepEqual(
    toolDiffTotals('edit', { edits: [{ oldText: 'a\nb\nc', newText: 'a\nb' }] }),
    { added: 0, removed: 1 },
  )
  assert.deepEqual(
    toolDiffTotals('edit', { edits: [{ oldText: 'a\nb', newText: 'a\nc' }] }),
    { added: 1, removed: 1 },
  )
  assert.equal(
    toolDiffTotals('edit', { edits: [{ oldText: 'a\nb', newText: 'a\nb' }] }),
    null,
  )
  assert.deepEqual(toolDiffTotals('write', { content: 'a\nb' }), { added: 2, removed: 0 })
  assert.equal(toolDiffTotals('read', { file_path: 'x' }), null)
  // An unclassified tool keeps its raw name as the summary's lead.
  assert.match(source, /variant === 'others' && typeof item\.name === 'string'/)
})

test('a submit echoes immediately and the turn clock owns the wait', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

  // The bubble appears on the click; the draft clears at the same moment.
  assert.match(source, /const echo = \{ id: `echo-\$\{Date\.now\(\)\}/)
  assert.match(source, /setEchoes\(\(current\) => \[\.\.\.current, echo\]\)/)
  assert.match(source, /setLivePhase\('connecting'\)/)
  assert.match(source, /setDraft\(''\)/)

  // The clock starts when the Host accepts the prompt, not on the click.
  const send = source.slice(source.indexOf("const send = useCallback"), source.indexOf('const chooseModel = useCallback'))
  const promptAt = send.indexOf("api('prompt'")
  assert.ok(send.indexOf("setLivePhase('connecting')") < promptAt)
  assert.ok(promptAt !== -1 && send.indexOf('setRunStartedAt(Date.now())') > promptAt)

  // A failed submit takes the bubble back and restores the text.
  assert.match(send, /rollbackTurn\(echo\.id\)\s*\n\s*setDraft\(message\)/)

  // The running row reconciles with the Host, so a turn that died elsewhere clears:
  // once from the SSE snapshot, and once from a bounded poll that also survives a
  // dropped event stream.
  assert.match(source, /turnPhaseRef\.current === 'running'/)
  assert.match(source, /payload\?\.activity\?\.state !== 'running'/)
  assert.match(source, /const timer = setInterval\(check, 5000\)/)
  assert.match(source, /entry\.state === 'running' \|\| entry\.state === 'connecting'/)
  assert.match(source, /if \(!live\) finishTurn\(\)/)

  // dsh's connect floor: the label never reads under one second.
  assert.match(source, /Math\.max\(1000, now - startTime\)/)
  assert.match(source, /deepDivingFor/)
  assert.match(source, /durationSecond/)
  assert.match(source, /function BridgeRunningStatus/)
  // The whale tail is the shell's resting outline, drawn as a static stroked glyph.
  assert.match(source, /function WhaleTailGlyph/)
  assert.match(source, /M8\.844 13\.742C8\.967 12\.328/)
  assert.match(source, /strokeWidth: 1/)

  // The connecting hint is gone: the transcript owns that state now.
  assert.doesNotMatch(source, /sendConnecting/)
  assert.doesNotMatch(source, /dshBridge_attachingHint/)
  // The header meta says the same thing as the running row.
  assert.match(source, /isTurnLive \? turnLabel/)
  assert.match(source, /const turnLabel = t\('deepDiving'\)/)

  const exports = moduleExports()
  const { formatRunDuration, dropEchoFor } = exports.__test

  // The durable user message retires exactly its own echo.
  const echoes = [
    { id: 'a', text: 'first' },
    { id: 'b', text: 'second' },
  ]
  assert.deepEqual(dropEchoFor(echoes, 'second').map((e) => e.id), ['a'])
  assert.deepEqual(dropEchoFor(echoes, 'unknown').map((e) => e.id), ['b'])
  assert.deepEqual(dropEchoFor([], 'x'), [])
  // A locale lookup, matching the `t` seat the component receives.
  const en = (key) => ({ durationSecond: 's', durationMinute: 'm ', durationHour: 'h ' }[key])
  assert.equal(formatRunDuration(1000, en), '1s')
  assert.equal(formatRunDuration(59_999, en), '59s')
  assert.equal(formatRunDuration(60_000, en), '1m 0s')
  assert.equal(formatRunDuration(3_930_000, en), '1h 5m 30s')
})

test('the empty Bridge panel is dsh web\'s New Session hero', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

  // Headline + superscript preview badge, on the shell's own type scale.
  assert.match(source, /function BridgeComposer/)
  assert.match(source, /function BridgeWorkspaceChip/)
  assert.match(source, /className: 'dshBridge_heroHeadline'/)
  assert.match(source, /t\('heroHeadline'\)/)
  assert.match(source, /className: 'dshBridge_heroBadge'/)
  assert.match(source, /\.dshBridge_heroHeadline\{[^}]*font-size:26px;line-height:32px;font-weight:500/)
  assert.match(source, /\.dshBridge_heroBadge\{[^}]*font-family:var\(--ds-font-family-code/)

  // The workspace chip rides above the card's top-left corner, as in the shell.
  const heroStart = source.indexOf("className: 'dshBridge_heroBody'")
  const hero = source.slice(heroStart, source.indexOf('open: heroDirectoryOpen'))
  assert.ok(hero.indexOf('dshBridge_heroWorkspaceRow') < hero.indexOf('BridgeComposer'))
  assert.match(source, /\.dshBridge_heroWorkspaceRow\{[^}]*padding-left:8px/)

  // Both surfaces share one composer, so the hero cannot drift from the transcript.
  const composerUses = source.match(/h\(BridgeComposer, \{/g) ?? []
  assert.equal(composerUses.length, 2)

  // Sending from the hero creates the session, then hands the text to `send`.
  assert.match(source, /const heroSend = useCallback/)
  assert.match(source, /api\('sessions', \{\s*method: 'POST'/)
  assert.match(source, /heroPendingDraftRef\.current = message/)
  assert.match(source, /bridgeUi\.selectSession\(key\)/)
  assert.match(source, /void send\(pending\)/)
  // The draft survives a failed create, and a missing workspace is refused up front.
  assert.match(source, /t\('heroPickWorkspaceFirst'\)/)
  assert.match(source, /const send = useCallback\(async \(overrideText\) =>/)

  // dsh's exact wording.
  const exports = moduleExports()
  const dictionaries = []
  exports.apply({
    effect: (factory) => factory(),
    layout: {
      selectPanel() {},
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    },
    locale: { register: (namespace, dict) => dictionaries.push(dict), bind: () => (key) => key },
    ...fakeSessionFaces(),
    slots: { inject: () => {}, register: () => () => {} },
  })
  assert.equal(dictionaries[0].zh.heroHeadline, '探索未至之境')
  assert.equal(dictionaries[0].zh.heroPreview, '预览版')
  assert.equal(dictionaries[0].zh.heroChooseWorkspace, '选择工作区')
  assert.equal(dictionaries[0].en.heroHeadline, 'Into the Unknown')
  assert.equal(dictionaries[0].en.heroPlaceholder, 'Choose a workspace to start')
})
