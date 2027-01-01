import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { classifyLocalRepoFailure, createLocalRepoManager, desktopTarget, validateFullName } from '../src/localRepos.mjs';

const exec = promisify(execFile);
const fullName = 'owner/demo';

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
}

async function fixture(t, { empty = false } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'repo-dashboard-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'checkouts');
  const remote = path.join(temp, 'remote.git');
  const seed = path.join(temp, 'seed');
  await git(temp, 'init', '--bare', '--initial-branch=main', remote);
  await git(temp, 'init', '--initial-branch=main', seed);
  await git(seed, 'config', 'user.name', 'Dashboard Test');
  await git(seed, 'config', 'user.email', 'test@example.invalid');
  await git(seed, 'remote', 'add', 'origin', remote);
  async function push(content = 'next version\n') {
    await writeFile(path.join(seed, 'README.md'), content);
    await git(seed, 'add', 'README.md');
    await git(seed, 'commit', '-m', 'Update readme');
    await git(seed, 'push', '-u', 'origin', 'main');
  }
  if (!empty) await push('initial version\n');
  const options = { root, cacheTtlMs: 0, remoteUrlForTests: () => remote, diagnosticsRoot: path.join(temp, 'diagnostics') };
  const manager = createLocalRepoManager(options);
  const checkout = path.join(root, 'owner', 'demo');
  async function clone() {
    const result = await manager.runAction({ fullName, action: 'clone' });
    await git(checkout, 'config', 'user.name', 'Dashboard Test');
    await git(checkout, 'config', 'user.email', 'test@example.invalid');
    return result;
  }
  async function status() { return (await manager.status([fullName])).repos[0]; }
  return { temp, root, remote, seed, push, manager, checkout, options, clone, status };
}

test('clones into owner/repo and safely fast-forwards; status never fetches', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.status()).state, 'not-installed');
  const installed = await f.clone();
  assert.equal(installed.repo.state, 'ready');
  assert.equal(installed.repo.branch, 'main');
  assert.equal(installed.repo.path, f.checkout);
  assert.equal((await f.manager.status([fullName])).gitAvailable, true);
  const previous = await git(f.checkout, 'rev-parse', 'HEAD');
  await f.push();
  assert.equal((await f.status()).state, 'ready', 'local status must not fetch new remote commits');
  assert.equal(await git(f.checkout, 'rev-parse', 'refs/remotes/origin/main'), previous);
  const updated = await f.manager.runAction({ fullName, action: 'update' });
  assert.match(updated.message, /fast-forward/);
  assert.equal(updated.repo.state, 'ready');
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), await git(f.seed, 'rev-parse', 'HEAD'));
  assert.equal((await readFile(path.join(f.checkout, 'README.md'), 'utf8')).replaceAll('\r\n', '\n'), 'next version\n');
});

test('rollback survives restart and a no-op update, only restores a clean matching branch and leaves other files untouched', async t => {
  const f = await fixture(t);
  await f.clone();
  const previous = await git(f.checkout, 'rev-parse', 'HEAD');
  await f.push();
  const current = await git(f.seed, 'rev-parse', 'HEAD');
  const result = await f.manager.runAction({ action: 'update', fullName });
  assert.deepEqual(result.repo.rollback, { from: current, to: previous, branch: 'main', managed: false });
  await f.manager.runAction({ action: 'update', fullName });
  const manager = createLocalRepoManager(f.options);
  const restore = (from = current, to = previous) => manager.runAction({ fullName, action: 'rollback', from, to });
  await assert.rejects(restore('old-version', previous), /rollback point changed/);
  await assert.rejects(restore(current, 'not-a-ref'), /rollback point changed/);
  await assert.rejects(manager.runAction({ fullName, action: 'rollback', from: current }), /rollback point changed/);
  await git(f.checkout, 'checkout', '-b', 'other', '--track', 'origin/main');
  await assert.rejects(restore(), /No rollback point/);
  await git(f.checkout, 'checkout', 'main');
  const draft = path.join(f.checkout, 'draft');
  await writeFile(draft, 'important');
  await assert.rejects(restore(), /untracked/);
  await git(f.checkout, 'add', 'draft');
  await assert.rejects(restore(), /Local changes/);
  await git(f.checkout, 'commit', '-m', 'User changes');
  await assert.rejects(restore(), /No rollback point/);
  assert.equal(await readFile(draft, 'utf8'), 'important');
  await git(f.checkout, 'branch', 'saved-work');
  await git(f.checkout, 'checkout', 'other');
  await git(f.checkout, 'branch', '-f', 'main', current);
  await git(f.checkout, 'checkout', 'main');
  await mkdir(path.join(f.checkout, '.git/info'), { recursive: true });
  await writeFile(path.join(f.checkout, '.git/info/exclude'), '/draft\n');
  await writeFile(draft, 'unrelated work');
  const busy = createLocalRepoManager({ ...f.options, processManager: { isRunning: (name, cwd) => name === fullName && cwd === f.checkout } });
  await assert.rejects(busy.runAction({ fullName, action: 'rollback' }), /Stop/);
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), current);
  const { repo } = await restore();
  assert.equal(repo.rollback, null);
  assert.equal(repo.behind, 1);
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), previous);
  assert.equal(await git(f.checkout, 'rev-parse', 'origin/main'), current);
  assert.equal(await git(f.checkout, 'show', 'saved-work:draft'), 'important');
  assert.equal(await readFile(draft, 'utf8'), 'unrelated work');
  await assert.rejects(restore(), /No rollback point/);
});

test('rollback does not replace ignored work when the prior commit restores a removed path', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.seed, 'custom.json'), 'tracked');
  await git(f.seed, 'add', 'custom.json');
  await f.push('track custom file');
  await f.clone();
  await git(f.seed, 'rm', 'custom.json');
  await writeFile(path.join(f.seed, '.gitignore'), '/custom.json\n');
  await git(f.seed, 'add', '.gitignore');
  await f.push('ignore custom file');
  await f.manager.runAction({ action: 'update', fullName });
  const file = path.join(f.checkout, 'custom.json');
  await writeFile(file, 'do not replace');
  await assert.rejects(f.manager.runAction({ action: 'rollback', fullName }));
  assert.equal(await readFile(file, 'utf8'), 'do not replace');
  assert.ok((await f.status()).rollback);
});

