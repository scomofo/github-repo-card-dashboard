import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const sources = await Promise.all(['launcherSettings', 'workspaceTools', 'launcher'].map(name =>
  readFile(new URL('../assets/' + name + '.js', import.meta.url), 'utf8')));

function fixture(request) {
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        id, dataset: {}, focus() {}, scrollIntoView() {}, setAttribute(name, value) { this[name] = value; },
        value: '', innerHTML: '', classList: { contains: () => false, toggle() {}, remove() {} },
        addEventListener(name, fn) {
          const previous = listeners[name];
          listeners[name] = event => { previous?.(event); return fn(event); };
        },
        showModal() { this.open = true; }, close() { this.open = false; listeners.close?.(); },
        replaceChildren() { this.innerHTML = ''; }, querySelector() {}, listeners
      });
    }
    return elements.get(id);
  };
  const handlers = {};
  const storage = new Map();
  const window = {};
  const context = vm.createContext({
    document: {
      getElementById: byId, addEventListener(name, fn) { handlers[name] = fn; }, querySelectorAll() { return []; }
    },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    window, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, CSS: { escape: s => s }
  });
  for (const source of sources) vm.runInContext(source, context);
  const repo = { fullName: 'team/site', state: 'ready', installed: true, project: { canLaunch: true, modes: ['auto', 'dev', 'start', 'production'] } };
  const state = {
    repos: [repo], server: { appLibrary: true },
    local: { pending: new Set(), launchMessages: new Map(), gitAvailable: true, repos: new Map([[repo.fullName, repo]]) }
  };
  const launches = [];
  const errors = [];
  const app = window.createLauncher({
    els: new Proxy({}, { get: (_, id) => byId(id) }), state, icon: () => '',
    escapeHtml: value => String(value ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    localRequest: request, localManagerReady: () => true, canUpdateLocal: () => true, batchAction: () => 'update',
    libraryAction: (action, data) => launches.push({ action, ...data }),
    readLocalStatus() {}, renderLocalViews() {}, hydrateProjectIcons() {}, showToast: value => errors.push(value)
  });
  const click = (launcher, key) => handlers.click({ target: { closest: () => ({ dataset: { launcher, key } }) } });
  const select = (profile, value) => handlers.change({ target: { dataset: { profile }, value } });
  const press = async (key, modifiers = {}, target) => {
    await (target?.listeners || handlers).keydown({ key, ...modifiers, preventDefault() {}, stopPropagation() {} });
    await new Promise(resolve => setImmediate(resolve));
  };
  return { app, repo, launches, select, errors, click, press, byId, prefs: window.launcherSettings.read };
}

test('library ordering, favorite and recent selections persist by app identity', async () => {
  const { app, click, byId, prefs } = fixture(async () => ({ processes: [] }));
  const apps = ['one', 'two'].map(id => ({ id, name: id, kind: 'app', target: id + '.app' }));
  app.renderApps(apps);
  await click('later', 'linked/one');
  await click('favorite', 'linked/two');
  app.launched('linked/two');
  assert.deepEqual([...prefs().order], ['linked/two', 'linked/one']);
  assert.deepEqual([...prefs().favorites], ['linked/two']);
  assert.deepEqual([...prefs().recent], ['linked/two']);
  byId('appSearch').value = 'one';
  app.renderApps();
  assert.doesNotMatch(byId('appList').innerHTML, /linked\/two/);
});

test('restart preserves the selected profile across a delayed stop and view switch', async () => {
  let release;
  const stop = new Promise(resolve => { release = resolve; });
  const key = 'linked/one';
  const { app, launches, click, select, byId } = fixture(async (_, data) => data.action === 'stop'
    ? stop : { processes: [{ key, status: 'running', url: 'http://localhost:9800/' }] });
  app.renderApps([{ id: 'one', name: 'Website', kind: 'folder', modes: ['auto', 'production'] }]);
  app.connected();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(byId('appList').innerHTML, /data-launcher="open"/);
  select(key, 'production');
  const restarting = click('restart', key);
  app.showLibrary(false);
  release({ status: 'stopped' });
  await restarting;
  assert.equal(launches.length, 1);
  assert.equal(launches[0].action, 'launch-linked');
  assert.equal(launches[0].profile, 'production');
});

