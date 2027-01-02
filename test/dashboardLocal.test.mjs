import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^    init\(\);$/m, '');

class Element {
  constructor() {
    this.children = [];
    this.attributes = {};
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this.innerHTML = '';
    this.listeners = new Map();
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const enabled = force ?? !classes.has(name);
        if (enabled) classes.add(name);
        else classes.delete(name);
        return enabled;
      }
    };
  }
  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(listener);
  }
  querySelector(selector) {
    this.matches ??= new Map();
    if (!this.matches.has(selector)) this.matches.set(selector, new Element());
    return this.matches.get(selector);
  }
  focus() {}
  setAttribute(name, value) { this.attributes[name] = value; }
  appendChild(child) { child.parent = this; this.children.push(child); }
  replaceChildren() { this.children = []; this._text = ''; }
  get firstElementChild() { return this.children[0]; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  set textContent(value) { this._text = value; }
  get textContent() { return this._text || this.children.map((child) => child.textContent).join('\n'); }
}

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body };
}

function checkout(fullName, state = 'ready', overrides = {}) {
  return {
    fullName, path: `/Users/scott/Repos/${fullName}`, installed: state !== 'not-installed',
    state, branch: 'main', dirty: state === 'dirty', ahead: 0, behind: state === 'behind' ? 1 : 0,
    message: '', ...overrides
  };
}

function harness(fetch, { protocol = 'http:', storage = new Map(), cards = [] } = {}) {
  const elements = new Map();
  const document = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    querySelectorAll: (selector) => selector === '.card[data-repo]' ? cards : [],
    createElement: () => new Element(),
    addEventListener() {}
  };
  const context = vm.createContext({
    document, fetch, location: { protocol }, AbortController,
    sessionStorage: { removeItem() {} },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key)
    },
    window: { innerHeight: 900, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    console, setTimeout, clearTimeout, setInterval, clearInterval
  });
  vm.runInContext(`${script}\nglobalThis.dashboardTest = { refreshData, forgetToken, normalizeRuns, state, els, bindEvents, handleCardActivation, handleCardDoubleClick, localPrimaryAction, runLocalAction, updateInstalledRepos, stashDirtyAndUpdate, checkServer, renderLocalRepo, renderLocalPanel, readLocalStatus, cardIcon, normalizeRepo, decorateRepo, loadPins, togglePin, isPinned, setQuick };`, context);
  const api = context.dashboardTest;
  api.els.progress.appendChild(new Element());
  api.els.sortSelect.options = [];
  api.state.server = { checked: true, online: true, localRepos: true, projectInstall: true, csrfToken: 'local-session-secret', platform: 'darwin', openai: false, model: '' };
  api.state.local.gitAvailable = true;
  api.state.local.scanned = true;
  api.state.token = 'github-browser-token-must-not-be-sent';
  api.setRepos = (statuses) => {
    api.state.repos = statuses.map((local) => ({
      id: local.fullName, fullName: local.fullName, owner: local.fullName.split('/')[0],
      attention: { score: 0 }, workflow: { status: 'none' }, topics: []
    }));
    statuses.forEach((local) => api.state.local.repos.set(local.fullName, local));
  };
  return api;
}

test('CI status considers each workflow on the head and ignores superseded attempts', () => {
  const api = harness(async () => { throw new Error('Unexpected request'); });
  const docs = { workflow_id: 10, run_number: 2, run_attempt: 1, name: 'Docs', status: 'completed', conclusion: 'success' };
  const failed = { ...docs, workflow_id: 20, name: 'Tests', conclusion: 'failure' };
  const rerun = { ...failed, run_attempt: 2, conclusion: 'success' };
  assert.equal(api.normalizeRuns([docs, failed]).status, 'failure');
  assert.equal(api.normalizeRuns([failed, docs]).name, 'Tests');
  assert.equal(api.normalizeRuns([failed, docs, rerun]).status, 'success');
  assert.equal(api.normalizeRuns([docs, { ...failed, status: 'in_progress' }]).status, 'running');
  assert.equal(api.normalizeRuns([docs], false).status, 'unknown');
  assert.equal(api.normalizeRuns([]).status, 'none');
});

function githubPage(nodes, endCursor = null) {
  const pageInfo = { hasNextPage: Boolean(endCursor), endCursor };
  return response({ data: { viewer: { login: 'owner', repositories: { nodes, pageInfo } } } });
}

