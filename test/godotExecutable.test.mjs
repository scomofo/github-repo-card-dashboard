import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findGodotExecutable } from '../src/godotExecutable.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'godot-finder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = async (...parts) => {
    const location = path.join(root, ...parts);
    await mkdir(path.dirname(location), { recursive: true });
    await writeFile(location, '', { mode: 0o700 });
    return location;
  };
  return { root, file };
}

test('finds a portable Godot 4 release inside the folder created by Extract All', async t => {
  const { root, file } = await fixture(t);
  const extracted = 'Godot_v4.10.1-stable_win64.exe';
  const gui = await file('Downloads', extracted, extracted);
  await file('Downloads', 'Godot_v4.9-stable_win64.exe');
  await file('Downloads', 'Godot_v4.11-stable_win64_console.exe');
  await file('Downloads', 'Godot_v4.11-stable_win32.exe');
  await file('Downloads', 'Godot_v4.12-stable_win64.exe.zip');
  const unused = await file('Downloads', 'Godot_v4.13-stable_win64.exe');
  await mkdir(path.join(root, 'Downloads', 'Godot_v4.15-stable_win64.exe'));
  const queried = [];
  const options = { env: { USERPROFILE: root }, platform: 'win32', arch: 'x64', wasUsed: async file => {
    queried.push(file);
    return file === gui;
  } };
  assert.equal(await findGodotExecutable(options), gui);
  assert.deepEqual(queried, [unused, gui]);
  assert.equal(await findGodotExecutable({ ...options, wasUsed: async () => false }), null);
  const preferred = await file('bin', 'godot4.exe');
  options.env.Path = path.dirname(preferred);
  assert.equal(await findGodotExecutable(options), preferred);
});

test('an explicit Godot executable takes precedence and an invalid choice is reported as missing', async t => {
  const { root, file } = await fixture(t);
  const preferred = await file('my editor.exe');
  await file('godot.exe');
  const env = { REPO_DASHBOARD_GODOT: preferred, Path: root };
  const options = { env, platform: 'win32' };
  assert.equal(await findGodotExecutable(options), preferred);
  env.REPO_DASHBOARD_GODOT = path.join(root, 'directory.exe');
  await mkdir(env.REPO_DASHBOARD_GODOT);
  assert.equal(await findGodotExecutable(options), null);
  env.REPO_DASHBOARD_GODOT = 'godot.exe';
  assert.equal(await findGodotExecutable(options), null);
});

test('recognizes the macOS user Applications bundle', async t => {
  const { root, file } = await fixture(t);
  const binary = await file('Applications', 'Godot.app', 'Contents', 'MacOS', 'Godot');
  assert.equal(await findGodotExecutable({ env: { HOME: root }, platform: 'darwin' }), binary);
});