test('a stale background check cannot override a later preview and remote text is escaped', async () => {
  let complete;
  const checks = new Promise(resolve => { complete = resolve; });
  const { app, click, repo, byId } = fixture(async endpoint => endpoint.endsWith('/check-updates') ? checks : {
    status: 'blocked', message: 'Diverged', commits: [{ sha: 'abcdef', subject: '<unsafe>' }], files: [{ status: 'A', path: '<unsafe>' }]
  });
  const checking = click('check');
  await app.preview(repo.fullName);
  complete({ repos: [{ fullName: repo.fullName, status: 'available' }] });
  await checking;
  const preview = byId('launcherBody').innerHTML;
  assert.doesNotMatch(preview, /<unsafe>|data-launcher="update"/);
  assert.match(preview, /&lt;unsafe&gt;/);
  assert.match(app.card(repo, repo.fullName, false), /Needs attention/);
  assert.doesNotMatch(app.card(repo, repo.fullName, false), /Update available/);
});

test('Ctrl K opens the palette and keyboard navigation launches the selected filtered app once', async () => {
  const requests = [];
  const apps = ['one', 'two'].map(id => ({ id, name: 'Site ' + id, kind: 'app' }));
  const { press, click, byId } = fixture(async (endpoint, data) => {
    if (endpoint.endsWith('/processes')) return { processes: [] };
    if (data.action === 'list') return { apps };
    requests.push({ ...data });
  });
  await press('k', { ctrlKey: true });
  assert.equal(byId('launcherDialog').open, true);
  const search = byId('paletteSearch');
  search.value = 'linked site';
  search.listeners.input();
  assert.doesNotMatch(byId('paletteResults').innerHTML, /team\/site/);
  await press('ArrowDown', {}, search);
  assert.equal(search['aria-activedescendant'], 'paletteItem1');
  byId('paletteItem1').click = () => click('choose', '1');
  await press('Enter', {}, search);
  assert.equal(byId('launcherDialog').open, false);
  assert.deepEqual(requests, [{ action: 'launch-linked', id: 'two', profile: 'auto' }]);
});

