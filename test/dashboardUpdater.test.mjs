import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createDashboardUpdater } from '../src/dashboardUpdater.mjs';

const exec = promisify(execFile);
const repo = 'scomofo/github-repo-card-dashboard';
const official = 'https://github.com/' + repo;
const api = 'https://api.github.com/repos/' + repo;
const pkg = (version) => ({ name: 'github-repo-card-dashboard', type: 'module', version, scripts: { start: 'node server.mjs' }, engines: { node: '>=20' } });
const contents = (root, file) => readFile(path.join(root, file), 'utf8');

async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd });
  return stdout.trim();
}

async function write(root, file, text) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}

// No external requests, git remotes or actual dashboard files. Two fixture
// revisions model the published branch and both supported distribution types.
async function fixture(t, kind = 'zip') {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'dashboard update ')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const source = path.join(base, 'published');
  const root = path.join(base, 'Repo Dashboard');
  await mkdir(source);
  await git(source, 'init', '--quiet', '--initial-branch=main');
  const files = ['server.mjs', 'README.md', 'launch-dashboard.command', 'install-macos.command', 'launch-dashboard.bat',
    'app-icon.png', 'favicon.png', 'src/dashboardUpdater.mjs', 'src/localRepos.mjs', 'src/projectInstall.mjs',
    'src/appLibrary.mjs', 'src/desktopMenu.mjs', 'scripts/menu-macos.js', 'scripts/menu-windows.ps1',
    'scripts/launcher.mjs', 'scripts/project-launcher.mjs', 'scripts/wait-for-dashboard.mjs', 'scripts/validate-dashboard.mjs',
    'assets/launcher.js', 'assets/launcher.css', 'assets/launcherSettings.js', 'assets/workspaceTools.js', 'assets/workspaceTools.css'];
  for (const file of files) await write(source, file, '// old\n');
  await write(source, 'package.json', JSON.stringify(pkg('0.2.0')));
  await write(source, 'index.html', '<title>Repo Dashboard</title> old');
  await write(source, 'src/removed.mjs', '// obsolete');
  await git(source, 'add', '.');
  await git(source, 'commit', '--quiet', '-m', 'previous');
  const head = await git(source, 'rev-parse', 'HEAD');
  if (kind === 'clone') {
    await git(base, 'clone', '--quiet', source, root);
    await git(root, 'remote', 'set-url', 'origin', official + '.git');
  } else {
    await cp(source, root, { recursive: true, filter: item => path.basename(item) !== '.git' });
    if (kind === 'installed') {
      await rm(path.join(root, 'launch-dashboard.bat'));
      await rm(path.join(root, 'install-macos.command'));
      await write(root, '.repo-dashboard-runtime', 'Repo Dashboard managed runtime\n');
    }
  }
  await write(source, 'package.json', JSON.stringify(pkg('0.3.0')));
  await write(source, 'index.html', '<title>Repo Dashboard</title> new');
  await write(source, 'server.mjs', 'throw Error("Update validation must never run the downloaded server");');
  await write(source, 'assets/new/helper.js', '// new');
  await rm(path.join(source, 'src/removed.mjs'));
  await git(source, 'add', '.');
  await git(source, 'commit', '--quiet', '-m', 'dashboard release');
  const target = await git(source, 'rev-parse', 'HEAD');
  const calls = [];
  const updater = (overrides = {}) => createDashboardUpdater({
    runtimeRoot: root,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url === api + '/branches/main') return Response.json({ commit: { sha: target, commit: { message: 'New release' } } });
      if (url === api + '/contents/package.json?ref=' + target) return Response.json(pkg('0.3.0'));
      throw new Error('Unexpected URL');
    },
    fetchSource: stage => git(stage, 'fetch', '--no-tags', source, 'refs/heads/main'),
    ...overrides
  });
  return { base, root, source, head, target, calls, updater };
}

test('check is public, pinned to official main and never authorizes a downgrade or an unreviewed SHA', async t => {
  const f = await fixture(t);
  const service = f.updater({ fetchSource: () => assert.fail('No code should be fetched') });
  const apply = { action: 'apply', revision: f.target };
  await assert.rejects(service.request(apply), /review/);
  const check = await service.request({ action: 'check', url: 'https://example.invalid', githubToken: 'private' });
  assert.equal(check.available, true);
  assert.equal(check.revision, f.target);
  assert.equal(check.summary, 'New release');
  assert.equal(check.url, official + '/commit/' + f.target);
  assert.equal(f.calls.length, 2);
  for (const { options } of f.calls) {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined);
  }
  await assert.rejects(service.request({ ...apply, revision: f.head }), /review/);
  for (const version of ['0.3.0', '0.10.0', '1.0.0']) {
    await write(f.root, 'package.json', JSON.stringify(pkg(version)));
    assert.equal((await service.request({ action: 'check' })).available, false);
    await assert.rejects(service.request(apply), /review/);
  }
});

