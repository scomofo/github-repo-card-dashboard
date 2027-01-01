import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class LocalRepoError extends Error {
  constructor(message, statusCode = 409, { cause, reasonCode, stage, exitCode } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LocalRepoError';
    this.statusCode = statusCode;
    if (reasonCode) this.reasonCode = reasonCode;
    if (stage) this.stage = stage;
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

async function regularText(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

async function exists(file) {
  try { await lstat(file); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// When git itself is unavailable, only accept ordinary standalone checkouts
// with a single literal origin. Leave includes, rewrites, worktrees and more
// complex config syntax for Git to interpret when it is available again.
export async function offlineOrigin(directory) {
  const metadata = path.join(directory, '.git');
  if (await exists(path.join(metadata, 'commondir')) || await exists(path.join(metadata, 'config.worktree'))) return null;
  const config = await regularText(path.join(metadata, 'config'));
  if (!config || config.includes('\0')) return null;
  let section;
  let origin;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.endsWith('\\')) return null;
    if (line.startsWith('[')) {
      const header = /^\[([\w-]+)(?:\s+"([^"\\]*)")?\]$/.exec(line);
      if (!header) return null;
      section = header[1].toLowerCase();
      if (['include', 'includeif', 'url'].includes(section)) return null;
      if (section === 'remote' && header[2] !== 'origin') section = 'other';
      continue;
    }
    const setting = /^([a-z][a-z0-9-]*)\s*(?:=\s*(.*))?$/i.exec(line);
    if (!setting || !section) return null;
    const key = setting[1].toLowerCase();
    if (section === 'core' && (key === 'worktree' || (key === 'bare' && setting[2] !== 'false'))) return null;
    if (section === 'remote' && key === 'url') {
      if (origin || !setting[2] || /["\\#;]/.test(setting[2])) return null;
      origin = setting[2];
    }
  }
  return origin;
}

// Store a single checkpoint outside the repository. HEAD and branch must
// still match the update. A no-op or a failed merge leaves this file intact.
export function rollbackStore(root) {
  async function location(fullName, create = false) {
    const [owner, name] = fullName.split('/');
    const folder = path.join(root, owner, 'rollback');
    for (const directory of [root, path.dirname(folder), folder]) {
      if (create) await mkdir(directory, { recursive: directory === root, mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!(await lstat(directory)).isDirectory()) throw new LocalRepoError('Check the rollback folder in Repo Dashboard Projects.');
    }
    return path.join(folder, name + '.json');
  }

  async function read(fullName, directory, branch, head) {
    try {
      const saved = JSON.parse(await regularText(await location(fullName)));
      if (saved?.version !== 1 || saved.fullName !== fullName || saved.branch !== branch ||
        saved.from !== head || typeof saved.managed !== 'boolean' || typeof saved.to !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.to) || saved.to === head ||
        saved.directory !== await realpath(directory)) return null;
      return { from: head, to: saved.to, branch, managed: saved.managed };
    } catch { return null; }
  }

  async function record(fullName, directory, checkpoint, merge) {
    const file = await location(fullName, true);
    const temp = file + '.' + randomUUID();
    const data = { version: 1, fullName, directory: await realpath(directory), ...checkpoint };
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    try {
      await merge();
      await rename(temp, file).catch(() => {
        throw new LocalRepoError('Source updated, but the rollback point could not be saved. Check folder permissions in Repo Dashboard Projects.');
      });
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }

  async function clear(fullName) {
    await rm(await location(fullName), { force: true });
  }

  return { read, record, clear };
}

export async function ensureIdleCheckout(directory) {
  for (const marker of ['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']) {
    if (await exists(path.join(directory, '.git', marker))) {
      throw new LocalRepoError('Finish the current Git operation in Terminal before changing this checkout.');
    }
  }
}

// Git's --keep protects tracked edits, but may silently replace ignored
// files. Check every path that would reappear, including its parent chain,
// without dereferencing symlinks or interpreting unusual filenames.
export async function protectRestoredPaths(directory, { from, to }, git) {
  const added = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--diff-filter=A', '--name-only', '-z', from, to, '--'], directory, { raw: true });
  const overlap = () => new LocalRepoError('Rollback may overwrite a local or ignored file. Move it aside in Terminal before rolling back.');
  for (const file of added.split('\0').filter(Boolean)) {
    const parts = file.split('/');
    let parent = directory;
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.includes('\ufffd') || path.basename(part) !== part) throw overlap();
      parent = path.join(parent, part);
      const stat = await lstat(parent).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) break;
      if (!stat.isDirectory() || parent === path.join(directory, file)) throw overlap();
    }
  }
}
