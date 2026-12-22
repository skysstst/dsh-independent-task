import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const clientPath = join(__dirname, '..', 'client.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Boot the real client bundle in a VM with a miniature hook runtime, then
 * return the live activity sidebar tree plus test controls for its stores.
 */
function mountActivityBrowser({
  sessionsById,
  workspaces,
  archivedSessionIds = [],
  pinnedSessionIds = [],
  currentSessionId = null,
  storage = {},
  calls = { openSession: [], pinSession: [], unpinSession: [] },
}) {
  const code = readFileSync(clientPath, 'utf8');
  let pluginDef = null;
  const createElement = (type, props, ...children) => ({ type, props, children });

  const store = {
    sessionsSnapshot: { byId: sessionsById },
    wsSnapshot: { items: workspaces, archivedSessionIds, pinnedSessionIds: [...pinnedSessionIds] },
    listeners: new Set(),
    setPinned(next) {
      this.wsSnapshot = { ...this.wsSnapshot, pinnedSessionIds: [...next] };
      for (const listener of [...this.listeners]) listener();
    },
    setSession(id, patch) {
      sessionsById[id] = { ...sessionsById[id], ...patch };
      this.sessionsSnapshot = { byId: { ...sessionsById } };
      for (const listener of [...this.listeners]) listener();
    },
  };

  // ---- miniature React with hooks, effects and synchronous re-renders ----
  const hookStates = [];
  const effectCleanups = [];
  let hookCursor = 0;
  let pendingEffects = [];
  let rootVNode = null;
  let mountedTree = null;
  let rendering = false;
  let needsRerender = false;
  let alive = false;

  const renderLoop = () => {
    if (!alive || !rootVNode) return;
    rendering = true;
    do {
      needsRerender = false;
      hookCursor = 0;
      pendingEffects = [];
      mountedTree = rootVNode.type(rootVNode.props);
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const effect of toRun) {
        const previous = effectCleanups[effect.index];
        if (previous) {
          effectCleanups[effect.index] = undefined;
          try {
            previous();
          } catch {}
        }
        const result = effect.fn();
        effectCleanups[effect.index] = typeof result === 'function' ? result : undefined;
      }
    } while (needsRerender);
    rendering = false;
  };

  const schedule = () => {
    if (!alive) return;
    if (rendering) {
      needsRerender = true;
      return;
    }
    renderLoop();
  };

  const depsChanged = (prev, deps) => !prev || !deps || !prev.deps
    || deps.length !== prev.deps.length
    || deps.some((dep, index) => !Object.is(dep, prev.deps[index]));

  const ReactMock = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState(init) {
      const index = hookCursor++;
      if (!(index in hookStates)) {
        hookStates[index] = { value: typeof init === 'function' ? init() : init };
      }
      const slot = hookStates[index];
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        schedule();
      };
      return [slot.value, set];
    },
    useRef(init) {
      const index = hookCursor++;
      if (!(index in hookStates)) hookStates[index] = { current: init };
      return hookStates[index];
    },
    useMemo(fn, deps) {
      const index = hookCursor++;
      const prev = hookStates[index];
      if (prev && !depsChanged(prev, deps)) return prev.value;
      const value = fn();
      hookStates[index] = { deps: [...(deps ?? [])], value };
      return value;
    },
    useEffect(fn, deps) {
      const index = hookCursor++;
      const prev = hookStates[index];
      if (prev && !depsChanged(prev, deps)) return;
      hookStates[index] = { deps: deps ? [...deps] : undefined };
      pendingEffects.push({ index, fn });
    },
  };

  const localStorageMock = {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
    setItem: (key, value) => {
      storage[key] = String(value);
    },
    removeItem: (key) => {
      delete storage[key];
    },
  };

  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    AbortController,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: localStorageMock,
    window: {
      __ModuleLoader__: {
        load(def) {
          pluginDef = def;
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };

  vm.runInNewContext(code, sandbox);
  assert.ok(pluginDef, 'client.js should register plugin via __ModuleLoader__.load');

  let rootProps = null;
  const reactDomClientMock = {
    createRoot: () => ({
      render: (el) => {
        rootVNode = el;
        rootProps = el.props;
        alive = true;
        renderLoop();
      },
      unmount: () => {
        alive = false;
        rootVNode = null;
        mountedTree = null;
      },
    }),
  };

  const plugin = pluginDef.factory((id) => {
    if (id === 'react') return ReactMock;
    if (id === 'react-dom') return { createPortal: (el) => el };
    if (id === 'react-dom/client') return reactDomClientMock;
    throw new Error(`Unexpected require: ${id}`);
  });

  const parseTime = (key) => {
    const raw = storage[key];
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  };

  const ctx = {
    effect: (fn) => {
      void fn;
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
    },
    slots: {
      inject: () => {},
      register: () => {},
    },
    uiWorkspace: {
      selection: { getSnapshot: () => ({ sessionId: currentSessionId }), subscribe: () => () => {} },
      openSession: (id) => {
        calls.openSession.push(id);
      },
      pinSession: (id) => {
        calls.pinSession.push(id);
        store.setPinned([...store.wsSnapshot.pinnedSessionIds, id]);
        return Promise.resolve();
      },
      unpinSession: (id) => {
        calls.unpinSession.push(id);
        store.setPinned(store.wsSnapshot.pinnedSessionIds.filter((sid) => sid !== id));
        return Promise.resolve();
      },
    },
    get(name) {
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => store.sessionsSnapshot,
            subscribe: (listener) => {
              store.listeners.add(listener);
              return () => store.listeners.delete(listener);
            },
          },
        };
      }
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => store.wsSnapshot,
            subscribe: (listener) => {
              store.listeners.add(listener);
              return () => store.listeners.delete(listener);
            },
          },
        };
      }
      return null;
    },
  };

  const origEffect = ctx.effect;
  let instance = null;
  ctx.effect = (fn, label) => {
    if (label === 'independent-task activity sidebar') {
      sandbox.document = {
        getElementById: () => null,
        createElement: (tag) => ({
          tag,
          id: '',
          textContent: '',
          className: '',
          classList: { toggle: () => {}, remove: () => {} },
          remove: () => {},
        }),
        head: { appendChild: () => {} },
        body: {},
        querySelector: (sel) => {
          if (sel === '[data-sidebar-list-area]') {
            return {
              clientWidth: 260,
              parentElement: { querySelectorAll: () => [] },
              closest: () => null,
              prepend: () => {},
              classList: { toggle: () => {}, remove: () => {} },
            };
          }
          return null;
        },
      };
      sandbox.MutationObserver = class {
        observe() {}
        disconnect() {}
      };
      instance = { cleanup: fn(), reactDomClientMock };
      return;
    }
    return origEffect(fn, label);
  };

  plugin.apply(ctx);
  assert.ok(instance, 'activity sidebar effect should mount');
  // The active React root was already rendered once by syncMount.
  assert.ok(mountedTree, 'ActivitySessionBrowser should have rendered');
  void rootProps;

  return {
    get tree() {
      return mountedTree;
    },
    get buckets() {
      return bucketsOf(mountedTree);
    },
    storage,
    parseTime,
    store,
    calls,
    unmount: () => {
      try {
        instance.cleanup?.();
      } catch {}
      alive = false;
    },
  };
}

