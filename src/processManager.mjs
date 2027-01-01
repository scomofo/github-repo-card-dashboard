import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { openBrowser, watchProjectUrls } from '../scripts/project-launcher.mjs';
import { spawnTarget, withoutDashboardPort } from './projectInstall.mjs';
import { checkLocalUrl, waitForLocalUrl } from './projectHealth.mjs';

const exec = promisify(execFile);
const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

// Keep raw process output private. The UI only gets a known explanation and
// an exit code, even if a project prints credentials or arbitrary HTML.
export function launchFailure({ code, output = '' }) {
  const text = stripVTControlCharacters(output);
  const exit = Number.isInteger(code) ? ' (exit code ' + code + ')' : '';
  let cause;
  if (/EADDRINUSE|address already in use|port .{0,16}(?:in use|occupied|not available)|only one usage of each socket address/i.test(text)) {
    const port = /(?:port\s*[:=]?\s*|(?:127\.0\.0\.1|0\.0\.0\.0|localhost|::1?|\[::1?\]):)(\d{1,5})\b/i.exec(text)?.[1];
    cause = (port ? 'Port ' + port : 'The requested port') + ' is already in use. Stop the other server or change the project’s port.';
  } else if (/NODE_MODULE_VERSION|EBADENGINE|unsupported engine|unsupported node|(?:requires?|using) (?:a different version of )?node(?:\.js)? (?:version )?v?[\d<>]|INCOMPATIBLE_NODE|ERR_REQUIRE_ESM/i.test(text)) {
    cause = 'Node.js is incompatible with this app. Use the project’s required Node.js version and rebuild native dependencies if needed.';
  } else if (/missing script|script not found|couldn.t find a script named/i.test(text)) {
    cause = 'The selected script is unavailable. Refresh the project and choose another launch profile.';
  } else if (/production build|build (?:the )?(?:project|app) first|dist[/\\].+(?:not found|does not exist)/i.test(text)) {
    cause = 'The app needs a build. Run the project’s build step or choose a development profile.';
  } else if (/MODULE_NOT_FOUND|cannot find (?:module|package)|not recognized as an internal|command not found|no such package|:\s*not found\b|missing dependenc/i.test(text)) {
    cause = 'A dependency or command is missing. Check the project’s setup instructions or choose Install locally.';
  } else if (code === 'ENOENT' || /ENOENT|no such file or directory/i.test(text)) {
    cause = 'The launcher, runtime or project folder is missing. Check its path and refresh the app.';
  } else if (['EACCES', 'EPERM'].includes(code) || /permission denied|access is denied|EACCES|EPERM/i.test(text)) {
    cause = 'Access denied. Check permissions on the project and its launcher.';
  } else if (/main scene|failed loading scene|failed to load resource|parse error.*gdscript/i.test(text)) {
    cause = 'Godot could not load the game. Open the editor and check the main scene and imported resources.';
  } else if (/missing .{0,32}environment variable|environment variable .{0,80}(?:required|not set|missing)|\.env .{0,32}(?:missing|not found)/i.test(text)) {
    cause = 'Project configuration is missing. Check the environment variables required by the project.';
  } else {
    cause = 'Run the app’s launcher directly to inspect its output and check the project’s setup instructions.';
  }
  return 'App failed' + exit + '. ' + cause;
}

function snapshot(job) {
  const { key, profile, status, message, url } = job;
  // Paths, query strings and fragments can all contain login tokens.
  // Keep the full URL private for the OS opener.
  return { key, profile, status, message, checking: Boolean(job.probe), ready: Boolean(url && job.ready),
    ...(url ? { url: new URL(url).origin + '/' } : {}) };
}

function workingFolder(directory) {
  let resolved = path.resolve(directory);
  try { resolved = realpathSync.native(resolved); } catch { /* Compare paths even if a folder was moved. */ }
  return process.platform === 'linux' ? resolved : resolved.toLowerCase();
}

function live(job) {
  const child = job?.child;
  return Boolean(child?.pid && child.exitCode === null && child.signalCode === null);
}

function waitForExit(job, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    job.done.then(() => { clearTimeout(timer); resolve(true); });
  });
}

function openManagedUrl(url) {
  return new Promise((resolve, reject) => {
    const opener = openBrowser(url, { onError: reject });
    if (!opener) return reject(new Error('Browser unavailable.'));
    opener.once('exit', code => code === 0 ? resolve() : reject(new Error('Browser could not open.')));
  });
}

