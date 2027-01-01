import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { buildGodotLauncher, buildLauncher, createProjectInstaller, findManagerPath, inspectProject, openWindowsLauncher, spawnTarget, windowsQuote, withoutDashboardPort } from '../src/projectInstall.mjs';
import { loopbackUrl, serveStaticProject } from '../scripts/project-launcher.mjs';

const exec = promisify(execFile);
const fullName = 'owner/demo';

async function execute(file, args = [], options = {}) {
  const target = spawnTarget(file, args);
  return exec(target.file, target.args, {
    ...options,
    windowsVerbatimArguments: process.platform === 'win32' && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(target.file),
  });
}

async function executeLauncher(file, options = {}) {
  return process.platform === 'win32' ? execute(file, [], options) : execute('bash', [file], options);
}

function withPath(env, value) {
  const result = { ...env };
  for (const key of Object.keys(result)) if (key.toUpperCase() === 'PATH') delete result[key];
  result[process.platform === 'win32' ? 'Path' : 'PATH'] = value;
  return result;
}

async function fixture(t, manifest, options = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "repo-app-'quoted-space-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const directory = path.join(temp, "checkouts $() `literal`", 'repo');
  await mkdir(directory, { recursive: true });
  const stateRoot = path.join(temp, 'private state');
  const launchersRoot = path.join(temp, 'Repo Apps');
  const env = { ...process.env, REPO_DASHBOARD_NO_OPEN: '1', APP_TEST_ROOT: temp };
  const installer = createProjectInstaller({ stateRoot, launchersRoot, env, ...options });
  const input = { directory, fullName };
  const writeManifest = (value) => writeFile(path.join(directory, 'package.json'), JSON.stringify(value));
  if (manifest) await writeManifest(manifest);
  return { temp, directory, stateRoot, launchersRoot, env, installer, input, writeManifest,
    describe: () => installer.describe(input), install: () => installer.install(input) };
}

test('npm setup runs lifecycle scripts, creates a runnable launcher, and leaves source manifests/lockfiles alone', async (t) => {
  const manifest = { name: 'local-app', version: '1.0.0', private: true, scripts: { postinstall: 'node setup.cjs', dev: 'node app.cjs', start: 'node should-not-run.cjs' } };
  const f = await fixture(t, manifest);
  await writeFile(path.join(f.directory, 'setup.cjs'), "require('node:fs').writeFileSync(require('node:path').join(process.env.APP_TEST_ROOT, 'setup-ran'), 'yes')");
  await writeFile(path.join(f.directory, 'app.cjs'), "require('node:fs').writeFileSync(require('node:path').join(process.env.APP_TEST_ROOT, 'app-ran'), 'yes')");
  const before = await f.describe();
  assert.equal(before.kind, 'node');
  assert.equal(before.managed, false);
  assert.equal(before.canLaunch, true);
  assert.equal(before.ready, false);
  assert.equal(before.script, 'dev');
  await assert.rejects(readFile(path.join(f.temp, 'setup-ran')), { code: 'ENOENT' });
  const result = await f.install();
  assert.equal(result.ready, true);
  assert.equal(result.managed, true);
  assert.equal(await readFile(path.join(f.temp, 'setup-ran'), 'utf8'), 'yes');
  if (process.platform !== 'win32') assert.ok((await stat(result.launcherPath)).mode & 0o100);
  assert.equal(await readFile(path.join(f.directory, 'package.json'), 'utf8'), JSON.stringify(manifest));
  await assert.rejects(readFile(path.join(f.directory, 'package-lock.json')), { code: 'ENOENT' });
  assert.ok(result.launcherPath.startsWith(f.launchersRoot));
  await executeLauncher(result.launcherPath, { env: f.env });
  assert.equal(await readFile(path.join(f.temp, 'app-ran'), 'utf8'), 'yes');
  assert.equal((await f.installer.launch(f.input)).ready, true);
});

