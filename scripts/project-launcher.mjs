import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { inspectProject, nodeLaunchEnv, spawnTarget, withoutDashboardPort } from '../src/projectInstall.mjs';

export function openBrowser(url, { platform = process.platform, start = spawn, onError = () => console.log(`Open ${url} in your browser.`) } = {}) {
  if (process.env.REPO_DASHBOARD_NO_OPEN === '1') return;
  if (!['darwin', 'win32'].includes(platform)) return;
  const windows = platform === 'win32';
  const file = windows ? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe') : '/usr/bin/open';
  const args = windows ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = start(file, args, { stdio: 'ignore', shell: false, windowsHide: true, env: withoutDashboardPort() });
  child.on('error', onError);
  return child;
}

export function loopbackUrl(text) {
  const clean = stripVTControlCharacters(text);
  for (const match of clean.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    try {
      const raw = match[0];
      const wrapped = clean[match.index - 1] === '(' && raw.endsWith(')');
      const parsed = new URL(wrapped ? raw.slice(0, -1) : raw);
      if (parsed.username || parsed.password) continue;
      if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1';
      if (parsed.hostname === '[::]') parsed.hostname = '[::1]';
      if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return parsed.href;
    } catch { /* Incomplete URL in a stream chunk. */ }
  }
  return null;
}

// A delimiter ends an address immediately. Some servers leave the cursor at
// the end of their startup URL, so allow an unterminated token to settle.
export function watchProjectUrls(streams, open, settleMs = 1000) {
  let opened = false;
  const openOnce = (url) => {
    if (!url || opened) return;
    opened = true;
    open(url);
  };
  for (const stream of streams) {
    let tail = '';
    let timer;
    stream.setEncoding('utf8');
    stream.on('data', (text) => {
      clearTimeout(timer);
      if (opened) return;
      const tokens = text.split(/[\s<>"']+/);
      if (tail === null && tokens.length === 1) return;
      tokens[0] = tail === null ? '' : tail + tokens[0];
      tail = tokens.pop();
      openOnce(loopbackUrl(tokens.join(' ')));
      // Ignore overlong tokens until their delimiter rather than parsing
      // a suffix as a new address.
      if (tail.length > 8192) tail = null;
      const pending = !opened && tail && loopbackUrl(tail);
      if (pending) timer = setTimeout(() => openOnce(pending), settleMs);
    });
    stream.once('end', () => {
      clearTimeout(timer);
      if (tail) openOnce(loopbackUrl(tail));
    });
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4' };

export async function serveStaticProject(directory, { open = openBrowser } = {}) {
  const root = await realpath(directory);
  const server = http.createServer(async (req, res) => {
    const fail = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text); };
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) return fail(403, 'Local requests only.');
    if (!['GET', 'HEAD'].includes(req.method)) return fail(405, 'Use GET or HEAD.');
    try {
      const requested = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (requested.includes('\0') || requested.includes('\\') || requested.split('/').some((part) => part.startsWith('.') || part === 'node_modules')) return fail(404, 'Not found.');
      let file = path.resolve(root, `.${requested}`);
      let info = await stat(file);
      if (info.isDirectory()) { file = path.join(file, 'index.html'); info = await stat(file); }
      const actual = await realpath(file);
      if (!actual.startsWith(`${root}${path.sep}`) || !info.isFile()) return fail(404, 'Not found.');
      if (path.relative(root, actual).split(path.sep).some((part) => part.startsWith('.') || part === 'node_modules')) return fail(404, 'Not found.');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': info.size, 'X-Content-Type-Options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(actual);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch { if (!res.headersSent) fail(404, 'Not found.'); else res.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`App running at ${url}\nKeep this Terminal window open. Press Control-C to stop.`);
  open(url);
  return { server, url };
}

export async function launchProject(recordPath) {
  const saved = JSON.parse(await readFile(recordPath, 'utf8'));
  if (saved.version !== 1 || saved.setupIncomplete) throw new Error('App setup is incomplete. Choose Launch app in Repo Dashboard to try the current project.');
  const current = await inspectProject(saved);
  const sameScript = current.script === saved.script || (saved.launchOnly && current.kind === 'node' && ['dev', 'start'].includes(saved.script) && current.modes?.includes(saved.script));
  if (!current.supported || current.fingerprint !== saved.fingerprint || current.kind !== saved.kind || current.manager !== saved.manager || !sameScript) {
    throw new Error('Project setup has changed. Choose Launch app in Repo Dashboard to use the current project.');
  }
  if (saved.kind === 'static') {
    const { server } = await serveStaticProject(saved.directory);
    const stop = () => server.close(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(saved.manager) || !path.isAbsolute(saved.managerPath) || !['dev', 'start'].includes(saved.script)) throw new Error('Choose Launch app in Repo Dashboard to refresh this launcher.');
  console.log(`Starting ${saved.fullName} with ${saved.manager} run ${saved.script}.\nKeep this Terminal window open. Press Control-C to stop.`);
  const { file: spawnFile, args: spawnArgs } = spawnTarget(saved.managerPath, ['run', saved.script]);
  // cmd.exe does not understand Node's default \" argument escaping: without
  // this, the pre-quoted /c string is re-escaped and the executable resolves to
  // a \\-prefixed UNC path ("The network path was not found."). runBounded
  // already handles this; the launcher must too.
  const windowsVerbatimArguments = process.platform === 'win32' && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(spawnFile);
  const child = spawn(spawnFile, spawnArgs, { cwd: saved.directory, shell: false, detached: process.platform !== 'win32', windowsVerbatimArguments,
    env: nodeLaunchEnv(process.env, saved.profile), stdio: ['inherit', 'pipe', 'pipe'] });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  watchProjectUrls([child.stdout, child.stderr], openBrowser);
  const stop = (signal) => {
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already stopped. */ }
  };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  const onHangup = () => stop('SIGHUP');
  const onExit = () => stop('SIGTERM');
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  process.once('SIGHUP', onHangup);
  process.once('exit', onExit);
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      if (saved.launchOnly && code > 0) console.error('Launch did not install dependencies or build this app. If needed, finish setup and try again.');
      resolve();
    });
  }).finally(() => {
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('SIGHUP', onHangup);
    process.removeListener('exit', onExit);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.argv[2]) throw new Error('Launch this app using its installed launcher file.');
    await launchProject(process.argv[2]);
  } catch (error) { console.error(`Repo App: ${error.message}`); process.exitCode = 1; }
}