// This registry is intentionally session-local. No persisted PID, process
// name, port, or value supplied by a browser can grant ownership of an app.
export function createProcessManager({ openUrl = openManagedUrl, runningDelayMs = 1000, stopTimeoutMs = 3000, healthTimeoutMs = 20000 } = {}) {
  const jobs = new Map();
  let closing = false;

  function lookup(key) {
    const job = typeof key === 'string' && jobs.get(key.toLowerCase());
    if (!job) throw problem('No dashboard process is associated with this app.', 404);
    return job;
  }

  async function open(key) {
    const job = lookup(key);
    if (!live(job) || job.stopping || !job.url) throw problem('This app has no active local URL.');
    const ready = await checkLocalUrl(job.url);
    if (!live(job) || job.stopping || !job.url) throw problem('This app has no active local URL.');
    setHealth(job, ready);
    try { await openUrl(job.url); }
    catch { throw problem('Could not open the app in your browser.', 502); }
    return { ...snapshot(job), message: 'Opening the app in your browser.' };
  }

  function setHealth(job, ready) {
    job.ready = ready;
    job.message = ready ? 'The local app is responding.'
      : 'Process running. Local URL unverified. Choose Open to check it in your browser or restart the app.';
  }

  function isRunning(key, directory) {
    if (typeof key === 'string' && jobs.get(key.toLowerCase())?.child) return true;
    const folder = directory && workingFolder(directory);
    return Boolean(folder && [...jobs.values()].some(job => job.child && job.cwd === folder));
  }

  function assertCanStart(key) {
    if (closing) throw problem('The dashboard is shutting down.');
    if (jobs.get(key.toLowerCase())?.child) throw problem('This app is already starting or running. Stop or restart it before launching again.');
  }

  // Called only with the validated launcher and arguments from projectInstall.
  function start({ key, profile = 'auto', file, args, cwd, env, detectUrl = true, openOnStart = true }) {
    assertCanStart(key);
    const job = { key, profile, cwd: cwd && workingFolder(cwd), status: 'starting', message: 'Starting the app…' };
    jobs.set(key.toLowerCase(), job);
    const { file: target, args: argv } = spawnTarget(file, args);
    const windows = process.platform === 'win32';
    const launchEnv = withoutDashboardPort(env);
    delete launchEnv.ELECTRON_RUN_AS_NODE;
    let child;
    try {
      child = spawn(target, argv, {
        cwd, env: launchEnv, shell: false, windowsHide: true,
        detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: windows && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(target)
      });
    } catch (error) {
      job.status = 'failed';
      job.message = launchFailure({ code: error.code });
      throw problem(job.message, 502);
    }

    job.child = child;
    let resolveDone;
    job.done = new Promise(resolve => { resolveDone = resolve; });
    let output = '';
    let flushTimer;
    function running() {
      if (!live(job) || job.stopping) return;
      job.status = 'running';
      job.message = job.probe ? 'Process running. Waiting for the local server…' : 'Process running.';
    }
    // Native apps and many desktop projects never advertise an HTTP address.
    const startupTimer = setTimeout(() => { if (job.status === 'starting') running(); }, runningDelayMs);
    function finish(code, signal) {
      if (job.child !== child) return;
      clearTimeout(startupTimer);
      clearTimeout(flushTimer);
      job.probe?.abort();
      delete job.probe;
      delete job.child;
      delete job.url;
      child.stdout.destroy();
      child.stderr.destroy();
      if (job.stopping || (code === 0 && !signal)) {
        job.status = 'stopped';
        job.message = job.stopping ? 'App stopped.' : 'App exited normally.';
      } else {
        job.status = 'failed';
        job.message = launchFailure({ code, output });
      }
      output = '';
      resolveDone();
    }
    child.once('error', error => finish(error.code));
    // 'close' lets us read final diagnostics. A grandchild holding an inherited
    // pipe open cannot leave a process that already exited marked as running.
    child.once('exit', (code, signal) => { flushTimer = setTimeout(() => finish(code, signal), 300); });
    child.once('close', finish);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', text => { output = (output + text).slice(-32768); });
    }
    if (detectUrl) watchProjectUrls([child.stdout, child.stderr], async url => {
      if (!live(job) || job.stopping || /EADDRINUSE|address already in use/i.test(output)) return;
      job.probe = new AbortController();
      running();
      const ready = await waitForLocalUrl(url, { signal: job.probe.signal, timeoutMs: healthTimeoutMs });
      delete job.probe;
      if (!live(job) || job.stopping) return;
      if (/EADDRINUSE|address already in use/i.test(output)) {
        job.message = 'The local port is already in use. Close the other app and restart this one.';
        return;
      }
      job.url = url;
      setHealth(job, ready);
      if (ready && openOnStart) {
        try { await openUrl(url); }
        catch { if (live(job)) job.message = 'The app is ready. Choose Open to try your browser again.'; }
      }
    });
    return snapshot(job);
  }

  async function terminate(job) {
    const child = job.child;
    try {
      if (live(job)) {
        if (process.platform === 'win32') {
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          await exec(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true, timeout: stopTimeoutMs, env: withoutDashboardPort()
          });
        } else {
          // Only this instance's still-live, detached child owns this group.
          process.kill(-child.pid, 'SIGTERM');
          if (!await waitForExit(job, stopTimeoutMs) && live(job)) process.kill(-child.pid, 'SIGKILL');
        }
      }
    } catch (error) {
      if (error.code !== 'ESRCH' && live(job)) throw problem('The app could not be stopped. Close it manually and try again.', 502);
    }
    if (!await waitForExit(job, stopTimeoutMs)) throw problem('The app is still stopping. Wait before restarting.', 504);
    return snapshot(job);
  }

  async function stop(key) {
    const job = lookup(key);
    if (!job.child) return snapshot(job);
    if (!job.stopping) {
      job.probe?.abort();
      job.stopping = terminate(job).finally(() => { delete job.stopping; });
    }
    return job.stopping;
  }

  async function shutdown() {
    closing = true;
    await Promise.all([...jobs.values()].filter(job => job.child).map(job => stop(job.key)));
  }

  return { assertCanStart, isRunning, start, list: () => [...jobs.values()].map(snapshot), open, stop, shutdown };
}