test('repair runs Node setup and required build without enrolling a linked project or racing a checkout alias', async t => {
  const f = await fixture(t, { name: 'local-app', version: '1.0.0', private: true,
    scripts: { postinstall: 'node setup.cjs', build: 'node build.cjs', start: 'node app.cjs' } });
  const input = { ...f.input, fullName: 'linked/test-folder' };
  await writeFile(path.join(f.directory, 'setup.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync('started', '1');
    const limit = Date.now() + 20000;
    const timer = setInterval(() => {
      if (Date.now() > limit) process.exit(1);
      if (fs.existsSync('continue')) clearInterval(timer);
    }, 20);`);
  await writeFile(path.join(f.directory, 'build.cjs'), "require('node:fs').writeFileSync('built', 'yes')");
  const repair = f.installer.repairDependencies(input);
  const started = path.join(f.directory, 'started');
  const deadline = Date.now() + 20000;
  try {
    while (Date.now() < deadline && !await stat(started).catch(() => null)) await Promise.race([delay(30), repair]);
    assert.ok(await stat(started));
    await assert.rejects(f.installer.launch(f.input), /busy/);
    await assert.rejects(f.installer.install(f.input), /busy/);
    await assert.rejects(f.installer.repairLockfile(f.input), /busy/);
  } finally {
    await writeFile(path.join(f.directory, 'continue'), '1');
    await repair;
  }
  assert.equal(await readFile(path.join(f.directory, 'built'), 'utf8'), 'yes');
  assert.equal((await f.installer.describe(input)).managed, false);
  await assert.rejects(stat(f.launchersRoot), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(f.stateRoot, 'linked/test-folder.json')), { code: 'ENOENT' });
  const installed = await f.install();
  const prior = await readFile(installed.launcherPath);
  assert.match((await f.installer.repairDependencies(f.input)).message, /Build completed/);
  assert.equal((await f.describe()).ready, true);
  assert.deepEqual(await readFile(installed.launcherPath), prior);
});

test('dependency repair rejects running apps and non-Node projects', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'index.html'), '<p>Static</p>');
  await assert.rejects(f.installer.repairDependencies(f.input), { statusCode: 400 });
  await f.writeManifest({ scripts: { dev: 'node app.js' } });
  const installer = createProjectInstaller({ stateRoot: f.stateRoot, launchersRoot: f.launchersRoot,
    processManager: { isRunning: () => true } });
  await assert.rejects(installer.repairDependencies(f.input), /Stop/);
  await assert.rejects(installer.repairLockfile(f.input), /Stop/);
  await assert.rejects(stat(f.stateRoot), { code: 'ENOENT' });
});

test('launch runs a manually configured Node project without install, build, lockfile changes or dashboard credentials', async (t) => {
  const f = await fixture(t, { name: 'demo', dependencies: { helper: 'file:./helper' }, scripts: {
    start: 'node app.cjs', postinstall: 'node setup.cjs', build: 'node setup.cjs'
  } });
  const env = { ...f.env, OPENAI_API_KEY: 'fake-dashboard-key', PORT: '8787' };
  await writeFile(path.join(f.directory, 'setup.cjs'), "require('node:fs').writeFileSync('setup-ran', 'yes')");
  await writeFile(path.join(f.directory, 'app.cjs'), `
    if (process.env.OPENAI_API_KEY || process.env.PORT) process.exit(1);
    if (process.env.COREPACK_ENABLE_AUTO_PIN !== '0') process.exit(2);
    require('node:fs').writeFileSync('started', 'yes');
  `);
  const lock = path.join(f.directory, 'package-lock.json');
  await writeFile(lock, '{}');
  assert.equal((await f.describe()).launcherPath, undefined, 'Details should not refer to a nonexistent file');
  const result = await f.installer.launch(f.input);
  assert.equal((await f.describe()).launcherPath, result.launcherPath);
  assert.equal(result.ready, false);
  assert.equal(result.managed, false);
  assert.equal(result.canLaunch, true);
  assert.match(result.message, /dependencies or a build/);
  await executeLauncher(result.launcherPath, { env });
  assert.equal(await readFile(path.join(f.directory, 'started'), 'utf8'), 'yes');
  for (const name of ['node_modules', 'setup-ran']) {
    await assert.rejects(stat(path.join(f.directory, name)), { code: 'ENOENT' });
  }
  assert.equal(await readFile(lock, 'utf8'), '{}');
  await assert.rejects(stat(path.join(f.stateRoot, 'owner/demo.json')), { code: 'ENOENT' });
  assert.equal((await f.describe()).managed, false, 'launch does not opt the project into dependency updates');
});

test('an explicitly selected external site launches independently of an installed app for the same repo', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'index.html'), '<h1>managed app</h1>');
  const installed = await f.install();
  const record = await readFile(path.join(f.stateRoot, 'owner/demo.json'), 'utf8');
  const directory = path.join(f.temp, 'separate checkout');
  await mkdir(directory);
  await writeFile(path.join(directory, 'index.html'), '<h1>external site</h1>');
  const external = await f.installer.launch({ directory, fullName });
  assert.equal(external.kind, 'static');
  assert.equal(external.managed, false);
  assert.equal(external.canLaunch, true);
  assert.notEqual(external.launcherPath, installed.launcherPath);
  const helper = JSON.parse(await readFile(path.join(f.stateRoot, 'owner/launch/demo.json'), 'utf8'));
  assert.equal(helper.directory, directory);
  assert.equal(helper.launchOnly, true);
  assert.equal(await readFile(path.join(f.stateRoot, 'owner/demo.json'), 'utf8'), record);
  assert.equal((await f.describe()).ready, true);
});

test('missing or stale launchers can be bypassed without replacing the saved installation', async (t) => {
  const f = await fixture(t, { name: 'demo', scripts: { start: 'node app.cjs' } });
  await writeFile(path.join(f.directory, 'app.cjs'), "console.log('started demo')");
  const old = createProjectInstaller({ stateRoot: f.stateRoot, launchersRoot: f.launchersRoot,
    env: f.env, runtimeRoot: path.join(f.temp, 'old dashboard') });
  const original = await old.install(f.input);
  const recordPath = path.join(f.stateRoot, 'owner/demo.json');
  const record = await readFile(recordPath, 'utf8');
  const stale = await f.describe();
  assert.equal(stale.managed, true);
  assert.equal(stale.ready, false);
  assert.equal(stale.canLaunch, true);
  const rebuilt = await f.installer.launch(f.input);
  assert.notEqual(rebuilt.launcherPath, original.launcherPath);
  assert.match((await executeLauncher(rebuilt.launcherPath, { env: f.env })).stdout, /started demo/);
  await rm(original.launcherPath);
  await f.writeManifest({ name: 'demo', scripts: { dev: 'node app.cjs' } });
  const updated = await f.installer.launch(f.input);
  assert.equal(updated.script, 'dev');
  assert.equal(updated.managed, true);
  assert.equal(updated.ready, false);
  assert.match((await executeLauncher(updated.launcherPath, { env: f.env })).stdout, /started demo/);
  assert.equal(await readFile(recordPath, 'utf8'), record);
  await writeFile(recordPath, 'invalid JSON');
  const missing = await f.installer.launch(f.input);
  assert.equal(missing.managed, false);
  assert.equal(missing.canLaunch, true);
  assert.equal(await readFile(recordPath, 'utf8'), 'invalid JSON');
});

test('locked npm projects use ci without rewriting the lock; start-only projects build before they become ready', async (t) => {
  const f = await fixture(t, { name: 'local-app', version: '1.0.0', scripts: { start: 'node app.cjs', build: 'node build.cjs' } });
  await writeFile(path.join(f.directory, 'build.cjs'), "require('node:fs').writeFileSync(require('node:path').join(process.env.APP_TEST_ROOT, 'built'), 'yes')");
  await writeFile(path.join(f.directory, 'app.cjs'), "if (require('node:fs').readFileSync(require('node:path').join(process.env.APP_TEST_ROOT, 'built'), 'utf8') !== 'yes') process.exit(1)");
  const npm = await findManagerPath('npm');
  await execute(npm, ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: f.directory });
  const original = await readFile(path.join(f.directory, 'package-lock.json'), 'utf8');
  const result = await f.install();
  assert.equal(result.ready, true);
  assert.equal(await readFile(path.join(f.directory, 'package-lock.json'), 'utf8'), original);
  assert.equal(await readFile(path.join(f.temp, 'built'), 'utf8'), 'yes');
  const log = await readFile(path.join(f.stateRoot, 'owner/demo.install.log'), 'utf8');
  assert.match(log, /^npm ci /);
  assert.match(log, /npm run build/);
  await executeLauncher(result.launcherPath, { env: f.env });
});

test('Electron source apps install and launch without running a Windows packaging build', async (t) => {
  const manifest = { name: 'sparksuite-fixture', version: '1.0.0', private: true,
    scripts: { start: 'electron .', build: 'electron-builder --win', 'build:mac': 'electron-builder --mac' },
    devDependencies: { electron: 'file:./fake-electron', 'electron-builder': 'file:./fake-builder' } };
  const f = await fixture(t, manifest);
  for (const [folder, name, marker] of [
    ['fake-electron', 'electron', 'electron-started'],
    ['fake-builder', 'electron-builder', 'packaging-ran'],
  ]) {
    await mkdir(path.join(f.directory, folder));
    await writeFile(path.join(f.directory, folder, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin: { [name]: 'cli.cjs' } }));
    await writeFile(path.join(f.directory, folder, 'cli.cjs'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(require('node:path').join(process.env.APP_TEST_ROOT, ${JSON.stringify(marker)}), 'yes');\n`);
  }
  const result = await f.install();
  assert.equal(result.ready, true);
  await assert.rejects(readFile(path.join(f.temp, 'packaging-ran')), { code: 'ENOENT' });
  await executeLauncher(result.launcherPath, { env: f.env });
  assert.equal(await readFile(path.join(f.temp, 'electron-started'), 'utf8'), 'yes');
  await f.writeManifest({ ...manifest, scripts: { ...manifest.scripts, build: 'vite build && electron-builder --win' } });
  assert.equal((await inspectProject(f.input)).needsBuild, true, 'source compilation before packaging remains required');
  await f.writeManifest({ ...manifest, scripts: { ...manifest.scripts, build: 'electron-builder --win && node finish.cjs' } });
  assert.equal((await inspectProject(f.input)).needsBuild, true, 'compound commands are not treated as packaging-only');
  for (const name of ['prebuild', 'postbuild']) {
    await f.writeManifest({ ...manifest, main: 'dist/main.js', scripts: { ...manifest.scripts, [name]: 'tsc' } });
    assert.equal((await inspectProject(f.input)).needsBuild, true, `${name} compilation remains required before launch`);
  }
  await f.writeManifest({ ...manifest, scripts: { ...manifest.scripts, prebuild: ' ', postbuild: '' } });
  assert.equal((await inspectProject(f.input)).needsBuild, false, 'empty lifecycle hooks do not add a build requirement');
  await f.writeManifest({ ...manifest, devDependencies: {} });
  assert.equal((await inspectProject(f.input)).needsBuild, true, 'the exception requires an actual Electron dependency');
});

