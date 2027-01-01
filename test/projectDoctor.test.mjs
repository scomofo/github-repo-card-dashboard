import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectInstaller } from '../src/projectInstall.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dashboard doctor ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project');
  const stateRoot = path.join(root, 'state');
  const env = { PATH: directory, OPENAI_API_KEY: 'dashboard-secret', REPO_DASHBOARD_NO_OPEN: '1' };
  const installer = createProjectInstaller({ stateRoot, launchersRoot: path.join(root, 'launchers'), env, platform: 'win32' });
  const input = { directory, fullName: 'team/demo' };
  const write = async (file, value) => {
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { directory, root, stateRoot, input, installer, env, write, doctor: () => installer.doctor(input) };
}

test('the doctor checks runtimes, broken packages and missing settings without running project code or returning secrets', async t => {
  const f = await fixture(t);
  const manifest = {
    scripts: { start: 'echo project-secret > ran' }, engines: { node: '>=999.0.0' },
    dependencies: { absent: '1', broken: '2', mismatch: '^2.0.0', '@sample/valid': '^1.2.3' },
    optionalDependencies: { optional: '*' }
  };
  await f.write('package.json', manifest);
  await f.write('node_modules/broken/package.json', '{broken-json-secret');
  await f.write('node_modules/mismatch/package.json', { version: '3.0.0' });
  await f.write('node_modules/@sample/valid/package.json', { version: '1.3.0' });
  await f.write('.env.example', 'OPENAI_API_KEY=example-secret\nUNSET_SECRET=\nWORKS=\n');
  await f.write('.env', 'WORKS=user-secret\nUNSET_SECRET=""\n');
  const report = await f.doctor();
  assert.equal(report.kind, 'node');
  assert.equal(report.status, 'error');
  const check = name => report.checks.find(check => check.name === name);
  assert.match(check('Package manager').message, /Install npm/);
  assert.deepEqual(report.checks.map(item => item.fix), ['npm', 'node', 'repair-dependencies', 'edit-config']);
  assert.match(check('Runtime').message, /incompatible/);
  assert.match(check('Dependencies').message, /1 missing, 1 broken, 1 incompatible/);
  assert.equal(check('Configuration').status, 'warn');
  assert.match(check('Configuration').message, /2 template settings/);
  assert.doesNotMatch(JSON.stringify(report), /secret|OPENAI_API_KEY|WORKS|sample/i);
  await f.write('npm.cmd', 'echo manager-secret > ran');
  await f.write('package.json', { ...manifest, engines: { node: '^0.2.0 || >=20 <999' } });
  await f.write('node_modules/absent/package.json', { version: '1.3.0' });
  await f.write('node_modules/broken/package.json', { version: '2.3.0' });
  await f.write('node_modules/mismatch/package.json', { version: '2.1.0' });
  await f.write('.env.local', 'OPENAI_API_KEY=fake-local-secret\nUNSET_SECRET=configured\n');
  const healthy = await f.doctor();
  assert.equal(healthy.status, 'ok', JSON.stringify(healthy));
  assert.doesNotMatch(JSON.stringify(healthy), /secret|OPENAI_API_KEY|WORKS|sample/i);
  await assert.rejects(lstat(path.join(f.directory, 'ran')), { code: 'ENOENT' });
  await assert.rejects(lstat(f.stateRoot), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.directory, '.env'), 'utf8'), 'WORKS=user-secret\nUNSET_SECRET=""\n');
});

test('the doctor names at most eight affected registry packages and hides credential-like keys, paths and specs', async t => {
  const f = await fixture(t);
  await f.write('npm.cmd', '');
  const dependencies = {
    'ghp_abc123': '1', 'sk-test-123': '1', 'user-secret': '1', '../bad-path': '*', 'user@private.example': '*',
    '@vitejs/plugin-react': 'git+https://user:password@example.invalid/project', vite: '^6',
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['module-' + i, '1']))
  };
  await f.write('package.json', { scripts: { dev: 'serve' }, dependencies });
  await f.write('node_modules/vite/package.json', { version: '5.0.0' });
  const { message } = (await f.doctor()).checks.find(check => check.name === 'Dependencies');
  assert.match(message, /@vitejs\/plugin-react \(missing\)/);
  assert.match(message, /vite \(incompatible\)/);
  assert.equal(message.match(/\((?:missing|incompatible)\)/g).length, 8);
  assert.doesNotMatch(message, /ghp|abc123|sk-test|secret|bad-path|user|password|example|https|module-[67]/);
});