test('rollback protects tracked work hidden by local index flags', async t => {
  const f = await fixture(t);
  await f.clone();
  await f.push();
  await f.manager.runAction({ action: 'update', fullName });
  await git(f.checkout, 'update-index', '--assume-unchanged', 'README.md');
  const file = path.join(f.checkout, 'README.md');
  await writeFile(file, 'private work');
  await assert.rejects(f.manager.runAction({ action: 'rollback', fullName }));
  assert.equal(await readFile(file, 'utf8'), 'private work');
});

test('storage only moves selected ignored generated folders, protects tracked data and refuses running apps', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.seed, 'dist'));
  await writeFile(path.join(f.seed, 'dist', 'source'), 'tracked');
  await git(f.seed, 'add', 'dist');
  await writeFile(path.join(f.seed, '.gitignore'), '/dist/\n/node_modules/\n/.cache/\n/.next/\n/.turbo/\n');
  await git(f.seed, 'add', '.gitignore');
  await f.push('storage test');
  await f.clone();
  for (const name of ['node_modules', '.cache', 'build', '.next']) {
    await mkdir(path.join(f.checkout, name));
    await writeFile(path.join(f.checkout, name, 'data'), 'bytes');
  }
  await mkdir(path.join(f.checkout, '.next', '.git'));
  await git(f.checkout, 'init', '--bare', '.turbo');
  const moved = [];
  let running = false;
  const manager = createLocalRepoManager({ ...f.options, processManager: { isRunning: () => running },
    trash: async folder => {
      moved.push(path.basename(folder));
      await rename(folder, path.join(f.temp, path.basename(folder)));
    } });
  const clean = items => manager.storage({ action: 'clean', fullName, items });
  const scan = await manager.storage({ action: 'scan', fullName });
  assert.deepEqual(scan.items.filter(item => item.canClean).map(item => item.id).sort(), ['.cache', 'node_modules']);
  assert.equal(scan.items.find(item => item.id === '.cache').bytes, 5);
  assert.equal(scan.total, scan.items.reduce((sum, item) => sum + item.bytes, 0));
  await assert.rejects(manager.storage({ action: 'scan', fullName: '../escape' }), { statusCode: 400 });
  for (const unsafe of [[], ['checkout'], ['.git'], ['../node_modules'], ['.cache', '.cache'], 'build', null]) {
    await assert.rejects(clean(unsafe), { statusCode: 400 });
  }
  await assert.rejects(clean(['.cache', 'dist']), /tracked files/);
  await assert.rejects(clean(['.next']), /nested/);
  await assert.rejects(clean(['.turbo']), /Git repository/);
  await assert.rejects(clean(['build']), /does not ignore/);
  running = true;
  await assert.rejects(clean(['node_modules']), /Stop/);
  running = false;
  assert.deepEqual(moved, []);
  const updated = await clean(['.cache']);
  assert.equal(updated.total, scan.total - 5);
  assert.deepEqual(moved, ['.cache']);
  assert.equal(await readFile(path.join(f.temp, '.cache/data'), 'utf8'), 'bytes');
  assert.equal(await readFile(path.join(f.checkout, 'node_modules/data'), 'utf8'), 'bytes');
  await git(f.checkout, 'add', '-f', 'node_modules/data');
  await assert.rejects(clean(['node_modules']), /tracked files/);
  await git(f.checkout, 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
  await assert.rejects(clean(['node_modules']), /origin/);
});

test('storage never follows symlinks, including dependency links, and rechecks cleanup targets', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.clone();
  await mkdir(path.join(f.checkout, '.git/info'), { recursive: true });
  await writeFile(path.join(f.checkout, '.git/info/exclude'), '/node_modules/\n/dist/\n');
  const folder = path.join(f.checkout, 'node_modules');
  await mkdir(folder);
  await symlink(f.seed, path.join(folder, 'dev'));
  await mkdir(path.join(f.checkout, 'dist'));
  const manager = createLocalRepoManager({ ...f.options, trash: file => rename(file, path.join(f.temp, 'trashed')) });
  const scan = await manager.storage({ action: 'scan', fullName });
  const dependency = scan.items.find(item => item.id === 'node_modules');
  assert.ok(dependency.canClean);
  assert.equal(dependency.bytes, 0);
  await rename(path.join(f.checkout, 'dist'), path.join(f.temp, 'prior'));
  await symlink(f.seed, path.join(f.checkout, 'dist'));
  await assert.rejects(manager.storage({ action: 'clean', fullName, items: ['dist'] }), /regular/);
  await manager.storage({ action: 'clean', fullName, items: ['node_modules'] });
  assert.equal(await readFile(path.join(f.seed, 'README.md'), 'utf8'), 'initial version\n');
});

