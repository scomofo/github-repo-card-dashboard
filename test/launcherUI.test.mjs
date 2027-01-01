import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const sources = await Promise.all(['launcherSettings', 'launcher'].map(name =>
  readFile(new URL('../assets/' + name + '.js', import.meta.url), 'utf8')));

function fixture(request) {
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        value: '', innerHTML: '', classList: { contains: () => false, toggle() {}, remove() {} },
        addEventListener(name, fn) { listeners[name] = fn; },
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
    renderLocalViews() {}, hydrateProjectIcons() {}, showToast: value => errors.push(value)
  });
  const click = (launcher, key) => handlers.click({ target: { closest: () => ({ dataset: { launcher, key } }) } });
  const select = (profile, value) => handlers.change({ target: { dataset: { profile }, value } });
  return { app, repo, launches, select, errors, click, byId, prefs: window.launcherSettings.read };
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