for (const kind of ['installed', 'zip', 'clone']) {
  test('update preserves settings and projects, with a complete backup for ' + kind, async t => {
    const f = await fixture(t, kind);
    await write(f.base, 'Repo Dashboard Projects/linked-apps.json', 'links');
    await write(f.base, 'Developer/GitHub/team/project/index.html', 'user checkout');
    if (kind !== 'clone') await write(f.root, 'assets/local-note.txt', 'keep this extra file');
    const service = f.updater();
    const { revision } = await service.request({ action: 'check' });
    const result = await service.request({ action: 'apply', revision });
    assert.equal(result.restartRequired, true);
    assert.equal(result.updated, true);
    assert.equal(await contents(f.root, 'package.json'), JSON.stringify(pkg('0.3.0')));
    assert.equal(await contents(f.root, 'assets/new/helper.js'), '// new');
    await assert.rejects(contents(f.root, 'src/removed.mjs'), { code: 'ENOENT' });
    assert.equal(await contents(result.backupPath, 'server.mjs'), '// old\n');
    assert.equal(await contents(result.backupPath, 'src/removed.mjs'), '// obsolete');
    assert.equal(await contents(f.base, 'Repo Dashboard Projects/linked-apps.json'), 'links');
    assert.equal(await contents(f.base, 'Developer/GitHub/team/project/index.html'), 'user checkout');
    if (kind === 'clone') {
      assert.equal(await git(f.root, 'rev-parse', 'HEAD'), f.target);
      assert.equal(await git(f.root, 'rev-parse', 'origin/main'), f.target);
      assert.equal(await git(f.root, 'status', '--porcelain'), '');
    } else {
      assert.equal(await contents(f.root, 'assets/local-note.txt'), 'keep this extra file');
      await assert.rejects(contents(f.root, '.git/HEAD'), { code: 'ENOENT' });
    }
    if (kind === 'installed') {
      assert.match(await contents(f.root, '.repo-dashboard-runtime'), /managed runtime/);
      await assert.rejects(contents(f.root, 'launch-dashboard.bat'), { code: 'ENOENT' });
    }
    assert.equal((await readdir(f.base)).some(name => name.includes('stage-') || name.endsWith('.lock')), false);
    await assert.rejects(service.request({ action: 'apply', revision }), /review/);
  });
}

test('update rejects changes to main since review, then rejects invalid staged JavaScript', async t => {
  const f = await fixture(t);
  const service = f.updater();
  const { revision } = await service.request({ action: 'check' });
  await write(f.source, 'server.mjs', 'const invalid = ;');
  await git(f.source, 'commit', '-am', 'broken change');
  await assert.rejects(service.request({ action: 'apply', revision }), /main changed/);
  const latest = await git(f.source, 'rev-parse', 'HEAD');
  const invalid = f.updater({ fetchImpl: async url => Response.json(url.endsWith('/main') ? { commit: { sha: latest } } : pkg('0.3.0')) });
  await invalid.request({ action: 'check' });
  await assert.rejects(invalid.request({ action: 'apply', revision: latest }), /syntax validation/);
  assert.equal(await contents(f.root, 'server.mjs'), '// old\n');
  assert.equal(await contents(f.root, 'package.json'), JSON.stringify(pkg('0.2.0')));
});

test('local edits in a downloaded copy are never overwritten', async t => {
  const f = await fixture(t);
  const service = f.updater();
  const { revision } = await service.request({ action: 'check' });
  await write(f.root, 'server.mjs', '// local development changes');
  await assert.rejects(service.request({ action: 'apply', revision }), /local changes/);
  assert.equal(await contents(f.root, 'server.mjs'), '// local development changes');
});

test('dirty checkouts, development branches and unrelated origins cannot update', async t => {
  const f = await fixture(t, 'clone');
  const service = f.updater();
  const check = { action: 'check' };
  const { revision } = await service.request(check);
  await write(f.root, 'server.mjs', '// local change');
  await assert.rejects(service.request({ action: 'apply', revision }), /clean main/);
  await git(f.root, 'checkout', '-b', 'development');
  await assert.rejects(service.request(check), /clean main/);
  await git(f.root, 'checkout', 'main');
  await git(f.root, 'remote', 'set-url', 'origin', 'https://example.invalid/other');
  await assert.rejects(service.request(check), /clean main/);
  assert.equal(await git(f.root, 'rev-parse', 'HEAD'), f.head);
});

test('failed replacement rolls back changes and additions while keeping the old runtime', async t => {
  const f = await fixture(t);
  const service = f.updater({ replace: async (from, to) => {
    if (path.basename(to) === 'package.json') throw new Error('simulated permission error');
    return rename(from, to);
  } });
  const { revision } = await service.request({ action: 'check' });
  await assert.rejects(service.request({ action: 'apply', revision }), /could not finish/);
  assert.equal(await contents(f.root, 'package.json'), JSON.stringify(pkg('0.2.0')));
  assert.equal(await contents(f.root, 'server.mjs'), '// old\n');
  assert.equal(await contents(f.root, 'src/removed.mjs'), '// obsolete');
  await assert.rejects(contents(f.root, 'assets/new/helper.js'), { code: 'ENOENT' });
});