test('checks and previews compare remote changes without fetching into the checkout or running setup', async (t) => {
  const f = await fixture(t);
  const packageFile = path.join(f.seed, 'package.json');
  await writeFile(packageFile, JSON.stringify({ dependencies: { alpha: '^1.0.0', beta: '2.0.0' } }));
  await writeFile(path.join(f.seed, 'old.txt'), 'old');
  await git(f.seed, 'add', '.');
  await f.push('base');
  await f.clone();
  const current = await f.manager.previewUpdate(fullName);
  assert.equal(current.status, 'current', current.message);
  assert.deepEqual(current.commits, []);
  const original = await git(f.checkout, 'rev-parse', 'HEAD');
  await writeFile(path.join(f.checkout, 'README.md'), 'uncommitted');
  const index = await readFile(path.join(f.checkout, '.git/index'));
  const fetchHead = path.join(f.checkout, '.git/FETCH_HEAD');
  await writeFile(fetchHead, 'preserve me');
  await writeFile(packageFile, JSON.stringify({
    dependencies: { alpha: '^2.0.0', private: 'https://user:dummy-password@example.invalid/file' },
    devDependencies: { '@team/cli': '~1.2.3' }, scripts: { postinstall: 'node setup.mjs' }
  }));
  await writeFile(path.join(f.seed, 'setup.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran', 'yes')");
  await writeFile(path.join(f.seed, 'yarn.lock'), 'example');
  await git(f.seed, 'rm', 'old.txt');
  await git(f.seed, 'add', '.');
  await f.push('one');
  await f.push('two');
  const incoming = await git(f.seed, 'rev-parse', 'HEAD');
  const check = (await f.manager.checkUpdates([fullName])).repos[0];
  assert.equal(check.status, 'available', check.message);
  assert.equal(check.remoteSha, incoming);
  assert.equal(check.localSha, original);
  assert.equal(check.commits, undefined);
  const preview = await f.manager.previewUpdate(fullName);
  assert.equal(preview.status, 'available', preview.message);
  assert.equal(preview.behind, 2);
  assert.equal(preview.ahead, 0);
  assert.equal(preview.commits.length, 2);
  assert.deepEqual(preview.commits[0], { sha: incoming, subject: 'Update readme' });
  assert.deepEqual(preview.files, [
    { status: 'M', path: 'README.md' }, { status: 'D', path: 'old.txt' }, { status: 'M', path: 'package.json' },
    { status: 'A', path: 'setup.mjs' }, { status: 'A', path: 'yarn.lock' }
  ]);
  assert.deepEqual(preview.dependencies, ['package.json', 'yarn.lock']);
  assert.deepEqual(preview.dependencyChanges, [
    { file: 'package.json', section: 'dependencies', name: 'alpha', from: '^1.0.0', to: '^2.0.0' },
    { file: 'package.json', section: 'dependencies', name: 'beta', from: '2.0.0', to: null },
    { file: 'package.json', section: 'dependencies', name: 'private', from: null, to: 'hidden' },
    { file: 'package.json', section: 'devDependencies', name: '@team/cli', from: null, to: '~1.2.3' }
  ]);
  assert.doesNotMatch(JSON.stringify(preview), /dummy-password|example\.invalid/);
  assert.equal(await readFile(path.join(f.checkout, 'README.md'), 'utf8'), 'uncommitted');
  assert.equal(await readFile(fetchHead, 'utf8'), 'preserve me');
  assert.deepEqual(await readFile(path.join(f.checkout, '.git/index')), index);
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), original);
  assert.equal(await git(f.checkout, 'rev-parse', 'origin/main'), original);
  await assert.rejects(git(f.checkout, 'cat-file', '-e', incoming));
  await assert.rejects(readFile(path.join(f.checkout, 'ran')), { code: 'ENOENT' });
});

test('checks respect local commits and previews only show the incoming side of a divergence', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await writeFile(path.join(f.checkout, 'local.txt'), 'local');
  await git(f.checkout, 'add', '.');
  await git(f.checkout, 'commit', '-m', 'local work');
  const local = (await f.manager.checkUpdates([fullName])).repos[0];
  assert.equal(local.status, 'current', local.message);
  assert.equal(local.ahead, 1);
  await f.push();
  const preview = await f.manager.previewUpdate(fullName);
  assert.equal(preview.status, 'blocked', preview.message);
  assert.equal(preview.diverged, true);
  assert.equal(preview.ahead, 1);
  assert.equal(preview.behind, 1);
  assert.deepEqual(preview.files, [{ status: 'M', path: 'README.md' }]);
  await git(f.checkout, 'fetch', 'origin');
  const known = (await f.manager.checkUpdates([fullName])).repos[0];
  assert.equal(known.diverged, true);
  assert.equal(known.status, 'blocked');
});

test('preview follows the configured upstream and flags partial dependency summaries and long file lists', async (t) => {
  const f = await fixture(t);
  await git(f.seed, 'checkout', '-b', 'stable/release');
  await git(f.seed, 'push', '-u', 'origin', 'stable/release');
  await f.clone();
  await git(f.checkout, 'branch', '--set-upstream-to=origin/stable/release');
  await mkdir(path.join(f.seed, 'web'));
  await writeFile(path.join(f.seed, 'web', 'package.json'), JSON.stringify({ dependencies: { added: '>=1.2' } }));
  await writeFile(path.join(f.seed, 'package.json'), '{invalid manifest');
  await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(path.join(f.seed, `file-${i}.txt`), 'x')));
  await git(f.seed, 'add', '.');
  await git(f.seed, 'commit', '-m', 'Release additions');
  await git(f.seed, 'push');
  const preview = await f.manager.previewUpdate(fullName);
  assert.equal(preview.status, 'available', preview.message);
  assert.equal(preview.branch, 'main');
  assert.equal(preview.fileCount, 102);
  assert.equal(preview.files.length, 100);
  assert.equal(preview.truncated, true);
  assert.equal(preview.dependencyChangesIncomplete, true);
  assert.deepEqual(preview.dependencies, ['package.json', 'web/package.json']);
  assert.deepEqual(preview.dependencyChanges, [
    { file: 'web/package.json', section: 'dependencies', name: 'added', from: null, to: '>=1.2' }
  ]);
});

test('update checks isolate invalid rows, enforce checkout and upstream identity and report unavailable remotes', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const { repos } = await f.manager.checkUpdates(['../escape', fullName, 'owner/missing']);
  assert.deepEqual(repos.map(repo => repo.status), ['blocked', 'current', 'blocked']);
  await assert.rejects(f.manager.previewUpdate('../escape'), { statusCode: 400 });
  await assert.rejects(f.manager.checkUpdates('owner/demo'), { statusCode: 400 });
  await git(f.checkout, 'checkout', '--detach');
  assert.match((await f.manager.previewUpdate(fullName)).message, /Detached/);
  await git(f.checkout, 'checkout', 'main');
  await git(f.checkout, 'config', 'branch.main.remote', 'elsewhere');
  assert.equal((await f.manager.previewUpdate(fullName)).status, 'blocked');
  await git(f.checkout, 'config', 'branch.main.remote', 'origin');
  await rm(f.remote, { recursive: true });
  const unknown = await f.manager.previewUpdate(fullName);
  assert.equal(unknown.status, 'unknown');
  assert.ok(!unknown.message.includes(f.temp));
  await git(f.checkout, 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
  assert.match((await f.manager.previewUpdate(fullName)).message, /origin does not match/);
});