function githubRepo(id) {
  return {
    id, nameWithOwner: `team/${id}`, url: `https://github.com/team/${id}`,
    defaultBranchRef: { name: 'release/v2', target: { oid: 'abc' } },
    pushedAt: new Date().toISOString(), pullRequests: { totalCount: 1 },
    recentPullRequests: { nodes: [{ number: 7, title: 'Review this' }] }
  };
}

test('PRs appear before pagination finishes, then pins and visible cards lead the Actions queue', async () => {
  const storage = new Map([['repoDashboard.pins.owner', '["pin"]']]);
  const cards = [{
    dataset: { repo: 'team/repo-11' },
    getBoundingClientRect: () => ({ top: 10, bottom: 200, height: 190 })
  }];
  const checks = [];
  let finishPage, finishPin;
  const api = harness(async (url, options) => {
    if (url.endsWith('/graphql')) {
      if (!JSON.parse(options.body).variables.cursor) return githubPage([githubRepo('first')], 'next');
      return new Promise((resolve) => { finishPage = resolve; });
    }
    checks.push(url);
    if (url.includes('/pin/')) return new Promise((resolve) => { finishPin = resolve; });
    return response({ workflow_runs: [] });
  }, { storage, cards });
  api.state.server.online = false;
  const refresh = api.refreshData();
  await new Promise(setImmediate);
  assert.match(api.els.allGrid.innerHTML, /1 PR · 1 review/);
  assert.match(api.els.allGrid.innerHTML, /Checking CI/);
  assert.equal(checks.length, 0);
  finishPage(githubPage([
    ...Array.from({ length: 12 }, (_, i) => githubRepo('repo-' + i)),
    githubRepo('pin'), { ...githubRepo('archive'), isArchived: true },
    { ...githubRepo('empty'), defaultBranchRef: null }
  ]));
  await new Promise(setImmediate);
  assert.match(checks[0], /team\/pin\/actions\/runs\?branch=release%2Fv2&head_sha=abc&per_page=100&page=1/);
  assert.match(checks[1], /team\/repo-11\/actions/);
  assert.equal(checks.length, 14, 'the slow pin does not block subsequent checks');
  assert.equal(storage.has('repoDashboard.cache.v2'), false);
  assert.equal(api.state.repos[0].workflow.status, 'none');
  assert.equal(api.state.repos.length, 15);
  api.setQuick('failing');
  finishPin(response({ workflow_runs: [{ status: 'completed', conclusion: 'failure', name: 'Tests' }] }));
  await refresh;
  assert.equal(api.els.allCountBadge.textContent, 1);
  assert.match(api.els.allGrid.innerHTML, /team\/pin/);
  assert.doesNotMatch(api.els.summary.innerHTML, /checking/);
  const cached = JSON.parse(storage.get('repoDashboard.cache.v2'));
  assert.equal(cached.repos.find((repo) => repo.pinId === 'pin').workflow.status, 'failure');
  assert.ok(cached.repos.every((repo) => repo.workflow.status !== 'checking'));
});

test('a rerun on the same commit replaces the old failure even when another check is unavailable', async () => {
  let attempt = 0;
  const api = harness(async (url) => {
    if (url.endsWith('/graphql')) return githubPage([githubRepo('first'), githubRepo('restricted')]);
    if (url.includes('/restricted/')) return response({}, 403);
    attempt++;
    const failure = { workflow_id: 1, run_number: 5, run_attempt: 1, status: 'completed', conclusion: 'failure' };
    const rerun = { ...failure, run_attempt: 2, conclusion: 'success' };
    return response({ workflow_runs: attempt === 1 ? [failure] : [failure, rerun] });
  });
  api.state.server.online = false;
  await api.refreshData();
  assert.equal(api.state.repos[0].workflow.status, 'failure');
  api.setQuick('failing');
  assert.equal(api.els.allCountBadge.textContent, 1);
  await api.refreshData();
  assert.equal(attempt, 2);
  assert.equal(api.state.repos[0].workflow.status, 'success');
  assert.equal(api.state.repos[1].workflow.status, 'unavailable');
  assert.equal(api.els.allEmpty.classList.contains('hidden'), false);
  assert.equal(api.els.allGrid.innerHTML, '');
  assert.match(api.els.summary.innerHTML, /1 passing · 1 unavailable/);
});

