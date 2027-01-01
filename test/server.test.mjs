import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboardServer } from '../server.mjs';

async function fixture(t) {
  const calls = [];
  const server = createDashboardServer({ localManager: {
    async status(repos) { calls.push({ repos }); return { root: '/test/repos', gitAvailable: true, repos: [] }; },
    async runAction(input) {
      calls.push(input);
      if (input.fullName === 'owner/dirty') throw Object.assign(new Error('Save your local changes first.'), { statusCode: 409 });
      return { message: 'Cloned.' };
    },
    async readLog({ fullName }) {
      calls.push({ log: fullName });
      if (fullName === 'owner/missing') return { exists: false };
      return { exists: true, truncated: false, log: 'npm install\ndone\n' };
    },
    async readIcon({ fullName }) {
      calls.push({ icon: fullName });
      if (fullName === 'owner/missing') return null;
      return { bytes: Buffer.from('<svg></svg>'), contentType: 'image/svg+xml' };
    }
  } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const health = await fetch(`${base}/api/health`).then((res) => res.json());
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Repo-Dashboard-Token': health.csrfToken, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { calls, port, base, health, post };
}

test('health identifies the app and local actions require the server session token', async (t) => {
  const f = await fixture(t);
  assert.equal(f.health.app, 'repo-dashboard');
  assert.equal(f.health.localRepos, true);
  assert.match(f.health.csrfToken, /^[a-f0-9]{64}$/);
  const rejected = await f.post('/api/local/action', { fullName: 'owner/repo', action: 'clone' }, { 'X-Repo-Dashboard-Token': '' });
  assert.equal(rejected.status, 403);
  assert.equal(f.calls.length, 0);
  const accepted = await f.post('/api/local/action', { fullName: 'owner/repo', action: 'clone', githubToken: 'do-not-forward', path: '/outside' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(f.calls, [{ fullName: 'owner/repo', action: 'clone' }]);
});

test('foreign origins and DNS rebinding hosts cannot read health or run actions', async (t) => {
  const f = await fixture(t);
  for (const headers of [{ Origin: 'https://example.com' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await f.post('/api/local/status', { repos: [] }, headers)).status, 403);
  }
  const status = await new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: f.port, path: '/api/health', headers: { Host: `attacker.example:${f.port}` } }, (res) => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
  assert.equal(f.calls.length, 0);
});

test('local API rejects malformed requests, unsafe media types and unsupported methods', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/local/action', '{')).status, 400);
  assert.equal((await f.post('/api/local/action', 'null')).status, 400);
  assert.equal((await f.post('/api/local/action', '[]')).status, 400);
  assert.equal((await f.post('/api/local/action', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await fetch(`${f.base}/api/local/action`)).status, 405);
  assert.equal((await f.post('/api/local/missing', {})).status, 404);
  assert.equal((await f.post('/api/local/action', JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }))).status, 413);
  assert.equal(f.calls.length, 0);
});

test('local status is returned and actionable Git conflicts keep their safe message', async (t) => {
  const f = await fixture(t);
  const status = await f.post('/api/local/status', { repos: ['owner/repo'] });
  assert.deepEqual(await status.json(), { root: '/test/repos', gitAvailable: true, repos: [] });
  const conflict = await f.post('/api/local/action', { fullName: 'owner/dirty', action: 'update' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'Save your local changes first.' });
});

test('only public dashboard assets are served, with no caching of the session secret', async (t) => {
  const f = await fixture(t);
  const page = await fetch(f.base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Repo Dashboard/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  for (const path of ['/.git/config', '/server.mjs', '/src/localRepos.mjs', '/package.json', '/%2e%2e/server.mjs']) {
    assert.equal((await fetch(`${f.base}${path}`)).status, 404, path);
  }
  const health = await fetch(`${f.base}/api/health`);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('access-control-allow-origin'), null);
});

test('existing read-only chat still works without an AI key', async (t) => {
  if (process.env.OPENAI_API_KEY) return t.skip('Avoid live AI calls in tests.');
  const f = await fixture(t);
  const response = await f.post('/chat', { message: 'overview', repos: [], githubToken: '' });
  assert.equal(response.status, 200);
  assert.match((await response.json()).text, /not loaded any repositories/);
});

test('project icons are served as binary to the local session only', async (t) => {
  const f = await fixture(t);
  const response = await f.post('/api/local/icon', { fullName: 'owner/repo' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await response.text(), '<svg></svg>');
  const missing = await f.post('/api/local/icon', { fullName: 'owner/missing' });
  assert.equal(missing.status, 404);
  const rejected = await f.post('/api/local/icon', { fullName: 'owner/repo' }, { 'X-Repo-Dashboard-Token': 'bad' });
  assert.equal(rejected.status, 403);
});

test('install log tails are served to the local session only', async (t) => {
  const f = await fixture(t);
  const response = await f.post('/api/local/log', { fullName: 'owner/repo' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { exists: true, truncated: false, log: 'npm install\ndone\n' });
  const missing = await f.post('/api/local/log', { fullName: 'owner/missing' });
  assert.deepEqual(await missing.json(), { exists: false });
  const rejected = await f.post('/api/local/log', { fullName: 'owner/repo' }, { 'X-Repo-Dashboard-Token': 'bad' });
  assert.equal(rejected.status, 403);
});

test('launcher endpoints expose public scripts and forward only scoped action fields', async t => {
  const events = [];
  const processManager = {
    list() { return [{ key: 'owner/app', status: 'running' }]; },
    async stop(key) { events.push({ stop: key }); return { status: 'stopped' }; },
    async open(key) { events.push({ open: key }); return { status: 'running' }; },
    async shutdown() { events.push({ shutdown: true }); }
  };
  const localManager = {
    async checkUpdates(repos) { events.push({ check: repos }); return { repos: [] }; },
    async previewUpdate(fullName) { events.push({ preview: fullName }); return { commits: [] }; },
    async runAction(action) { events.push(action); return { message: 'Done' }; }
  };
  const server = createDashboardServer({ processManager, localManager });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const { csrfToken } = await fetch(base + '/api/health').then(res => res.json());
  for (const name of ['launcher.css', 'launcher.js', 'launcherSettings.js']) {
    const res = await fetch(base + '/assets/' + name);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), name.endsWith('.css') ? /css/ : /javascript/);
    await res.text();
  }
  const post = (endpoint, body, token = csrfToken) => fetch(base + '/api/local/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Repo-Dashboard-Token': token },
    body: JSON.stringify({ ...body, pid: 1, path: '/elsewhere', command: 'ignored', githubToken: 'SECRET' })
  });
  const key = 'owner/app';
  for (const endpoint of ['processes', 'check-updates', 'preview-update']) {
    assert.equal((await post(endpoint, { action: 'stop', key }, '')).status, 403);
  }
  assert.equal((await post('processes', { action: 'stop' })).status, 400);
  assert.equal((await post('processes', { action: 'start', key })).status, 400);
  assert.equal((await post('action', { action: 'launch', fullName: key, profile: 'shell' })).status, 400);
  assert.equal((await post('apps', { action: 'launch-linked', id: 'x', profile: 'shell' })).status, 400);
  assert.equal((await (await post('processes', { action: 'list' })).json()).processes[0].key, key);
  await post('processes', { action: 'open', key });
  await post('processes', { action: 'stop', key });
  await post('check-updates', { repos: [key] });
  await post('preview-update', { fullName: key });
  await post('action', { action: 'launch', fullName: key, profile: 'production' });
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  assert.deepEqual(events, [
    { open: key }, { stop: key }, { check: [key] }, { preview: key },
    { action: 'launch', fullName: key, profile: 'production' }, { shutdown: true }
  ]);
});