test('status reports the project icon when the checkout has a favicon', async (t) => {
  const f = await fixture(t);
  await f.clone();
  assert.equal((await f.status()).icon, false);
  await mkdir(path.join(f.checkout, 'public'), { recursive: true });
  await writeFile(path.join(f.checkout, 'public', 'favicon.svg'), '<svg></svg>');
  const entry = await f.status();
  assert.equal(entry.icon, true);
  const icon = await f.manager.readIcon({ fullName });
  assert.equal(icon.contentType, 'image/svg+xml');
  assert.equal(icon.bytes.toString(), '<svg></svg>');
});

test('status reports the project icon when the checkout has an app-icon.png', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await writeFile(path.join(f.checkout, 'app-icon.png'), 'app-icon-bytes');
  assert.equal((await f.status()).icon, true);
  const icon = await f.manager.readIcon({ fullName });
  assert.equal(icon.contentType, 'image/png');
  assert.equal(icon.bytes.toString(), 'app-icon-bytes');
});

test('project icons ignore symlinks and oversized files', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await writeFile(path.join(f.checkout, 'real.png'), 'icon-bytes');
  await symlink(path.join(f.checkout, 'real.png'), path.join(f.checkout, 'favicon.png'));
  assert.equal((await f.status()).icon, false, 'symlinked icons are never served');
  assert.equal(await f.manager.readIcon({ fullName }), null);
  await rm(path.join(f.checkout, 'favicon.png'));
  await writeFile(path.join(f.checkout, 'favicon.png'), Buffer.alloc(600 * 1024, 'x'));
  assert.equal((await f.status()).icon, false, 'oversized icons are skipped');
  assert.equal(await f.manager.readIcon({ fullName }), null);
});

test('readIcon rejects invalid repository names and unknown checkouts', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.manager.readIcon({ fullName: '../evil' }), /owner\/name/);
  await assert.rejects(f.manager.readIcon({ fullName: 'owner/missing' }), /Install this repository first/);
});

test('failed downloads retain the exact stage and write private diagnostics without sending raw output', async (t) => {
  const f = await fixture(t);
  await rm(f.remote, { recursive: true });
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), (error) => {
    assert.equal(error.stage, 'clone');
    assert.equal(error.exitCode, 128);
    assert.match(error.message, /Details:/);
    assert.ok(!error.message.includes(f.remote), 'raw Git stderr stays out of the browser error');
    assert.ok(!JSON.stringify(error).includes(f.remote), 'the internal cause is not serializable');
    return true;
  });
  const log = await readFile(path.join(f.options.diagnosticsRoot, 'owner/demo.git.log'), 'utf8');
  assert.match(log, /Stage: clone/);
  assert.match(log, /does not exist|does not appear to be a git repository/);
});

test('refuses tracked edits and untracked files without modifying or fetching', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const original = await git(f.checkout, 'rev-parse', 'HEAD');
  await f.push();
  await writeFile(path.join(f.checkout, 'README.md'), 'my unfinished work\n');
  assert.equal((await f.status()).state, 'dirty');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), { statusCode: 409 });
  assert.equal(await readFile(path.join(f.checkout, 'README.md'), 'utf8'), 'my unfinished work\n');
  assert.equal(await git(f.checkout, 'rev-parse', 'origin/main'), original);
  await writeFile(path.join(f.checkout, 'README.md'), 'initial version\n');
  await writeFile(path.join(f.checkout, 'untracked.txt'), 'keep me');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /untracked/);
  assert.equal(await readFile(path.join(f.checkout, 'untracked.txt'), 'utf8'), 'keep me');
});

test('preserves local commits and blocks divergence after fetching', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await writeFile(path.join(f.checkout, 'local.txt'), 'my local commit');
  await git(f.checkout, 'add', 'local.txt');
  await git(f.checkout, 'commit', '-m', 'Local work');
  const localHead = await git(f.checkout, 'rev-parse', 'HEAD');
  assert.equal((await f.status()).state, 'ahead');
  await f.manager.runAction({ fullName, action: 'update' });
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), localHead);
  await f.push();
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /diverged/);
  assert.equal((await f.status()).state, 'diverged');
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), localHead);
  assert.equal(await readFile(path.join(f.checkout, 'local.txt'), 'utf8'), 'my local commit');
});

test('preserves ignored local files when upstream starts tracking the same path', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.seed, '.gitignore'), '.env\n');
  await git(f.seed, 'add', '.gitignore');
  await git(f.seed, 'commit', '-m', 'Ignore local environment');
  await git(f.seed, 'push');
  await f.clone();
  const previous = await git(f.checkout, 'rev-parse', 'HEAD');
  await writeFile(path.join(f.checkout, '.env'), 'LOCAL_SECRET=keep-me\n');
  await writeFile(path.join(f.seed, '.env'), 'REMOTE_DEFAULT=replacement\n');
  await git(f.seed, 'add', '-f', '.env');
  await git(f.seed, 'commit', '-m', 'Track an environment file');
  await git(f.seed, 'push');
  assert.equal((await f.status()).state, 'ready', 'ignored files do not appear as working tree changes');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), { statusCode: 409 });
  assert.equal(await readFile(path.join(f.checkout, '.env'), 'utf8'), 'LOCAL_SECRET=keep-me\n');
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), previous);
});

