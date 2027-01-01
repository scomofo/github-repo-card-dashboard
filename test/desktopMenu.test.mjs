import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createDesktopMenu } from '../src/desktopMenu.mjs';

async function until(ok) {
  const deadline = Date.now() + 20000;
  while (!ok() && Date.now() < deadline) await wait(30);
  assert.ok(ok(), 'Timed out waiting for menu state');
}

async function fixture(t, native = false) {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'repo menu '));
  const sent = [], calls = [], jobs = [];
  const key = 'team/app';
  const apps = [
    { name: key, kind: 'checkout', fullName: key, modes: ['auto', 'production'] },
    { id: 'link', kind: 'app', name: 'Café & Music', target: '/private/path' }
  ];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill() {}
  });
  child.stdin.on('data', line => sent.push(JSON.parse(String(line))));
  const options = {
    stateRoot, platform: native ? process.platform : 'darwin',
    localManager: {
      runAction: async input => calls.push(input),
      checkUpdates: async names => {
        calls.push({ names });
        return { repos: names.map(fullName => ({ fullName, status: 'available' })) };
      }
    },
    appLibrary: { async request(input) {
      if (input.action === 'list') return { apps };
      calls.push(input);
    } },
    processManager: { list: () => jobs, open: async key => calls.push({ open: key }) },
    openDashboard: url => calls.push({ url }),
    ...native ? {} : { startHelper: () => child }
  };
  const settings = { action: 'enable', items: [
    { key, profile: 'production', args: 'ignored' }, { key: 'linked/link', profile: 'auto' }
  ] };
  const menu = createDesktopMenu(options);
  t.after(async () => { menu.shutdown(); await rm(stateRoot, { recursive: true, force: true }); });
  await menu.init(8888);
  await menu.request(settings);
  if (!native) child.stdout.write('ready\n');
  const rows = () => sent.at(-1)?.rows || [];
  async function select(label) {
    const row = rows().find(row => row.title === label);
    assert.ok(row?.id, label);
    child.stdout.write(row.id + '\n');
    await until(() => !menu.isBusy());
  }
  return { key, menu, jobs, calls, rows, child, sent, select, options, stateRoot };
}

test('tray commands operate only on saved favorites and actually running apps', async t => {
  const f = await fixture(t);
  assert.equal(f.menu.status().running, true);
  assert.doesNotMatch(JSON.stringify(f.rows()), /private|ignored/);
  const saved = await readFile(path.join(f.stateRoot, 'desktop-menu.json'), 'utf8');
  assert.doesNotMatch(saved, /private|ignored/);
  const previous = f.rows().find(row => row.title === 'Launch team/app');
  f.jobs.push({ key: 'other/site', status: 'starting' });
  await f.menu.refresh();
  assert.equal(f.rows().find(row => row.title === 'Launch team/app').id, previous.id);
  f.jobs.pop();
  await f.select('Launch team/app');
  f.child.stdout.write(previous.id + '\nunknown\n');
  await f.select('Launch Café & Music');
  await f.select('Open Repo Dashboard');
  await f.select('Check for updates');
  assert.ok(f.rows().some(row => row.title.includes('1 update')));
  assert.deepEqual(f.calls, [
    { action: 'launch', fullName: f.key, profile: 'production' },
    { action: 'launch-linked', id: 'link', profile: 'auto' },
    { url: 'http://127.0.0.1:8888/' }, { names: [f.key] }
  ]);
  f.jobs.push({ key: f.key, status: 'running', ready: true, url: 'http://localhost:8765/' });
  await f.menu.refresh();
  assert.equal(f.sent.at(-1).count, 1);
  await f.select('team/app · Open');
  assert.deepEqual(f.calls.at(-1), { open: f.key });
  await assert.rejects(f.menu.request({ action: 'sync', items: [{ key: '../../file', profile: 'auto' }] }), { statusCode: 400 });
  await f.select('Hide menu');
  assert.equal(f.menu.status().enabled, false);
  assert.ok(f.child.stdin.writableEnded);
});

test('menu startup is opt-in and failures stay local to the helper', async t => {
  const f = await fixture(t);
  f.child.emit('error', new Error('secret detail'));
  assert.equal(f.menu.status().running, false);
  assert.match(f.menu.status().message, /could not start/);
  assert.doesNotMatch(f.menu.status().message, /secret/);
  const menu = createDesktopMenu({ ...f.options, platform: 'linux' });
  await menu.init(8889);
  assert.equal(menu.status().enabled, false);
  await assert.rejects(menu.request({ action: 'enable', items: [] }), { statusCode: 501 });
});

test('native desktop menu starts and accepts an updated favorites list', {
  skip: process.env.REPO_DASHBOARD_TEST_MENU !== '1' || !['win32', 'darwin'].includes(process.platform)
}, async t => {
  const f = await fixture(t, true);
  await until(() => f.menu.status().running);
  await f.menu.request({ action: 'sync', items: [] });
  await wait(800);
  assert.equal(f.menu.status().running, true);
  await f.menu.request({ action: 'disable' });
});
