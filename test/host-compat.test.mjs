import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_PATH,
  CLEANUP_API_PATH,
  CONFIG_API_PATH,
  apply,
  resolveParent,
} from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_PATH = join(__dirname, '..', 'package.json');

function createHarness({ workspaces = [], envDirs = {}, sessionsList = [], surfaceEvents = [] } = {}) {
  const routes = new Map();
  const listeners = new Map();
  const archived = [];
  const deleted = [];

  const ctx = {
    workspaceRegistry: {
      list: () => workspaces,
      environments: {
        mainDirectory: (envId) => {
          if (!(envId in envDirs)) throw new Error(`unknown environment: ${envId}`);
          return envDirs[envId];
        },
      },
      resolveByPath: async () => undefined,
      archiveSession: async (sessionId, options) => {
        archived.push({ sessionId, options });
      },
      delete: async (workspaceId) => {
        deleted.push(workspaceId);
      },
      create: async (path, title) => {
        const ws = {
          id: `ws-${workspaces.length + 1}`,
          defaultEnvironmentId: `env-${workspaces.length + 1}`,
          title,
          sessionIds: [],
          setTitle: async (next) => {
            ws.title = next;
          },
        };
        envDirs[ws.defaultEnvironmentId] = path;
        workspaces.push(ws);
        return ws;
      },
    },
    sessionController: {
      create: async ({ workspaceId }) => {
        const ws = workspaces.find((w) => w.id === workspaceId);
        const sessionId = `sess-${Date.now()}`;
        ws?.sessionIds.push(sessionId);
        return { sessionId };
      },
    },
    commands: {
      register: () => () => {},
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
    connection: {},
    get: (name) => {
      if (name === 'sessions') return { list: () => sessionsList };
      if (name === 'sessionQuery') {
        return { readSurface: async () => ({ events: surfaceEvents }) };
      }
      return undefined;
    },
    on: (eventName, fn) => {
      listeners.set(eventName, fn);
      return () => listeners.delete(eventName);
    },
    effect: () => {},
  };

  return { ctx, routes, listeners, archived, deleted };
}

function createReq(method, body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host: 'remote.example.com:8443' };
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    req.emit('end');
  });
  return req;
}

function createRes() {
  let statusCode = 0;
  let rawBody = '';
  return {
    writeHead: (code) => {
      statusCode = code;
    },
    end: (chunk = '') => {
      rawBody += String(chunk);
    },
    result: () => ({ status: statusCode, body: rawBody ? JSON.parse(rawBody) : null }),
  };
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });

test('package.json fences engines.dsh to DSH 0.4.x', async () => {
  const pkg = JSON.parse(await readFile(PKG_PATH, 'utf8'));
  assert.equal(pkg.engines?.dsh, '^0.4.0-rc.2');
});

test('resolveParent reads mainDirectory(defaultEnvironmentId) without Workspace.path', () => {
  const rootA = join(tmpdir(), 'dsh-root-a');
  const rootB = join(tmpdir(), 'dsh-root-b');
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a', sessionIds: ['s-old'] };
  const wsB = { id: 'ws-b', defaultEnvironmentId: 'env-b', sessionIds: ['s-new'] };
  const { ctx } = createHarness({
    workspaces: [wsA, wsB],
    envDirs: { 'env-a': join(rootA, 'task-a'), 'env-b': join(rootB, 'task-b') },
    sessionsList: [
      { id: 's-old', header: { createdAt: 100 } },
      { id: 's-new', header: { createdAt: 200 } },
    ],
  });

  assert.equal(resolveParent(ctx, {}), rootB);

  // When sessions service provides nothing, fall back to workspaces[0].
  const fallback = createHarness({
    workspaces: [wsA, wsB],
    envDirs: { 'env-a': join(rootA, 'task-a'), 'env-b': join(rootB, 'task-b') },
    sessionsList: [],
  });
  assert.equal(resolveParent(fallback.ctx, {}), rootA);

  // When workspaces[0] has a dangling environment, fall back to dirname(process.cwd()) without throwing.
  const dangling = createHarness({
    workspaces: [{ id: 'ws-bad', defaultEnvironmentId: 'env-missing', sessionIds: [] }],
    envDirs: {},
    sessionsList: [],
  });
  assert.equal(resolveParent(dangling.ctx, {}), dirname(process.cwd()));
});