test('overrides squash and autostash defaults to preserve ordinary fast-forward behavior', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await git(f.checkout, 'config', 'branch.main.mergeOptions', '--squash --autostash');
  await git(f.checkout, 'config', 'merge.autoStash', 'true');
  await f.push();
  const result = await f.manager.runAction({ fullName, action: 'update' });
  assert.equal(result.repo.state, 'ready');
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), await git(f.seed, 'rev-parse', 'HEAD'));
  assert.equal(await git(f.checkout, 'stash', 'list'), '');
});

test('checks origin identity without exposing credential-bearing URLs', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await git(f.checkout, 'remote', 'set-url', 'origin', 'https://secret-token@github.com/other/repo.git');
  const state = await f.status();
  assert.equal(state.state, 'blocked');
  assert.equal(state.verified, false);
  assert.match(state.message, /origin/);
  assert.doesNotMatch(state.message, /secret-token/);
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.doesNotMatch(error.message, /secret-token/);
    return true;
  });
});

test('recognizes matching HTTPS and SSH GitHub origins and rejects host lookalikes', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const production = createLocalRepoManager({ root: f.root, cacheTtlMs: 0 });
  for (const origin of ['https://github.com/owner/demo.git', 'https://github.com/OWNER/demo', 'git@github.com:owner/demo.git', 'ssh://git@github.com/owner/demo.git']) {
    await git(f.checkout, 'remote', 'set-url', 'origin', origin);
    assert.equal((await production.status([fullName])).repos[0].state, 'ready', origin);
  }
  for (const origin of ['https://github.com.evil.invalid/owner/demo.git', 'https://github.com/owner/demo.git?x=1', 'https://github.com/other/demo.git', 'http://github.com/owner/demo.git']) {
    await git(f.checkout, 'remote', 'set-url', 'origin', origin);
    assert.equal((await production.status([fullName])).repos[0].state, 'blocked', origin);
  }
});

test('refuses detached HEAD and a branch tracking another remote', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await git(f.checkout, 'checkout', '--detach');
  assert.equal((await f.status()).state, 'blocked');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /Detached HEAD/);
  await git(f.checkout, 'checkout', 'main');
  await git(f.checkout, 'config', 'branch.main.remote', 'elsewhere');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /track a branch on origin/);
});

test('validates repository names and actions before touching the filesystem', async (t) => {
  const f = await fixture(t);
  for (const invalid of ['../escape', 'owner/..', 'owner/.', 'owner/.git', 'owner/repo/other', '/tmp/file', 'owner\\repo', '-owner/repo', 'owner/repo\n', null]) {
    await assert.rejects(f.manager.runAction({ fullName: invalid, action: 'clone' }), { statusCode: 400 });
    assert.throws(() => validateFullName(invalid), { statusCode: 400 });
  }
  await assert.rejects(f.manager.status(null), { statusCode: 400 });
  await assert.rejects(f.manager.status(Array(1001).fill(fullName)), { statusCode: 400 });
  await assert.rejects(f.manager.runAction({ fullName, action: 'reset' }), { statusCode: 400 });
});

test('a mixed scan limits invalid and reserved names to blocked rows without resolving their paths', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const names = ['team/aux', fullName, '../escape', null, 'con/project', 'owner/other'];
  const { repos } = await f.manager.status(names);
  assert.deepEqual(repos.map((repo) => repo.fullName), names);
  assert.equal(repos[1].state, 'ready');
  assert.equal(repos[1].verified, true);
  assert.equal(repos[5].state, 'not-installed');
  assert.match(repos[0].message, /reserved Windows device name/);
  for (const i of [0, 2, 3, 4]) {
    assert.equal(repos[i].state, 'blocked');
    assert.equal(repos[i].path, null);
    assert.equal(repos[i].installed, false);
    assert.equal(repos[i].verified, false);
    assert.equal(repos[i].project, null);
    await assert.rejects(f.manager.runAction({ fullName: names[i], action: 'update-app' }), { statusCode: 400 });
  }
});

test('verified checkouts remain launchable when Git history prevents updates', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const launched = [];
  const manager = createLocalRepoManager({ ...f.options, projectInstaller: {
    describe: async () => ({ canLaunch: true, ready: false, supported: true, managed: false, modes: ['auto', 'editor'] }),
    launch: async input => { launched.push(input); return { message: 'Started' }; }
  } });
  const checkLaunch = async (state) => {
    const repo = (await manager.status([fullName])).repos[0];
    assert.equal(repo.state, state);
    assert.equal(repo.verified, true);
    assert.equal(repo.project.canLaunch, true);
    assert.deepEqual(repo.project.modes, ['auto', 'editor']);
    await assert.rejects(manager.runAction({ fullName, action: 'update' }), { statusCode: 409 });
    await manager.runAction({ fullName, action: 'launch', profile: 'editor' });
  };
  await writeFile(path.join(f.checkout, 'local.txt'), 'work in progress');
  await checkLaunch('dirty');
  await git(f.checkout, 'add', 'local.txt');
  await git(f.checkout, 'commit', '-m', 'Local work');
  await f.push();
  await git(f.checkout, 'fetch', 'origin');
  await checkLaunch('diverged');
  await git(f.checkout, 'checkout', '--detach');
  await checkLaunch('blocked');
  await git(f.checkout, 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
  await assert.rejects(manager.runAction({ fullName, action: 'launch' }), /origin/);
  assert.deepEqual(launched, Array(3).fill({ directory: f.checkout, fullName, profile: 'editor' }));
});

test('does not overwrite existing folders or act on a parent repository', async (t) => {
  const f = await fixture(t);
  await mkdir(f.checkout, { recursive: true });
  await writeFile(path.join(f.checkout, 'important.txt'), 'preserve');
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /already exists/);
  assert.equal((await f.status()).state, 'blocked');
  await git(f.root, 'init');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /standalone Git checkout/);
  assert.equal(await readFile(path.join(f.checkout, 'important.txt'), 'utf8'), 'preserve');
});

