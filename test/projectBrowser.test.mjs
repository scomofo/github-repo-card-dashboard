import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loopbackUrl, openBrowser, watchProjectUrls } from '../scripts/project-launcher.mjs';

test('wildcard listener addresses become browser loopback URLs with the same port and route', () => {
  assert.equal(loopbackUrl('Local: http://0.0.0.0:8080/editor/?tab=work#next'), 'http://127.0.0.1:8080/editor/?tab=work#next');
  assert.equal(loopbackUrl('Serving https://[::]:4443/app'), 'https://[::1]:4443/app');
  assert.equal(loopbackUrl('Serving HTTP on :: port 8000 (http://[::]:8000/) ...'), 'http://[::1]:8000/');
  assert.equal(loopbackUrl('Open http://localhost:8000/doc(1)'), 'http://localhost:8000/doc(1)');
  assert.equal(loopbackUrl('http://user:pass@[::]:4321/ http://192.0.2.10:4321/'), null);
});

test('interleaved project streams preserve split ports and paths and open the first complete URL once', async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const opened = [];
  watchProjectUrls([stdout, stderr], (url) => opened.push(url), 25);
  stdout.write('Listening on http://local');
  stderr.write('host:8080/\n');
  stdout.write('host:51');
  stderr.write('Startup message\n');
  stdout.write('73/edi');
  assert.deepEqual(opened, []);
  stdout.write('tor?tab=a&view=b ');
  assert.deepEqual(opened, ['http://localhost:5173/editor?tab=a&view=b']);
  stderr.end('http://localhost:8888/');
  stdout.end();
  await delay(40);
  assert.equal(opened.length, 1);
});

test('a startup URL without a trailing newline waits for the stream to settle', async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const opened = [];
  watchProjectUrls([stdout, stderr], (url) => opened.push(url), 25);
  stderr.write('http://[::]:3');
  stderr.write('000/app');
  stdout.write('Other stream finished\n');
  assert.deepEqual(opened, []);
  await delay(40);
  assert.deepEqual(opened, ['http://[::1]:3000/app']);
  stdout.end();
  stderr.end();
});

test('the browser launcher passes the entire URL to the OS handler as one argument', (t) => {
  const noOpen = process.env.REPO_DASHBOARD_NO_OPEN;
  delete process.env.REPO_DASHBOARD_NO_OPEN;
  t.after(() => {
    if (noOpen === undefined) delete process.env.REPO_DASHBOARD_NO_OPEN;
    else process.env.REPO_DASHBOARD_NO_OPEN = noOpen;
  });
  const url = 'http://localhost:5173/app?tab=home&filter=all%20projects';
  const commands = [];
  const start = (file, args, options) => { commands.push({ file, args, options }); return new EventEmitter(); };
  openBrowser(url, { platform: 'darwin', start });
  openBrowser(url, { platform: 'win32', start });
  assert.equal(commands[0].file, '/usr/bin/open');
  assert.deepEqual(commands[0].args, [url]);
  assert.match(commands[1].file, /\\System32\\rundll32\.exe$/i);
  assert.deepEqual(commands[1].args, ['url.dll,FileProtocolHandler', url]);
  assert.ok(commands.every((command) => command.options.shell === false));
});
