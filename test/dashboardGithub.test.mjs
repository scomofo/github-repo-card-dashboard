import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { executeDashboardCommand } from '../src/githubCommands.mjs';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function storage() {
  const entries = new Map();
  return {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: key => entries.delete(key)
  };
}

function element() {
  const children = [];
  const listeners = {};
  return {
    style: {}, dataset: {}, children, options: [], value: '', firstElementChild: { style: {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    set innerHTML(value) { children.length = 0; this.markup = value; },
    get innerHTML() { return this.markup || ''; },
    appendChild(child) { children.push(child); },
    replaceChildren() { this.innerHTML = ''; },
    addEventListener(name, callback) { listeners[name] = callback; },
    dispatch(name) { return listeners[name]({ preventDefault() {} }); },
    querySelector: element, querySelectorAll: () => [],
    remove() {}, focus() {}, setAttribute() {}
  };
}

function dashboard(fetch, localStorage = storage(), sessionStorage = storage()) {
  const listeners = {};
  const context = vm.createContext({
    document: { getElementById: element, createElement: element, documentElement: element(), addEventListener() {}, querySelectorAll: () => [] },
    window: { matchMedia: element, addEventListener(name, callback) { listeners[name] = callback; } },
    location: { protocol: 'file:' },
    fetch, AbortController, localStorage, sessionStorage, console,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}
  });
  const api = vm.runInContext(`${script}\n({ state, els, chatRepos, setQuick, STORAGE_CACHE, STORAGE_TOKEN })`, context);
  const { els } = api;
  return {
    ...api, localStorage, sessionStorage,
    changedToken() { listeners.storage({ key: api.STORAGE_TOKEN }); },
    connect(token, remember = false) {
      els.tokenInput.value = token;
      els.rememberToken.checked = remember;
      return els.tokenForm.dispatch('submit');
    },
    forget() { els.forgetButton.dispatch('click'); },
    chat(message) {
      els.chatInput.value = message;
      return els.chatForm.dispatch('submit');
    }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function repo(owner) {
  return {
    id: owner, nameWithOwner: `${owner}/private`, isPrivate: true, url: `https://github.com/${owner}/private`,
    defaultBranchRef: { name: 'main', target: { oid: owner } }, pushedAt: new Date().toISOString()
  };
}

function repositories(login, nodes = [repo(login)]) {
  return Response.json({ data: { viewer: { login, repositories: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } } } } });
}

// Deliberately ignore abort in the fake transport. Late responses must be
// harmless even if a request already succeeded when the user disconnected.
for (const stage of ['graphql', 'actions']) {
  for (const reconnect of [false, true]) {
    test(`forget during ${stage} discards the late response${reconnect ? ' while another account is loading' : ''}`, async () => {
      const started = deferred();
      const late = deferred();
      const next = deferred();
      const api = dashboard(async (url, options) => {
        const graph = url.endsWith('/graphql');
        if (options.headers.Authorization === 'Bearer B') {
          return graph ? next.promise : Response.json({ workflow_runs: [] });
        }
        if (graph === (stage === 'graphql')) {
          started.resolve(options.signal);
          return late.promise;
        }
        return repositories('alice');
      });
      const first = api.connect('A', true);
      const signal = await started.promise;
      api.forget();
      assert.equal(signal.aborted, true);
      const second = reconnect && api.connect('B');
      late.resolve(stage === 'graphql' ? repositories('alice') : Response.json({ workflow_runs: [] }));
      await first;
      assert.equal(api.state.loading, reconnect);
      assert.equal(api.els.refreshButton.disabled, reconnect);
      assert.equal(api.state.viewer, null);
      assert.equal(api.state.repos.length, 0);
      assert.equal(api.localStorage.getItem(api.STORAGE_CACHE), null);
      assert.equal(api.sessionStorage.getItem(api.STORAGE_CACHE), null);
      if (!reconnect) return;
      next.resolve(repositories('bob'));
      await second;
      assert.equal(api.state.viewer, 'bob');
      assert.match(api.els.allGrid.innerHTML, /bob\/private/);
      assert.doesNotMatch(api.els.allGrid.innerHTML, /alice/);
      assert.equal(JSON.parse(api.sessionStorage.getItem(api.STORAGE_CACHE)).viewer, 'bob');
      assert.equal(api.localStorage.getItem(api.STORAGE_CACHE), null);
    });
  }
}

test('forget clears cached views, local status and chat, including pending replies', async () => {
  const late = deferred();
  const current = deferred();
  const api = dashboard(async (url, options) => {
    if (url === '/chat') return JSON.parse(options.body).githubToken === 'A' ? late.promise : current.promise;
    if (url.endsWith('/graphql')) return repositories(options.headers.Authorization === 'Bearer A' ? 'alice' : 'bob');
    return Response.json({ workflow_runs: [] });
  });
  await api.connect('A', true);
  assert.equal(JSON.parse(api.localStorage.getItem(api.STORAGE_CACHE)).viewer, 'alice');
  api.state.local.repos.set('alice/private', { installed: true });
  const oldChat = api.chat('alice/private');
  api.els.chatInput.value = 'alice';
  api.forget();
  assert.equal(api.state.local.repos.size, 0);
  assert.equal(api.els.chatBody.children.length, 0);
  assert.equal(api.els.chatInput.value, '');
  assert.equal(api.localStorage.getItem(api.STORAGE_CACHE), null);
  for (const id of ['ownerFilter', 'allGrid', 'topStarred', 'attentionGrid']) assert.doesNotMatch(api.els[id].innerHTML, /alice/);
  await api.connect('B');
  const newChat = api.chat('bob/private');
  late.resolve(Response.json({ text: 'alice reply' }));
  await oldChat;
  assert.equal(api.els.chatSend.disabled, true);
  assert.equal(api.els.chatBody.children.length, 2);
  current.resolve(Response.json({ text: 'bob reply' }));
  await newChat;
  assert.equal(api.els.chatSend.disabled, false);
  assert.equal(api.els.chatBody.children.at(-1).innerHTML, 'bob reply');
});

test('tab-only sessions restore their own cache and discard old unscoped data', async () => {
  const local = storage();
  local.setItem('repoDashboard.cache.v2', 'legacy');
  const api = dashboard(async url => url.endsWith('/graphql') ? repositories('alice') : Response.json({ workflow_runs: [] }), local);
  await api.connect('A');
  assert.equal(local.getItem('repoDashboard.cache.v2'), null);
  assert.equal(local.getItem(api.STORAGE_TOKEN), null);
  const other = dashboard(async () => repositories('bob'), local);
  assert.equal(other.state.viewer, null);
  await other.connect('B', true);
  const restored = dashboard(() => new Promise(() => {}), local, api.sessionStorage);
  assert.equal(restored.state.viewer, 'alice');
  assert.equal(restored.state.fromCache, true);
  restored.forget();
  assert.equal(local.getItem(api.STORAGE_TOKEN), 'B');
  assert.equal(JSON.parse(local.getItem(api.STORAGE_CACHE)).viewer, 'bob');
});

test('a changed remembered session closes other tabs without deleting the new token or cache', async () => {
  const local = storage();
  const fetch = async url => url.endsWith('/graphql') ? repositories('alice') : Response.json({ workflow_runs: [] });
  const first = dashboard(fetch, local);
  const other = dashboard(fetch, local);
  await first.connect('A', true);
  await other.connect('B', true);
  const cache = local.getItem(first.STORAGE_CACHE);
  first.changedToken();
  assert.equal(first.state.session, null);
  assert.equal(first.state.repos.length, 0);
  assert.equal(local.getItem(first.STORAGE_TOKEN), 'B');
  assert.equal(local.getItem(first.STORAGE_CACHE), cache);
});

test('forget during a local scan prevents its response repopulating the next account', async () => {
  const scan = deferred();
  const api = dashboard(async (url, options) => {
    if (url === '/api/local/status') return scan.promise;
    if (url.endsWith('/graphql')) return repositories(options.headers.Authorization === 'Bearer A' ? 'alice' : 'bob');
    return Response.json({ workflow_runs: [] });
  });
  Object.assign(api.state.server, { online: true, localRepos: true });
  await api.connect('A');
  assert.equal(api.state.local.scanning, true);
  assert.equal(api.els.forgetButton.disabled, false);
  api.forget();
  api.state.server.online = false;
  await api.connect('B');
  scan.resolve(Response.json({ repos: [{ fullName: 'alice/private', installed: true }] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.state.local.scanning, false);
  assert.equal(api.state.local.repos.size, 0);
  assert.equal(api.state.viewer, 'bob');
});

function pr(number, reviewDecision) {
  return { number, title: `Change ${number}`, isDraft: false, reviewDecision, url: `https://github.com/alice/private/pull/${number}` };
}

function busyRepo(owner, totalCount = 6) {
  return {
    ...repo(owner), pullRequests: { totalCount },
    recentPullRequests: {
      pageInfo: { hasNextPage: true, endCursor: 'first-five' },
      nodes: [1, 2, 3, 4, 5].map(n => pr(n, 'APPROVED'))
    }
  };
}

test('the sixth PR is counted and listed in review chat, without querying archived repos', async () => {
  const calls = [];
  const api = dashboard(async (url, options) => {
    if (!url.endsWith('/graphql')) {
      calls.push(url);
      return Response.json({ workflow_runs: [] });
    }
    const { query, variables } = JSON.parse(options.body);
    if (!query.includes('RepoReviews')) return repositories('alice', [busyRepo('alice'), { ...busyRepo('archived'), isArchived: true }]);
    calls.push(variables);
    return Response.json({ data: { repository: { pullRequests: {
      nodes: [pr(6, 'REVIEW_REQUIRED')], pageInfo: { hasNextPage: false }
    } } } });
  });
  await api.connect('A');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { owner: 'alice', name: 'private', cursor: 'first-five' });
  assert.match(calls[1], /alice\/private\/actions/);
  const [project] = api.state.repos;
  assert.equal(project.reviewNeeded, 1);
  assert.equal(project.reviewIncomplete, false);
  assert.equal(project.prs.length, 5);
  assert.match(api.els.summary.innerHTML, /PRs awaiting review[\s\S]*?<strong>1<\/strong>/);
  api.setQuick('review');
  assert.equal(api.els.allCountBadge.textContent, 1);
  const result = await executeDashboardCommand({ repos: api.chatRepos(), command: { action: 'list_review_requests' } });
  assert.match(result.text, /#6 Change 6/);
});

test('review counts survive multiple pages, duplicates and bounded chat examples', async () => {
  const api = dashboard(async (url, options) => {
    if (!url.endsWith('/graphql')) return Response.json({ workflow_runs: [] });
    const { variables } = JSON.parse(options.body);
    if (!variables.cursor) return repositories('alice', [busyRepo('alice', 12)]);
    const another = variables.cursor === 'first-five';
    return Response.json({ data: { repository: { pullRequests: {
      nodes: (another ? [6, 7, 8, 9, 10] : [10, 11, 12]).map(n => pr(n, 'REVIEW_REQUIRED')),
      pageInfo: { hasNextPage: another, endCursor: 'next' }
    } } } });
  });
  await api.connect('A');
  const repos = api.chatRepos();
  assert.equal(repos[0].prs.length, 5);
  assert.equal(repos[0].reviewNeeded, 7);
  assert.equal(repos[0].reviewIncomplete, false);
  const summary = await executeDashboardCommand({ repos, command: { action: 'summarize_repo', repo: 'alice/private' } });
  assert.match(summary.text, /7 waiting on review/);
  const list = await executeDashboardCommand({ repos, command: { action: 'list_review_requests' } });
  assert.match(list.text, /5 of 7/);
});

test('a failed PR page preserves the dashboard and labels review coverage as partial', async () => {
  const api = dashboard(async (url, options) => {
    if (!url.endsWith('/graphql')) return Response.json({ workflow_runs: [] });
    if (JSON.parse(options.body).variables.cursor) return Response.json({ errors: [{ message: 'Unavailable' }] });
    return repositories('alice', [busyRepo('alice')]);
  });
  await api.connect('A');
  assert.equal(api.state.repos[0].reviewIncomplete, true);
  assert.match(api.els.summary.innerHTML, /partial review data/i);
  const result = await executeDashboardCommand({ repos: api.chatRepos(), command: { action: 'list_review_requests' } });
  assert.match(result.text, /incomplete/i);
  assert.doesNotMatch(result.text, /No pull requests/i);
});
