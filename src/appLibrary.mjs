import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { commonLocations, discoverApps, discoverRepairs, targetLocator, targetStamp } from './appDiscovery.mjs';
import { exportLinks, verifiedLinks } from './appLinkBackup.mjs';
import { openProjectFolder, validateFullName } from './localRepos.mjs';
import { dashboardProjectsRoot } from './platformPaths.mjs';
import { createProjectInstaller, withoutDashboardPort } from './projectInstall.mjs';
import { editProjectFile } from './projectFiles.mjs';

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
  installer = createProjectInstaller({ stateRoot, platform, env, processManager }), choose = chooseTarget, open = openNative,
  openFolder = openProjectFolder
} = {}) {
  const supported = ['darwin', 'win32'].includes(platform);
  const context = { platform, env: withoutDashboardPort(env) };
  const file = path.join(stateRoot, 'linked-apps.json');
  let editing = false;
  let discovering = false;
  let suggestions = new Map();
  let replacements = new Map();
  const busyLinks = new Set();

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
    return checkSuggestion(candidate);
  }

  async function checkSuggestion(candidate) {
    const { target, kind } = candidate.item;
    if (await checkTarget(target, kind) !== target || await targetStamp(target).catch(() => null) !== candidate.stamp) {
      throw problem('The suggested app changed. Search again before linking it.');
    }
    return candidate.item;
  }

  function publicLink({ id, name, target, kind, fullName }) {
    return { id, name, target, kind, fullName };
  }

  function byId(list, id) {
    const item = list.find(app => app.id === id);
    if (!item) throw problem('App link no longer exists. Refresh My apps.');
    return item;
  }

  async function available(item) {
    return await checkTarget(item.target, item.kind).catch(() => null) === item.target;
  }

  async function repairs(id) {
    if (discovering) throw problem('Wait for the current app search to finish.');
    discovering = true;
    try {
      const linked = await links();
      const missing = [];
      for (const item of id == null ? linked : [byId(linked, id)]) {
        if (!await available(item)) missing.push(item);
      }
      const result = await discoverRepairs({ platform, locations, missing, linked,
        describeFolder: item => installer.describe(project(item)) });
      const expires = Date.now() + 10 * 60 * 1000;
      replacements = new Map();
      const groups = new Map(missing.map(item => [item.id, { ...publicLink(item), suggestions: [] }]));
      for (const { item, stamp, linkId } of result.suggestions) {
        const group = groups.get(linkId);
        group.suggestions.push({ id: item.id, name: item.name, target: item.target });
        replacements.set(item.id, { linkId, original: group.target, item, stamp, expires });
      }
      return { repairs: [...groups.values()], truncated: result.truncated };
    } finally { discovering = false; }
  }

  async function replacement(previous, suggestionId) {
    const candidate = replacements.get(suggestionId);
    if (!candidate || candidate.linkId !== previous.id || candidate.original !== previous.target
      || candidate.item.kind !== previous.kind || candidate.item.fullName !== previous.fullName
      || candidate.expires < Date.now() || await available(previous)) {
      throw problem('This suggestion expired or the original link changed. Search again.');
    }
    replacements.delete(suggestionId);
    const item = await checkSuggestion(candidate);
    return { ...item, id: previous.id };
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
        list.push({ ...item, locator: await targetLocator(item.target) });
        restored++;
      } catch { unavailable++; }
    }
    if (restored) await save(list);
    const skipped = items.length - restored;
    return { restored, skipped, needsRelink: unavailable > 0,
      message: `Restored ${restored} app link${restored === 1 ? '' : 's'}. Existing links were kept.` +
        (unavailable ? ` ${unavailable} could not be restored. Select the missing apps or folders again.` : '') };
  }

  function active(item) {
    const { fullName, directory } = project(item);
    return processManager?.isRunning?.(fullName, directory) || processManager?.list?.().some(job =>
      job.key === fullName && ['running', 'starting'].includes(job.status));
  }

  function requireIdle(item) {
    if (busyLinks.has(item.id) || active(item)) {
      throw problem('Stop this app before changing its link.');
    }
  }

  async function edit({ action, fullName, id, backup, suggestionId }) {
    if (editing) throw problem('Finish the other app selection first.');
    editing = true;
    try {
      const list = await links();
      if (action === 'restore-links') return await restore(list, backup);
      if (action === 'unlink') {
        const item = byId(list, id);
        requireIdle(item);
        await save(list.filter(app => app !== item));
        return { message: 'Link removed. The app and its files were kept.', fullName: item.fullName, linkedApp: null };
      }
      const previous = ['repair', 'relink'].includes(action) ? byId(list, id) : null;
      if (previous) {
        requireIdle(previous);
        fullName = previous.fullName;
      }
      if (fullName != null) validateFullName(fullName);
      if (action === 'locate-checkout') {
        validateFullName(fullName);
        if (matchingLink(list, { fullName })) throw problem('An app is already linked. Refresh My apps.');
      }
      let item;
      if (action === 'repair') {
        item = await replacement(previous, suggestionId);
      } else if (action === 'confirm-link') {
        item = await confirm(id, fullName);
      } else {
        const kind = previous?.kind ?? (['link-folder', 'locate-checkout'].includes(action) ? 'folder' : 'app');
        const selected = await choose(kind, context);
        if (!selected) return { cancelled: true, message: 'Selection cancelled.' };
        const target = await checkTarget(selected, kind);
        item = { id: previous?.id ?? randomUUID(), fullName: fullName ?? null, kind, target, name: path.basename(target) };
      }
      const existing = matchingLink(list, item) ?? previous;
      if (previous && previous !== existing) throw problem('That app already has a standalone link.');
      if (existing && action === 'confirm-link') throw problem('This repository already has an app link. Refresh My apps.');
      if (existing) {
        requireIdle(existing);
        item.id = existing.id;
      }
      const linkedApp = item.kind === 'folder' ? await describeFolder(item) : item;
      await save([...list.filter(app => app !== existing), { ...item, locator: await targetLocator(item.target) }]);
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

  async function currentLink(saved) {
    const item = publicLink(saved);
    if (!await available(item)) return { ...item, missing: true };
    if (item.kind === 'folder') {
      try { return await describeFolder(item); }
      catch { /* The folder exists but may need a runtime or configuration. */ }
    }
    return item;
  }

  async function useLink(action, id, profile) {
    if (editing) throw problem('Finish changing app links first.');
    if (busyLinks.has(id)) throw problem('Wait for the other operation on this app to finish.');
    busyLinks.add(id);
    try {
      const item = byId(await links(), id);
      if (await checkTarget(item.target, item.kind) !== item.target) throw problem('The selected path changed. Link the app again.');
      if (action !== 'launch-linked' && item.kind !== 'folder') throw problem('Choose a linked project folder.', 400);
      if (action === 'show-folder') {
        await openFolder(item.target, context);
        return { message: 'Opened the linked project folder.' };
      }
      if (action === 'edit-config' || action === 'edit-manifest') {
        return await editProjectFile({ directory: item.target, action, ...context });
      }
      if (action === 'repair-dependencies' || action === 'repair-lockfile') {
        if (active(item)) throw problem('Stop the app before repairing project files.');
        if (action === 'repair-lockfile') {
          await installer.repairLockfile(project(item));
          return { message: 'Repaired the lockfile. Review the changes before reinstalling dependencies.' };
        }
        const { message } = await installer.repairDependencies(project(item));
        return { message };
      }
      if (item.kind === 'folder') {
        const result = await installer.launch({ ...project(item), profile });
        return { message: result.message || `Opening ${item.name}.` };
      }
      if (profile !== undefined && profile !== 'auto') throw problem('Native apps only support automatic launch.', 400);
      await open(item.target, context);
      return { message: `Asked the system to open ${item.name}.` };
    } finally { busyLinks.delete(id); }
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
            if (!await available({ kind: 'folder', target: saved.directory })) {
              if (!matchingLink(apps, { fullName })) checkouts.set(fullName, { ...item, missing: true });
              continue;
            }
            checkouts.set(fullName, item);
            const project = await installer.describe({ directory: saved.directory, fullName });
            if (project.modes) item.modes = project.modes;
          } catch { /* Ignore unrelated files and incomplete records. */ }
        }
      }
    }
    apps.push(...checkouts.values());
    return apps.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function request({ action, id, fullName, repos, profile, links: backup, suggestionId }) {
    if (!supported) throw problem('Local app launching requires macOS or Windows.', 501);
    if (action === 'list') return { apps: await catalog() };
    if (action === 'discover') return discover(repos);
    if (action === 'repairs') return repairs(id);
    if (action === 'doctor') {
      const item = byId(await links(), id);
      if (item.kind !== 'folder') throw problem('Choose a linked project folder to check its dependencies.', 400);
      if (!await available(item)) throw problem('The project folder is unavailable. Repair its link first.');
      return installer.doctor(project(item));
    }
    if (action === 'export-links') return { links: await exportLinks(stateRoot, await links()) };
    if (['launch-linked', 'repair-dependencies', 'repair-lockfile', 'show-folder', 'edit-config', 'edit-manifest'].includes(action)) {
      return useLink(action, id, profile);
    }
    if (['link-app', 'link-folder', 'locate-checkout', 'confirm-link', 'restore-links', 'unlink', 'repair', 'relink'].includes(action)) {
      return edit({ action, fullName, id, backup, suggestionId });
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