test('a failed repair invalidates prior readiness and returns no subprocess secrets', async (t) => {
  const f = await fixture(t, { name: 'local-app', version: '1.0.0', scripts: { start: 'node app.cjs', postinstall: 'node setup.cjs' } });
  await writeFile(path.join(f.directory, 'setup.cjs'), "if (require('node:fs').existsSync(require('node:path').join(process.env.APP_TEST_ROOT, 'fail'))) { console.error('private-test-token'); process.exit(3); }");
  const previous = await f.install();
  assert.equal(previous.ready, true);
  await writeFile(path.join(f.temp, 'fail'), 'yes');
  await assert.rejects(f.install(), (error) => {
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /Dependency installation failed/);
    assert.doesNotMatch(error.message, /private-test-token/);
    return true;
  });
  assert.equal((await f.describe()).ready, false);
  assert.equal((await f.describe()).managed, true);
  await assert.rejects(executeLauncher(previous.launcherPath, { env: f.env }), /setup is incomplete/);
  const attempted = await f.installer.launch(f.input);
  assert.notEqual(attempted.launcherPath, previous.launcherPath);
  assert.equal(attempted.ready, false);
});

test('build failures retain successful install output and report the build stage', async (t) => {
  const f = await fixture(t, { name: 'build-failure', private: true, scripts: {
    start: 'node app.cjs', postinstall: 'node setup.cjs', build: 'node build.cjs'
  } });
  await writeFile(path.join(f.directory, 'setup.cjs'), "console.log('dependencies-installed-marker');");
  await writeFile(path.join(f.directory, 'build.cjs'), "console.error('build-failed-marker GITHUB_TOKEN=synthetic-value'); process.exit(2);");
  await assert.rejects(f.install(), (error) => {
    assert.match(error.message, /Project build failed \(BUILD_FAILED\)/);
    assert.doesNotMatch(error.message, /synthetic-value|build-failed-marker/);
    return true;
  });
  const log = await readFile(path.join(f.stateRoot, 'owner/demo.install.log'), 'utf8');
  assert.match(log, /dependencies-installed-marker/);
  assert.match(log, /Stage: build/);
  assert.match(log, /build-failed-marker/);
  assert.doesNotMatch(log, /synthetic-value/);
  assert.equal((await f.describe()).ready, false);
  assert.equal((await f.describe()).managed, false, 'a failed initial install is not a managed app');
});

test('manifest changes and removed dependencies require a fresh install', async (t) => {
  const f = await fixture(t, { name: 'local-app', version: '1.0.0', dependencies: { helper: 'file:./helper' }, scripts: { dev: 'node app.cjs' } });
  await mkdir(path.join(f.directory, 'helper'));
  await writeFile(path.join(f.directory, 'helper/package.json'), JSON.stringify({ name: 'helper', version: '1.0.0' }));
  assert.equal((await f.install()).ready, true);
  await rm(path.join(f.directory, 'node_modules'), { recursive: true });
  assert.equal((await f.describe()).ready, false);
  assert.equal((await f.install()).ready, true);
  await f.writeManifest({ name: 'local-app', version: '2.0.0', scripts: { dev: 'node changed.cjs' } });
  assert.equal((await f.describe()).ready, false);
  const oldLauncher = path.join(f.launchersRoot, 'owner', `demo${process.platform === 'win32' ? '.bat' : '.command'}`);
  await assert.rejects(executeLauncher(oldLauncher, { env: f.env }), /Project setup has changed/);
});