test('Node version pins and unsupported package ranges are reported conservatively', async t => {
  const f = await fixture(t);
  await f.write('npm.cmd', '');
  await f.write('package.json', { scripts: { dev: 'serve' }, devDependencies: { foo: 'workspace:*' } });
  await f.write('node_modules/foo/package.json', { version: '1.2.0' });
  await f.write('.nvmrc', '999.x');
  const failure = await f.doctor();
  assert.equal(failure.checks.find(check => check.name === 'Runtime').status, 'error');
  await f.write('.nvmrc', 'v' + process.versions.node);
  const warning = await f.doctor();
  assert.equal(warning.status, 'warn');
  assert.equal(warning.checks.find(check => check.name === 'Runtime').status, 'ok');
  assert.match(warning.checks.find(check => check.name === 'Dependencies').message, /unverified/);
});

test('doctor rejects symlinked settings and never follows a dependency outside the checkout',
  { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.write('npm.cmd', '');
  await f.write('package.json', { scripts: { start: 'serve' }, dependencies: { example: '1' } });
  await f.write('.env.example', 'PRIVATE_SETTING=\n');
  const external = path.join(f.root, 'outside');
  await mkdir(external);
  await writeFile(path.join(external, 'package.json'), '{"version":"1.0.0"}');
  await writeFile(path.join(external, '.env'), 'PRIVATE_SETTING=hidden-secret');
  await mkdir(path.join(f.directory, 'node_modules'));
  await symlink(external, path.join(f.directory, 'node_modules/example'));
  await symlink(path.join(external, '.env'), path.join(f.directory, '.env'));
  const report = await f.doctor();
  assert.match(report.checks.find(check => check.name === 'Dependencies').message, /unverified/);
  assert.equal(report.checks.find(check => check.name === 'Configuration').status, 'warn');
  assert.doesNotMatch(JSON.stringify(report), /hidden-secret|PRIVATE_SETTING/);
});

test('doctor checks Godot without executing the engine and explains missing scenes', async t => {
  const f = await fixture(t);
  await f.write('project.godot', '[application]\n');
  assert.equal((await f.doctor()).status, 'error');
  await f.write('godot.cmd', 'echo unexpected > ran');
  const report = await f.doctor();
  assert.equal(report.kind, 'godot');
  assert.equal(report.status, 'warn');
  assert.equal(report.checks.find(check => check.name === 'Main scene').fix, 'godot-editor');
  assert.match(report.checks.find(check => check.name === 'Main scene').message, /no configured main scene/);
  await assert.rejects(lstat(path.join(f.directory, 'ran')), { code: 'ENOENT' });
});

for (const action of ['launch', 'install']) {
  test(action + ' records grant offline access only to their exact checkout and reject redirected records', async t => {
    const f = await fixture(t);
    await f.write('index.html', '<html>Test</html>');
    const trusted = (input = f.input) => f.installer.isTrusted(input);
    assert.equal(await trusted(), false);
    await f.installer[action](f.input);
    assert.equal(await trusted(), true);
    assert.equal(await trusted({ ...f.input, directory: f.root }), false);
    assert.equal(await trusted({ ...f.input, fullName: 'team/different' }), false);
    const folder = path.join(f.stateRoot, 'team', action === 'launch' ? 'launch' : '');
    const record = path.join(folder, 'demo.json');
    const saved = JSON.parse(await readFile(record));
    await writeFile(record, JSON.stringify({ ...saved, fullName: 'team/other' }));
    assert.equal(await trusted(), false);
    await writeFile(record, JSON.stringify(saved));
    await rename(folder, folder + '-moved');
    if (process.platform !== 'win32') await symlink(folder + '-moved', folder);
    assert.equal(await trusted(), false);
  });
}