function bucketsOf(tree) {
  return tree.children
    .filter((c) => c && typeof c === 'object' && c.props && c.props.bucket)
    .map((c) => c.props.bucket);
}

/** Render bucket + row function components to reach their real DOM props. */
function rowElementsOf(tree) {
  const rows = new Map();
  for (const section of tree.children) {
    if (!section || typeof section.type !== 'function' || !section.props?.bucket) continue;
    const rendered = section.type(section.props);
    const list = rendered.children.find((c) => c && c.props?.className === 'dsh-it-bucket-list');
    if (!list) continue;
    for (const row of list.children.flat(Infinity)) {
      if (!row || typeof row.type !== 'function' || !row.props?.item) continue;
      const renderedRow = row.type(row.props);
      const top = renderedRow.children.find((c) => c && c.props?.className === 'dsh-it-session-top');
      const pinButton = top.children.find((c) => typeof c?.props?.className === 'string' && c.props.className.startsWith('dsh-it-pin-btn'));
      const moreButton = top.children.find((c) => c?.props?.className === 'dsh-it-more-btn');
      rows.set(row.props.item.id, { item: row.props.item, element: renderedRow, top, pinButton, moreButton });
    }
  }
  return rows;
}

function loadActivityBrowser(options) {
  return mountActivityBrowser(options).buckets;
}