test('forgetting a token prevents late results from overwriting the next session', async () => {
  const storage = new Map();
  let finishCheck;
  const api = harness(async (url, options) => {
    if (options.headers.Authorization === 'Bearer next') return githubPage([{ ...githubRepo('next'), defaultBranchRef: null }]);
    if (url.endsWith('/graphql')) return githubPage([githubRepo('previous')]);
    return new Promise((resolve) => { finishCheck = resolve; });
  }, { storage });
  api.state.server.online = false;
  const old = api.refreshData();
  await new Promise(setImmediate);
  api.forgetToken();
  api.state.token = 'next';
  await api.refreshData();
  finishCheck(response({ workflow_runs: [{ status: 'completed', conclusion: 'failure' }] }));
  await old;
  assert.equal(api.state.repos[0].pinId, 'next');
  assert.equal(api.state.repos[0].workflow.status, 'none');
  assert.doesNotMatch(storage.get('repoDashboard.cache.v2'), /previous/);
  assert.doesNotMatch(api.els.allGrid.innerHTML, /previous/);
});

function dashboardRepo(api, id, nameWithOwner) {
  return api.decorateRepo(api.normalizeRepo({ id, nameWithOwner, url: `https://github.com/${nameWithOwner}` }));
}

test('the Pinned view remembers each viewer’s repositories by ID across reloads and renames', () => {
  const storage = new Map();
  const openDashboard = (login, name) => {
    const api = harness(undefined, { storage });
    api.state.viewer = login;
    api.state.repos = [dashboardRepo(api, 'R_one', name), dashboardRepo(api, 'R_two', 'team/second')];
    api.loadPins();
    return api;
  };
  const first = openDashboard('Owner', 'team/first');
  first.togglePin('R_one');
  const other = openDashboard('other', 'team/first');
  assert.equal(other.isPinned('R_one'), false);
  other.togglePin('R_two');

  const reopened = openDashboard('owner', 'team/renamed');
  reopened.setQuick('pinned');
  assert.equal(reopened.state.quick, 'pinned');
  assert.equal(reopened.els.allCountBadge.textContent, 1);
  assert.ok(reopened.els.allGrid.innerHTML.includes('data-repo="team/renamed"'));
  assert.ok(!reopened.els.allGrid.innerHTML.includes('data-repo="team/second"'));
  reopened.togglePin('R_one');
  reopened.setQuick('pinned');
  assert.equal(reopened.els.allGrid.innerHTML, '');
  assert.equal(openDashboard('Owner', 'team/renamed').isPinned('R_one'), false);
  assert.equal(openDashboard('other', 'team/renamed').isPinned('R_two'), true);
});

test('clearing filters from an empty result restores the collection and preserves display preferences', () => {
  const api = harness();
  api.state.repos = [dashboardRepo(api, 'R_one', 'team/first'), dashboardRepo(api, 'R_two', 'team/second')];
  Object.assign(api.state, { query: 'absent', owner: 'team', language: 'Unknown', sort: 'name', density: 'compact' });
  api.els.searchInput.value = 'absent';
  api.els.ownerFilter.value = 'team';
  api.els.languageFilter.value = 'Unknown';
  let focused = false;
  api.els.searchInput.focus = () => { focused = true; };
  api.bindEvents();
  api.setQuick('attention');
  assert.equal(api.els.allGrid.innerHTML, '');
  assert.equal(api.els.allEmpty.classList.contains('hidden'), false);
  assert.equal(api.els.clearFilters.classList.contains('hidden'), false);
  assert.equal(api.els.clearEmptyFilters.classList.contains('hidden'), false);
  api.els.clearEmptyFilters.listeners.get('click')[0]();
  assert.equal(api.state.quick, 'all');
  assert.equal(api.state.query, '');
  assert.equal(api.state.owner, 'all');
  assert.equal(api.state.language, 'all');
  assert.equal(api.els.searchInput.value, '');
  assert.equal(api.els.ownerFilter.value, 'all');
  assert.equal(api.els.languageFilter.value, 'all');
  assert.equal(api.els.allCountBadge.textContent, 2);
  assert.equal(api.els.clearFilters.classList.contains('hidden'), true);
  assert.equal(api.els.allEmpty.classList.contains('hidden'), true);
  assert.equal(api.state.sort, 'name');
  assert.equal(api.state.density, 'compact');
  assert.equal(focused, true);
});

