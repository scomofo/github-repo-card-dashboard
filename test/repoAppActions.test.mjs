import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLocalRepoManager } from '../src/localRepos.mjs';
import { createProjectInstaller } from '../src/projectInstall.mjs';

const exec = promisify(execFile);
const fullName = 'owner/local-app';
const git = async (cwd, ...args) => (await exec('git', args, { cwd })).stdout.trim();

async function fixture(t, { supported = true } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'repo-app-actions-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'repos');
  const seed = path.join(temp, 'seed');
  const remote = path.join(temp, 'remote.git');
  await git(temp, 'init', '--bare', '--initial-branch=main', remote);
  await git(temp, 'init', '--initial-branch=main', seed);
  await git(seed, 'config', 'user.name', 'App Install Test');
  await git(seed, 'config', 'user.email', 'test@example.invalid');
  await git(seed, 'remote', 'add', 'origin', remote);
  const manifest = { name: 'local-app-fixture', private: true, version: '1.0.0',
    scripts: { dev: 'node app.mjs', postinstall: 'node setup.mjs' } };
  await writeFile(path.join(seed, 'README.md'), 'Local app fixture\n');
  if (supported) {
    await writeFile(path.join(seed, 'package.json'), JSON.stringify(manifest));
    await writeFile(path.join(seed, 'app.mjs'), "console.log('Application started');\n");
    await writeSetup(seed, 'first');
  }
  async function publish() {
    await git(seed, 'add', '.');
    await git(seed, 'commit', '-m', 'Update app fixture');
    await git(seed, 'push', '-u', 'origin', 'main');
  }
  await publish();
  const installer = createProjectInstaller({ stateRoot: path.join(temp, 'state'), launchersRoot: path.join(temp, 'launchers'),
    env: { ...process.env, REPO_DASHBOARD_NO_OPEN: '1' } });
  const options = { root, cacheTtlMs: 0, remoteUrlForTests: () => remote, projectInstaller: installer, diagnosticsRoot: path.join(temp, 'diagnostics') };
  const manager = createLocalRepoManager(options);
  const directory = path.join(root, 'owner', 'local-app');
  const status = async () => (await manager.status([fullName])).repos[0];
  return { temp, seed, manifest, manager, directory, publish, status, options };
}

