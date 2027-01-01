import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { commonLocations, discoverApps, targetStamp } from './appDiscovery.mjs';
import { exportLinks, verifiedLinks } from './appLinkBackup.mjs';
import { validateFullName } from './localRepos.mjs';
import { dashboardProjectsRoot } from './platformPaths.mjs';
import { createProjectInstaller, withoutDashboardPort } from './projectInstall.mjs';

const run = promisify(execFile);
const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

function powershell(env) {
  return path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Manual links always come from an OS picker. No browser-supplied paths,
// commands or scripts are evaluated by either picker.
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
  locations = commonLocations(platform, env), processManager,
  installer = createProjectInstaller({ stateRoot, platform, env }), choose = chooseTarget, open = openNative
} = {}) {
  const supported = ['darwin', 'win32'].includes(platform);
  const context = { platform, env: withoutDashboardPort(env) };
  const file = path.join(stateRoot, 'linked-apps.json');
  let editing = false;
  let discovering = false;
  let suggestions = new Map();
  const launching = new Set();

  function validLink(item) {
    return typeof item?.id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(item.id)
      && ['app', 'folder'].includes(item.kind) && typeof item.name === 'string'
      && typeof item.target === 'string' && path.isAbsolute(item.target)
      && (item.fullName === null || validateFullName(item.fullName));
  }

  async function links() {
    try {
      if (!(await lstat(stateRoot)).isDirectory() || !(await lstat(file)).isFile()) throw new Error();
      const list = JSON.parse(await readFile(file, 'utf8'));
      if (!Array.isArray(list) || !list.every(validLink)) throw new Error();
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

  async function discover(repos) {
    if (!Array.isArray(repos) || repos.length > 2000) throw problem('Choose up to 2,000 repositories to match.', 400);
    if (discovering) throw problem('Wait for the current app search to finish.');
    discovering = true;
    try {
      const linked = new Set((await links()).map(item => item.fullName?.toLowerCase()));
      const result = await discoverApps({ platform, locations, repos, linked, repoRoot,
        describeFolder: item => installer.describe(project(item)) });
      const expires = Date.now() + 10 * 60 * 1000;
      suggestions = new Map(result.suggestions.map(({ item, stamp }) => [item.id, { item, stamp, expires }]));
      return { suggestions: result.suggestions.map(({ item }) => ({ ...item })), truncated: result.truncated };
    } finally { discovering = false; }
  }

  async function confirm(id, fullName) {
    const candidate = suggestions.get(id);
    if (!candidate || candidate.expires < Date.now() || candidate.item.fullName !== fullName) {
      throw problem('This suggestion expired or does not match the repository. Search again.');
    }
    suggestions.delete(id);
    const { target, kind } = candidate.item;
    if (await checkTarget(target, kind) !== target || await targetStamp(target).catch(() => null) !== candidate.stamp) {
      throw problem('The suggested app changed. Search again before linking it.');
    }
    return candidate.item;
  }

  function matchingLink(list, { fullName, target }) {
    return list.find(app => fullName ? app.fullName?.toLowerCase() === fullName.toLowerCase()
      : !app.fullName && app.target === target);
  }

  async function restore(list, backup) {
    const items = await verifiedLinks(stateRoot, backup);
    if (!items) return { restored: 0, skipped: Array.isArray(backup?.items) ? backup.items.length : 0,
      needsRelink: true, message: 'Could not verify these links on this computer. Choose the apps or folders again.' };
    let restored = 0;
    let unavailable = 0;
    for (const item of items) {
      try {
        if (!validLink(item) || list.some(app => app.id === item.id) || matchingLink(list, item)) continue;
        if (await checkTarget(item.target, item.kind) !== item.target) throw problem('The linked path changed.');
        if (item.kind === 'folder') await describeFolder(item);
        list.push(item);
        restored++;
      } catch { unavailable++; }
    }
    if (restored) await save(list);
    const skipped = items.length - restored;
    return { restored, skipped, needsRelink: unavailable > 0,
      message: `Restored ${restored} app link${restored === 1 ? '' : 's'}. Existing links were kept.` +
        (unavailable ? ` ${unavailable} could not be restored. Select the missing apps or folders again.` : '') };
  }

  function requireIdle(item) {
    if (launching.has(item.id) || processManager?.list().some(job =>
      job.key === 'linked/' + item.id && ['running', 'starting'].includes(job.status))) {
      throw problem('Stop this app before changing its link.');
    }
  }

  async function edit({ action, fullName, id, backup }) {
    if (editing) throw problem('Finish the other app selection first.');
    editing = true;
    try {
      const list = await links();
      if (action === 'restore-links') return await restore(list, backup);
      if (action === 'unlink') {
        const item = list.find(app => app.id === id);
        if (!item) throw problem('App link no longer exists. Refresh My apps.');
        requireIdle(item);
        await save(list.filter(app => app !== item));
        return { message: 'Link removed. The app and its files were kept.', fullName: item.fullName, linkedApp: null };
      }
      if (fullName != null) validateFullName(fullName);
      let item;
      if (action === 'confirm-link') {
        item = await confirm(id, fullName);
      } else {
        const kind = action === 'link-folder' ? 'folder' : 'app';
        const selected = await choose(kind, context);
        if (!selected) return { cancelled: true, message: 'Selection cancelled.' };
        const target = await checkTarget(selected, kind);
        item = { id: randomUUID(), fullName: fullName ?? null, kind, target, name: path.basename(target) };
      }
      const existing = matchingLink(list, item);
      if (existing && action === 'confirm-link') throw problem('This repository already has an app link. Refresh My apps.');
      if (existing) {
        requireIdle(existing);
        item.id = existing.id;
      }
      const linkedApp = item.kind === 'folder' ? await describeFolder(item) : item;
      await save([...list.filter(app => app !== existing), item]);
      return { message: `Linked ${item.name}.`, fullName: item.fullName, linkedApp };
    } finally { editing = false; }
  }

  // Keep linked project helpers independent of a dashboard-managed checkout
  // even when the card also has its own installed copy.
  function project(item) {
    return { directory: item.target, fullName: 'linked/' + item.id };
  }

  async function describeFolder(item) {
    const result = await installer.describe(project(item));
    if (!result.canLaunch) throw problem(result.message || 'Choose a supported project folder or link its launcher instead.');
    return result.modes ? { ...item, modes: result.modes } : item;
  }

  async function currentLink(item) {
    if (item.kind === 'folder') {
      try {
        if (await checkTarget(item.target, item.kind) === item.target) return await describeFolder(item);
      } catch { /* Unavailable links can still be removed in My apps. */ }
    }
    return item;
  }

  async function launch(id, profile) {
    if (editing) throw problem('Finish changing app links first.');
    if (launching.has(id)) throw problem('This app is already starting.');
    launching.add(id);
    try {
      const item = (await links()).find(app => app.id === id);
      if (!item) throw problem('App link no longer exists. Refresh My apps.');
      if (await checkTarget(item.target, item.kind) !== item.target) throw problem('The selected path changed. Link the app again.');
      if (item.kind === 'folder') {
        const result = await installer.launch({ ...project(item), profile });
        return { message: result.message || `Opening ${item.name}.` };
      }
      if (profile !== undefined && profile !== 'auto') throw problem('Native apps only support automatic launch.', 400);
      await open(item.target, context);
      return { message: `Asked the system to open ${item.name}.` };
    } finally { launching.delete(id); }
  }

  // A launch helper is evidence that the user chose to run this checkout.
  // Keep it in My apps without enrolling it in automatic dependency setup.
  // Launch always re-verifies the checkout and uses the current root.
  async function catalog() {
    const apps = [];
    for (const item of await links()) apps.push(await currentLink(item));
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
            const item = { kind: 'checkout', name: fullName, fullName, ...(manual ? { manual } : {}) };
            checkouts.set(fullName, item);
            if (await checkTarget(saved.directory, 'folder') !== saved.directory) continue;
            const project = await installer.describe({ directory: saved.directory, fullName });
            if (project.modes) item.modes = project.modes;
          } catch { /* Ignore unrelated files and incomplete records. */ }
        }
      }
    }
    apps.push(...checkouts.values());
    return apps.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function request({ action, id, fullName, repos, profile, links: backup }) {
    if (!supported) throw problem('Local app launching requires macOS or Windows.', 501);
    if (action === 'list') return { apps: await catalog() };
    if (action === 'discover') return discover(repos);
    if (action === 'export-links') return { links: await exportLinks(stateRoot, await links()) };
    if (action === 'launch-linked') return launch(id, profile);
    if (['link-app', 'link-folder', 'confirm-link', 'restore-links', 'unlink'].includes(action)) {
      return edit({ action, fullName, id, backup });
    }
    throw problem('Unknown local app action.', 400);
  }

  async function attach(repos) {
    if (!supported || !repos.length) return;
    const choices = new Map((await links()).filter(item => item.fullName).map(item => [item.fullName.toLowerCase(), item]));
    const result = [];
    for (const repo of repos) {
      const item = choices.get(repo.fullName?.toLowerCase());
      result.push({ ...repo, linkedApp: item ? await currentLink(item) : null });
    }
    return result;
  }
  return { supported, request, attach };
}