test('maintenance endpoints use session protection and pass reviewed IDs without accepting paths or commands', async t => {
  const calls = [];
  const server = createDashboardServer({
    localManager: {
      doctor: async fullName => calls.push({ doctor: fullName }),
      repairDependencies: async fullName => calls.push({ repairDependencies: fullName }),
      editFile: async (fullName, action) => calls.push({ fullName, action }),
      storage: async input => calls.push(input),
      runAction: async input => calls.push(input)
    },
    appLibrary: { request: async input => calls.push(input) },
    dashboardUpdater: { request: async input => calls.push(input) }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const { csrfToken } = await fetch(base + '/api/health').then(res => res.json());
  function post(route, payload, token = csrfToken) {
    return fetch(base + '/api/local/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Repo-Dashboard-Token': token },
      body: JSON.stringify({ ...payload, path: '/untrusted', target: '/path', githubToken: 'PRIVATE', command: 'ignored', url: 'https://example.com' })
    });
  }
  for (const route of ['storage', 'doctor', 'fix', 'apps', 'dashboard-update', 'menu']) {
    assert.equal((await post(route, { action: 'clean' }, '')).status, 403);
  }
  const fullName = 'team/app';
  const storage = { action: 'clean', fullName, items: ['.cache'] };
  const rollback = { action: 'rollback', fullName, from: 'a'.repeat(40), to: 'b'.repeat(40) };
  await post('doctor', { fullName });
  await post('fix', { fullName, action: 'repair-dependencies' });
  await post('fix', { fullName, action: 'edit-config' });
  await post('apps', { id: 'previous', action: 'edit-manifest' });
  assert.equal((await post('fix', { fullName, action: 'run' })).status, 400);
  await post('storage', storage);
  await post('action', rollback);
  await post('apps', { action: 'repair', id: 'previous', suggestionId: 'verified' });
  await post('dashboard-update', { action: 'check' });
  assert.deepEqual(calls, [
    { doctor: fullName }, { repairDependencies: fullName }, { fullName, action: 'edit-config' },
    { action: 'edit-manifest', fullName: undefined, id: 'previous' }, storage, rollback,
    { action: 'repair', fullName: undefined, id: 'previous', suggestionId: 'verified' },
    { action: 'check', revision: undefined }
  ]);
});

test('dashboard replacement rejects active jobs and concurrent changes, releases errors and closes after success', async t => {
  const jobs = [{ status: 'running' }];
  let started, release;
  const busy = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const installed = [];
  const server = createDashboardServer({
    processManager: { list: () => jobs, async shutdown() {} },
    localManager: { runAction: async () => { started(); await pending; return { ok: true }; } },
    dashboardUpdater: { request: async ({ revision }) => {
      if (revision === 'invalid') throw Object.assign(new Error('Expired review.'), { statusCode: 409 });
      installed.push(revision);
      return { updated: true };
    } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); if (server.listening) server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const { csrfToken } = await fetch(base + '/api/health').then(res => res.json());
  const post = (revision, endpoint = 'dashboard-update') => fetch(base + '/api/local/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Repo-Dashboard-Token': csrfToken },
    body: JSON.stringify({ action: endpoint === 'action' ? 'update' : 'apply', revision })
  });
  assert.equal((await post('active')).status, 409);
  jobs.length = 0;
  const mutation = post('local', 'action');
  await busy;
  assert.equal((await post('concurrent')).status, 409);
  release();
  await mutation;
  assert.equal((await post('invalid')).status, 409);
  assert.deepEqual(await (await post('selected')).json(), { updated: true });
  assert.deepEqual(installed, ['selected']);
  assert.equal(server.listening, false);
});