test('unsupported and ambiguous projects never claim an installed app', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.install()).supported, false);
  await f.writeManifest({ scripts: { test: 'echo tests-only' } });
  assert.equal((await f.describe()).supported, false);
  await f.writeManifest({ scripts: { start: 'node app.js' } });
  await writeFile(path.join(f.directory, 'yarn.lock'), '# yarn lock');
  await writeFile(path.join(f.directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  assert.match((await f.describe()).message, /Several package managers/);
  await f.writeManifest({ packageManager: 'pnpm@10.0.0', scripts: { start: 'node app.js' } });
  assert.equal((await f.describe()).manager, 'pnpm');
  await f.writeManifest({ packageManager: 'something@1.0.0', scripts: { start: 'node app.js' } });
  assert.equal((await f.install()).ready, false);
});

test('build-free HTML with a tests-only package installs without its development dependencies', async (t) => {
  const manifest = { name: 'impact-sim-fixture', type: 'module', private: true,
    scripts: { test: 'node --test tests/*.test.js', check: 'node --check js/app.js' },
    devDependencies: { jsdom: '30.0.1' }, engines: { node: '>=999' } };
  const f = await fixture(t, manifest, { env: withPath(process.env, '/no-package-manager') });
  const html = '<!DOCTYPE html><h1>Native browser app</h1><script type="module" src="js/app.js"></script>';
  await writeFile(path.join(f.directory, 'index.html'), html);
  await mkdir(path.join(f.directory, 'js'));
  await writeFile(path.join(f.directory, 'js/app.js'), 'document.body.dataset.loaded = "yes";');
  const lock = JSON.stringify({ name: manifest.name, lockfileVersion: 3, packages: {} });
  await writeFile(path.join(f.directory, 'package-lock.json'), lock);
  const result = await f.install();
  assert.equal(result.kind, 'static');
  assert.equal(result.ready, true);
  if (process.platform !== 'win32') assert.ok((await stat(result.launcherPath)).mode & 0o100);
  await assert.rejects(stat(path.join(f.directory, 'node_modules')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(f.stateRoot, 'owner/demo.install.log')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.directory, 'package-lock.json'), 'utf8'), lock);
  const { server, url } = await serveStaticProject(f.directory, { open: () => {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(await (await fetch(url)).text(), html);
  assert.match(await (await fetch(`${url}js/app.js`)).text(), /dataset.loaded/);
  await f.writeManifest({ ...manifest, scripts: { ...manifest.scripts, build: 'bundler build' } });
  assert.equal((await f.describe()).ready, false, 'adding a build requirement invalidates the static launcher');
});

test('HTML fallback refuses build/lifecycle scripts, runtime dependencies, workspaces, and transpiled entry points', async (t) => {
  const f = await fixture(t);
  const indexPath = path.join(f.directory, 'index.html');
  await writeFile(indexPath, '<h1>Source entry</h1>');
  for (const manifest of [
    { scripts: { build: 'vite build' } },
    { scripts: { 'build:css': 'sass src public' } },
    { scripts: { prepare: 'generate-app' } },
    { scripts: { install: 'generate-app' } },
    { scripts: { postinstall: 'generate-app' } },
    { dependencies: { react: '^19.0.0' } },
    { optionalDependencies: { helper: '^1.0.0' } },
    { peerDependencies: { react: '^19.0.0' } },
    { workspaces: ['packages/*'] },
  ]) {
    await f.writeManifest(manifest);
    assert.equal((await f.describe()).supported, false, JSON.stringify(manifest));
  }
  await f.writeManifest({ scripts: { test: 'node --test' } });
  for (const html of [
    '<script type="module" src="src/main.tsx"></script>',
    '<script type="module" src=src/main.ts></script>',
    '<link href="src/styles.scss?raw">',
    '<script src="node_modules/react/index.js"></script>',
  ]) {
    await writeFile(indexPath, html);
    assert.equal((await f.describe()).supported, false, html);
  }
});

test('missing package manager gives a retryable setup error without installing a global tool', async (t) => {
  const f = await fixture(t, { packageManager: 'pnpm@10.0.0', scripts: { dev: 'node app.js' } }, { env: withPath(process.env, '/not-a-real-package-manager-folder') });
  await assert.rejects(f.install(), (error) => error.statusCode === 503 && /pnpm is required/.test(error.message));
  assert.equal((await f.describe()).ready, false);
});

test('setup refuses symlink/file node_modules and unrelated empty launcher files', async (t) => {
  const f = await fixture(t, { scripts: { dev: 'node app.js' } });
  const outside = path.join(f.temp, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep.txt'), 'keep');
  await symlink(outside, path.join(f.directory, 'node_modules'));
  assert.equal((await f.install()).supported, false);
  assert.match((await f.describe()).message, /node_modules is a symlink/);
  assert.equal(await readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  await rm(path.join(f.directory, 'node_modules'));
  await writeFile(path.join(f.directory, 'node_modules'), 'not a directory');
  assert.equal((await f.install()).ready, false);
  await rm(path.join(f.directory, 'node_modules'));
  await mkdir(path.join(f.launchersRoot, 'owner'), { recursive: true });
  const launcher = path.join(f.launchersRoot, 'owner', `demo${process.platform === 'win32' ? '.bat' : '.command'}`);
  await writeFile(launcher, '');
  await assert.rejects(f.install(), /different file already uses this launcher name/);
  assert.equal(await readFile(launcher, 'utf8'), '');
});

test('setup refuses symlinks at state and launcher output boundaries', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'index.html'), '<h1>Static</h1>');
  const outside = path.join(f.temp, 'outside');
  await mkdir(outside);
  await symlink(outside, f.stateRoot);
  await assert.rejects(f.install(), /symlink/);
  await rm(f.stateRoot);
  await mkdir(f.stateRoot);
  await symlink(outside, path.join(f.stateRoot, 'owner'));
  await assert.rejects(f.install(), /symlink/);
  await rm(path.join(f.stateRoot, 'owner'));
  await symlink(outside, f.launchersRoot);
  await assert.rejects(f.install(), /symlink/);
  await rm(f.launchersRoot);
  await mkdir(f.launchersRoot);
  await symlink(outside, path.join(f.launchersRoot, 'owner'));
  await assert.rejects(f.install(), /symlink/);
  await assert.rejects(readFile(path.join(outside, 'demo.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(outside, `demo${process.platform === 'win32' ? '.bat' : '.command'}`)), { code: 'ENOENT' });
});

test('static projects install a local launcher and serve HTML without exposing dotfiles or symlink escapes', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'index.html'), '<h1>My local app</h1>');
  await writeFile(path.join(f.directory, '.env'), 'PRIVATE=value');
  await writeFile(path.join(f.temp, 'outside.txt'), 'outside');
  await symlink(path.join(f.temp, 'outside.txt'), path.join(f.directory, 'outside.txt'));
  await symlink(path.join(f.directory, '.env'), path.join(f.directory, 'hidden-alias.txt'));
  const result = await f.install();
  assert.equal(result.kind, 'static');
  assert.equal(result.ready, true);
  let opened;
  const { server, url } = await serveStaticProject(f.directory, { open: (value) => { opened = value; } });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(opened, url);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<h1>My local app</h1>');
  assert.equal((await fetch(`${url}.env`)).status, 404);
  assert.equal((await fetch(`${url}%2eenv`)).status, 404);
  assert.equal((await fetch(`${url}outside.txt`)).status, 404);
  assert.equal((await fetch(`${url}hidden-alias.txt`)).status, 404);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    http.get(url, { headers: { Host: 'evil.example' } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  assert.equal(foreignHostStatus, 403);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200);
});

test('launcher browser detection accepts only loopback URLs without embedded credentials', () => {
  assert.equal(loopbackUrl('Local: \u001b[32mhttp://localhost:5173/\u001b[0m\n'), 'http://localhost:5173/');
  assert.equal(loopbackUrl('http://127.0.0.1:8080/path\n'), 'http://127.0.0.1:8080/path');
  assert.equal(loopbackUrl('https://evil.example/ http://localhost.evil.example/ http://password@localhost:8080/'), null);
});

test('closing the launcher Terminal forwards SIGHUP to the running app', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t, { name: 'local-app', version: '1.0.0', scripts: { dev: 'node app.cjs' } });
  const startedPath = path.join(f.temp, 'app-started');
  const stoppedPath = path.join(f.temp, 'app-stopped');
  await writeFile(path.join(f.directory, 'app.cjs'), `const fs = require('node:fs'); process.on('SIGHUP', () => { fs.writeFileSync(${JSON.stringify(stoppedPath)}, 'yes'); process.exit(0); }); fs.writeFileSync(${JSON.stringify(startedPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const result = await f.install();
  const launcher = spawn('bash', [result.launcherPath], { env: f.env, stdio: 'ignore' });
  const exited = new Promise((resolve, reject) => { launcher.once('close', resolve); launcher.once('error', reject); });
  let appPid;
  t.after(() => { launcher.kill('SIGKILL'); if (appPid) { try { process.kill(appPid, 'SIGKILL'); } catch { /* Already stopped. */ } } });
  // Allow npm to start on a busy runner. The actual SIGHUP response below
  // is measured separately once the app has installed its signal handler.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !appPid) {
    appPid = Number(await readFile(startedPath, 'utf8').catch(() => ''));
    if (!appPid) await delay(25);
  }
  assert.ok(appPid, 'fixture app started before closing its Terminal');
  launcher.kill('SIGHUP');
  await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => { throw new Error('Launcher did not exit after SIGHUP.'); })]);
  assert.equal(await readFile(stoppedPath, 'utf8'), 'yes');
});

test('setup timeouts stop lifecycle descendants and leave the app unready', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t, { scripts: { dev: 'node app.js' } });
  const bin = path.join(f.temp, 'bin');
  await mkdir(bin);
  const marker = path.join(f.temp, 'survived');
  const pidFile = path.join(f.temp, 'installer-pid');
  // Record the PID and start the descendant before the 250 ms timeout,
  // without making the test depend on the startup time of two Node runtimes.
  await writeFile(path.join(bin, 'npm'), `#!/bin/sh
printf '%s' "$$" > "$INSTALLER_PID_FILE"
(sleep 1 && printf 'bad' > "$DESCENDANT_MARKER") </dev/null >/dev/null 2>&1 &
wait
`);
  await chmod(path.join(bin, 'npm'), 0o700);
  const installer = createProjectInstaller({ stateRoot: f.stateRoot, launchersRoot: f.launchersRoot,
    env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}`, INSTALLER_PID_FILE: pidFile, DESCENDANT_MARKER: marker },
    timeoutMs: 250 });
  await assert.rejects(installer.install(f.input), { statusCode: 504 });
  const installerPid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(installerPid, 0), { code: 'ESRCH' }, 'the direct installer has exited before its repository lock is released');
  assert.equal((await installer.describe(f.input)).ready, false);
  await delay(1100);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('package manager lookup is PATHEXT-aware on Windows', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'repo-dashboard-pathtest-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bin = path.join(temp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'npm.cmd'), '@echo off\r\necho npm-shim\r\n');
  await chmod(path.join(bin, 'npm.cmd'), 0o700);
  const env = { PATH: bin };
  assert.equal(await findManagerPath('npm', { env, platform: 'win32' }), path.join(bin, 'npm.cmd'));
  assert.equal(await findManagerPath('pnpm', { env, platform: 'win32' }), null);
  // On POSIX the .cmd shim alone is not a match; only the bare executable is.
  assert.equal(await findManagerPath('npm', { env, platform: 'linux' }), null);
  await writeFile(path.join(bin, 'npm'), `#!${process.execPath}\n`);
  await chmod(path.join(bin, 'npm'), 0o700);
  assert.equal(await findManagerPath('npm', { env, platform: 'linux' }), path.join(bin, 'npm'));
  // A bare executable is still usable on Windows when no shim exists.
  await rm(path.join(bin, 'npm.cmd'));
  assert.equal(await findManagerPath('npm', { env, platform: 'win32' }), path.join(bin, 'npm'));
});

