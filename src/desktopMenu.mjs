import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { dashboardProjectsRoot } from './platformPaths.mjs';
import { withoutDashboardPort } from './projectInstall.mjs';
import { openBrowser } from '../scripts/project-launcher.mjs';

const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const label = text => String(text).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100);
const keyFor = item => item.id ? 'linked/' + item.id : item.fullName;
const isActive = job => ['starting', 'running'].includes(job?.status);

function favorites(items) {
  if (!Array.isArray(items) || items.length > 100) throw problem('Choose up to 100 menu favorites.', 400);
  return items.map(item => {
    if (typeof item?.key !== 'string' || !/^[\w-]{1,100}\/[\w.-]{1,128}$/.test(item.key)
      || !['auto', 'start', 'production', 'dev', 'game', 'editor'].includes(item.profile)) {
      throw problem('Invalid menu favorite or launch profile.', 400);
    }
    return { key: item.key, profile: item.profile };
  });
}

function nativeHelper(platform, env) {
  const script = name => fileURLToPath(new URL('../scripts/' + name, import.meta.url));
  const options = { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: withoutDashboardPort(env) };
  if (platform === 'darwin') return spawn('/usr/bin/osascript', ['-l', 'JavaScript', script('menu-macos.js')], options);
  const ps = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(ps, ['-NoProfile', '-NonInteractive', '-STA', '-File', script('menu-windows.ps1')], options);
}

