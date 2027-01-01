import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { editProjectFile } from '../src/projectFiles.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dashboard editor ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project & tests');
  await mkdir(directory);
  const calls = [];
  const file = name => path.join(directory, name);
  const env = {
    SystemRoot: 'D:\\Windows', PATH: directory, EDITOR: 'untrusted', OPENAI_API_KEY: 'secret',
    NODE_OPTIONS: '-r untrusted', DYLD_INSERT_LIBRARIES: 'untrusted'
  };
  const edit = (options = {}, launch = async (...call) => calls.push(call)) =>
    editProjectFile({ directory, action: 'edit-config', platform: 'darwin', env, ...options }, launch);
  return { calls, directory, edit, file, root };
}

test('creates private .env from unique template keys only and opens TextEdit without a shell', async t => {
  const { calls, file, edit } = await fixture(t);
  await writeFile(file('.env.example'), [
    '\uFEFFKEY=example-secret', ' export _OTHER2 = $(something)', '#COMMENTED=', 'not-a-key=oops',
    '2BAD=oops', 'NO VALUE=', 'MISSING_EQUALS', 'BAD;rm=evil', 'WORKS="multiline', 'SECRET_DATA=follow', '"'
  ].join('\r\n'));
  await writeFile(file('.env.sample'), 'KEY=another-secret\nTHIRD=\n');
  await writeFile(file('.env.template'), 'FINAL=example\n');
  const result = await edit({ path: '/outside', editor: 'bash', args: ['-c', 'unsafe'] });
  assert.equal(await readFile(file('.env'), 'utf8'), 'KEY=\n_OTHER2=\nWORKS=\nTHIRD=\nFINAL=\n');
  if (process.platform !== 'win32') assert.equal((await lstat(file('.env'))).mode & 0o777, 0o600);
  assert.match(result.message, /Created and opened \.env/);
  assert.deepEqual(Object.keys(result), ['message']);
  assert.equal(calls.length, 1);
  const [executable, args, options] = calls[0];
  assert.equal(executable, '/usr/bin/open');
  assert.deepEqual(args, ['-e', file('.env')]);
  assert.equal(options.shell, false);
  assert.doesNotMatch(JSON.stringify([result, options]), /secret|KEY|untrusted|NODE_OPTIONS|DYLD|PATH/i);
});

test('opens existing .env.local or .env directly in System32 Notepad and leaves both unchanged', async t => {
  const { calls, edit, file } = await fixture(t);
  await writeFile(file('.env.local'), 'PASSWORD=local-secret');
  await writeFile(file('.env.example'), 'TOKEN=another-secret');
  const first = await edit({ platform: 'win32' });
  await assert.rejects(lstat(file('.env')), { code: 'ENOENT' });
  await writeFile(file('.env'), 'PASSWORD=secret');
  const second = await edit({ platform: 'win32' });
  for (const [i, name] of ['.env.local', '.env'].entries()) {
    const [executable, args, options] = calls[i];
    assert.equal(executable, 'D:\\Windows\\System32\\notepad.exe');
    assert.deepEqual(args, [file(name)]);
    assert.equal(options.shell, false);
  }
  assert.equal(await readFile(file('.env.local'), 'utf8'), 'PASSWORD=local-secret');
  assert.equal(await readFile(file('.env'), 'utf8'), 'PASSWORD=secret');
  assert.doesNotMatch(JSON.stringify([first, second, calls]), /secret|TOKEN|PASSWORD|untrusted/);
});

test('opens a malformed manifest as text without evaluating or changing it', async t => {
  const { calls, edit, file } = await fixture(t);
  const action = 'edit-manifest';
  await assert.rejects(edit({ action }), { statusCode: 404 });
  await writeFile(file('package.json'), '{"scripts": {"dev": "dangerous"}, "token": "secret"');
  const result = await edit({ action, file: '../other' });
  assert.deepEqual(calls[0].slice(0, 2), ['/usr/bin/open', ['-e', file('package.json')]]);
  assert.doesNotMatch(JSON.stringify([result, calls]), /secret|dangerous/);
  assert.equal(await readFile(file('package.json'), 'utf8'), '{"scripts": {"dev": "dangerous"}, "token": "secret"');
  await assert.rejects(lstat(file('.env')), { code: 'ENOENT' });
});

test('refuses hard links, directories and oversized files before launching or creating a file', async t => {
  const { calls, edit, file, root } = await fixture(t);
  const outside = path.join(root, 'outside');
  await writeFile(outside, 'PRIVATE=external');
  for (const name of ['.env', '.env.local', '.env.example', '.env.sample', '.env.template', 'package.json']) {
    const target = file(name);
    const open = () => edit(name === 'package.json' ? { action: 'edit-manifest' } : {});
    await link(outside, target);
    await assert.rejects(open(), /regular, unlinked/);
    await rm(target);
    await mkdir(target);
    await assert.rejects(open(), /regular, unlinked/);
    await rm(target, { recursive: true });
    if (name !== 'package.json') {
      await writeFile(target, Buffer.alloc(256 * 1024 + 1));
      await assert.rejects(open(), /too large/);
      await rm(target);
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(await readFile(outside, 'utf8'), 'PRIVATE=external');
  await assert.rejects(lstat(file('.env')), { code: 'ENOENT' });
});

test('rejects symbolic links including dangling targets, linked folders and ancestors', { skip: process.platform === 'win32' }, async t => {
  const { calls, edit, file, directory, root } = await fixture(t);
  const outside = path.join(root, 'outside');
  await symlink(outside, file('.env'));
  await assert.rejects(edit(), /regular, unlinked/);
  await assert.rejects(lstat(outside), { code: 'ENOENT' });
  await rm(file('.env'));
  await writeFile(outside, 'PRIVATE=external');
  await symlink(outside, file('.env.sample'));
  await assert.rejects(edit(), /regular, unlinked/);
  await symlink(outside, file('package.json'));
  await assert.rejects(edit({ action: 'edit-manifest' }), /regular, unlinked/);
  const folder = path.join(root, 'linked');
  await symlink(directory, folder);
  await assert.rejects(edit({ directory: folder }), /without links/);
  await mkdir(file('child'));
  await assert.rejects(edit({ directory: path.join(folder, 'child') }), /without links/);
  assert.deepEqual(calls, []);
  await assert.rejects(lstat(file('.env')), { code: 'ENOENT' });
});

test('rejects invalid actions, untrusted directory shapes and unsupported platforms before creating .env', async t => {
  const { calls, edit, file } = await fixture(t);
  await assert.rejects(edit({ action: '../other' }), { statusCode: 400 });
  await assert.rejects(edit({ directory: 'relative' }), { statusCode: 400 });
  await assert.rejects(edit({ directory: '\\\\server\\share' }), { statusCode: 400 });
  await assert.rejects(edit({ platform: 'linux' }), { statusCode: 501 });
  await assert.rejects(lstat(file('.env')), { code: 'ENOENT' });
  assert.deepEqual(calls, []);
});

test('leaves a blank file when no template exists and redacts editor failure details', async t => {
  const { edit, file } = await fixture(t);
  await assert.rejects(edit({}, async () => { throw new Error('secret'); }), {
    message: 'Created .env. Could not open the system text editor.', statusCode: 502
  });
  assert.equal(await readFile(file('.env'), 'utf8'), '');
  assert.match((await edit()).message, /Opened \.env /);
});