test('package manager lookup tolerates Windows Path casing', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'repo-dashboard-pathcase-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bin = path.join(temp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'npm'), `#!${process.execPath}\n`);
  await chmod(path.join(bin, 'npm'), 0o700);
  // Windows names the variable "Path"; a copied env object is case-sensitive.
  assert.equal(await findManagerPath('npm', { env: { Path: bin }, platform: 'linux' }), path.join(bin, 'npm'));
  assert.equal(await findManagerPath('npm', { env: { PATH: bin }, platform: 'linux' }), path.join(bin, 'npm'));
});

test('Windows argv quoting follows CommandLineToArgvW rules', () => {
  assert.equal(windowsQuote('simple'), 'simple');
  assert.equal(windowsQuote('C:\\Program Files\\app'), '"C:\\Program Files\\app"');
  assert.equal(windowsQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(windowsQuote('C:\\my dir\\'), '"C:\\my dir\\\\"');
  assert.equal(windowsQuote('C:\\dir\\'), 'C:\\dir\\');
});

test('generated Windows launcher is a batch file that keeps the marker and quoted paths', () => {
  const script = buildLauncher({ platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    scriptPath: 'C:\\dash\\scripts\\project-launcher.mjs', recordPath: 'C:\\Users\\me\\AppData\\Roaming\\Repo Dashboard Projects\\owner\\demo.json' });
  assert.match(script, /^@echo off\r\n/);
  assert.ok(script.includes('# Generated by Repo Dashboard.'), 'the describe() marker survives in a batch comment');
  assert.ok(script.includes('"C:\\Program Files\\nodejs\\node.exe"'), 'paths with spaces are quoted');
  assert.ok(script.includes('C:\\dash\\scripts\\project-launcher.mjs'), 'paths without spaces stay bare');
  const posix = buildLauncher({ platform: 'darwin', nodePath: '/usr/local/bin/node',
    scriptPath: '/dash/scripts/project-launcher.mjs', recordPath: '/state/owner/demo.json' });
  assert.match(posix, /^#!\/bin\/bash\n/);
  assert.ok(posix.includes('# Generated by Repo Dashboard.'));
});

test('install on a Windows platform writes a .bat launcher', async (t) => {
  const f = await fixture(t, null);
  await writeFile(path.join(f.directory, 'index.html'), '<html><body>hi</body></html>');
  const installer = createProjectInstaller({ stateRoot: f.stateRoot, launchersRoot: f.launchersRoot, env: f.env, platform: 'win32' });
  const result = await installer.install(f.input);
  assert.equal(result.ready, true);
  assert.ok(result.launcherPath.endsWith('.bat'), result.launcherPath);
  const content = await readFile(result.launcherPath, 'utf8');
  assert.ok(content.includes('# Generated by Repo Dashboard.'));
  assert.match(content, /^@echo off\r\n/);
});

test('Godot projects require a main scene in the application section', async (t) => {
  const f = await fixture(t, null);
  const settingsFile = path.join(f.directory, 'project.godot');
  await writeFile(settingsFile, '[application]\n; run/main_scene="res://ignored.tscn"\n[plugin]\nrun/main_scene="res://wrong.tscn"\n');
  const bin = path.join(f.temp, 'bin');
  await mkdir(bin);
  const godot = path.join(bin, process.platform === 'win32' ? 'godot.cmd' : 'godot');
  await writeFile(godot, process.platform === 'win32' ? '@echo off\r\necho godot-stub\r\n' : '#!/bin/sh\necho godot-stub\n');
  if (process.platform !== 'win32') await chmod(godot, 0o755);
  const env = withPath(process.env, `${bin}${path.delimiter}${process.env.PATH || ''}`);
  const missingScene = await inspectProject(f.input, { env });
  assert.equal(missingScene.kind, 'godot');
  assert.equal(missingScene.supported, false);
  assert.match(missingScene.message, /no configured main scene/);
  assert.match(missingScene.message, /Open project\.godot in the Godot editor/);
  await writeFile(settingsFile, '[application]\r\nrun/main_scene="uid://c58rxwa" ; Main scene\r\n');
  const seen = await inspectProject(f.input, { env });
  assert.equal(seen.kind, 'godot');
  assert.equal(seen.supported, true);
  assert.equal(seen.godotPath, godot);
  await f.writeManifest({ scripts: { test: 'node --test' } });
  const installer = createProjectInstaller({ stateRoot: f.stateRoot, launchersRoot: f.launchersRoot, env: { ...env, REPO_DASHBOARD_NO_OPEN: '1' } });
  const launched = await installer.launch(f.input);
  assert.equal(launched.kind, 'godot');
  assert.equal(launched.managed, false);
  assert.equal(launched.canLaunch, true);
  assert.match((await executeLauncher(launched.launcherPath, { env: f.env })).stdout, /godot-stub/);
});

test('Godot projects without an installed editor report manual setup', async (t) => {
  const f = await fixture(t, null);
  await writeFile(path.join(f.directory, 'project.godot'), '[application]\nname="demo"\n');
  const env = { ...withPath(process.env, '/nonexistent-dashboard-probe'), REPO_DASHBOARD_GODOT: path.join(f.temp, 'missing-godot') };
  const seen = await inspectProject(f.input, { env });
  assert.equal(seen.kind, 'godot');
  assert.equal(seen.supported, false);
  assert.match(seen.message, /Install Godot/);
});

test('Python projects are detected with setup guidance instead of a generic error', async (t) => {
  const f = await fixture(t, null);
  await writeFile(path.join(f.directory, 'requirements.txt'), 'requests\n');
  const seen = await inspectProject(f.input);
  assert.equal(seen.kind, 'python');
  assert.equal(seen.supported, false);
  assert.match(seen.message, /requirements\.txt/);
});

test('Godot launchers run the main scene on POSIX and Windows', () => {
  const posix = buildGodotLauncher({ platform: 'linux', godotPath: '/usr/local/bin/godot', directory: '/home/u/game' });
  assert.ok(posix.startsWith('#!/bin/bash\n'));
  assert.ok(posix.includes('# Generated by Repo Dashboard.'));
  assert.ok(posix.includes("exec '/usr/local/bin/godot' --path '/home/u/game'"));
  const win = buildGodotLauncher({ platform: 'win32', godotPath: 'C:\\Godot\\godot.exe', directory: 'C:\\Games\\demo' });
  assert.ok(win.startsWith('@echo off\r\n'));
  assert.ok(win.includes('"C:\\Godot\\godot.exe" --path "C:\\Games\\demo"'));
  const winSpaced = buildGodotLauncher({ platform: 'win32', godotPath: 'C:\\Godot Editor\\godot.exe', directory: 'C:\\My Games\\demo' });
  assert.ok(winSpaced.includes('"C:\\Godot Editor\\godot.exe" --path "C:\\My Games\\demo"'));
});

test('Godot installation imports resources, starts the game, and upgrades existing editor launchers', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'repo-godot-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const directory = path.join(temp, 'game');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'project.godot'), '[application]\nrun/main_scene="res://main.tscn"\n');
  const bin = path.join(temp, 'bin');
  await mkdir(bin);
  const godot = path.join(bin, process.platform === 'win32' ? 'godot.cmd' : 'godot');
  const launched = path.join(temp, 'launched');
  await writeFile(godot, process.platform === 'win32'
    ? `@echo off\r\necho %* >> "${launched}"\r\nif "%1"=="--headless" if not exist ".godot" mkdir ".godot"\r\n`
    : `#!/bin/sh\necho "$@" >> "${launched}"\nif [ "$1" = "--headless" ]; then mkdir -p .godot; fi\n`);
  if (process.platform !== 'win32') await chmod(godot, 0o755);
  const env = { ...withPath(process.env, `${bin}${path.delimiter}${process.env.PATH || ''}`), REPO_DASHBOARD_NO_OPEN: '1' };
  const installer = createProjectInstaller({ stateRoot: path.join(temp, 'state'), launchersRoot: path.join(temp, 'apps'), env });
  const input = { directory, fullName: 'owner/godot-game' };
  const before = await installer.describe(input);
  assert.equal(before.kind, 'godot');
  assert.equal(before.ready, false);
  const result = await installer.install(input);
  assert.equal(result.ready, true);
  assert.equal(result.kind, 'godot');
  const currentLauncher = await readFile(result.launcherPath, 'utf8');
  assert.ok(!currentLauncher.includes('--editor'));
  await executeLauncher(result.launcherPath, { env });
  const calls = (await readFile(launched, 'utf8')).trim().split(/\r?\n/);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^--headless --path .* --import/);
  assert.match(calls[1], /^--path /);
  assert.ok(calls.every((call) => call.includes(directory) && !call.includes('--editor')));
  const legacy = process.platform === 'win32'
    ? `@echo off\r\nrem # Generated by Repo Dashboard.\n${windowsQuote(godot)} --editor --path ${windowsQuote(directory)}\r\n`
    : `#!/bin/bash\n# Generated by Repo Dashboard.\nexec '${godot}' --editor --path '${directory}'\n`;
  await writeFile(result.launcherPath, legacy);
  assert.equal((await installer.describe(input)).ready, true);
  assert.equal(await readFile(result.launcherPath, 'utf8'), legacy, 'ordinary scans leave disk unchanged');
  await installer.launch(input);
  assert.equal(await readFile(result.launcherPath, 'utf8'), currentLauncher);
  const afterMigration = await readFile(launched, 'utf8');
  await installer.launch(input);
  assert.equal(await readFile(launched, 'utf8'), afterMigration, 'prepared games do not import again on every launch');
  const customized = legacy + '\n# My custom changes\n';
  await writeFile(result.launcherPath, customized);
  const alternate = await installer.launch(input);
  assert.notEqual(alternate.launcherPath, result.launcherPath, 'custom launcher is neither run nor overwritten');
  assert.equal(await readFile(alternate.launcherPath, 'utf8'), currentLauncher);
  assert.equal(await readFile(result.launcherPath, 'utf8'), customized);
  await writeFile(godot, process.platform === 'win32' ? '@echo off\r\necho import-error\r\nexit /b 2\r\n' : '#!/bin/sh\necho import-error\nexit 2\n');
  await assert.rejects(installer.install(input), /could not import.*install\.log/);
  assert.match(await readFile(path.join(temp, 'state', 'owner', 'godot-game.install.log'), 'utf8'), /import-error/);
  assert.equal((await installer.describe(input)).ready, false);
});