test('cold-path session/title sync reads marker via defaultEnvironmentId', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-it-title-'));
  try {
    const ownedDir = join(sandbox, '2026-12-30_000102');
    const foreignDir = join(sandbox, 'foreign-proj');
    await mkdir(ownedDir);
    await mkdir(foreignDir);
    await writeFile(
      join(ownedDir, '.dsh-independent-task.json'),
      JSON.stringify({ tag: 'dsh-independent-task', name: '2026-12-30_000102' }),
      'utf8',
    );

    const titles = new Map();
    const wsOwned = {
      id: 'ws-owned',
      defaultEnvironmentId: 'env-owned',
      title: '2026-12-30_000102',
      sessionIds: ['s-owned'],
      setTitle: async (t) => {
        wsOwned.title = t;
        titles.set('ws-owned', t);
      },
    };
    const wsForeign = {
      id: 'ws-foreign',
      defaultEnvironmentId: 'env-foreign',
      title: 'foreign-proj',
      sessionIds: ['s-foreign'],
      setTitle: async (t) => {
        wsForeign.title = t;
        titles.set('ws-foreign', t);
      },
    };
    const wsDangling = {
      id: 'ws-dangling',
      defaultEnvironmentId: 'env-missing',
      title: 'dangling',
      sessionIds: ['s-dangling'],
      setTitle: async (t) => {
        titles.set('ws-dangling', t);
      },
    };

    const { ctx, listeners } = createHarness({
      workspaces: [wsOwned, wsForeign, wsDangling],
      envDirs: { 'env-owned': ownedDir, 'env-foreign': foreignDir },
    });
    apply(ctx, {});

    const onEvent = listeners.get('session/event');
    assert.equal(typeof onEvent, 'function');

    onEvent({ id: 's-owned' }, { type: 'session/title', data: { title: 'Synced Task' } });
    onEvent({ id: 's-foreign' }, { type: 'session/title', data: { title: 'Must Not Rename' } });
    onEvent({ id: 's-dangling' }, { type: 'session/title', data: { title: 'Must Not Crash' } });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(titles.get('ws-owned'), 'Synced Task');
    assert.equal(titles.has('ws-foreign'), false);
    assert.equal(titles.has('ws-dangling'), false);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('all routes enforce auth required and DSH 0.4 owner peer guard', async () => {
  const { ctx, routes } = createHarness();
  apply(ctx, {});

  for (const path of [API_PATH, CONFIG_API_PATH, CLEANUP_API_PATH]) {
    const route = routes.get(path);
    assert.ok(route, `route registered: ${path}`);
    assert.equal(route.auth, 'required');

    const aborted = new AbortController();
    aborted.abort();
    const deniedPeers = [
      undefined,
      { principal: { kind: 'guest' }, signal: new AbortController().signal },
      { principal: { kind: 'owner' }, signal: aborted.signal },
    ];
    for (const peer of deniedPeers) {
      const res = createRes();
      await route.handler(createReq(path === CONFIG_API_PATH ? 'GET' : 'POST', {}), res, peer);
      assert.equal(res.result().status, 403);
    }
  }

  // Non-loopback host still succeeds once WebServer passes an admitted owner Peer.
  const configRes = createRes();
  await routes.get(CONFIG_API_PATH).handler(createReq('GET'), configRes, ownerPeer());
  assert.equal(configRes.result().status, 200);
  assert.equal(configRes.result().body?.ok, true);
});

test('cleanup route resolves folder via defaultEnvironmentId and keeps safety guards', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-it-clean-'));
  try {
    const folderName = '2026-12-30_000506';
    const taskDir = join(sandbox, folderName);
    await mkdir(taskDir);
    await writeFile(
      join(taskDir, '.dsh-independent-task.json'),
      JSON.stringify({ tag: 'dsh-independent-task', name: folderName }),
      'utf8',
    );

    const ws = {
      id: 'ws-clean',
      defaultEnvironmentId: 'env-clean',
      title: folderName,
      sessionIds: ['s-empty'],
    };

    // 1. Dangling environment fails closed with workspace-mismatch.
    const mismatchHarness = createHarness({ workspaces: [ws], envDirs: {} });
    apply(mismatchHarness.ctx, {});
    const mismatchRes = createRes();
    await mismatchHarness.routes.get(CLEANUP_API_PATH).handler(
      createReq('POST', { workspaceId: 'ws-clean', sessionId: 's-empty', path: taskDir }),
      mismatchRes,
      ownerPeer(),
    );
    assert.equal(mismatchRes.result().status, 409);
    assert.equal(mismatchRes.result().body?.error, 'workspace-mismatch');
    assert.equal(existsSync(taskDir), true);

    // 2. Non-empty session is refused even with valid environment.
    const busyHarness = createHarness({
      workspaces: [ws],
      envDirs: { 'env-clean': taskDir },
      surfaceEvents: [{ type: 'user/message' }],
    });
    apply(busyHarness.ctx, {});
    const busyRes = createRes();
    await busyHarness.routes.get(CLEANUP_API_PATH).handler(
      createReq('POST', { workspaceId: 'ws-clean', sessionId: 's-empty', path: taskDir }),
      busyRes,
      ownerPeer(),
    );
    assert.equal(busyRes.result().status, 400);
    assert.equal(busyRes.result().body?.error, 'session-has-messages');
    assert.equal(existsSync(taskDir), true);

    // 3. Verified empty task is deleted and unregistered cleanly.
    const okHarness = createHarness({
      workspaces: [ws],
      envDirs: { 'env-clean': taskDir },
      surfaceEvents: [],
    });
    apply(okHarness.ctx, {});
    const okRes = createRes();
    await okHarness.routes.get(CLEANUP_API_PATH).handler(
      createReq('POST', { workspaceId: 'ws-clean', sessionId: 's-empty', path: taskDir }),
      okRes,
      ownerPeer(),
    );
    assert.equal(okRes.result().status, 200);
    assert.equal(okRes.result().body?.cleaned, true);
    assert.equal(existsSync(taskDir), false);
    assert.deepEqual(okHarness.archived, [{ sessionId: 's-empty', options: { stopActivity: true } }]);
    assert.deepEqual(okHarness.deleted, ['ws-clean']);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
