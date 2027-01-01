import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDashboardServer } from '../server.mjs';
import { openWindowsLauncher } from '../src/projectInstall.mjs';

async function launchProbe(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const script = fileURLToPath(new URL('../scripts/wait-for-dashboard.mjs', import.meta.url));
  const env = { ...process.env, PORT: String(server.address().port) };
  return () => promisify(execFile)(process.execPath, [script], { env, timeout: 10_000 });
}

test('Windows readiness probe recognizes the dashboard and rejects unrelated services', async (t) => {
  const ready = await launchProbe(t, createDashboardServer());
  await ready();
  let content = '<html>Different application</html>';
  const check = await launchProbe(t, createServer((request, response) => {
    if (request.url !== '/api/health') return response.end('Unexpected URL');
    if (content === null) return; // A listener that never returns headers.
    response.end(content);
  }));
  await assert.rejects(check(), /another service/);
  content = JSON.stringify({ ok: true, app: 'other-app' });
  await assert.rejects(check(), /another service/);
  content = JSON.stringify({ ok: false, app: 'repo-dashboard' });
  await assert.rejects(check(), /another service/);
  content = null;
  await assert.rejects(check(), /Cannot verify/);
});

test('Windows observes the exit code of the app in its own console', { skip: process.platform !== 'win32' }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'launcher test & '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'test-app.bat');
  await writeFile(file, '@echo off\r\nexit /b 23\r\n');
  await assert.rejects(openWindowsLauncher(file, process.env, { hidden: true }), /exit code 23.*Command Prompt/);
  await writeFile(file, '@echo off\r\nexit /b 0\r\n');
  assert.equal(await openWindowsLauncher(file, process.env, { hidden: true }), 'finished');
});