test('a repeated clone request executes once and keeps the browser token out of local requests', async () => {
  const requests = [];
  let finishClone;
  const cloned = checkout('scott/music');
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, options, body });
    if (url.endsWith('/action')) return await new Promise((resolve) => { finishClone = resolve; });
    return response({ root: '/Users/scott/Repos', gitAvailable: true, repos: [cloned] });
  });
  api.setRepos([checkout('scott/music', 'not-installed')]);

  const first = api.runLocalAction('scott/music', 'clone');
  assert.equal(api.state.local.pending.has('scott/music'), true);
  assert.equal(await api.runLocalAction('scott/music', 'clone'), false);
  assert.equal(requests.length, 1);
  const busyButtons = api.renderLocalRepo('scott/music').match(/<button\b[^>]*>/g);
  assert.ok(busyButtons.every((button) => /\bdisabled\b/.test(button)));

  finishClone(response({ message: 'Source code cloned.', repo: cloned }));
  assert.equal(await first, true);
  assert.equal(requests.filter((request) => request.url.endsWith('/action')).length, 1);
  assert.equal(api.state.local.pending.size, 0);
  assert.equal(api.state.local.repos.get('scott/music').installed, true);
  assert.match(api.els.localResults.textContent, /Source code cloned/);
  for (const request of requests) {
    assert.equal(request.options.headers['X-Repo-Dashboard-Token'], 'local-session-secret');
    assert.equal(request.options.credentials, 'same-origin');
    assert.equal(request.body.githubToken, undefined);
    assert.ok(!request.options.body.includes(api.state.token));
  }
});

function cardEvent(fullName, { interactive = false } = {}) {
  const card = { dataset: { repo: fullName } };
  return {
    target: { closest: (selector) => selector === '.card[data-repo]' ? card : interactive && selector.startsWith('a,') ? {} : null },
    preventDefault() {}
  };
}

test('double-click installs once across duplicate cards, while background clicks leave details closed', async () => {
  const actions = [];
  let finishInstall;
  const ready = checkout('scott/music', 'ready', {
    project: { kind: 'node', supported: true, ready: true, manager: 'npm', script: 'dev', launcherPath: '/Users/scott/Applications/Repo Apps/scott/music.command' }
  });
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ root: '/Users/scott/Repos', gitAvailable: true, repos: [ready] });
    if (url.endsWith('/log')) return response({ exists: false });
    actions.push(body);
    return await new Promise((resolve) => { finishInstall = resolve; });
  });
  api.setRepos([checkout('scott/music', 'not-installed')]);
  api.bindEvents();
  const event = cardEvent('scott/music');
  for (const grid of [api.els.attentionGrid, api.els.allGrid]) {
    assert.equal(grid.listeners.get('dblclick').length, 1);
    grid.listeners.get('click')[0](event);
  }
  assert.equal(api.state.drawerRepo, null);
  const first = api.els.attentionGrid.listeners.get('dblclick')[0](event);
  assert.equal(await api.els.allGrid.listeners.get('dblclick')[0](event), false);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'install');
  assert.equal(api.state.drawerRepo, null);
  finishInstall(response({ message: 'App installed. Launcher created.', repo: ready }));
  assert.equal(await first, true);
  assert.match(api.renderLocalRepo('scott/music'), /App ready/);
  assert.match(api.renderLocalRepo('scott/music'), /data-local-action="launch"/);
  assert.equal(api.localPrimaryAction(ready), 'update-app');
  assert.equal(api.handleCardDoubleClick(cardEvent('scott/music', { interactive: true })), false);
  assert.equal(actions.length, 1);
});

test('repo cards show the project icon as a launch button when the app is ready', () => {
  const api = harness(async () => response({}));
  const ready = checkout('scott/music', 'ready', {
    icon: true,
    project: { kind: 'node', supported: true, ready: true, manager: 'npm', script: 'dev', launcherPath: '/Users/scott/Applications/Repo Apps/scott/music.command' }
  });
  api.setRepos([ready]);
  const repo = { ...api.state.repos[0], name: 'music', avatar: 'https://avatars.example/u/1' };
  const html = api.cardIcon(repo);
  assert.match(html, /data-project-icon="scott\/music"/);
  assert.match(html, /data-local-action="launch"/);
  assert.match(html, /data-local-repo="scott\/music"/);
  assert.match(html, /aria-label="Launch music"/);
});