test('classifies sessions into 1d, 2-7d, inactive, and hidden(Bot) buckets', () => {
  const now = Date.now();
  const buckets = loadActivityBrowser({
    now,
    currentSessionId: 's-1d',
    archivedSessionIds: ['s-archived'],
    workspaces: [
      { workspaceId: 'w-main', title: '电脑优化', path: 'D:\\AI Code\\电脑优化', sessionIds: ['s-1d', 's-2d', 's-old', 's-archived', 's-blank-other'] },
      { workspaceId: 'w-task', title: '2026-11-25_120000', path: 'D:\\AI Code\\2026-11-25_120000', sessionIds: ['s-task'] },
      { workspaceId: 'w-bot', title: 'DS Bot', path: 'C:\\Users\\12802\\.dsh\\bot\\workspace', sessionIds: ['s-bot'] },
    ],
    sessionsById: {
      's-1d': { id: 's-1d', title: 'Recent 1d', updatedAt: now - DAY_MS + 1000, blank: false },
      's-task': { id: 's-task', title: 'Task Title', updatedAt: now - 1000, blank: false },
      's-2d': { id: 's-2d', title: 'Recent 2d', updatedAt: now - DAY_MS - 1000, blank: false },
      's-7d': { id: 's-7d', title: 'Recent 7d', updatedAt: now - WEEK_MS + 1000, blank: false },
      's-old': { id: 's-old', title: 'Old Session', updatedAt: now - WEEK_MS - 1000, blank: false },
      's-bot': { id: 's-bot', title: 'Bot Ping', updatedAt: now, blank: false },
      's-im': { id: 's-im', title: 'IM Bot', updatedAt: now, cwd: 'C:\\Users\\12802\\.dsh\\im', blank: false },
      's-sub': { id: 's-sub', title: 'Subagent', origin: 'subagent', updatedAt: now, blank: false },
      's-archived': { id: 's-archived', title: 'Archived', updatedAt: now, blank: false },
      's-blank-other': { id: 's-blank-other', title: '', updatedAt: now, blank: true },
    },
  });

  const byKey = Object.fromEntries(buckets.map((b) => [b.key, Array.from(b.items)]));

  assert.deepEqual(buckets.map((b) => b.key), ['recent1d', 'recent2to7d', 'inactive', 'hidden'], 'no pinned bucket when nothing is pinned');
  assert.deepEqual(Array.from(byKey.recent1d, (i) => i.id), ['s-task', 's-1d']);
  assert.equal(byKey.recent1d[0].showWorkspaceSubtitle, false, 'timestamp workspace subtitle hidden when titled');
  assert.equal(byKey.recent1d[1].showWorkspaceSubtitle, true, 'normal workspace subtitle shown');

  assert.deepEqual(Array.from(byKey.recent2to7d, (i) => i.id), ['s-2d', 's-7d']);
  assert.deepEqual(Array.from(byKey.inactive, (i) => i.id), ['s-old']);
  assert.deepEqual(Array.from(byKey.hidden, (i) => i.id).sort(), ['s-bot', 's-im']);
});

test('places running and current blank sessions at the top of recent1d', () => {
  const now = Date.now();
  const buckets = loadActivityBrowser({
    currentSessionId: 's-blank-current',
    workspaces: [],
    sessionsById: {
      's-older': { id: 's-older', title: 'Older', updatedAt: now - 5000, blank: false },
      's-running': { id: 's-running', title: 'Running', updatedAt: now - 3 * DAY_MS, running: true, blank: false },
      's-blank-current': { id: 's-blank-current', title: '', updatedAt: now - 10000, blank: true },
    },
  });

  const byKey = Object.fromEntries(buckets.map((b) => [b.key, Array.from(b.items)]));
  const recentIds = Array.from(byKey.recent1d, (i) => i.id);
  assert.equal(recentIds.length, 3);
  assert.ok(recentIds.slice(0, 2).includes('s-running'));
  assert.ok(recentIds.slice(0, 2).includes('s-blank-current'));
  assert.equal(recentIds[2], 's-older');
});