test('Escape closes a Command K palette while the catalog is loading and ignores late results', async () => {
  let finish;
  const catalog = new Promise(resolve => { finish = resolve; });
  const { press, byId } = fixture(() => catalog);
  await press('K', { metaKey: true });
  assert.equal(byId('launcherDialog').open, true);
  const search = byId('paletteSearch');
  search.value = 'late';
  search.listeners.input();
  await press('Escape', {}, search);
  assert.equal(byId('launcherDialog').open, false);
  finish({ apps: [{ id: 'one', name: 'Late result', kind: 'app' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(byId('paletteResults').innerHTML, /Late result/);
});

test('collections persist, use saved profiles and skip active, missing and removed apps', async () => {
  const apps = ['active', 'moved', 'removed'].map(id => ({ id, name: id, kind: 'folder' }));
  apps.push({ kind: 'checkout', fullName: 'team/site', name: 'site', modes: ['auto', 'production'] });
  const requests = [];
  const { app, byId, click, select, prefs } = fixture(async (endpoint, data) => {
    if (endpoint.endsWith('/processes')) return { processes: [{ key: 'linked/active', status: 'running' }] };
    if (data.action === 'list') return { apps: [apps[0], { ...apps[1], missing: true }, apps[3]] };
    requests.push({ ...data });
  });
  app.renderApps(apps);
  app.connected();
  select('team/site', 'production');
  await click('new-group');
  const body = byId('launcherBody');
  byId('collectionName').value = 'Morning';
  body.querySelectorAll = () => apps.map(item => ({ value: item.fullName || 'linked/' + item.id }));
  await click('save-group');
  assert.equal(prefs().collections[0].name, 'Morning');
  await click('launch-group');
  assert.match(body.innerHTML, /Already active/);
  assert.match(body.innerHTML, /Link missing/);
  assert.match(body.innerHTML, /Not in this library/);
  assert.deepEqual(requests, [{ action: 'launch', fullName: 'team/site', profile: 'production' }]);
});

test('rollback waits for confirmation and submits only the reviewed revisions', async () => {
  const requests = [];
  const rollback = { from: '1234', to: 'abcd', branch: 'main', managed: true };
  const { click, byId, repo } = fixture(async (endpoint, data) => {
    if (endpoint.endsWith('/status')) return { repos: [{ rollback }] };
    requests.push({ ...data });
    return { message: 'Restored.' };
  });
  await click('rollback', repo.fullName);
  assert.match(byId('launcherBody').innerHTML, /1234.*abcd.*setup scripts/s);
  assert.deepEqual(requests, []);
  await click('apply-rollback', repo.fullName);
  assert.deepEqual(requests, [{ action: 'rollback', fullName: repo.fullName, from: '1234', to: 'abcd' }]);
});

test('cleanup only moves the reviewed folder after confirmation', async () => {
  const requests = [];
  const { click, byId, repo } = fixture(async (_, { action, items }) => {
    requests.push([action, ...(items || [])]);
    return { total: 2048, items: ['dist', 'build'].map(id => ({ id, label: id, bytes: 1024, canClean: true })) };
  });
  await click('storage', repo.fullName);
  const body = byId('launcherBody');
  body.querySelectorAll = () => [{ value: 'dist' }];
  await click('review-clean', repo.fullName);
  assert.match(body.innerHTML, /<code>dist<\/code>/);
  assert.doesNotMatch(body.innerHTML, /<code>build<\/code>/);
  assert.deepEqual(requests, [['scan']]);
  await click('clean', repo.fullName);
  assert.deepEqual(requests, [['scan'], ['clean', 'dist']]);
});

test('each doctor issue offers a scoped fix and dependency repair requires a fresh review', async () => {
  const calls = [];
  const { click, byId, repo } = fixture(async (url, data) => {
    calls.push([url, { ...data }]);
    if (url.endsWith('/doctor')) return { kind: 'node', manager: 'npm', checks: [
      { status: 'error', name: 'Packages', message: 'missing', fix: 'repair-dependencies' },
      { status: 'warn', name: 'Configuration', message: 'Review', fix: 'edit-config' },
      { status: 'warn', name: 'Project files', message: 'Invalid', fix: 'edit-manifest' },
      { status: 'error', name: 'Runtime', message: 'Missing', fix: 'node' },
      { status: 'warn', name: 'Unknown', message: 'Review', fix: 'https://untrusted.invalid/' }
    ] };
    return { message: 'Repaired.' };
  });
  const body = byId('launcherBody');
  await click('doctor', repo.fullName);
  assert.match(body.innerHTML, /Reinstall dependencies.*Edit settings.*Edit package.json.*Get Node.js.*Open folder/s);
  assert.doesNotMatch(body.innerHTML, /untrusted/);
  await click('confirm-fix');
  await click('fix', 'repair-dependencies');
  assert.match(body.innerHTML, /setup and build scripts/);
  assert.equal(calls.length, 1);
  await click('close');
  await click('confirm-fix');
  assert.equal(calls.length, 1);
  await click('doctor', repo.fullName);
  await click('fix', 'repair-dependencies');
  await click('confirm-fix');
  assert.deepEqual(calls.slice(2), [
    ['/api/local/fix', { action: 'repair-dependencies', fullName: repo.fullName }],
    ['/api/local/doctor', { fullName: repo.fullName }]
  ]);
  assert.equal(byId('launcherNotice').textContent, 'Repaired.');
});

test('linked folder fixes and repair errors use the saved ID and provide an actionable retry', async () => {
  const calls = [];
  const { click, byId, app } = fixture(async (_, data) => {
    calls.push({ ...data });
    if (data.action === 'doctor') return { kind: 'node', checks: [
      { name: 'Configuration', status: 'warn', fix: 'edit-config' }
    ] };
    if (data.action === 'repair-dependencies') throw new Error('LOCKFILE_MISMATCH');
    if (data.fullName === 'linked/existing') return { exists: true, log: '<example error>' };
    return { message: 'Editor opened.' };
  });
  const body = byId('launcherBody');
  app.renderApps([{ id: 'existing', kind: 'folder', name: 'Example' }]);
  app.failed('linked/existing', 'App failed. A dependency or command is missing.');
  assert.match(byId('appList').innerHTML, /Fix app/);
  await click('linked-doctor', 'existing');
  await click('fix', 'edit-config');
  assert.match(body.innerHTML, /blank settings/);
  assert.equal(calls.length, 1);
  await click('confirm-fix');
  assert.deepEqual(calls[1], { action: 'edit-config', id: 'existing' });
  await click('fix', 'repair-dependencies');
  await click('confirm-fix');
  assert.match(body.innerHTML, /Repair lockfile/);
  await click('fix-log');
  assert.equal(byId('fixLog').textContent, '<example error>');
  await click('fix', 'repair-lockfile');
  assert.match(body.innerHTML, /rewrite the project lockfile/);
  await click('confirm-fix');
  assert.deepEqual(calls.at(-2), { action: 'repair-lockfile', id: 'existing' });
});
