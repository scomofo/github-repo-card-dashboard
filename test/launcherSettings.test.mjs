import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../assets/launcherSettings.js', import.meta.url), 'utf8');

function fixture() {
  const values = new Map([['repoDashboard.githubToken', 'SECRET'], ['repoDashboard.cache.v3', 'PRIVATE']]);
  const window = {};
  vm.runInNewContext(source, { window, localStorage: {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)
  } });
  const settings = window.launcherSettings;
  const key = 'owner/project';
  const library = {
    home: true, sort: 'favorite', checks: 30, order: [key], recent: [key], favorites: [key],
    profiles: { [key]: { mode: 'production', labels: { production: 'Website' }, env: 'SECRET' } },
    token: 'SECRET'
  };
  const state = {
    viewer: 'Viewer', pins: new Set(['R_kgDO12', 'MDEwOlJlcG9zaXRvcnk=']),
    theme: 'dark', sort: 'attention', density: 'compact', autoRefresh: 15,
    token: 'SECRET', server: { csrfToken: 'SECRET' }, repos: ['PRIVATE']
  };
  const links = { version: 1, signature: 'a'.repeat(64), secret: 'SECRET',
    items: [{ id: 'some-id', fullName: key, target: '/Applications/Website.app', name: 'Website', kind: 'app', env: 'SECRET' }] };
  return { settings, values, library, state, links };
}

test('launcher settings persist favorites, ordering, history, profile labels and background preferences', () => {
  const { settings, values, library } = fixture();
  assert.equal(settings.read().checks, 0);
  settings.save(library);
  const prefs = settings.read();
  assert.equal(prefs.home, true);
  assert.equal(prefs.checks, 30);
  assert.equal(prefs.sort, 'favorite');
  assert.equal(prefs.profiles['owner/project'].labels.production, 'Website');
  for (const field of ['favorites', 'order', 'recent']) assert.deepEqual([...prefs[field]], ['owner/project']);
  assert.doesNotMatch(values.get('repoDashboard.launcher.v1'), /SECRET/);
  values.set('repoDashboard.launcher.v1', '{broken');
  assert.equal(settings.read().home, false);
});

test('backup round trips only allowlisted settings, current account pins and signed app-link data', () => {
  const { settings, state, library, links } = fixture();
  const text = JSON.stringify(settings.backup(state, library, links));
  assert.doesNotMatch(text, /SECRET|PRIVATE|csrfToken|githubToken|token|cache/);
  const data = settings.parse(text);
  assert.equal(data.account, 'viewer');
  assert.deepEqual([...data.pins], [...state.pins]);
  assert.equal(data.links.signature, links.signature);
  assert.equal(data.links.items[0].target, links.items[0].target);
  assert.equal(data.library.profiles['owner/project'].mode, 'production');
  assert.deepEqual({ ...data.settings }, { theme: 'dark', density: 'compact', sort: 'attention', autoRefresh: 15 });
  assert.equal(settings.backup({ ...state, viewer: null }, library).pins.length, 0);
});

test('restore rejects unsupported versions, arbitrary launch modes and invalid preferences before import', () => {
  const { settings, state, library, links } = fixture();
  for (const change of [
    data => { data.version = 2; },
    data => { data.account = '../../fake'; },
    data => { data.library.profiles['owner/project'].mode = 'exec'; },
    data => { data.library.profiles['owner/project'].labels.editor = 'x'.repeat(500); },
    data => { data.library.checks = 0.01; },
    data => { data.library.order.push('../../invalid'); },
    data => { data.settings.autoRefresh = 1; }
  ]) {
    const data = settings.backup(state, library, links);
    change(data);
    assert.throws(() => settings.parse(JSON.stringify(data)));
  }
  const mixed = settings.backup(state, library, links);
  mixed.settings.token = 'SECRET';
  mixed.library.profiles['owner/project'].args = ['SECRET'];
  assert.doesNotMatch(JSON.stringify(settings.parse(JSON.stringify(mixed))), /SECRET/);
});

test('collections use app IDs and names only, survive export and keep older backups readable', () => {
  const { settings, library, state } = fixture();
  library.collections = [
    { name: 'Morning', keys: ['team/one', 'linked/two', 'team/one'], command: 'SECRET' },
    { name: 'morning', keys: ['team/two'] },
    { name: 'Bad path', keys: ['../../executable'] }
  ];
  settings.save(library);
  const data = settings.backup(state, settings.read());
  assert.doesNotMatch(JSON.stringify(data), /SECRET|command|Bad path/);
  const restored = settings.parse(JSON.stringify(data)).library;
  assert.equal(restored.collections.length, 1);
  assert.deepEqual([...restored.collections[0].keys], ['team/one', 'linked/two']);
  data.library.collections[0].keys.push('../invalid/name');
  assert.throws(() => settings.parse(JSON.stringify(data)), /Invalid/);
  delete data.library.collections;
  assert.equal(settings.parse(JSON.stringify(data)).library.collections.length, 0);
});