async function fakeManagerBin(t, name, code) {
  const temp = await mkdtemp(path.join(tmpdir(), 'fake-pm-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bin = path.join(temp, 'bin');
  await mkdir(bin);
  if (process.platform === 'win32') {
    // Windows cannot execute shebang scripts, and withPath() replaces PATH
    // with only this dir. The implementation probes name.cmd first on win32
    // and routes .cmd through cmd.exe, so ship a .cmd shim instead.
    // Snippets are CommonJS, hence .cjs (the package is "type": "module").
    const script = path.join(bin, `${name}.fake.cjs`);
    await writeFile(script, code);
    await writeFile(path.join(bin, `${name}.cmd`),
      `@echo off\r\n${windowsQuote(process.execPath)} ${windowsQuote(script)} %*\r\n`);
  } else {
    const file = path.join(bin, name);
    await writeFile(file, `#!${process.execPath}\n${code}`);
    await chmod(file, 0o755);
  }
  return bin;
}

test('repairLockfile regenerates the npm lockfile with --package-lock-only', async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'repair-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const argsFile = path.join(scratch, 'args.json');
  const bin = await fakeManagerBin(t, 'npm', `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(path.join(process.cwd(), 'package-lock.json'), '{"name":"demo","lockfileVersion":3}');
`);
  const env = { ...withPath(process.env, bin), FAKE_ARGS_FILE: argsFile };
  const f = await fixture(t, { name: 'demo', version: '1.0.0', scripts: { dev: 'node app.js' } }, { env });
  await writeFile(path.join(f.directory, 'package-lock.json'), '{"name":"demo","lockfileVersion":2}');
  const result = await f.installer.repairLockfile(f.input);
  assert.equal(result.repaired, true);
  assert.equal(result.manager, 'npm');
  assert.match(result.message, /Install locally again/);
  const args = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(args.includes('--package-lock-only'), `expected --package-lock-only in ${args.join(' ')}`);
  assert.ok(args.includes('--ignore-scripts'), 'repair must not run install scripts');
  assert.match(await readFile(path.join(f.directory, 'package-lock.json'), 'utf8'), /"lockfileVersion":3/);
});

test('repairLockfile refuses when there is no lockfile', async (t) => {
  const f = await fixture(t, { name: 'demo', version: '1.0.0', scripts: { dev: 'node app.js' } });
  await assert.rejects(f.installer.repairLockfile(f.input), /no lockfile/i);
});

test('repairLockfile refuses non-node projects', async (t) => {
  const f = await fixture(t, null);
  await assert.rejects(f.installer.repairLockfile(f.input), /Node\.js projects/);
});

test('repairLockfile uses --mode update-lockfile for modern Yarn', async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'repair-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const argsFile = path.join(scratch, 'args.json');
  const bin = await fakeManagerBin(t, 'yarn', `
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('4.9.1'); process.exit(0); }
fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
`);
  const env = { ...withPath(process.env, bin), FAKE_ARGS_FILE: argsFile };
  const f = await fixture(t, { name: 'demo', version: '1.0.0', packageManager: 'yarn@4.9.1', scripts: { dev: 'node app.js' } }, { env });
  await writeFile(path.join(f.directory, 'yarn.lock'), '# yarn lockfile v1\n');
  const result = await f.installer.repairLockfile(f.input);
  assert.equal(result.repaired, true);
  assert.equal(result.manager, 'yarn');
  assert.deepEqual(JSON.parse(await readFile(argsFile, 'utf8')), ['install', '--mode', 'update-lockfile']);
});