test('blocks symlinks at the root, owner, checkout, and .git boundaries', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.temp, 'outside');
  await mkdir(outside);
  await symlink(outside, f.root, 'dir');
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /symlink/);
  await rm(f.root);
  await mkdir(f.root);
  await symlink(outside, path.join(f.root, 'owner'), 'dir');
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /symlink/);
  await rm(path.join(f.root, 'owner'));
  await mkdir(path.join(f.root, 'owner'));
  await symlink(outside, f.checkout, 'dir');
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /symlink/);
  await rm(f.checkout);
  await mkdir(f.checkout);
  await symlink(path.join(f.seed, '.git'), path.join(f.checkout, '.git'), 'dir');
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /symlink/);
});

test('serializes actions per repository and releases locks after failures', async (t) => {
  const f = await fixture(t);
  const first = f.manager.runAction({ fullName, action: 'clone' });
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /already running/);
  await first;
  await assert.rejects(f.manager.runAction({ fullName, action: 'clone' }), /already exists/);
  await f.manager.runAction({ fullName, action: 'update' });
});

test('disables repository hooks during updates', async (t) => {
  const f = await fixture(t);
  await f.clone();
  const hookDir = path.join(f.temp, 'hooks');
  const marker = path.join(f.temp, 'hook-ran');
  await mkdir(hookDir);
  const hook = path.join(hookDir, 'post-merge');
  await writeFile(hook, `#!/bin/sh\nprintf ran > '${marker}'\n`);
  await chmod(hook, 0o755);
  await git(f.checkout, 'config', 'core.hooksPath', hookDir);
  await f.push();
  await f.manager.runAction({ fullName, action: 'update' });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.equal(await git(f.checkout, 'rev-parse', 'HEAD'), await git(f.seed, 'rev-parse', 'HEAD'));
});

test('empty remote clones remain inspectable and cannot be accidentally updated', async (t) => {
  const f = await fixture(t, { empty: true });
  const result = await f.clone();
  assert.equal(result.repo.installed, true);
  assert.equal(result.repo.state, 'blocked');
  assert.match(result.repo.message, /no local commits/);
  await assert.rejects(f.manager.runAction({ fullName, action: 'update' }), /no local commits/);
});

test('Git timeouts stop the process group and release the action lock', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.temp, 'bin');
  await mkdir(bin);
  const started = path.join(f.temp, 'helper-started');
  const completed = path.join(f.temp, 'helper-survived');
  // Start the helper with a POSIX subshell. Two Node startups can consume
  // the entire 500ms timeout before the child runs on busy CI hosts.
  await writeFile(path.join(bin, 'git'), `#!/bin/sh
for arg do
  case "$arg" in
    --version) echo 'git version test'; exit 0 ;;
    --get-url) get_url=1 ;;
  esac
done
if [ "$get_url" = 1 ]; then echo "$arg"; exit 0; fi
root="$(dirname "$0")/.."
(
  printf started > "$root/helper-started"
  sleep 1
  printf survived > "$root/helper-survived"
) </dev/null >/dev/null 2>&1 &
sleep 3
exit 1
`);
  await chmod(path.join(bin, 'git'), 0o755);
  const originalPath = process.env.PATH;
  let manager;
  try {
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    manager = createLocalRepoManager({ ...f.options, timeoutMs: 500 });
  } finally { process.env.PATH = originalPath; }
  const start = Date.now();
  await assert.rejects(manager.runAction({ fullName, action: 'clone' }), { statusCode: 504 });
  assert.ok(Date.now() - start < 2500, 'the timeout stops Git before its own delayed exit');
  assert.equal(await readFile(started, 'utf8'), 'started');
  await delay(1100);
  await assert.rejects(readFile(completed), { code: 'ENOENT' });
  // A new action gets past the lock and fails for the actual missing checkout.
  await assert.rejects(manager.runAction({ fullName, action: 'update' }), { statusCode: 404 });
});

