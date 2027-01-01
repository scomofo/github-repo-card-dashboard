import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isWindowsReservedName } from './platformPaths.mjs';

const exec = promisify(execFile);
const project = 'github-repo-card-dashboard';
const upstream = 'scomofo/' + project;
const repository = 'https://github.com/' + upstream;
const api = 'https://api.github.com/repos/' + upstream;
const marker = '.repo-dashboard-runtime';
const maxFile = 12 * 1024 * 1024;
const rootFiles = ['server.mjs', 'index.html', 'package.json', 'README.md', 'launch-dashboard.command', 'app-icon.png', 'favicon.png'];
const launchers = ['install-macos.command', 'launch-dashboard.bat'];
const required = [...rootFiles, ...launchers,
  'src/dashboardUpdater.mjs', 'src/localRepos.mjs', 'src/projectInstall.mjs', 'src/appLibrary.mjs',
  'src/desktopMenu.mjs', 'scripts/menu-macos.js', 'scripts/menu-windows.ps1',
  'scripts/launcher.mjs', 'scripts/project-launcher.mjs', 'scripts/wait-for-dashboard.mjs', 'scripts/validate-dashboard.mjs',
  'assets/launcher.js', 'assets/launcher.css', 'assets/launcherSettings.js', 'assets/workspaceTools.js', 'assets/workspaceTools.css'];
const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const changed = () => problem('This copy has local changes or is not a published dashboard build. Your files were kept. Update manually or use a clean copy of main.');

function version(pkg) {
  if (pkg?.name !== project || pkg.type !== 'module' || pkg.scripts?.start !== 'node server.mjs'
    || typeof pkg.version !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(pkg.version)) {
    throw problem('The dashboard package or its release version could not be verified.');
  }
  return pkg.version;
}

function newer(next, current) {
  const parts = current.split('.').map(Number);
  const difference = next.split('.').map((part, i) => Number(part) - parts[i]);
  return difference.find(n => n !== 0) > 0;
}

async function metadata(fetchImpl, endpoint, accept) {
  try {
    const res = await fetchImpl(api + endpoint, {
      headers: { Accept: accept, 'User-Agent': 'Repo-Dashboard-Updater' },
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      if (bytes > 256 * 1024) throw new Error();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw problem('Could not check the public dashboard repository on GitHub. Check your connection or try again later.', 502);
  }
}

// Never send browser credentials, project settings, chat keys or a user's Git
// URL rewrites to the public upstream. Disable prompts and hooks everywhere.
function cleanEnv() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT)$/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1'
  };
}

async function git(cwd, ...args) {
  try {
    const { stdout } = await exec('git', ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
      '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'gc.auto=0', ...args], {
      cwd, env: cleanEnv(), windowsHide: true, timeout: 90000, maxBuffer: 1024 * 1024
    });
    return stdout.trimEnd();
  } catch (error) {
    if (error.code === 'ENOENT') throw problem('Install Git and restart Repo Dashboard to apply dashboard updates.', 503);
    throw problem('Git could not verify or update this copy. Check your connection and local changes, then try again.');
  }
}

async function fetchOfficial(stage) {
  await git(stage, '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', 'fetch',
    '--no-tags', '--no-recurse-submodules', repository + '.git', 'refs/heads/main');
}

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function cloneHead(root) {
  const dotGit = await info(path.join(root, '.git'));
  if (!dotGit) return null;
  if (!dotGit.isDirectory() || await git(root, 'branch', '--show-current') !== 'main'
    || ![repository, repository + '.git', 'git@github.com:' + upstream + '.git'].includes(await git(root, 'config', '--local', '--get', 'remote.origin.url'))
    || await git(root, 'rev-parse', '--abbrev-ref', '@{upstream}') !== 'origin/main'
    || await git(root, 'status', '--porcelain', '--untracked-files=normal')) {
    throw problem('Only a clean main checkout tracking the official origin/main can self-update. Keep development branches and local changes separate.');
  }
  return git(root, 'rev-parse', 'HEAD');
}

// Inspect Git's tree before checking out files. Never accept links, nested
// repositories, paths that alias Windows device names, or case collisions.
async function runtimeTree(stage, revision, installed) {
  const tree = await git(stage, 'ls-tree', '-rlz', revision);
  const files = new Map();
  const seen = new Set();
  let bytes = 0;
  for (const line of tree.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t([a-zA-Z0-9_.\/-]+)$/.exec(line);
    if (!match) throw problem('The release contains unsupported files or paths.');
    const [, hash, size, name] = match;
    const key = name.toLowerCase();
    bytes += Number(size);
    if (size > maxFile || bytes > 64 * 1024 * 1024 || seen.size >= 1024 || seen.has(key)
      || key.split('/').some(part => !part || part.endsWith('.') || ['.git', '.gitmodules', '.gitattributes'].includes(part) || isWindowsReservedName(part))) {
      throw problem('The release contains unsafe, duplicate or oversized files.');
    }
    seen.add(key);
    if (rootFiles.includes(name) || (!installed && launchers.includes(name)) || /^(?:src|scripts|assets)\//.test(name)) {
      files.set(name, hash);
    }
  }
  return files;
}