test('repairLockfile sends Yarn 1.x and bun to Terminal', async (t) => {
  const yarnBin = await fakeManagerBin(t, 'yarn', `console.log('1.22.19');`);
  const yarnEnv = withPath(process.env, yarnBin);
  const y = await fixture(t, { name: 'demo', version: '1.0.0', packageManager: 'yarn@1.22.19', scripts: { dev: 'node app.js' } }, { env: yarnEnv });
  await writeFile(path.join(y.directory, 'yarn.lock'), '# yarn lockfile v1\n');
  await assert.rejects(y.installer.repairLockfile(y.input), /Terminal/);
  const bunBin = await fakeManagerBin(t, 'bun', `console.log('1.2.0');`);
  const b = await fixture(t, { name: 'demo', version: '1.0.0', packageManager: 'bun@1.2.0', scripts: { dev: 'node app.js' } }, { env: withPath(process.env, bunBin) });
  await writeFile(path.join(b.directory, 'bun.lock'), '');
  await assert.rejects(b.installer.repairLockfile(b.input), /Terminal/);
});

test('dashboard port and chat key stay out of child environments regardless of Windows variable casing', () => {
  assert.deepEqual(withoutDashboardPort({ PORT: '8787', Port: '8790', OPENAI_API_KEY: 'dummy', OpenAI_API_Key: 'dummy', NODE_ENV: 'development' }), { NODE_ENV: 'development' });
  assert.deepEqual(withoutDashboardPort({ NODE_ENV: 'development' }), { NODE_ENV: 'development' });
  const realEnv = withoutDashboardPort();
  assert.ok(!('PORT' in realEnv), 'dashboard PORT must not leak into child environments');
});