test('repo cards fall back to the owner avatar without a project icon', () => {
  const api = harness(async () => response({}));
  const ready = checkout('scott/music', 'ready', {
    project: { kind: 'node', supported: true, ready: true }
  });
  api.setRepos([ready]);
  const repo = { ...api.state.repos[0], name: 'music', avatar: 'https://avatars.example/u/1' };
  const html = api.cardIcon(repo);
  assert.ok(!html.includes('data-project-icon'), 'no project icon requested');
  assert.match(html, /avatars\.example\/u\/1/);
});

test('project icons without a ready app are not launch buttons', () => {
  const api = harness(async () => response({}));
  const cloned = checkout('scott/music', 'ready', {
    icon: true, project: { kind: 'node', supported: true, ready: false }
  });
  api.setRepos([cloned]);
  const repo = { ...api.state.repos[0], name: 'music' };
  const html = api.cardIcon(repo);
  assert.match(html, /data-project-icon="scott\/music"/);
  assert.ok(!html.includes('data-local-action'), 'icon must not launch an unready app');
});

test('double-click updates a ready app and refreshes its dependency installation', async () => {
  const actions = [];
  const ready = checkout('scott/music', 'behind', { project: { kind: 'node', supported: true, ready: true } });
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ gitAvailable: true, repos: [ready] });
    if (url.endsWith('/log')) return response({ exists: false });
    actions.push(body.action);
    return response({ message: 'App updated.', repo: ready });
  });
  api.setRepos([ready]);
  assert.equal(await api.handleCardDoubleClick(cardEvent('scott/music')), true);
  assert.deepEqual(actions, ['update-app']);
});

test('a failed dependency installation leaves source downloaded and permits retry without claiming app readiness', async () => {
  const source = checkout('scott/music', 'ready', {
    project: { kind: 'node', supported: true, ready: false, message: 'Dependency installation failed. Retry Install locally.' }
  });
  const api = harness(async (url) => url.endsWith('/action')
    ? response({ error: 'npm install failed: package unavailable' }, 500)
    : response({ gitAvailable: true, repos: [source] }));
  api.setRepos([checkout('scott/music', 'not-installed')]);
  assert.equal(await api.handleCardDoubleClick(cardEvent('scott/music')), false);
  assert.equal(api.state.local.repos.get('scott/music').project.ready, false);
  assert.equal(api.state.local.pending.size, 0);
  const rendered = api.renderLocalRepo('scott/music');
  assert.match(rendered, /Source downloaded/);
  assert.match(rendered, /Install locally/);
  assert.ok(!rendered.includes('data-local-action="launch"'));
  assert.ok(!rendered.includes('App ready'));
  assert.match(api.els.localResults.textContent, /npm install failed/);
});

test('dirty apps launch their current checkout while automatic app updates remain blocked', async () => {
  const actions = [];
  const dirty = checkout('scott/music', 'dirty', { project: { kind: 'node', supported: true, ready: true } });
  const api = harness(async (url, options) => {
    actions.push(JSON.parse(options.body).action);
    return response({ message: 'Launcher opened.', repo: dirty });
  });
  api.setRepos([dirty]);
  assert.equal(await api.runLocalAction('scott/music', 'update-app'), false);
  assert.equal(await api.handleCardDoubleClick(cardEvent('scott/music')), true);
  assert.deepEqual(actions, ['launch']);
  const rendered = api.renderLocalRepo('scott/music');
  assert.match(rendered, /Launch uses your current checkout/);
  assert.match(rendered, /data-local-action="launch"[^>]*aria-label=/);
  assert.ok(!rendered.includes('data-local-action="update-app"'));
});

test('unsupported projects show source download and manual setup without offering an enabled app installer', () => {
  const api = harness(async () => { throw new Error('Unexpected request'); });
  api.setRepos([checkout('scott/library', 'ready', {
    project: { kind: 'unsupported', supported: false, ready: false, message: 'Source downloaded. This project needs manual setup; see README.' }
  })]);
  const rendered = api.renderLocalRepo('scott/library', true);
  assert.match(rendered, /manual setup/);
  assert.match(rendered, /data-local-action="install"[^>]* disabled/);
  assert.match(rendered, /Update source only/);
  assert.equal(api.handleCardDoubleClick(cardEvent('scott/library')), false);
});

