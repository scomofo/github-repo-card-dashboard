import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openWindowsLauncher } from '../src/projectInstall.mjs';

test('Windows observes the exit code of the app in its own console', { skip: process.platform !== 'win32' }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'launcher test & '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'test-app.bat');
  await writeFile(file, '@echo off\r\nexit /b 23\r\n');
  await assert.rejects(openWindowsLauncher(file, process.env, { hidden: true }), /exit code 23.*Command Prompt/);
  await writeFile(file, '@echo off\r\nexit /b 0\r\n');
  assert.equal(await openWindowsLauncher(file, process.env, { hidden: true }), 'finished');
});