test('install and build subprocesses do not inherit the dashboard chat key', async (t) => {
  const bin = await fakeManagerBin(t, 'npm', `
    if (process.env.OPENAI_API_KEY || process.env.PORT) process.exit(1);
    require('node:fs').appendFileSync('commands', process.argv.slice(2,4).join(' ') + '\\n');
  `);
  const env = { ...withPath(process.env, bin), OPENAI_API_KEY: 'fake', PORT: '8787' };
  const f = await fixture(t, { name: 'demo', scripts: { start: 'node app.js', build: 'node build.js' } }, { env });
  await f.install();
  assert.match(await readFile(path.join(f.directory, 'commands'), 'utf8'), /^install .*\nrun build\n$/);
});

test('Windows launch strips dashboard variables before opening the app', async (t) => {
  const f = await fixture(t);
  const env = { ...process.env, OPENAI_API_KEY: 'dummy', PORT: '8787', ELECTRON_RUN_AS_NODE: '1' };
  const launcher = path.join(f.temp, 'test-app.bat');
  if (process.platform === 'win32') {
    await writeFile(launcher, '@echo off\r\nif defined OPENAI_API_KEY exit /b 2\r\nif defined PORT exit /b 3\r\nif defined ELECTRON_RUN_AS_NODE exit /b 4\r\nexit /b 0\r\n');
  } else {
    // Observe the actual spawn options with a stub in place of PowerShell.
    env.SystemRoot = path.join(f.temp, 'Windows');
    const dir = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'powershell.exe'), `#!${process.execPath}
      const { OPENAI_API_KEY, PORT, ELECTRON_RUN_AS_NODE, REPO_DASHBOARD_LAUNCH_FILE } = process.env;
      console.log(OPENAI_API_KEY || PORT || ELECTRON_RUN_AS_NODE || REPO_DASHBOARD_LAUNCH_FILE !== 'test-app.bat' ? '1' : '0');
    `, { mode: 0o700 });
  }
  assert.equal(await openWindowsLauncher(launcher, env, { hidden: true }), 'finished');
  assert.equal(env.OPENAI_API_KEY, 'dummy');
});
