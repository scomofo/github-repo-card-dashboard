import { randomUUID } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { validateFullName } from './localRepos.mjs';

// All roots come from the host, never a discovery request. Search the listed
// folders and at most one level of vendor folders, never whole drives.
export function commonLocations(platform, env) {
  const windows = platform === 'win32';
  const home = (windows ? env.USERPROFILE : env.HOME) || homedir();
  const locations = [];
  const add = (directory, depth = 0, projects = false) => {
    if (directory && path.isAbsolute(directory) && !/^[\\/]{2}/.test(directory)) {
      locations.push({ directory, depth, projects });
    }
  };
  if (windows) {
    add(path.join(home, 'Desktop'));
    add(path.join(home, 'Documents', 'GitHub'), 0, true);
    add(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs'), 1);
    const startMenu = path.join('Microsoft', 'Windows', 'Start Menu', 'Programs');
    add(path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), startMenu), 1);
    if (env.ProgramData) add(path.join(env.ProgramData, startMenu), 1);
    add(env.ProgramFiles, 1);
    add(env['ProgramFiles(x86)'], 1);
  } else {
    // Avoid asking for Desktop or Documents access during an automatic scan.
    add(path.join(home, 'Applications'), 1);
    add('/Applications', 1);
  }
  for (const subdir of ['Developer', 'Projects']) {
    add(path.join(home, subdir), 0, true);
  }
  return locations;
}

function matchKey(name) {
  return name.toLowerCase().replace(/[ ._-]+/g, '');
}

function repositoryNames(repos, linked) {
  const names = new Map();
  for (const repo of repos) {
    // A Windows-reserved name in the account should not block other matches.
    try { validateFullName(repo); } catch { continue; }
    const key = matchKey(repo.split('/')[1]);
    if (!key) continue;
    if (!names.has(key)) names.set(key, repo);
    else if (names.get(key)?.toLowerCase() !== repo.toLowerCase()) names.set(key, null);
  }
  for (const [key, repo] of names) {
    if (!repo || linked.has(repo.toLowerCase())) names.delete(key);
  }
  return names;
}

// Bind confirmations to the exact file or directory that was displayed.
// A later launch still checks the saved path independently.
export async function targetStamp(target) {
  const info = await lstat(target, { bigint: true });
  return [info.dev, info.ino, info.ctimeNs, info.size].join(':');
}

export async function discoverApps({ platform, locations, repos, linked, repoRoot, describeFolder }) {
  const names = repositoryNames(repos, linked);
  const suggestions = [];
  if (!names.size) return { suggestions, truncated: false };
  const locationsToVisit = [...locations];
  const seen = new Set();
  const blocked = repoRoot && path.resolve(repoRoot);
  let remaining = 6000;
  let candidates = 150;
  let truncated = false;
  for (const { directory, depth, projects } of locationsToVisit) {
    try {
      const canonical = await realpath(directory);
      if (seen.has(canonical) || !(await lstat(directory)).isDirectory()) continue;
      seen.add(canonical);
      for await (const entry of await opendir(canonical)) {
        if (--remaining < 0) return { suggestions, truncated: true };
        if (entry.name.startsWith('.') || entry.isSymbolicLink() || /[\r\n]/.test(entry.name)) continue;
        const target = path.join(canonical, entry.name);
        if (blocked && (target === blocked || target.startsWith(blocked + path.sep))) continue;
        const folder = entry.isDirectory();
        const native = platform === 'darwin'
          ? (folder && /\.app$/i.test(entry.name)) || (entry.isFile() && /\.command$/i.test(entry.name))
          : entry.isFile() && /\.(exe|lnk|bat|cmd)$/i.test(entry.name);
        if (!native && folder && depth > 0) {
          if (locationsToVisit.length < 256) locationsToVisit.push({ directory: target, depth: depth - 1 });
          else truncated = true;
        }
        if (!native && !(projects && folder)) continue;
        const fullName = names.get(matchKey(native ? path.parse(entry.name).name : entry.name));
        if (!fullName) continue;
        if (--candidates < 0) return { suggestions, truncated: true };
        try {
          if (await realpath(target) !== target) continue;
          const item = { id: randomUUID(), fullName, name: entry.name, target, kind: native ? 'app' : 'folder' };
          const stamp = await targetStamp(target);
          if (!native && !(await describeFolder(item)).canLaunch) continue;
          suggestions.push({ item, stamp });
        } catch { /* Unreadable or replaced candidates are never offered. */ }
      }
    } catch { /* Missing and inaccessible locations are common. */ }
  }
  return { suggestions, truncated };
}