test('bulk app updates keep dependency setup sequential and continue after a Git authentication failure', async () => {
  const project = { kind: 'node', supported: true, ready: true };
  const statuses = [checkout('scott/private', 'ready', { project }), checkout('scott/app', 'behind', { project }), checkout('scott/source')];
  const actions = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ gitAvailable: true, repos: statuses.filter((repo) => body.repos.includes(repo.fullName)) });
    actions.push(body);
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await Promise.resolve();
    concurrent--;
    return body.fullName === 'scott/private'
      ? response({ error: 'Git authentication failed.' }, 403)
      : response({ message: 'Updated successfully.', repo: statuses.find((repo) => repo.fullName === body.fullName) });
  });
  api.setRepos(statuses);
  await api.updateInstalledRepos();
  assert.deepEqual(actions.map(({ action }) => action), ['update-app', 'update-app', 'update']);
  assert.equal(maxConcurrent, 1);
  assert.match(api.els.localProgress.textContent, /2 checked successfully, 1 failed, 0 skipped/);
  assert.equal(api.state.server.localRepos, true);
});

test('an older local manager offers restart guidance, blocks app actions, and still permits source-only downloads', async () => {
  const actions = [];
  const source = checkout('scott/music', 'not-installed');
  const api = harness(async (url, options) => {
    if (url === '/api/health') return response({ ok: true, app: 'repo-dashboard', localRepos: true, csrfToken: 'legacy-session', platform: 'darwin' });
    if (url.endsWith('/status')) return response({ gitAvailable: true, repos: [source] });
    actions.push(JSON.parse(options.body).action);
    return response({ message: 'Source downloaded.' });
  });
  api.setRepos([source]);
  await api.checkServer();
  assert.equal(api.state.server.projectInstall, false);
  assert.match(api.els.localHint.textContent, /Restart or reinstall/);
  assert.equal(await api.handleCardDoubleClick(cardEvent('scott/music')), false);
  assert.match(api.renderLocalRepo('scott/music'), /data-local-action="install"[^>]* disabled/);
  assert.equal(await api.runLocalAction('scott/music', 'clone'), true);
  assert.deepEqual(actions, ['clone']);
});

test('bulk update skips local edits and divergence, remains sequential, and continues after Git auth fails', async () => {
  const statuses = [checkout('scott/private'), checkout('scott/edited', 'dirty'),
    checkout('scott/conflict', 'diverged', { ahead: 2, behind: 1 }), checkout('scott/healthy', 'behind')];
  const actions = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ root: '/Users/scott/Repos', gitAvailable: true,
      repos: statuses.filter((repo) => body.repos.includes(repo.fullName)) });
    actions.push(body);
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await Promise.resolve();
    concurrent--;
    return body.fullName === 'scott/private'
      ? response({ error: 'Git authentication failed. Run gh auth login and gh auth setup-git.' }, 403)
      : response({ message: 'Updated successfully.', repo: checkout(body.fullName) });
  });
  api.setRepos(statuses);
  await api.updateInstalledRepos();

  assert.deepEqual(actions.map((action) => action.fullName), ['scott/private', 'scott/healthy']);
  assert.ok(actions.every((action) => action.action === 'update' && action.githubToken === undefined));
  assert.equal(maxConcurrent, 1);
  assert.equal(api.state.server.localRepos, true);
  assert.equal(api.state.local.bulk, false);
  assert.match(api.els.localResults.textContent, /scott\/edited: Skipped/);
  assert.match(api.els.localResults.textContent, /scott\/conflict: Skipped/);
  assert.match(api.els.localResults.textContent, /gh auth login/);
  assert.match(api.els.localResults.textContent, /scott\/healthy: Updated successfully/);
  assert.match(api.els.localProgress.textContent, /1 checked successfully, 1 failed, 2 skipped/);
});