async function writeSetup(directory, marker) {
  await writeFile(path.join(directory, 'setup.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('node_modules', { recursive: true });
writeFileSync('node_modules/setup-marker', ${JSON.stringify(marker)});
`);
}

test('a source-only checkout requires explicit installation before update-app can fetch or run setup', async (t) => {
  const f = await fixture(t);
  const { repo } = await f.manager.runAction({ fullName, action: 'clone' });
  assert.equal(repo.project.supported, true);
  assert.equal(repo.project.managed, false);
  const launch = await f.manager.runAction({ fullName, action: 'launch' });
  assert.equal(launch.repo.project.canLaunch, true);
  assert.equal(launch.repo.project.managed, false, 'creating a launch-only shortcut is not an installation');
  assert.equal(launch.repo.project.ready, false);
  assert.equal(launch.repo.dirty, false);
  const original = await git(f.directory, 'rev-parse', 'HEAD');
  await writeSetup(f.seed, 'new');
  await f.publish();
  await assert.rejects(f.manager.runAction({ fullName, action: 'update-app' }), /Install locally/);
  assert.equal(await git(f.directory, 'rev-parse', 'origin/main'), original, 'the guard runs before fetching');
  const source = await f.manager.runAction({ fullName, action: 'update' });
  assert.equal(await git(f.directory, 'rev-parse', 'HEAD'), await git(f.seed, 'rev-parse', 'HEAD'));
  assert.equal(source.repo.project.managed, false);
  await assert.rejects(f.manager.runAction({ fullName, action: 'update-app' }), /Install locally/);
  await assert.rejects(stat(path.join(f.directory, 'node_modules/setup-marker')), { code: 'ENOENT' });
  const installed = await f.manager.runAction({ fullName, action: 'install' });
  assert.equal(installed.repo.project.managed, true);
  assert.equal(await readFile(path.join(f.directory, 'node_modules/setup-marker'), 'utf8'), 'new');
  f.manifest.version = '1.1.0';
  await writeFile(path.join(f.seed, 'package.json'), JSON.stringify(f.manifest));
  await f.publish();
  const stale = await f.manager.runAction({ fullName, action: 'update' });
  assert.equal(stale.repo.project.ready, false);
  assert.equal(stale.repo.project.managed, true, 'an upstream manifest change retains the installation choice');
  const refreshed = await f.manager.runAction({ fullName, action: 'update-app' });
  assert.equal(refreshed.repo.project.ready, true);
});

test('Install locally downloads source, installs dependencies, and creates a launcher without dirtying Git', async (t) => {
  const f = await fixture(t);
  const result = await f.manager.runAction({ fullName, action: 'install' });
  assert.equal(result.repo.installed, true);
  assert.equal(result.repo.project.managed, true);
  assert.equal(result.repo.project.ready, true);
  assert.equal(await readFile(path.join(f.directory, 'node_modules/setup-marker'), 'utf8'), 'first');
  if (process.platform !== 'win32') assert.ok((await stat(result.repo.project.launcherPath)).mode & 0o111);
  assert.equal(await git(f.directory, 'status', '--porcelain'), '');
  await assert.rejects(stat(path.join(f.directory, 'package-lock.json')), { code: 'ENOENT' });

  f.manifest.version = '1.0.1';
  await writeFile(path.join(f.seed, 'package.json'), JSON.stringify(f.manifest));
  await writeSetup(f.seed, 'second');
  await f.publish();
  const updated = await f.manager.runAction({ fullName, action: 'update-app' });
  assert.equal(updated.repo.project.ready, true);
  assert.equal(await readFile(path.join(f.directory, 'node_modules/setup-marker'), 'utf8'), 'second');
  assert.equal(await git(f.directory, 'status', '--porcelain'), '');

  await writeFile(path.join(f.directory, 'README.md'), 'Unfinished local work');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update-app' }), { statusCode: 409 });
  assert.equal(await readFile(path.join(f.directory, 'README.md'), 'utf8'), 'Unfinished local work');
});

test('failed dependency setup after an update stays unready and can be retried on the local checkout', async (t) => {
  const f = await fixture(t);
  await f.manager.runAction({ fullName, action: 'install' });
  f.manifest.version = '1.0.2';
  f.manifest.scripts.postinstall = 'node -e "process.exit(1)"';
  await writeFile(path.join(f.seed, 'package.json'), JSON.stringify(f.manifest));
  await f.publish();
  await assert.rejects(f.manager.runAction({ fullName, action: 'update-app' }), /Source update completed\. App setup did not finish/);
  assert.equal((await f.status()).project.ready, false);
  assert.equal(await git(f.directory, 'rev-parse', 'HEAD'), await git(f.seed, 'rev-parse', 'HEAD'));

  f.manifest.scripts.postinstall = 'node setup.mjs';
  await writeFile(path.join(f.directory, 'package.json'), JSON.stringify(f.manifest));
  const result = await f.manager.runAction({ fullName, action: 'install' });
  assert.equal(result.repo.project.ready, true);
  assert.equal(result.repo.dirty, true, 'dependency retry preserves the user’s manifest fix');
});

test('rollback restores the prior setup and source even if the new setup failed', async t => {
  const f = await fixture(t);
  const install = await f.manager.runAction({ fullName, action: 'install' });
  assert.ok(install.repo.project.ready);
  const original = await git(f.directory, 'rev-parse', 'HEAD');
  f.manifest.version = '1.0.1';
  f.manifest.scripts.postinstall = 'node setup.mjs && node -e "process.exit(1)"';
  await writeFile(path.join(f.seed, 'package.json'), JSON.stringify(f.manifest));
  await writeSetup(f.seed, 'bad release');
  await f.publish();
  await assert.rejects(f.manager.runAction({ fullName, action: 'update-app' }), /Source update completed/);
  const marker = path.join(f.directory, 'node_modules/setup-marker');
  assert.equal(await readFile(marker, 'utf8'), 'bad release');
  assert.equal((await f.status()).rollback.managed, true);
  const manager = createLocalRepoManager(f.options);
  const restored = await manager.runAction({ fullName, action: 'rollback' });
  assert.equal(await git(f.directory, 'rev-parse', 'HEAD'), original);
  assert.equal(await readFile(marker, 'utf8'), 'first');
  assert.ok(restored.repo.project.ready);
  assert.equal(restored.repo.rollback, null);
});

test('without Git only a matching trusted checkout can launch or run diagnostics', async t => {
  const f = await fixture(t);
  await f.manager.runAction({ fullName, action: 'clone' });
  const originalPath = process.env.PATH;
  const opened = [];
  let offline;
  try {
    process.env.PATH = path.join(f.temp, 'no-git');
    offline = createLocalRepoManager({ ...f.options, openFolder: async directory => opened.push(directory),
      projectInstaller: { ...f.options.projectInstaller,
      doctor: async data => ({ ...data, status: 'ok' }) } });
  } finally { process.env.PATH = originalPath; }
  assert.equal((await offline.status([fullName])).gitAvailable, false);
  const launch = () => offline.runAction({ fullName, action: 'launch' });
  await assert.rejects(launch(), /first launch/);
  await assert.rejects(offline.runAction({ fullName, action: 'open' }), /first launch/);
  await assert.rejects(offline.repairDependencies(fullName), /first launch/);
  await assert.rejects(offline.doctor(fullName), /first launch/);
  await assert.rejects(offline.doctor('../outside'), { statusCode: 400 });
  await f.manager.runAction({ fullName, action: 'launch' });
  const manual = await launch();
  assert.equal(manual.repo.state, 'blocked');
  assert.equal(manual.repo.verified, true);
  assert.equal(manual.repo.project.canLaunch, true);
  assert.equal(manual.repo.project.managed, false);
  await offline.runAction({ fullName, action: 'open', path: '/other' });
  assert.deepEqual(opened, [f.directory]);
  assert.deepEqual(await offline.doctor(fullName), { fullName, directory: f.directory, status: 'ok' });
  for (const action of ['install', 'update', 'update-app', 'rollback']) {
    await assert.rejects(offline.runAction({ fullName, action }), { reasonCode: 'git-unavailable' });
  }
  await f.manager.runAction({ fullName, action: 'install' });
  await rm(path.join(f.temp, 'state/owner/launch/local-app.json'));
  assert.ok((await launch()).repo.project.ready);
  await git(f.directory, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
  await assert.rejects(launch(), /origin/);
  await assert.rejects(offline.runAction({ fullName, action: 'open' }), /origin/);
  await assert.rejects(offline.repairDependencies(fullName), /origin/);
  assert.deepEqual(opened, [f.directory]);
  assert.equal((await offline.status([fullName])).repos[0].verified, false);
  await assert.rejects(f.manager.runAction({ fullName, action: 'launch' }), /origin/);
  await git(f.directory, 'remote', 'set-url', 'origin', f.options.remoteUrlForTests());
  await git(f.directory, 'config', 'include.path', 'extra.config');
  await assert.rejects(launch(), /origin/);
  await git(f.directory, 'config', '--unset', 'include.path');
  if (process.platform !== 'win32') {
    const config = path.join(f.directory, '.git/config');
    const copy = path.join(f.temp, 'saved-config');
    await writeFile(copy, await readFile(config));
    await rm(config);
    await symlink(copy, config);
    await assert.rejects(launch(), /origin/);
  }
});

test('checkout dependency repair uses the current working tree without updating Git or creating a launcher', async t => {
  const f = await fixture(t);
  await f.manager.runAction({ fullName, action: 'clone' });
  const head = await git(f.directory, 'rev-parse', 'HEAD');
  await writeSetup(f.seed, 'incoming');
  await f.publish();
  await writeSetup(f.directory, 'working tree');
  const result = await f.manager.repairDependencies(fullName);
  assert.match(result.message, /Reinstalled.*npm/);
  assert.equal(await readFile(path.join(f.directory, 'node_modules/setup-marker'), 'utf8'), 'working tree');
  assert.equal(await git(f.directory, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(f.directory, 'rev-parse', 'origin/main'), head);
  assert.equal((await f.status()).project.managed, false);
  await assert.rejects(stat(path.join(f.temp, 'launchers')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(f.temp, 'state/owner/local-app.json')), { code: 'ENOENT' });
});

test('checkout repair, project file edits and lockfile repair recheck identity and busy state', async t => {
  const f = await fixture(t);
  await f.manager.runAction({ fullName, action: 'clone' });
  let unlock, entered, running = true;
  const wait = new Promise(resolve => { unlock = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const manager = createLocalRepoManager({ ...f.options, processManager: { isRunning: () => running },
    projectInstaller: { ...f.options.projectInstaller, repairDependencies: async input => {
      assert.deepEqual(input, { directory: f.directory, fullName });
      entered();
      await wait;
      return { message: 'repaired', private: 'hidden' };
    } } });
  await assert.rejects(manager.repairDependencies('../other'), { statusCode: 400 });
  await assert.rejects(manager.editFile(fullName, '../anything'), { statusCode: 400 });
  await assert.rejects(manager.repairDependencies(fullName), /Stop/);
  await assert.rejects(manager.runAction({ action: 'repair-lockfile', fullName }), /Stop/);
  running = false;
  const pending = manager.repairDependencies(fullName);
  await started;
  try {
    await assert.rejects(manager.repairDependencies(fullName), /already running/);
    await assert.rejects(manager.editFile(fullName, 'edit-config'), /already running/);
    await assert.rejects(manager.runAction({ action: 'launch', fullName }), /already running/);
  } finally { unlock(); }
  assert.deepEqual(await pending, { message: 'repaired' });
  await git(f.directory, 'remote', 'set-url', 'origin', 'https://github.com/other/project.git');
  await assert.rejects(manager.repairDependencies(fullName), /origin/);
  await assert.rejects(manager.editFile(fullName, 'edit-manifest'), /origin/);
});

test('unsupported repos remain source downloads instead of being reported as installed apps', async (t) => {
  const f = await fixture(t, { supported: false });
  await assert.rejects(f.manager.runAction({ fullName, action: 'install' }), /Source downloaded/);
  const repo = await f.status();
  assert.equal(repo.installed, true);
  assert.equal(repo.project.supported, false);
  assert.equal(repo.project.ready, false);
  assert.equal((await readFile(path.join(f.directory, 'README.md'), 'utf8')).replaceAll('\r\n', '\n'), 'Local app fixture\n');
});

test('app install retains the per-repository lock until dependency setup finishes', async (t) => {
  const f = await fixture(t);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { entered = resolve; });
  const descriptor = { kind: 'node', supported: true, ready: false, message: 'Waiting for setup' };
  const manager = createLocalRepoManager({ ...f.options, projectInstaller: {
    describe: async () => descriptor,
    install: async () => { entered(); await gate; descriptor.ready = true; return descriptor; }
  } });
  const first = manager.runAction({ fullName, action: 'install' });
  await ready;
  try {
    await assert.rejects(manager.runAction({ fullName, action: 'install' }), /already running/);
    await assert.rejects(manager.runAction({ fullName, action: 'update' }), /already running/);
  } finally { release(); }
  assert.equal((await first).repo.project.ready, true);
});

test('dependency exclusion refuses a symlink and does not modify an outside file', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await f.manager.runAction({ fullName, action: 'clone' });
  const outside = path.join(f.temp, 'outside.txt');
  await writeFile(outside, 'keep');
  const exclude = path.join(f.directory, '.git/info/exclude');
  await mkdir(path.dirname(exclude), { recursive: true });
  await rm(exclude, { force: true });
  await symlink(outside, exclude);
  await assert.rejects(f.manager.runAction({ fullName, action: 'install' }));
  assert.equal(await readFile(outside, 'utf8'), 'keep');
  await assert.rejects(stat(path.join(f.directory, 'node_modules/setup-marker')), { code: 'ENOENT' });
});