// The native helper sees only display labels and opaque menu IDs over pipes.
// It has no HTTP credentials, repository paths or user-supplied shell commands.
export function createDesktopMenu({
  localManager, appLibrary, processManager, platform = process.platform, env = process.env,
  stateRoot = dashboardProjectsRoot(platform, env), startHelper = nativeHelper,
  openDashboard = openBrowser, canAct = () => true
}) {
  const supported = ['darwin', 'win32'].includes(platform) && env.REPO_DASHBOARD_NO_OPEN !== '1';
  const stateFile = join(stateRoot, 'desktop-menu.json');
  let prefs = { enabled: false, favorites: [] };
  let url, helper, timer, readyTimer, ready = false, closing = false;
  let busy = false, failure = '', note = '', lastView = '';
  let catalog = new Map(), commands = new Map(), menuIds = new Map();
  let updating = Promise.resolve();

  function status() {
    return { supported, enabled: prefs.enabled, running: ready, message: failure || note };
  }

  function draw() {
    if (!helper || !ready || closing) return;
    const jobs = processManager.list();
    const running = jobs.filter(isActive);
    const view = JSON.stringify([jobs, prefs.favorites, [...catalog.values()].map(a => [a.id, a.name, a.missing, a.modes]), note, busy]);
    if (view === lastView) return;
    lastView = view;
    const rows = [];
    // A native menu may still be open when an unrelated job changes state.
    const previous = menuIds;
    menuIds = new Map();
    commands = new Map();
    function row(title, action, key = title) {
      const id = action && !busy ? previous.get(key) || randomUUID() : '';
      if (id) {
        menuIds.set(key, id);
        commands.set(id, action);
      }
      rows.push({ title: label(title), id });
    }
    row('Open Repo Dashboard', () => openDashboard(url));
    if (note) row(note);
    row('Favorites');
    let count = 0;
    for (const { key, profile } of prefs.favorites) {
      const app = catalog.get(key);
      if (!app) continue;
      count++;
      const job = jobs.find(item => item.key === key);
      if (isActive(job)) {
        row(app.name + ' · ' + (job.ready && job.url ? 'Open' : job.status), job.url ? () => processManager.open(key) : null, 'open:' + key);
      } else if (app.missing) row(app.name + ' · Link missing');
      else row('Launch ' + app.name, async () => {
        const mode = app.modes?.includes(profile) ? profile : 'auto';
        if (app.id) await appLibrary.request({ action: 'launch-linked', id: app.id, profile: mode });
        else await localManager.runAction({ action: 'launch', fullName: app.fullName, profile: mode });
        note = 'Launch requested for ' + app.name;
      }, 'launch:' + key + ':' + profile);
    }
    if (!count) row('Star an app in My apps');
    row('Active apps · ' + running.length);
    for (const job of running) {
      const name = catalog.get(job.key)?.name || job.key;
      row(name + ' · ' + (job.ready ? 'Ready' : job.status), job.url ? () => processManager.open(job.key) : null, 'running:' + job.key);
    }
    for (const job of jobs.filter(job => job.status === 'failed').slice(-3)) {
      row((catalog.get(job.key)?.name || job.key) + ' · Failed');
    }
    row('Check for updates', async () => {
      note = 'Checking installed repositories…';
      draw();
      await refresh();
      const names = [...catalog.values()].filter(a => a.kind === 'checkout' && !a.missing).map(a => a.fullName);
      if (!names.length) { note = 'No installed checkouts to check'; return; }
      const results = [];
      for (let i = 0; i < names.length && !closing; i += 50) {
        results.push(...(await localManager.checkUpdates(names.slice(i, i + 50))).repos);
      }
      const available = results.filter(r => r.status === 'available');
      const issues = results.filter(r => ['unknown', 'blocked'].includes(r.status)).length;
      note = available.length + ' updates · ' + issues + ' need attention' +
        (available.length ? ' · ' + available.map(r => r.fullName).join(', ') : '');
    });
    row('Refresh apps', refresh);
    row('Hide menu', () => request({ action: 'disable' }));
    // Escaping non-ASCII keeps line framing independent of stream chunk boundaries.
    const data = JSON.stringify({ count: running.length, rows }).replace(/[^\x20-\x7e]/g,
      ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    helper.stdin.write(data + '\n');
  }

  async function refresh() {
    const { apps } = await appLibrary.request({ action: 'list' });
    catalog = new Map(apps.map(app => [keyFor(app), app]));
    draw();
  }

  async function select(id) {
    const action = commands.get(id);
    if (!action || busy || closing || !canAct()) return;
    busy = true;
    note = '';
    draw();
    try { await action(); }
    catch (error) { note = error.statusCode ? error.message : 'Action failed. Open the dashboard for details.'; }
    finally { busy = false; draw(); }
  }

  function stop() {
    clearInterval(timer);
    clearTimeout(readyTimer);
    commands.clear();
    menuIds.clear();
    const child = helper;
    helper = null;
    ready = false;
    lastView = '';
    if (child) {
      child.stdin.end();
      const timeout = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill(); }, 1500);
      timeout.unref();
      child.once('exit', () => clearTimeout(timeout));
    }
  }

  function start() {
    if (closing || !supported || !prefs.enabled || helper) return;
    failure = '';
    const fail = () => {
      failure = platform === 'win32'
        ? 'The tray could not start. Check whether Windows permits PowerShell to run scripts/menu-windows.ps1.'
        : 'The menu bar could not start. Check your computer’s permissions and try again.';
      stop();
    };
    let child;
    try { child = startHelper(platform, env); } catch { fail(); return; }
    helper = child;
    const lost = () => { if (child === helper) fail(); };
    child.once('error', lost);
    child.once('exit', lost);
    child.stdin.on('error', lost);
    const lines = createInterface({ input: child.stdout });
    lines.on('error', lost);
    lines.on('line', line => {
      if (child !== helper) return;
      if (line === 'ready' && !ready) {
        ready = true;
        clearTimeout(readyTimer);
        draw();
        timer = setInterval(draw, 2000);
        timer.unref();
      } else if (ready) void select(line);
    });
    readyTimer = setTimeout(lost, 20000);
    readyTimer.unref();
    refresh().catch(() => { note = 'Could not load My apps.'; draw(); });
  }

  async function init(port) {
    url = 'http://127.0.0.1:' + port + '/';
    if (!supported) return;
    try {
      if (!(await lstat(stateRoot)).isDirectory() || !(await lstat(stateFile)).isFile()) throw new Error();
      const saved = JSON.parse(await readFile(stateFile, 'utf8'));
      prefs = { enabled: saved.enabled === true, favorites: favorites(saved.favorites) };
      start();
    } catch (error) {
      if (error.code !== 'ENOENT') failure = 'Could not load desktop menu preferences.';
    }
  }

  async function configure({ action, items }) {
    if (action === 'status') return status();
    if (!supported) throw problem('The desktop menu needs macOS or Windows.', 501);
    if (!['enable', 'disable', 'sync'].includes(action)) throw problem('Unknown desktop menu action.', 400);
    if (action === 'sync' && !prefs.enabled) return status();
    const next = { enabled: action !== 'disable', favorites: action === 'disable' ? [] : favorites(items) };
    if (action === 'sync' && JSON.stringify(next) === JSON.stringify(prefs)) return status();
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    if (!(await lstat(stateRoot)).isDirectory()) throw problem('The menu needs a regular dashboard state folder.');
    const temp = stateFile + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      await rename(temp, stateFile);
    } finally { await rm(temp, { force: true }).catch(() => {}); }
    prefs = next;
    failure = note = '';
    if (!prefs.enabled) stop();
    else if (!helper) start();
    else await refresh();
    return status();
  }

  function request(input) {
    const task = updating.then(() => configure(input));
    updating = task.catch(() => {});
    return task;
  }

  return { init, request, refresh, isBusy: () => busy, status, shutdown() { closing = true; stop(); } };
}