test('bulk update offers a one-click stash for dirty checkouts, names them, and retries their updates', async () => {
  const statuses = [checkout('scott/edited', 'dirty'), checkout('scott/healthy', 'behind')];
  const actions = [];
  const stashedNames = new Set();
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ root: '/Users/scott/Repos', gitAvailable: true,
      repos: statuses.filter((repo) => body.repos.includes(repo.fullName))
        .map((repo) => stashedNames.has(repo.fullName) ? checkout(repo.fullName) : repo) });
    actions.push(body);
    if (body.action === 'stash') {
      stashedNames.add(body.fullName);
      return response({ message: `Stashed local changes in ${body.fullName}.`, repo: checkout(body.fullName) });
    }
    return response({ message: 'Updated successfully.', repo: checkout(body.fullName) });
  });
  api.setRepos(statuses);
  await api.updateInstalledRepos();

  const offer = api.els.localResults.children.find((child) => child.className === 'stash-offer');
  assert.ok(offer, 'expected a stash offer after the batch skipped a dirty checkout');
  const button = offer.children.find((child) => child.listeners.has('click'));
  assert.ok(button && !button.disabled);
  await button.listeners.get('click')[0]();

  assert.deepEqual(actions.map((action) => `${action.action}:${action.fullName}`),
    ['update:scott/healthy', 'stash:scott/edited', 'update:scott/edited']);
  assert.match(api.els.localResults.textContent, /Stashed 1 checkout: scott\/edited/);
  assert.match(api.els.localResults.textContent, /scott\/edited: Updated successfully/);
  assert.match(api.els.localProgress.textContent, /1 stashed, 1 updated, 0 failed/);
  assert.equal(button.disabled, true);
  assert.equal(api.state.local.bulk, false);
});

test('an expired local session stops the bulk queue and offers reconnection', async () => {
  const statuses = [checkout('scott/first'), checkout('scott/second')];
  const actions = [];
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/status')) return response({ root: '/Users/scott/Repos', gitAvailable: true, repos: statuses });
    actions.push(body.fullName);
    return response({ error: 'Invalid session token.', code: 'SESSION_EXPIRED' }, 403);
  });
  api.setRepos(statuses);
  await api.updateInstalledRepos();

  assert.deepEqual(actions, ['scott/first']);
  assert.equal(api.state.server.localRepos, false);
  assert.equal(api.els.localUpdateAll.disabled, true);
  assert.equal(api.els.localReconnect.classList.contains('hidden'), false);
  assert.match(api.els.localResults.textContent, /session expired/);
  assert.match(api.els.localProgress.textContent, /0 checked successfully, 1 failed, 1 skipped/);
});

test('opening the HTML file directly shows launcher instructions and disables local actions', async () => {
  let calls = 0;
  const api = harness(async () => { calls++; throw new Error('Unexpected request'); }, { protocol: 'file:' });
  api.setRepos([checkout('scott/music', 'not-installed')]);
  await api.checkServer();

  assert.equal(calls, 0);
  assert.equal(api.state.server.online, false);
  assert.equal(api.els.localScan.disabled, true);
  assert.equal(api.els.localUpdateAll.disabled, true);
  assert.equal(api.els.localLauncher.classList.contains('hidden'), false);
  const buttons = api.renderLocalRepo('scott/music').match(/<button\b[^>]*>/g);
  assert.ok(buttons.length > 0 && buttons.every((button) => /\bdisabled\b/.test(button)));
  assert.match(html, /install-macos\.command/);
  assert.match(html, /launch-dashboard\.command/);
});

test('local repository paths, branch names, and error messages render as text', () => {
  const api = harness(async () => { throw new Error('Unexpected request'); });
  api.setRepos([checkout('scott/music', 'dirty', {
    path: '/Users/scott/<img src=x onerror=alert(1)>',
    branch: '<script>alert(1)</script>',
    message: 'Local edits: <img src=x onerror=alert(2)> & "important"',
    project: { kind: 'node', supported: true, ready: false,
      launcherPath: '/Users/scott/Applications/<img src=x onerror=alert(3)>',
      message: 'Setup failed: <script>alert(4)</script>' }
  })]);
  const rendered = api.renderLocalRepo('scott/music', true);
  assert.ok(!rendered.includes('<img'));
  assert.ok(!rendered.includes('<script>'));
  assert.match(rendered, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(rendered, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered, /&amp; &quot;important&quot;/);
  assert.match(rendered, /&lt;img src=x onerror=alert\(3\)&gt;/);
  assert.match(rendered, /&lt;script&gt;alert\(4\)&lt;\/script&gt;/);
});

test('large account scans batch requests and retain status for every repository', async () => {
  const requests = [];
  const api = harness(async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body.repos);
    return response({ root: '/Users/scott/Repos', gitAvailable: true, repos: body.repos.map((name) => checkout(name)) });
  });
  const names = Array.from({ length: 101 }, (_, index) => `scott/repo-${index}`);
  const statuses = await api.readLocalStatus(names);
  assert.deepEqual(requests.map((names) => names.length), [100, 1]);
  assert.equal(statuses.length, 101);
  assert.equal(api.state.local.repos.size, 101);
  assert.equal(api.state.local.root, '/Users/scott/Repos');
});
