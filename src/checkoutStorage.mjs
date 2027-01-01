import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { LocalRepoError } from './checkoutSafety.mjs';

const run = promisify(execFile);
// Exact top-level names only. The browser can select an ID from a scan but
// can never supply a filesystem path or request removal of the checkout.
const generated = new Map([
  ['node_modules', 'Dependencies'], ['.venv', 'Python environment'],
  ['dist', 'Build output'], ['build', 'Build output'], ['.next', 'Build output'], ['.nuxt', 'Build output'],
  ['.cache', 'Cache'], ['.parcel-cache', 'Cache'], ['.turbo', 'Cache'], ['.vite', 'Cache'],
  ['.pytest_cache', 'Cache'], ['__pycache__', 'Cache']
]);

// Request a single native trash operation on a directory. Never fall back
// to recursive deletion, even if the trash is unavailable or full.
export function systemTrash(platform, env) {
  const options = { env, windowsHide: true, timeout: 120_000 };
  if (platform === 'darwin') {
    const script = `ObjC.import('Foundation');
      function run(argv) {
        const url = $.NSURL.fileURLWithPath(argv[0]);
        if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null))
          throw new Error('Trash unavailable');
      }`;
    return folder => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, folder], options);
  }
  if (platform === 'win32') {
    const file = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$ErrorActionPreference = 'Stop'
      $folder = $env:DASHBOARD_TRASH_FOLDER
      $drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($folder))
      if ($drive.DriveType -ne 'Fixed') { throw 'Use a local drive' }
      Add-Type -AssemblyName Microsoft.VisualBasic
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($folder, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')`;
    return folder => run(file, ['-NoProfile', '-NonInteractive', '-Command', script],
      { ...options, env: { ...env, DASHBOARD_TRASH_FOLDER: folder } });
  }
  return null;
}

async function measure(directory) {
  const checkout = { id: 'checkout', label: 'Checkout and Git data', bytes: 0, reason: 'Source and Git history are protected.' };
  const items = [checkout];
  const queue = [{ folder: directory, item: checkout }];
  let entries = 0;
  const root = await lstat(directory);
  while (queue.length) {
    const { folder, item } = queue.pop();
    const names = await readdir(folder);
    if (item !== checkout && names.includes('HEAD') && names.includes('objects') && names.includes('refs')) {
      item.reason = 'Contains a Git repository.';
    }
    entries += names.length;
    if (entries > 500_000) throw new LocalRepoError('This checkout is too large for a dashboard scan. Inspect disk usage on this computer.');
    for (let i = 0; i < names.length; i += 32) {
      await Promise.all(names.slice(i, i + 32).map(async name => {
        const file = path.join(folder, name);
        const stat = await lstat(file);
        let group = item;
        if (folder === directory && generated.has(name)) {
          group = { id: name, label: generated.get(name) + ' · ' + name, bytes: 0, stat };
          if (!stat.isDirectory()) group.reason = 'Only regular generated folders can be moved.';
          items.push(group);
        }
        // Count regular files without resolving links. Internal dependency
        // links move with the folder as entries, never as their destinations.
        if (name.toLowerCase() === '.git' && group !== checkout) group.reason = 'Contains a nested Git checkout.';
        if (stat.isSymbolicLink()) return;
        if (stat.dev !== root.dev) {
          group.reason = 'Contains a different filesystem.';
          return;
        }
        if (stat.isDirectory()) queue.push({ folder: file, item: group });
        else if (stat.isFile()) group.bytes += stat.size;
        else group.reason = 'Contains a special file.';
      }));
    }
  }
  return items.sort((a, b) => b.bytes - a.bytes);
}

async function protectedReason(directory, id, git) {
  // Consult both HEAD and the index so a staged add or removal cannot make
  // tracked data appear disposable. Require an ignored directory as a whole.
  if (await git(['ls-tree', '-z', 'HEAD', '--', id], directory) ||
      await git(['ls-files', '-z', '--cached', '--', id], directory)) return 'Contains tracked files.';
  if (await git(['check-ignore', '-q', '--', id + '/'], directory, { allowedFailure: true }) === null) {
    return 'Git does not ignore this entire folder.';
  }
}

export async function checkoutStorage({ action, fullName, items }, { verifyRepository, git, running, trash }) {
  if (action !== 'scan' && action !== 'clean') throw new LocalRepoError('Choose scan or clean.', 400);
  if (action === 'clean' && (!Array.isArray(items) || !items.length || new Set(items).size !== items.length ||
    items.some(id => !generated.has(id)))) throw new LocalRepoError('Select one or more generated folders from the scan.', 400);
  const directory = await verifyRepository(fullName);
  const groups = await measure(directory);
  for (const group of groups) {
    group.reason ||= !trash ? 'Trash requires macOS or Windows.' : running(fullName, directory)
      ? 'Stop this app first.' : await protectedReason(directory, group.id, git);
  }
  let message = 'Only ignored, untracked generated folders can be moved to the Trash or Recycle Bin.';
  if (action === 'clean') {
    // Validate every selection before moving the first one. Recheck each
    // folder and its checkout immediately before handing it to the OS.
    const selected = items.map(id => groups.find(group => group.id === id));
    for (const group of selected) {
      if (!group || group.reason) throw new LocalRepoError(group?.reason || 'A selected folder is missing. Scan again.');
    }
    for (const group of selected) {
      await verifyRepository(fullName);
      const folder = path.join(directory, group.id);
      const reason = await protectedReason(directory, group.id, git);
      const stat = await lstat(folder);
      if (reason || !stat.isDirectory() || stat.dev !== group.stat.dev || stat.ino !== group.stat.ino ||
        stat.mtimeMs !== group.stat.mtimeMs) throw new LocalRepoError('A selected folder changed. Scan again before cleaning.');
      if (running(fullName, directory)) throw new LocalRepoError('Stop this app first.');
      try { await trash(folder); }
      catch { throw new LocalRepoError('Could not finish moving folders to the Trash or Recycle Bin. Check permissions and scan again.'); }
      groups.splice(groups.indexOf(group), 1);
    }
    message = 'Moved selected folders to the Trash or Recycle Bin. Restore them there if needed. Reinstall dependencies before launching if you removed them.';
  }
  return { total: groups.reduce((sum, group) => sum + group.bytes, 0),
    items: groups.map(({ id, label, bytes, reason }) => ({ id, label, bytes, reason, canClean: !reason })), message };
}