test('pinned sessions are lifted into a top pinned bucket, sorted and never duplicated', () => {
  const now = Date.now();
  const buckets = loadActivityBrowser({
    currentSessionId: 's-current',
    pinnedSessionIds: ['s-old', 's-2d', 's-bot', 's-archived', 's-missing', 's-sub'],
    archivedSessionIds: ['s-archived'],
    workspaces: [
      { workspaceId: 'w-main', title: '电脑优化', path: 'D:\\AI Code\\电脑优化', sessionIds: ['s-current', 's-2d', 's-old', 's-archived', 's-sub'] },
      { workspaceId: 'w-bot', title: 'DS Bot', path: 'C:\\Users\\12802\\.dsh\\bot\\workspace', sessionIds: ['s-bot'] },
    ],
    sessionsById: {
      's-current': { id: 's-current', title: 'Current', updatedAt: now - 2000, blank: false },
      's-2d': { id: 's-2d', title: 'Two days ago', updatedAt: now - 2 * DAY_MS, blank: false },
      's-old': { id: 's-old', title: 'Old pinned', updatedAt: now - 30 * DAY_MS, blank: false },
      's-bot': { id: 's-bot', title: 'Bot Ping', updatedAt: now - 1000, blank: false },
      's-archived': { id: 's-archived', title: 'Archived pinned', updatedAt: now, blank: false },
      's-sub': { id: 's-sub', title: 'Subagent pinned', origin: 'subagent', updatedAt: now, blank: false },
    },
  });

  assert.deepEqual(buckets.map((b) => b.key), ['pinned', 'recent1d', 'recent2to7d', 'inactive', 'hidden']);
  const pinned = buckets[0];
  assert.equal(pinned.label, 'bucketPinned');
  assert.deepEqual(Array.from(pinned.items, (i) => i.id), ['s-bot', 's-2d', 's-old'], 'pinned bucket keeps activity order');
  assert.ok(Array.from(pinned.items).every((i) => i.pinned === true));

  const allIds = buckets.flatMap((b) => Array.from(b.items, (i) => i.id));
  assert.equal(new Set(allIds).size, allIds.length, 'each session appears in exactly one bucket');
  for (const item of pinned.items) {
    for (const other of buckets.slice(1)) {
      assert.ok(!Array.from(other.items).some((i) => i.id === item.id), `${item.id} must not remain in ${other.key}`);
    }
  }
  assert.ok(!allIds.includes('s-archived'), 'archived sessions stay hidden even if pinned');
  assert.ok(!allIds.includes('s-sub'), 'subagent sessions stay hidden even if pinned');
  assert.ok(!allIds.includes('s-missing'), 'stale pin ids are ignored');
  assert.deepEqual(Array.from(buckets[1].items, (i) => i.id), ['s-current']);
});

test('pinned rows render a pressed pin button while free rows stay unpressed', () => {
  const now = Date.now();
  const harness = mountActivityBrowser({
    currentSessionId: 's-free',
    pinnedSessionIds: ['s-pinned'],
    workspaces: [{ workspaceId: 'w', title: 'w', path: 'D:\\w', sessionIds: ['s-pinned', 's-free'] }],
    sessionsById: {
      's-pinned': { id: 's-pinned', title: 'Pinned', updatedAt: now - 5 * 3600 * 1000, blank: false },
      's-free': { id: 's-free', title: 'Free', updatedAt: now, blank: false },
    },
  });
  const rows = rowElementsOf(harness.tree);
  const pinned = rows.get('s-pinned');
  const free = rows.get('s-free');
  assert.ok(pinned?.pinButton, 'pinned row has a pin button');
  assert.ok(free?.pinButton, 'unpinned row has a pin button on hover');
  assert.equal(pinned.pinButton.props.className, 'dsh-it-pin-btn pinned');
  assert.equal(free.pinButton.props.className, 'dsh-it-pin-btn');
  assert.equal(pinned.pinButton.props['aria-pressed'], true);
  assert.equal(free.pinButton.props['aria-pressed'], false);
  assert.equal(pinned.pinButton.props['aria-label'], 'unpinSession');
  assert.equal(free.pinButton.props['aria-label'], 'pinSession');
  harness.unmount();
});

