import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProcessManager, launchFailure } from '../src/processManager.mjs';
import { checkLocalUrl } from '../src/projectHealth.mjs';
import { createProjectInstaller } from '../src/projectInstall.mjs';

async function fixture(t, key = 'team/demo', autoOpen = false, healthTimeoutMs) {
  const root = await mkdtemp(path.join(tmpdir(), 'dashboard process '));
  const directory = path.join(root, 'local project');
  await mkdir(directory);
  const opened = [];
  const manager = createProcessManager({ openUrl: url => opened.push(url), runningDelayMs: 100, healthTimeoutMs });
  t.after(async () => {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const env = { ...process.env, REPO_DASHBOARD_NO_OPEN: autoOpen ? '0' : '1', PORT: '8787', OPENAI_API_KEY: 'test-secret' };
  const installer = createProjectInstaller({
    processManager: manager, env, stateRoot: path.join(root, 'state'), launchersRoot: path.join(root, 'shortcuts'),
    platform: process.platform === 'win32' ? 'win32' : 'darwin'
  });
  const input = { fullName: key, directory };
  const write = (name, text) => writeFile(path.join(directory, name), text);
  const launch = profile => installer.launch({ ...input, profile });
  const describe = () => installer.describe(input);
  async function stateWhen(test) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const item = manager.list().find(item => item.key === key);
      if (item && test(item)) return item;
      if (item?.status === 'failed') assert.fail(item.message);
      await delay(25);
    }
    assert.fail('Process did not reach expected state: ' + JSON.stringify(manager.list()));
  }
  return { manager, env, key, opened, directory, write, describe, launch, stateWhen };
}

async function localServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port + '/';
}

test('static app lifecycle exposes only a dashboard-owned, live loopback server', async t => {
  const f = await fixture(t, 'linked/01020304');
  await f.write('index.html', 'owned site');
  assert.deepEqual((await f.describe()).modes, ['auto']);
  await assert.rejects(f.launch('start'), { statusCode: 400 });
  assert.deepEqual(f.manager.list(), []);
  const result = await f.launch();
  assert.equal(result.process.status, 'starting');
  assert.ok(f.manager.isRunning('team/other', f.directory));
  const running = await f.stateWhen(item => item.url);
  assert.equal(running.status, 'running');
  assert.ok(running.ready);
  assert.equal(running.checking, false);
  assert.ok(f.manager.isRunning(f.key.toUpperCase()));
  assert.equal(await (await fetch(running.url)).text(), 'owned site');
  assert.deepEqual(f.opened, [], 'NO_OPEN suppresses automatic browser opening');
  await f.manager.open(f.key);
  assert.deepEqual(f.opened, [running.url]);
  await assert.rejects(f.launch(), /already starting or running/);
  await assert.rejects(f.manager.stop(String(process.pid)), { statusCode: 404 });
  await assert.rejects(f.manager.open('unrelated/repo'), { statusCode: 404 });
  const [first, second] = await Promise.all([f.manager.stop(f.key), f.manager.stop(f.key)]);
  assert.equal(first.status, 'stopped');
  assert.equal(f.manager.isRunning(f.key, f.directory), false);
  assert.deepEqual(first, second);
  assert.equal(f.manager.list()[0].url, undefined);
  await assert.rejects(fetch(running.url));
  await assert.rejects(f.manager.open(f.key), /no active local URL/);
  await f.launch();
  await f.stateWhen(item => item.url);
  await f.manager.shutdown();
  assert.equal(f.manager.list()[0].status, 'stopped');
  await assert.rejects(f.launch(), /shutting down/);
});

test('a dashboard-managed static site opens its browser exactly once', async t => {
  const f = await fixture(t, 'team/static', true);
  await f.write('index.html', 'test');
  await f.launch();
  const job = await f.stateWhen(item => item.url);
  assert.equal(await (await fetch(job.url)).text(), 'test');
  assert.deepEqual(f.opened, [job.url]);
});