test('Git output overflow stops the process group, sanitizes errors, and releases the lock', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.temp, 'bin');
  await mkdir(bin);
  const completed = path.join(f.temp, 'helper-survived');
  const helper = `process.send('ready'); setTimeout(() => { try { require('node:fs').writeFileSync(${JSON.stringify(completed)}, 'survived'); } catch {} }, 1000);`;
  await writeFile(path.join(bin, 'git'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('git version test');
else if (args.includes('--get-url')) console.log(args.at(-1));
else {
  const helper = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  helper.on('message', () => process.stderr.write('private-token-never-expose ' + 'x'.repeat(2 * 1024 * 1024)));
  setTimeout(() => process.exit(1), 3000);
}
`);
  await chmod(path.join(bin, 'git'), 0o755);
  const originalPath = process.env.PATH;
  let manager;
  try {
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    manager = createLocalRepoManager({ ...f.options, timeoutMs: 5000 });
  } finally { process.env.PATH = originalPath; }
  const start = Date.now();
  await assert.rejects(manager.runAction({ fullName, action: 'clone' }), (error) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.reasonCode, 'output-limit');
    assert.equal(error.stage, 'clone');
    assert.doesNotMatch(error.message, /private-token-never-expose/);
    assert.doesNotMatch(JSON.stringify(error), /private-token-never-expose/);
    return true;
  });
  assert.ok(Date.now() - start < 2500, 'the output cap stops Git before its delayed exit or timeout');
  await delay(1100);
  await assert.rejects(readFile(completed), { code: 'ENOENT' });
  await assert.rejects(manager.runAction({ fullName, action: 'update' }), { statusCode: 404 });
});

test('classifies Git diagnostics without publishing raw errors, URLs, or credentials', () => {
  const cases = [
    ['fatal: could not read Username for https://credential-never-publish@github.com: terminal prompts disabled', 'git-auth', 403],
    ['fatal: Authentication failed for https://credential-never-publish@github.com/owner/repo', 'git-auth', 403],
    ['git@github.com: Permission denied (publickey).', 'git-auth', 403],
    ["fatal: unable to access 'https://credential-never-publish@github.com/owner/repo': The requested URL returned error: 403", 'git-auth', 403],
    ['fatal: Could not resolve host: private-host-never-publish.invalid', 'network-dns', 502],
    ['fatal: Could not resolve proxy: private-host-never-publish.invalid', 'network-dns', 502],
    ['fatal: SSL certificate problem: unable to get local issuer certificate', 'network-certificate', 502],
    ['fatal: RPC failed; curl 92 HTTP/2 stream was not closed cleanly: INTERNAL_ERROR', 'network-transport', 502],
    ['fatal: early EOF; the remote end hung up unexpectedly', 'network-transport', 502],
    ['fatal: Failed to connect to private-host-never-publish.invalid port 443', 'network-transport', 502],
    ['fatal: unable to update url base from redirection:', 'network-redirect', 502],
    ['fatal: The requested URL returned error: 301', 'network-redirect', 502],
    ["fatal: Unable to create '/private-path-never-publish/.git/index.lock': File exists.", 'git-lock', 409],
    ["error: cannot lock ref 'refs/heads/main'", 'git-lock', 409],
    ["fatal: assets.bin: smudge filter lfs failed", 'git-filter', 502],
    ["git-lfs: command not found", 'git-filter', 502],
    ["error: unknown option `no-overwrite-ignore'", 'git-version', 503],
    ["fatal: could not create work tree dir '/private-path-never-publish': Permission denied", 'filesystem-permission', 403],
    ["fatal: Unable to create '/private-path-never-publish/.git/index.lock': Operation not permitted", 'filesystem-permission', 403],
    ["fatal: cannot write pack file: No space left on device", 'disk-full', 507],
    ["fatal: cannot open file: Read-only file system", 'filesystem-readonly', 409],
    ["fatal: Too many levels of symbolic links", 'filesystem-symlink', 409],
    ['error: Your local changes would be overwritten by merge', 'local-overlap', 409],
    ['fatal: Not possible to fast-forward, aborting.', 'non-fast-forward', 409],
    ['unrecognized-secret-never-publish failure', 'unknown', 502],
  ];
  for (const [stderr, reasonCode, statusCode] of cases) {
    const original = Object.assign(new Error('command-line-never-publish'), { code: 128, stderr });
    const error = classifyLocalRepoFailure(original, { stage: 'clone', gitProcess: true });
    assert.equal(error.reasonCode, reasonCode, stderr);
    assert.equal(error.statusCode, statusCode, stderr);
    assert.equal(error.stage, 'clone');
    assert.equal(error.exitCode, 128);
    assert.match(error.message, /While downloading source; exit 128/);
    assert.doesNotMatch(error.message, /never-publish/);
    assert.doesNotMatch(JSON.stringify(error), /never-publish/);
    assert.equal(error.cause, original, 'internal diagnostics retain the original error');
    assert.equal(Object.getOwnPropertyDescriptor(error, 'cause').enumerable, false);
  }
});

test('distinguishes filesystem failures from missing Git and rejects untrusted stage or exit metadata', () => {
  for (const [code, reasonCode, statusCode] of [
    ['EACCES', 'filesystem-permission', 403], ['EPERM', 'filesystem-permission', 403],
    ['ENOSPC', 'disk-full', 507], ['EROFS', 'filesystem-readonly', 409],
    ['ELOOP', 'filesystem-symlink', 409], ['ENOENT', 'file-missing', 409],
  ]) {
    const error = classifyLocalRepoFailure(Object.assign(new Error('private-path-never-publish'), { code }), { stage: 'install' });
    assert.equal(error.reasonCode, reasonCode, code);
    assert.equal(error.statusCode, statusCode, code);
    assert.equal(error.stage, 'install');
    assert.doesNotMatch(error.message, /Git is unavailable|private-path-never-publish/);
    assert.equal(error.exitCode, undefined);
  }
  const missingGit = classifyLocalRepoFailure(Object.assign(new Error(), { code: 'ENOENT' }), { stage: 'git-version', gitProcess: true });
  assert.equal(missingGit.reasonCode, 'git-unavailable');
  assert.equal(missingGit.statusCode, 503);
  for (const code of [-1, 256, NaN, Infinity, '128', 'private-exit-never-publish']) {
    const error = classifyLocalRepoFailure({ code, stderr: 'private-secret-never-publish' }, { stage: 'private-stage-never-publish' });
    assert.equal(error.stage, 'local-files');
    assert.equal(error.exitCode, undefined);
    assert.doesNotMatch(error.message, /exit|never-publish/);
    assert.doesNotMatch(JSON.stringify(error), /never-publish/);
  }
});

