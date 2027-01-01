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

// A rename usually preserves the file ID. This is a hint for the picker,
// never authority to replace a path or launch the newly found file.
export async function targetLocator(target) {
  const info = await lstat(target, { bigint: true });
  return info.ino ? [info.dev, info.ino, info.birthtimeNs].join(':') : undefined;
}

export async function discoverApps({ platform, locations, repos, linked, repoRoot, describeFolder }) {
  const names = repositoryNames(repos, linked);
  if (!names.size) return { suggestions: [], truncated: false };
  return scanForApps({ platform, locations, repoRoot, describeFolder, matches({ name, kind }) {
    const fullName = names.get(matchKey(kind === 'app' ? path.parse(name).name : name));
    return fullName ? [{ fullName }] : [];
  } });
}

export async function discoverRepairs({ platform, locations, missing, linked, describeFolder }) {
  if (!missing.length) return { suggestions: [], truncated: false };
  const roots = new Map();
  for (const { target } of missing) {
    const directory = path.dirname(target);
    if (directory !== path.parse(directory).root && !/^[\\/]{2}/.test(directory)) {
      roots.set(directory, { directory, depth: 0, projects: true, exact: true });
    }
  }
  for (const location of locations) {
    roots.set(location.directory, { ...location, projects: location.projects || roots.has(location.directory) });
  }
  const used = new Set(linked.filter(link => !link.fullName).map(link => link.target));
  const findById = missing.some(link => link.locator);
  return scanForApps({ platform, locations: [...roots.values()], describeFolder, async matches({ kind, name, target }) {
    const locator = findById ? await targetLocator(target) : undefined;
    return missing.filter(link => kind === link.kind && target !== link.target
      && (link.fullName || !used.has(target))
      && ((locator && locator === link.locator) || matchKey(name) === matchKey(path.basename(link.target))))
      .map(link => ({ linkId: link.id, fullName: link.fullName }));
  } });
}

async function scanForApps({ platform, locations, repoRoot, describeFolder, matches }) {
  const suggestions = [];
  const locationsToVisit = [...locations];
  const seen = new Set();
  const blocked = repoRoot && path.resolve(repoRoot);
  let remaining = 6000;
  let candidates = 150;
  let truncated = false;
  for (const { directory, depth, projects, exact } of locationsToVisit) {
    try {
      const canonical = await realpath(directory);
      if (exact && canonical !== directory) continue;
      if (canonical === path.parse(canonical).root || /^[\\/]{2}/.test(canonical)) continue;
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
        try {
          const candidate = { name: entry.name, target, kind: native ? 'app' : 'folder' };
          const matchesHere = await matches(candidate);
          if (!matchesHere.length) continue;
          if (await realpath(target) !== target) continue;
          const stamp = await targetStamp(target);
          for (const { linkId, fullName } of matchesHere) {
            if (--candidates < 0) return { suggestions, truncated: true };
            const item = { id: randomUUID(), fullName, ...candidate };
            if (!native && !(await describeFolder(item)).canLaunch) continue;
            suggestions.push({ item, stamp, linkId });
          }
        } catch { /* Unreadable or replaced candidates are never offered. */ }
      }
    } catch { /* Missing and inaccessible locations are common. */ }
  }
  return { suggestions, truncated };
}