test('Node profiles start only configured scripts, capture sanitized failures and stop the npm process tree', async t => {
  const f = await fixture(t);
  await f.write('package.json', JSON.stringify({
    name: 'tracked-fixture', scripts: { dev: 'node fail.cjs', start: 'node server.cjs', build: 'exit 3' }
  }));
  await f.write('fail.cjs', "console.error('OPENAI_API_KEY=do-not-publish'); console.error('Error: listen EADDRINUSE: address already in use 127.0.0.1:4900'); process.exit(2)");
  await f.write('server.cjs', [
    'if (process.env.OPENAI_API_KEY || process.env.PORT) process.exit(9);',
    "const server = require('node:http').createServer((req, res) => res.end(process.env.NODE_ENV));",
    "server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/app?token=do-not-publish'));"
  ].join('\n'));
  assert.deepEqual((await f.describe()).modes, ['auto', 'dev', 'start', 'production']);
  for (const profile of ['build', 'start --foo', 'editor', ['start']]) {
    await assert.rejects(f.launch(profile), { statusCode: 400 });
  }
  await f.launch('dev');
  const failed = await f.stateWhen(item => item.status === 'failed');
  assert.equal(failed.profile, 'dev');
  assert.match(failed.message, /Port 4900 is already in use/);
  assert.doesNotMatch(JSON.stringify(failed), /do-not-publish|OPENAI_API_KEY/);
  await f.launch('start');
  const running = await f.stateWhen(item => item.url);
  assert.equal(running.profile, 'start');
  assert.doesNotMatch(JSON.stringify(running), /do-not-publish/);
  assert.equal(await (await fetch(running.url)).text(), 'development');
  await f.manager.open(f.key);
  assert.equal(f.opened[0], running.url + 'app?token=do-not-publish');
  await f.manager.stop(f.key);
  await assert.rejects(fetch(running.url));
  await f.launch('production');
  const production = await f.stateWhen(item => item.url);
  assert.equal(production.profile, 'production');
  assert.equal(await (await fetch(production.url)).text(), 'production');
  await f.manager.stop(f.key);
  assert.equal((await f.describe()).managed, false);
  await f.write('package.json', JSON.stringify({ scripts: { dev: 'node fail.cjs' } }));
  assert.deepEqual((await f.describe()).modes, ['auto', 'dev']);
  await assert.rejects(f.launch('start'), { statusCode: 400 });
  await assert.rejects(f.launch('production'), { statusCode: 400 });
});

test('Godot editor runs without a main scene, while a game uses its own profile', async t => {
  const f = await fixture(t);
  const win = process.platform === 'win32';
  const engine = win ? 'godot.cmd' : 'godot';
  await f.write('engine.cjs', "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))");
  await f.write(engine, win ? '@echo off\r\nnode engine.cjs %*\r\n' : '#!/bin/sh\nexec node engine.cjs "$@"\n');
  f.env.REPO_DASHBOARD_GODOT = path.join(f.directory, engine);
  if (!win) await chmod(f.env.REPO_DASHBOARD_GODOT, 0o700);
  await f.write('project.godot', '[application]\n');
  const editor = await f.describe();
  assert.equal(editor.canLaunch, true);
  assert.equal(editor.supported, false, 'automatic game installation still needs a main scene');
  assert.deepEqual(editor.modes, ['auto', 'editor']);
  await assert.rejects(f.launch('game'), { statusCode: 400 });
  await f.launch('editor');
  await f.stateWhen(item => item.status === 'stopped');
  const args = async () => JSON.parse(await readFile(path.join(f.directory, 'args.json'), 'utf8'));
  assert.deepEqual(await args(), ['--editor', '--path', f.directory]);
  await f.write('project.godot', '[application]\nrun/main_scene="res://main.tscn"\n');
  assert.deepEqual((await f.describe()).modes, ['auto', 'game', 'editor']);
  await mkdir(path.join(f.directory, '.godot'));
  await f.launch('game');
  await f.stateWhen(item => item.status === 'stopped');
  assert.deepEqual(await args(), ['--path', f.directory]);
});