test('pin and unpin work from activity rows and move the session immediately', async () => {
  const now = Date.now();
  const calls = { openSession: [], pinSession: [], unpinSession: [] };
  const storage = { 'dsh.independent-task.activity-groups': JSON.stringify({ pinned: false, recent1d: true, inactive: true }) };
  const harness = mountActivityBrowser({
    currentSessionId: 's-free',
    pinnedSessionIds: [],
    storage,
    calls,
    workspaces: [{ workspaceId: 'w', title: 'w', path: 'D:\\w', sessionIds: ['s-free', 's-old'] }],
    sessionsById: {
      's-free': { id: 's-free', title: 'Pinned target', updatedAt: now - 5 * 3600 * 1000, blank: false },
      's-old': { id: 's-old', title: 'Old but pinned', updatedAt: now - 30 * DAY_MS, blank: false },
    },
  });

  assert.ok(!harness.buckets.some((b) => b.key === 'pinned'), 'starts without a pinned bucket');

  // Pin the 7-hour-old session from its row inside recent1d.
  const before = rowElementsOf(harness.tree).get('s-free');
  assert.ok(before, 'row rendered in expanded recent1d bucket');
  const stopped = [];
  before.pinButton.props.onClick({ stopPropagation: () => stopped.push('click') });
  await Promise.resolve();
  assert.deepEqual(stopped, ['click'], 'pin click does not bubble into row selection');
  assert.deepEqual(calls.pinSession, ['s-free']);
  assert.deepEqual(calls.openSession, [], 'clicking the pin button never opens the session');

  // Store update re-rendered the sidebar: the bucket was created and auto-expanded
  // even though the persisted preference had been collapsed.
  let keys = harness.buckets.map((b) => b.key);
  assert.deepEqual(keys, ['pinned', 'recent1d', 'recent2to7d', 'inactive', 'hidden']);
  assert.deepEqual(Array.from(harness.buckets[0].items, (i) => i.id), ['s-free']);
  assert.deepEqual(Array.from(harness.buckets[1].items, (i) => i.id), []);
  let rows = rowElementsOf(harness.tree);
  assert.ok(rows.has('s-free'), 'newly pinned row is visible in the auto-expanded pinned bucket');
  assert.equal(rows.get('s-free').pinButton.props['aria-pressed'], true);
  assert.equal(JSON.parse(storage['dsh.independent-task.activity-groups']).pinned, true);
  const pinnedSection = harness.tree.children.find((c) => c?.props?.bucket?.key === 'pinned');
  assert.equal(pinnedSection.props.isExpanded, true);
  const pinnedRendered = pinnedSection.type(pinnedSection.props);
  const pinnedHeader = pinnedRendered.children.find((c) => c?.props?.className === 'dsh-it-bucket-header');
  assert.equal(pinnedHeader.children.find((c) => c?.props?.className === 'dsh-it-bucket-title').children[0], 'bucketPinned', 'pinned bucket uses localized title');
  assert.equal(pinnedHeader.children.find((c) => c?.props?.className === 'dsh-it-bucket-count').children[0], '1');

  // Pin the old session too; it leaves the inactive bucket but does not duplicate.
  const oldPin = rowElementsOf(harness.tree).get('s-old');
  oldPin.pinButton.props.onClick({ stopPropagation: () => {} });
  await Promise.resolve();
  keys = harness.buckets.map((b) => b.key);
  assert.deepEqual(keys, ['pinned', 'recent1d', 'recent2to7d', 'inactive', 'hidden']);
  const pinnedIds = Array.from(harness.buckets[0].items, (i) => i.id);
  assert.deepEqual(pinnedIds, ['s-free', 's-old'], 'pinned bucket ordered by last activity');
  assert.equal(Array.from(harness.buckets[3].items).length, 0, 'old pinned session removed from inactive');

  // Unpin from the pinned bucket: the row returns to its activity bucket.
  const pinnedRow = rowElementsOf(harness.tree).get('s-old');
  pinnedRow.pinButton.props.onClick({ stopPropagation: () => {} });
  await Promise.resolve();
  assert.deepEqual(calls.unpinSession, ['s-old']);
  assert.deepEqual(calls.pinSession, ['s-free', 's-old']);
  assert.deepEqual(Array.from(harness.buckets[0].items, (i) => i.id), ['s-free']);
  assert.deepEqual(Array.from(harness.buckets[3].items, (i) => i.id), ['s-old'], 'unpinned old session returns to inactive');
  assert.ok(rowElementsOf(harness.tree).get('s-old'), 'returned row is rendered in the expanded inactive bucket');

  // Unpin the last pinned session: the whole pinned bucket disappears.
  rowElementsOf(harness.tree).get('s-free').pinButton.props.onClick({ stopPropagation: () => {} });
  await Promise.resolve();
  assert.ok(!harness.buckets.some((b) => b.key === 'pinned'), 'empty pinned bucket is removed');
  assert.deepEqual(harness.buckets.map((b) => b.key), ['recent1d', 'recent2to7d', 'inactive', 'hidden']);
  harness.unmount();
});

