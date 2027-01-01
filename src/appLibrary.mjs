import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateFullName } from './localRepos.mjs';
import { dashboardProjectsRoot } from './platformPaths.mjs';
import { createProjectInstaller, withoutDashboardPort } from './projectInstall.mjs';

const run = promisify(execFile);
const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

function powershell(env) {
  return path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Only a local OS dialog supplies paths. No browser-supplied path, command,
// argument list or project script is evaluated by either picker.
async function chooseTarget(kind, { platform, env }) {
  const folder = kind === 'folder';
  const options = { env, timeout: 180_000, windowsHide: true };
  try {
    if (platform === 'darwin') {
      const picker = folder ? 'choose folder with prompt "Choose a trusted Node, Godot or static site folder"'
        : 'choose file with prompt "Choose a trusted application or .command launcher" of type {"com.apple.application-bundle", "public.unix-executable", "public.shell-script", "com.apple.terminal.shell-script"}';
      const script = `activate
        try
          return POSIX path of (${picker})
        on error number -128
          return ""
        end try`;
      const { stdout } = await run('/usr/bin/osascript', ['-e', script], options);
      return stdout.replace(/\r?\n$/, '');
    }
    const dialog = folder
      ? "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = 'Choose a trusted Node, Godot or static site folder'; $dialog.ShowNewFolderButton = $false"
      : "$dialog = New-Object System.Windows.Forms.OpenFileDialog; $dialog.Title = 'Choose a trusted app or launcher'; $dialog.Filter = 'Apps and launchers|*.exe;*.lnk;*.bat;*.cmd'; $dialog.DereferenceLinks = $false";
    const script = `$ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.Windows.Forms
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      ${dialog}
      if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.${folder ? 'SelectedPath' : 'FileName'}) }`;
    const { stdout } = await run(powershell(env), ['-NoProfile', '-STA', '-Command', script], options);
    return stdout;
  } catch {
    throw problem('Could not open the chooser. Try again from the dashboard on this computer.');
  }
}

async function openNative(target, { platform, env }) {
  const options = { env, timeout: 15_000, windowsHide: true };
  try {
    if (platform === 'darwin') await run('/usr/bin/open', [target], options);
    else {
      const script = "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:REPO_DASHBOARD_APP -WorkingDirectory ([IO.Path]::GetDirectoryName($env:REPO_DASHBOARD_APP))";
      await run(powershell(env), ['-NoProfile', '-NonInteractive', '-Command', script],
        { ...options, env: { ...env, REPO_DASHBOARD_APP: target } });
    }
  } catch {
    throw problem('The system could not open this app. Check its permissions or link a different launcher.');
  }
}

async function entries(folder) {
  try { return await readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
}

export function createAppLibrary({
  platform = process.platform, env = process.env, stateRoot = dashboardProjectsRoot(platform, env), repoRoot,
  installer = createProjectInstaller({ stateRoot, platform, env }), choose = chooseTarget, open = openNative
} = {}) {
  const supported = ['darwin', 'win32'].includes(platform);
  const context = { platform, env: withoutDashboardPort(env) };
  const file = path.join(stateRoot, 'linked-apps.json');
  let editing = false;
  const launching = new Set();

  async function links() {
    try {
      if (!(await lstat(stateRoot)).isDirectory() || !(await lstat(file)).isFile()) throw new Error();
      const list = JSON.parse(await readFile(file, 'utf8'));
      if (!Array.isArray(list) || !list.every(item => typeof item?.id === 'string'
        && ['app', 'folder'].includes(item.kind) && typeof item.name === 'string'
        && typeof item.target === 'string' && path.isAbsolute(item.target)
        && (item.fullName === null || validateFullName(item.fullName)))) throw new Error();
      return list;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw problem('Could not read linked-apps.json in Repo Dashboard Projects. Check the file before changing app links.');
    }
  }

  async function save(list) {
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    if (!(await lstat(stateRoot)).isDirectory()) throw problem('Choose a regular app state folder.');
    const tmp = file + '.' + randomUUID();
    try {
      await writeFile(tmp, JSON.stringify(list, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
    } finally { await rm(tmp, { force: true }).catch(() => {}); }
  }

  async function checkTarget(target, kind) {
    if (!path.isAbsolute(target) || /[\r\n\0]/.test(target)) throw problem('Select a local app or project folder.');
    // AppleScript returns bundle and directory paths with a trailing slash.
    target = path.resolve(target);
    const info = await lstat(target).catch(() => null);
    const resolved = await realpath(target).catch(() => null);
    if (!info || !resolved || info.isSymbolicLink()) throw problem('App unavailable. Link the original app or folder again.');
    if (kind === 'folder') {
      if (!info.isDirectory()) throw problem('Choose a project folder.');
    } else {
      const bundle = platform === 'darwin' && /\.app$/i.test(target) && info.isDirectory();
      const launcher = platform === 'darwin' ? /\.command$/i : /\.(exe|lnk|bat|cmd)$/i;
      if (!bundle && !(info.isFile() && launcher.test(target))) throw problem('Choose a supported application or launcher.');
    }
    return resolved;
  }

  async function edit({ action, fullName, id }) {
    if (editing) throw problem('Finish the other app selection first.');
    editing = true;
    try {
      const list = await links();
      if (action === 'unlink') {
        const item = list.find(app => app.id === id);
        if (!item) throw problem('App link no longer exists. Refresh My apps.');
        await save(list.filter(app => app !== item));
        return { message: 'Link removed. The app and its files were kept.', fullName: item.fullName, linkedApp: null };
      }
      if (fullName != null) validateFullName(fullName);
      const kind = action === 'link-folder' ? 'folder' : 'app';
      const selected = await choose(kind, context);
      if (!selected) return { cancelled: true, message: 'Selection cancelled.' };
      const target = await checkTarget(selected, kind);
      const key = fullName?.toLowerCase();
      const existing = list.find(app => key ? app.fullName?.toLowerCase() === key : !app.fullName && app.target === target);
      const item = { id: existing?.id || randomUUID(), fullName: fullName ?? null, kind, target, name: path.basename(target) };
      if (kind === 'folder') {
        const result = await installer.describe(project(item));
        if (!result.canLaunch) throw problem(result.message || 'Choose a supported project folder or link its launcher instead.');
      }
      await save([...list.filter(app => app !== existing), item]);
      return { message: `Linked ${item.name}.`, fullName: item.fullName, linkedApp: item };
    } finally { editing = false; }
  }

  // Keep linked project helpers independent of a dashboard-managed checkout
  // even when the card also has its own installed copy.
  function project(item) {
    return { directory: item.target, fullName: 'linked/' + item.id };
  }

  async function launch(id) {
    const item = (await links()).find(app => app.id === id);
    if (!item) throw problem('App link no longer exists. Refresh My apps.');
    if (launching.has(id)) throw problem('This app is already starting.');
    launching.add(id);
    try {
      if (await checkTarget(item.target, item.kind) !== item.target) throw problem('The selected path changed. Link the app again.');
      if (item.kind === 'folder') {
        const result = await installer.launch(project(item));
        return { message: result.message || `Opening ${item.name}.` };
      }
      await open(item.target, context);
      return { message: `Asked the system to open ${item.name}.` };
    } finally { launching.delete(id); }
  }

  // A launch helper is evidence that the user chose to run this checkout.
  // Keep it in My apps without enrolling it in automatic dependency setup.
  // Launch always re-verifies the checkout and uses the current root.
  async function catalog() {
    const apps = await links();
    const checkouts = new Map();
    for (const owner of await entries(stateRoot)) {
      if (!owner.isDirectory() || !/^[a-z0-9-]+$/i.test(owner.name)) continue;
      const folder = path.join(stateRoot, owner.name);
      const files = await entries(folder);
      const launch = files.find(file => file.isDirectory() && file.name === 'launch');
      const helpers = launch && repoRoot ? await entries(path.join(folder, launch.name)) : [];
      for (const [dir, records, manual] of [[folder, files, false], [path.join(folder, 'launch'), helpers, true]]) {
        for (const record of records) {
          if (!record.isFile() || !record.name.endsWith('.json')) continue;
          const fullName = owner.name + '/' + record.name.slice(0, -5);
          if (checkouts.has(fullName)) continue;
          try {
            validateFullName(fullName);
            const saved = JSON.parse(await readFile(path.join(dir, record.name), 'utf8'));
            if (saved.version !== 1 || saved.fullName !== fullName || !saved.directory || !!saved.launchOnly !== manual) continue;
            if (repoRoot && saved.directory !== path.join(repoRoot, fullName)) continue;
            checkouts.set(fullName, { kind: 'checkout', name: fullName, fullName, ...(manual ? { manual } : {}) });
          } catch { /* Ignore unrelated files and incomplete records. */ }
        }
      }
    }
    apps.push(...checkouts.values());
    return apps.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function request({ action, id, fullName }) {
    if (!supported) throw problem('Local app launching requires macOS or Windows.', 501);
    if (action === 'list') return { apps: await catalog() };
    if (action === 'launch-linked') return launch(id);
    if (['link-app', 'link-folder', 'unlink'].includes(action)) return edit({ action, fullName, id });
    throw problem('Unknown local app action.', 400);
  }

  async function attach(repos) {
    if (!supported || !repos.length) return;
    const choices = new Map((await links()).filter(item => item.fullName).map(item => [item.fullName.toLowerCase(), item]));
    return repos.map(repo => ({ ...repo, linkedApp: choices.get(repo.fullName?.toLowerCase()) || null }));
  }
  return { supported, request, attach };
}