test('failed clone and Git preflight report their actual stage and retain safe failure classifications', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.temp, 'fake-git-bin');
  const scenarioFile = path.join(f.temp, 'fake-git-scenario.json');
  await mkdir(bin);
  await writeFile(path.join(bin, 'git'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const scenario = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
if (args.includes('--version') && scenario.stage !== 'preflight') console.log('git version test');
else if (args.includes('--get-url')) console.log(args.at(-1));
else { process.stderr.write(scenario.stderr); process.exit(128); }
`);
  await chmod(path.join(bin, 'git'), 0o755);
  async function manager() {
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
      return createLocalRepoManager(f.options);
    } finally { process.env.PATH = previousPath; }
  }
  await writeFile(scenarioFile, JSON.stringify({ stage: 'clone', stderr: 'fatal: Could not resolve host: private-host-never-publish' }));
  const cloneManager = await manager();
  await assert.rejects(cloneManager.runAction({ fullName, action: 'clone' }), (error) => {
    assert.equal(error.reasonCode, 'network-dns');
    assert.equal(error.stage, 'clone');
    assert.match(error.message, /downloading source/);
    assert.doesNotMatch(error.message, /private-host-never-publish/);
    return true;
  });
  await writeFile(scenarioFile, JSON.stringify({ stage: 'preflight', stderr: 'error: unknown option private-option-never-publish' }));
  const unavailableManager = await manager();
  assert.equal((await unavailableManager.status([fullName])).gitAvailable, false);
  await assert.rejects(unavailableManager.runAction({ fullName, action: 'clone' }), (error) => {
    assert.equal(error.reasonCode, 'git-version');
    assert.equal(error.stage, 'git-version');
    assert.equal(error.statusCode, 503);
    assert.doesNotMatch(error.message, /private-option-never-publish|Git is unavailable/);
    return true;
  });
});

test('repository names reject Windows reserved device names on every platform', () => {
  for (const fullName of ['owner/CON', 'owner/prn', 'owner/Aux.md', 'owner/com1', 'owner/LPT9', 'owner/nul', 'aux/demo']) {
    assert.throws(() => validateFullName(fullName), { statusCode: 400 }, fullName);
  }
  assert.equal(validateFullName('owner/demo'), 'owner/demo');
  assert.equal(validateFullName('owner/console'), 'owner/console');
});

test('Git and terminal children do not inherit the dashboard chat key or port', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await f.clone();
  const bin = path.join(f.temp, 'bin');
  await mkdir(bin);
  const marker = path.join(f.temp, 'env-checks');
  const previous = { PATH: process.env.PATH, PORT: process.env.PORT, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  const check = `#!/usr/bin/env node
if (process.env.OPENAI_API_KEY || process.env.PORT) process.exit(1);
require('node:fs').appendFileSync(${JSON.stringify(marker)}, require('node:path').basename(process.argv[1]) + '\\n');
`;
  await writeFile(path.join(bin, 'git'), check + `
process.env.PATH = ${JSON.stringify(previous.PATH)};
process.exit(require('node:child_process').spawnSync('git', process.argv.slice(2), { stdio: 'inherit' }).status);
`, { mode: 0o755 });
  await writeFile(path.join(bin, 'cmd.exe'), check, { mode: 0o755 });
  let manager;
  try {
    process.env.PATH = `${bin}${path.delimiter}${previous.PATH}`;
    process.env.PORT = '8787';
    process.env.OPENAI_API_KEY = 'dummy-dashboard-key';
    manager = createLocalRepoManager({ ...f.options, platform: 'win32' });
    assert.equal(process.env.OPENAI_API_KEY, 'dummy-dashboard-key');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await manager.runAction({ fullName, action: 'terminal' });
  const checks = await readFile(marker, 'utf8');
  assert.match(checks, /^git$/m);
  assert.match(checks, /^cmd\.exe$/m);
});

test('folder and terminal openers are platform specific', () => {
  assert.deepEqual(desktopTarget('open', '/tmp/repo', 'darwin'), { file: '/usr/bin/open', args: ['/tmp/repo'] });
  assert.deepEqual(desktopTarget('terminal', '/tmp/repo', 'darwin'), { file: '/usr/bin/open', args: ['-a', 'Terminal', '/tmp/repo'] });
  assert.deepEqual(desktopTarget('open', 'C:\\repo', 'win32'), { file: 'explorer.exe', args: ['C:\\repo'] });
  assert.deepEqual(desktopTarget('terminal', 'C:\\repo', 'win32'),
    { file: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', '/d', 'C:\\repo', 'cmd', '/k'] });
  assert.equal(desktopTarget('open', '/tmp/repo', 'linux'), null);
  assert.equal(desktopTarget('bogus', '/tmp/repo', 'darwin'), null);
});

test('install log tails stream while invalid repository names are rejected', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.manager.readLog({ fullName }), { exists: false });
  const dir = path.join(f.options.diagnosticsRoot, 'owner');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'demo.install.log'), 'line\n'.repeat(20000));
  const tail = await f.manager.readLog({ fullName });
  assert.equal(tail.exists, true);
  assert.equal(tail.truncated, true);
  assert.ok(tail.log.length <= 64 * 1024);
  assert.ok(tail.log.endsWith('line\n'));
  const short = await f.manager.readLog({ fullName: 'owner/short' }).catch(() => null);
  assert.equal(short.exists, false);
  await writeFile(path.join(dir, 'short.install.log'), 'hello\n');
  assert.deepEqual(await f.manager.readLog({ fullName: 'owner/short' }), { exists: true, truncated: false, log: 'hello\n' });
  await assert.rejects(f.manager.readLog({ fullName: 'owner/../evil' }), /owner\/name/);
  await assert.rejects(f.manager.readLog({}), /owner\/name/);
});

test('stash shelves tracked edits and untracked files so updates can proceed', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await writeFile(path.join(f.checkout, 'README.md'), 'my unfinished work\n');
  await writeFile(path.join(f.checkout, 'untracked.txt'), 'keep me\n');
  assert.equal((await f.status()).state, 'dirty');
  const result = await f.manager.runAction({ fullName, action: 'stash' });
  assert.match(result.message, /Stashed local changes/);
  assert.match(result.message, /git stash pop/);
  const after = await f.status();
  assert.equal(after.dirty, false);
  assert.equal(after.state, 'ready');
  assert.equal((await readFile(path.join(f.checkout, 'README.md'), 'utf8')).replaceAll('\r\n', '\n'), 'initial version\n');
  const stashList = await git(f.checkout, 'stash', 'list');
  assert.match(stashList, /Repo Dashboard stash/);
  // Restoring works through the normal Git flow.
  await git(f.checkout, 'stash', 'pop');
  assert.equal((await readFile(path.join(f.checkout, 'README.md'), 'utf8')).replaceAll('\r\n', '\n'), 'my unfinished work\n');
  assert.equal((await readFile(path.join(f.checkout, 'untracked.txt'), 'utf8')).replaceAll('\r\n', '\n'), 'keep me\n');
});

test('stash refuses clean checkouts and blocked repositories', async (t) => {
  const f = await fixture(t);
  await f.clone();
  await assert.rejects(f.manager.runAction({ fullName, action: 'stash' }), /already clean/);
  await assert.rejects(f.manager.runAction({ fullName, action: 'bogus' }), { statusCode: 400 });
});