test('a manually collapsed pinned bucket stays collapsed until a new pin arrives', async () => {
  const now = Date.now();
  const storage = {};
  const harness = mountActivityBrowser({
    currentSessionId: 's-free',
    pinnedSessionIds: ['s-pinned'],
    storage,
    workspaces: [{ workspaceId: 'w', title: 'w', path: 'D:\\w', sessionIds: ['s-pinned', 's-free'] }],
    sessionsById: {
      's-pinned': { id: 's-pinned', title: 'Pinned', updatedAt: now - 5 * 3600 * 1000, blank: false },
      's-free': { id: 's-free', title: 'Free', updatedAt: now - 3600 * 1000, blank: false },
    },
  });

  const sectionOf = (key) => harness.tree.children.find((c) => c?.props?.bucket?.key === key);
  assert.equal(sectionOf('pinned').props.isExpanded, true, 'pinned bucket defaults to expanded');
  assert.ok(rowElementsOf(harness.tree).has('s-pinned'));

  // Collapse it through its header button.
  const headerOf = (key) => {
    const section = sectionOf(key);
    const rendered = section.type(section.props);
    return rendered.children.find((c) => c?.props?.className === 'dsh-it-bucket-header');
  };
  headerOf('pinned').props.onClick();
  assert.equal(sectionOf('pinned').props.isExpanded, false, 'header click collapses pinned bucket');
  assert.equal(JSON.parse(storage['dsh.independent-task.activity-groups']).pinned, false);
  assert.ok(!rowElementsOf(harness.tree).has('s-pinned'), 'collapsed pinned bucket hides rows');

  // Another session finishing (activity change) must not force the bucket open again.
  harness.store.setSession('s-free', { updatedAt: Date.now(), running: true });
  assert.equal(sectionOf('pinned').props.isExpanded, false, 'ordinary activity does not re-expand a collapsed pinned bucket');
  assert.equal(sectionOf('pinned').props.bucket.items.length, 1, 'pinned session stays listed while collapsed');

  // A brand-new pin is different: it must be visible immediately.
  const freeRow = rowElementsOf(harness.tree).get('s-free');
  freeRow.pinButton.props.onClick({ stopPropagation: () => {} });
  await Promise.resolve();
  assert.equal(sectionOf('pinned').props.isExpanded, true, 'new pin auto-expands the pinned bucket');
  assert.deepEqual(Array.from(sectionOf('pinned').props.bucket.items, (i) => i.id), ['s-free', 's-pinned']);
  harness.unmount();
});