test('a child without a URL is tracked and only its own dashboard can stop it', async t => {
  const f = await fixture(t);
  f.manager.start({ key: f.key, cwd: f.directory, file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
  const running = await f.stateWhen(item => item.status === 'running');
  assert.equal(running.ready, false);
  assert.equal(running.checking, false);
  const other = createProcessManager();
  await assert.rejects(other.stop(f.key), { statusCode: 404 });
  await assert.rejects(f.manager.open(f.key), /no active local URL/);
  await f.manager.stop(f.key);
  assert.equal(f.manager.list()[0].status, 'stopped');
  f.manager.start({ key: f.key, cwd: f.directory, file: path.join(f.directory, 'missing-app'), args: [] });
  assert.match((await f.stateWhen(item => item.status === 'failed')).message, /runtime or project folder is missing/);
});

test('automatic opening ignores remote addresses, strips sensitive URL fields from the UI and runs once', async t => {
  const f = await fixture(t);
  let healthy = false;
  let attempts = 0;
  const url = await localServer(t, (req, res) => {
    attempts++;
    res.writeHead(healthy && req.url === '/home?token=secret' ? 200 : 503).end();
  });
  const code = [
    "console.log('external https://example.invalid/');",
    "console.log('local " + url + "home?token=secret#private');",
    "console.log('other http://localhost:4100/');",
    'setInterval(() => {}, 1000);'
  ].join('\n');
  f.manager.start({ key: f.key, cwd: f.directory, file: process.execPath, args: ['-e', code] });
  const checking = await f.stateWhen(job => job.checking && attempts > 0);
  assert.equal(checking.ready, false);
  assert.equal(checking.url, undefined);
  assert.deepEqual(f.opened, []);
  healthy = true;
  const item = await f.stateWhen(job => job.url);
  assert.ok(item.ready);
  assert.ok(attempts >= 2);
  assert.equal(item.url, url);
  assert.deepEqual(f.opened, [url + 'home?token=secret#private']);
  await f.manager.stop(f.key);
});

test('redirects stay unverified, never auto-open or follow Location, and allow manual Open', async t => {
  const f = await fixture(t, 'team/login', true, 350);
  const visited = [];
  const url = await localServer(t, (req, res) => {
    visited.push(req.url);
    res.writeHead(302, { Location: '/other' }).end();
  });
  f.manager.start({ key: f.key, cwd: f.directory, file: process.execPath,
    args: ['-e', "console.log('" + url + "login'); setInterval(() => {}, 1000);"] });
  const item = await f.stateWhen(job => job.url);
  assert.equal(item.ready, false);
  assert.match(item.message, /unverified/);
  assert.deepEqual(f.opened, []);
  assert.equal((await f.manager.open(f.key)).ready, false);
  assert.deepEqual(f.opened, [url + 'login']);
  assert.deepEqual([...new Set(visited)], ['/login']);
});

test('health checks reject external addresses and credentials, bound unresponsive hosts and fall back from unsupported HEAD', async t => {
  const requests = [];
  const url = await localServer(t, (req, res) => {
    requests.push(req.method);
    if (req.url !== '/hang') res.writeHead(req.method === 'HEAD' ? 405 : 204).end();
  });
  assert.equal(await checkLocalUrl(url.replace('127.0.0.1', 'example.invalid')), false);
  assert.equal(await checkLocalUrl(url.replace('127.0.0.1', 'secret@127.0.0.1')), false);
  assert.equal(await checkLocalUrl(url.replace('127.0.0.1', 'localhost')), true);
  assert.deepEqual(requests, ['HEAD', 'GET']);
  assert.equal(await checkLocalUrl(url + 'hang', { timeoutMs: 100 }), false);
});

test('stopping a process cancels startup health checks without a late browser launch', async t => {
  const f = await fixture(t);
  let pending;
  const url = await localServer(t, (_req, res) => { pending = res; });
  f.manager.start({ key: f.key, cwd: f.directory, file: process.execPath,
    args: ['-e', "console.log('" + url + "'); setInterval(() => {}, 1000);"] });
  await f.stateWhen(job => job.checking && pending);
  await f.manager.stop(f.key);
  pending.end();
  assert.equal(f.manager.list()[0].checking, false);
  assert.deepEqual(f.opened, []);
});

test('an occupied URL in an error message does not open the existing server', async t => {
  const f = await fixture(t);
  f.manager.start({ key: f.key, cwd: f.directory, file: process.execPath,
    args: ['-e', "console.error('EADDRINUSE http://127.0.0.1:4000/'); process.exitCode = 1;"] });
  const item = await f.stateWhen(job => job.status === 'failed');
  assert.match(item.message, /Port 4000/);
  assert.deepEqual(f.opened, []);
});

test('launch diagnostics classify common failures and never echo raw logs', () => {
  for (const [output, expected] of [
    ['Error: Cannot find module vite', /dependency or command is missing/],
    ['npm error code EBADENGINE', /Node.js is incompatible/],
    ['Could not find a production build', /needs a build/],
    ['EADDRINUSE', /port.*in use/],
    ['EPERM', /Access denied/],
    ['unexpected startup error', /exit code 42/]
  ]) {
    const message = launchFailure({ code: 42, output: 'private-key=secret\n' + output });
    assert.match(message, expected);
    assert.doesNotMatch(message, /private-key|secret/);
  }
});