async function localHash(root, name) {
  const file = path.join(root, name);
  const details = await info(file);
  if (!details) return null;
  if (!details.isFile() || details.size > maxFile || await realpath(file) !== file) throw changed();
  const contents = await readFile(file);
  // Windows checkouts can use CRLF. Compare the canonical Git blob.
  const bytes = /\.(?:js|mjs|html|css|md|json|bat|ps1|command)$/.test(name)
    ? Buffer.from(contents.toString('utf8').replaceAll('\r\n', '\n')) : contents;
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

async function verifyFiles(root, files) {
  for (const [name, hash] of files) {
    if (await localHash(root, name) !== hash) throw changed();
  }
}

async function previousTree(stage, root, head, installed) {
  if (head) {
    if (await git(stage, 'merge-base', head, 'HEAD') !== head) throw changed();
    const files = await runtimeTree(stage, head, false);
    await verifyFiles(root, files);
    return files;
  }
  // A ZIP or installed macOS runtime has no .git. Match all managed files
  // against a real earlier main revision, never just the version string.
  const revisions = await git(stage, 'rev-list', '--first-parent', '--max-count=128', 'HEAD^');
  const hashes = new Map();
  for (const revision of revisions.split(/\s+/)) {
    const files = await runtimeTree(stage, revision, installed);
    if (!files.has('src/dashboardUpdater.mjs') || !rootFiles.every(name => files.has(name))) continue;
    let matches = true;
    for (const name of ['package.json', ...files.keys()]) {
      if (!hashes.has(name)) hashes.set(name, await localHash(root, name));
      if (hashes.get(name) !== files.get(name)) { matches = false; break; }
    }
    if (matches) return files;
  }
  throw changed();
}

async function validateStage(stage, files, expectedVersion) {
  if (!required.every(name => files.has(name))) throw problem('The staged dashboard is missing a required runtime file.');
  await verifyFiles(stage, files);
  const pkg = JSON.parse(await readFile(path.join(stage, 'package.json'), 'utf8'));
  if (version(pkg) !== expectedVersion) throw problem('The release version changed. Check again before updating.');
  const minimum = /^>=(\d+)$/.exec(pkg.engines?.node);
  if (!minimum || Number(minimum[1]) > Number(process.versions.node.split('.')[0])) {
    throw problem('Check the Node.js requirement for this release before updating.');
  }
  const html = await readFile(path.join(stage, 'index.html'), 'utf8');
  if (!html.includes('Repo Dashboard')) throw problem('The staged dashboard page is invalid.');
  const validator = fileURLToPath(new URL('../scripts/validate-dashboard.mjs', import.meta.url));
  try {
    await exec(process.execPath, ['--experimental-vm-modules', validator, JSON.stringify([...files.keys()])],
      { cwd: stage, env: cleanEnv(), windowsHide: true, timeout: 15000 });
  } catch (error) {
    const detail = files.has(error.stdout) ? ' in ' + error.stdout : '';
    throw problem('The staged runtime failed syntax validation' + detail + '.');
  }
}

async function ensureParents(root, name) {
  let folder = root;
  for (const part of name.split('/').slice(0, -1)) {
    folder = path.join(folder, part);
    const stat = await info(folder);
    if (stat && !stat.isDirectory()) throw changed();
    if (!stat) await mkdir(folder);
  }
}

async function snapshot(root, previous, installed, destination) {
  for (const name of [...previous.keys(), ...(installed ? [marker] : [])]) {
    await ensureParents(destination, name);
    await copyFile(path.join(root, name), path.join(destination, name), constants.COPYFILE_EXCL);
  }
  await verifyFiles(destination, previous);
}

// Keep the working directory in place (Windows launchers may hold it open).
// Only files from the old or reviewed runtime can change. The complete prior
// runtime stays runnable even if the process is interrupted during replacement.
async function installFiles({ root, stage, previous, next, backupPath, replace }) {
  const names = new Set([...previous.keys(), ...next.keys()]);
  names.delete('package.json');
  names.add('package.json'); // Publish the version last.
  const applied = [];
  try {
    for (const name of names) {
      if (previous.get(name) === next.get(name)) continue;
      const live = path.join(root, name);
      const source = path.join(stage, name);
      await ensureParents(root, name);
      if (previous.has(name)) {
        if (await localHash(root, name) !== previous.get(name)) throw changed();
        if (next.has(name)) await replace(source, live);
        else {
          await ensureParents(stage, name);
          await rename(live, source);
        }
      } else {
        // A new file must never overwrite an unrelated file.
        await link(source, live);
      }
      applied.push(name);
    }
    await verifyFiles(root, next);
  } catch (error) {
    let failed = false;
    for (const name of applied.reverse()) {
      try {
        if (await localHash(root, name) !== (next.get(name) ?? null)) throw changed();
        const live = path.join(root, name);
        if (!previous.has(name)) await rm(live);
        else await copyFile(path.join(backupPath, name), live);
      } catch { failed = true; }
    }
    if (failed) throw problem('Update stopped. Restore the previous dashboard from ' + backupPath + ' before relaunching.');
    throw error;
  }
}

async function advanceClone({ root, stage, head, revision }) {
  // Import objects from the already verified, isolated repository. Never
  // merge a subsequently moving origin/main or reset a development branch.
  await git(root, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', stage, 'HEAD:refs/remotes/origin/main');
  if (await cloneHead(root) !== head) throw changed();
  await git(root, 'merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', '--no-edit', revision);
}

async function apply({ root, review, fetchSource, replace }) {
  const installed = await info(path.join(root, marker));
  if (installed && (!installed.isFile() || installed.size > 256 ||
    (await readFile(path.join(root, marker), 'utf8')).trim() !== 'Repo Dashboard managed runtime')) throw changed();
  const parent = path.dirname(root);
  const lock = installed ? path.join(parent, '.repo-dashboard-install.lock') : root + '.update.lock';
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw problem('Another dashboard update is running or this installation is read-only. Check the installation folder.'); }
  let stage, backupPath, backupReady = false;
  try {
    const head = await cloneHead(root);
    if (head !== review.head || (head && installed)) throw changed();
    stage = await mkdtemp(path.join(parent, '.repo-dashboard-stage-'));
    await git(stage, 'init', '--quiet', '--template=');
    await fetchSource(stage);
    if (await git(stage, 'rev-parse', 'FETCH_HEAD') !== review.revision) {
      throw problem('GitHub main changed since your review. Check again before updating.');
    }
    const next = await runtimeTree(stage, review.revision, false);
    await git(stage, 'checkout', '--quiet', '--detach', '--no-recurse-submodules', review.revision);
    await validateStage(stage, next, review.latestVersion);
    if (installed) for (const name of launchers) next.delete(name);

    const previous = await previousTree(stage, root, head, Boolean(installed));
    for (const name of next.keys()) {
      if (!previous.has(name) && await info(path.join(root, name))) throw changed();
    }
    backupPath = await mkdtemp(path.join(parent, 'Repo Dashboard backup '));
    await snapshot(root, previous, installed, backupPath);
    backupReady = true;
    if (version(JSON.parse(await readFile(path.join(backupPath, 'package.json'), 'utf8'))) !== review.currentVersion) throw changed();
    if (await cloneHead(root) !== head) throw changed();
    if (head) await advanceClone({ root, stage, head, revision: review.revision });
    else await installFiles({ root, stage, previous, next, backupPath, replace });
    return { updated: true, restartRequired: true, backupPath,
      message: 'Dashboard updated to ' + review.latestVersion + '. Reopen the dashboard with your usual launcher.' };
  } catch (error) {
    const message = error.statusCode ? error.message : 'The update could not finish. Check file permissions and available disk space.';
    if (backupReady && !message.includes(backupPath)) throw problem(message + ' Previous dashboard backup: ' + backupPath);
    throw problem(message, error.statusCode);
  } finally {
    if (backupPath && !backupReady) await rm(backupPath, { recursive: true, force: true }).catch(() => {});
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    await rmdir(lock).catch(() => {});
  }
}

export function createDashboardUpdater({
  runtimeRoot = fileURLToPath(new URL('..', import.meta.url)),
  fetchImpl = globalThis.fetch, fetchSource = fetchOfficial, replace = rename
} = {}) {
  let review;
  let busy = false;

  async function request({ action, revision }) {
    if (busy) throw problem('A dashboard update check or installation is already running.');
    busy = true;
    try {
      const root = await realpath(runtimeRoot);
      const currentVersion = version(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')));
      if (action === 'check') {
        review = null;
        const { commit } = await metadata(fetchImpl, '/branches/main', 'application/vnd.github+json');
        if (typeof commit?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(commit.sha)) throw problem('GitHub returned an invalid dashboard revision.', 502);
        const pkg = await metadata(fetchImpl, '/contents/package.json?ref=' + commit.sha, 'application/vnd.github.raw+json');
        const latestVersion = version(pkg);
        const available = newer(latestVersion, currentVersion);
        if (available) {
          const head = await cloneHead(root);
          review = { revision: commit.sha, latestVersion, currentVersion, head, expires: Date.now() + 15 * 60 * 1000 };
        }
        return { available, currentVersion, latestVersion, revision: commit.sha,
          summary: String(commit.commit?.message || '').slice(0, 500), url: repository + '/commit/' + commit.sha,
          message: available ? 'A newer dashboard version is available.' : 'No newer dashboard version is available on GitHub main.' };
      }
      if (action !== 'apply') throw problem('Choose check or apply for the dashboard update.', 400);
      const approved = review;
      if (!approved || approved.revision !== revision || approved.currentVersion !== currentVersion || Date.now() > approved.expires) {
        throw problem('Check and review the current GitHub update before applying it.');
      }
      review = null;
      return await apply({ root, review: approved, fetchSource, replace });
    } finally { busy = false; }
  }
  return { request };
}
