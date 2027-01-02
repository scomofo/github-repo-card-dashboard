import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createProjectInstaller, ProjectInstallError, withoutDashboardPort } from './projectInstall.mjs';
import { writeDiagnosticLog } from './diagnostics.mjs';
import { dashboardProjectsRoot, isWindowsReservedName } from './platformPaths.mjs';
const ACTIONS = new Set(['clone', 'update', 'open', 'terminal', 'install', 'update-app', 'launch', 'stash', 'stash-pop', 'fix', 'repair-lockfile']);
const LOG_TAIL_BYTES = 64 * 1024;
// Conventional favicon/logo locations, checked in order. SVG first: it scales
// cleanly to card size. Only these relative paths are ever served as icons.
const ICON_CANDIDATES = [
  'public/favicon.svg', 'public/favicon.png', 'public/favicon.ico',
  'favicon.svg', 'favicon.png', 'favicon.ico',
  'public/app-icon.png', 'app-icon.png',
  'public/icon.svg', 'public/icon.png', 'icon.svg', 'icon.png',
  'public/logo.svg', 'public/logo.png', 'logo.svg', 'logo.png',
  'public/apple-touch-icon.png', 'apple-touch-icon.png'
];
const ICON_CONTENT_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const ICON_MAX_BYTES = 512 * 1024;

function execBounded(file, args, options) {
  return new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    const sizes = { stdout: 0, stderr: 0 };
    let failure;
    let settled = false;
    const child = spawn(file, args, {
      cwd: options.cwd, env: options.env, windowsHide: options.windowsHide,
      detached: process.platform !== 'win32', shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // If a process group has already exited or is unavailable, still stop
        // the direct child. POSIX detached groups include SSH/helper children.
        try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
      }
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = {
        stdout: Buffer.concat(stdout).toString(options.encoding || 'utf8'),
        stderr: Buffer.concat(stderr).toString(options.encoding || 'utf8'),
      };
      if (error) {
        stop();
        error.stderr = output.stderr;
        reject(error);
      } else resolve(output);
    };
    const abort = (error) => {
      failure ||= error;
      stop();
      // A descendant can inherit a pipe, or deliberately detach itself. Closing
      // our streams ensures it cannot keep the action waiting after Git exits.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const collect = (name, chunks, chunk) => {
      if (failure) return;
      const remaining = options.maxBuffer - sizes[name];
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        abort(Object.assign(new Error('Git output exceeded its limit.'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
      } else {
        sizes[name] += chunk.length;
        chunks.push(chunk);
      }
    };
    child.stdout.on('data', (chunk) => collect('stdout', stdout, chunk));
    child.stderr.on('data', (chunk) => collect('stderr', stderr, chunk));
    child.once('error', (error) => finish(failure || error));
    child.once('close', (code, signal) => {
      finish(failure || (code === 0 ? null : Object.assign(new Error('Git exited unsuccessfully.'), { code, signal })));
    });
    const timer = setTimeout(() => {
      abort(Object.assign(new Error('Git operation timed out.'), { code: 'ETIMEDOUT' }));
    }, options.timeout);
    timer.unref();
  });
}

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

export function validateFullName(value) {
  if (typeof value !== 'string' || value.length > 140) {
    throw new LocalRepoError('Choose a repository using its GitHub owner/name.', 400);
  }
  const parts = value.split('/');
  const [owner, name] = parts;
  if (parts.length !== 2 || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner)
    || !/^[a-z\d_.-]{1,100}$/i.test(name) || name === '.' || name === '..' || name.toLowerCase() === '.git'
    || isWindowsReservedName(name)) {
    throw new LocalRepoError('Choose a repository using its GitHub owner/name.', 400);
  }
  return value;
}

/** How to open a repository folder or terminal on this computer. Returns null
 * where the dashboard has no supported opener. `platform` override exists for tests. */
export function desktopTarget(action, directory, platform = process.platform) {
  if (action !== 'open' && action !== 'terminal') return null;
  if (platform === 'darwin') {
    return action === 'terminal'
      ? { file: '/usr/bin/open', args: ['-a', 'Terminal', directory] }
      : { file: '/usr/bin/open', args: [directory] };
  }
  if (platform === 'win32') {
    if (action === 'open') return { file: 'explorer.exe', args: [directory] };
    // Open a new console window rooted at the checkout; cmd /k keeps it open.
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', '/d', directory, 'cmd', '/k'] };
  }
  return null;
}

function githubName(url) {
  const scp = /^git@github\.com:([a-z\d_.-]+\/[a-z\d_.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (scp) return scp[1].toLowerCase();
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'github.com' || parsed.port || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.protocol === 'https:' && parsed.username) return null;
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'ssh:' && parsed.username === 'git')) return null;
    const match = /^\/([a-z\d_.-]+\/[a-z\d_.-]+?)(?:\.git)?\/?$/i.exec(parsed.pathname);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

async function existingDirectory(directory) {
  try {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new LocalRepoError('This location is a symlink or is not a folder. Choose a regular repository folder.');
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const FAILURE_STAGES = Object.freeze({
  'git-version': 'checking Git',
  'remote-url': 'checking the clone URL',
  clone: 'downloading source',
  fetch: 'fetching source updates',
  merge: 'applying source updates',
  status: 'inspecting local changes',
  config: 'reading repository configuration',
  origin: 'checking repository origin',
  revision: 'inspecting repository history',
  stash: 'stashing local changes',
  rebase: 'rebasing local commits onto the remote branch',
  checkout: 'switching branches',
  'local-files': 'accessing local repository files',
  install: 'preparing app installation',
  launch: 'opening the app launcher',
});

function gitStage(args) {
  return ({ '--version': 'git-version', 'ls-remote': 'remote-url', clone: 'clone', fetch: 'fetch', merge: 'merge',
    status: 'status', config: 'config', remote: 'origin', 'rev-parse': 'revision', stash: 'stash',
    rebase: 'rebase', checkout: 'checkout', switch: 'checkout', branch: 'checkout' })[args[0]] || 'local-files';
}

/** Classify untrusted subprocess diagnostics without exposing their content.
 * Error.cause is intentionally nonenumerable: internal diagnostic logging can
 * inspect it, but JSON serialization only includes the safe metadata below. */
export function classifyLocalRepoFailure(error, { stage = 'local-files', gitProcess = false } = {}) {
  if (error instanceof LocalRepoError) return error;
  if (!Object.hasOwn(FAILURE_STAGES, stage)) stage = 'local-files';
  const exitCode = Number.isInteger(error?.code) && error.code >= 0 && error.code <= 255 ? error.code : undefined;
  const fail = (reasonCode, message, statusCode = 502) => new LocalRepoError(
    `${message} (While ${FAILURE_STAGES[stage]}${exitCode === undefined ? '' : `; exit ${exitCode}`}.)`,
    statusCode, { cause: error, reasonCode, stage, exitCode },
  );
  const diagnostic = typeof error?.stderr === 'string' ? error.stderr : '';
  if (error?.code === 'ENOENT') return gitProcess
    ? fail('git-unavailable', 'Git is unavailable. Install the macOS Command Line Tools with xcode-select --install, then reopen the dashboard.', 503)
    : fail('file-missing', 'A required local file or folder is missing. Open the repository in Finder and retry installation.', 409);
  if (['EACCES', 'EPERM'].includes(error?.code)) return fail('filesystem-permission', 'macOS denied access to a required file or folder. Check the repository and dashboard folders’ permissions, then retry.', 403);
  if (error?.code === 'ENOSPC' || /no space left on device|disk quota exceeded/i.test(diagnostic)) return fail('disk-full', 'There is not enough writable disk space. Free space on the volume containing your repositories, then retry.', 507);
  if (error?.code === 'EROFS' || /read-only file system/i.test(diagnostic)) return fail('filesystem-readonly', 'The repository location is on a read-only volume. Move it to a writable local folder before retrying.', 409);
  if (error?.code === 'ELOOP' || /too many levels of symbolic links/i.test(diagnostic)) return fail('filesystem-symlink', 'A required local path contains an unsupported symbolic link or link loop. Inspect the repository and its Git metadata in Finder or Terminal.', 409);
  if (error?.killed || error?.code === 'ETIMEDOUT') return fail('timeout', 'The operation timed out. Check your connection and retry; large repositories may need to be downloaded in Terminal.', 504);
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return fail('output-limit', 'Git produced more diagnostic output than the dashboard can capture. Open the repository in Terminal to inspect the operation.', 502);
  // Inspect diagnostics for classification only. Never return subprocess output, command lines,
  // or credential helper output: those can contain private URLs or credentials.
  if (/could not resolve (?:host|proxy)|name or service not known|nodename nor servname provided/i.test(diagnostic)) return fail('network-dns', 'Git could not resolve GitHub or your proxy. Check your internet, VPN, proxy, and DNS settings, then retry.');
  if (/SSL certificate problem|server certificate verification failed|certificate verify failed|unable to get local issuer certificate|SSL peer certificate|TLS certificate/i.test(diagnostic)) return fail('network-certificate', 'Git could not verify the network connection’s certificate. Check your system clock and trusted certificate or proxy settings, then retry. Keep certificate verification enabled.');
  if (/redirect|requested URL returned error: 30[1278]/i.test(diagnostic)) return fail('network-redirect', 'GitHub or your network redirected the clone or update request. Check the repository URL and your VPN or proxy settings before retrying.');
  if (/smudge filter .*failed|filter-process.*failed|external filter .*failed|git-lfs.*(?:not found|failed)|error downloading object/i.test(diagnostic)) return fail('git-filter', 'Git could not download or check out a file managed by Git LFS or another configured filter. Check Git LFS or filter setup in Terminal, then retry.');
  if (/unable to create .*\.lock.*file exists|another git process seems to be running|cannot lock ref|index\.lock.*file exists/i.test(diagnostic)) return fail('git-lock', 'Git could not acquire a repository lock. Finish other Git operations, then retry. If none are running, inspect the lock in Terminal before removing it.', 409);
  if (/unknown (?:option|switch)|unrecognized (?:option|argument)|unsupported (?:option|switch)/i.test(diagnostic)) return fail('git-version', 'Your Git version does not support an option required by the dashboard. Update Git or the macOS Command Line Tools, reopen the dashboard, and retry.', 503);
  if (/(?:could not create|cannot create|unable to create|unable to open|cannot open|unable to access|cannot access|could not open|could not write|unable to write|cannot mkdir)[^\n]*(?:permission denied|operation not permitted)|insufficient permission for adding an object/i.test(diagnostic)) return fail('filesystem-permission', 'Git could not write or access required local files. Check repository folder permissions and macOS privacy permissions, then retry.', 403);
  if (/authentication failed|could not read username|permission denied|repository not found|terminal prompts disabled|requested URL returned error: 40[13]/i.test(diagnostic)) {
    return fail('git-auth', 'Git could not access this repository. Sign in to Git using GitHub CLI (gh auth login, then gh auth setup-git) or your macOS Git credential helper, then retry. The dashboard token is used for GitHub data; local Git uses your Git credentials.', 403);
  }
  if (/could not resolve|failed to connect|could not connect|connection (?:reset|refused|closed|timed out)|network is unreachable|RPC failed|early EOF|unexpected disconnect|HTTP\/2.*(?:error|closed)|TLS connection|SSL_ERROR_SYSCALL|requested URL returned error: 5\d\d|remote end hung up unexpectedly/i.test(diagnostic)) return fail('network-transport', 'The Git transfer failed or was interrupted. Check your internet, VPN, and proxy connection, then retry.');
  if (/would be overwritten by merge|untracked working tree files/i.test(diagnostic)) {
    return fail('local-overlap', 'Incoming changes overlap local files, including ignored files. Your files were preserved. Move or commit them in Terminal before updating.', 409);
  }
  if (/not possible to fast-forward/i.test(diagnostic)) {
    return fail('non-fast-forward', 'The branch cannot be fast-forwarded. Your local commits were preserved; resolve the history in Terminal.', 409);
  }
  return fail('unknown', 'The operation could not be completed. Open the repository in Terminal to inspect it before retrying.');
}

/** Local Git operations only. remoteUrlForTests is an in-process integration-test seam,
 * never an HTTP input. Browser tokens deliberately do not enter Git subprocesses. */
export function createLocalRepoManager({
  root = process.env.REPO_DASHBOARD_ROOT || path.join(homedir(), 'Developer', 'GitHub'),
  cacheTtlMs = 1500,
  timeoutMs = 120_000,
  platform = process.platform,
  remoteUrlForTests,
  projectInstaller = createProjectInstaller({ platform }),
  diagnosticsRoot = dashboardProjectsRoot(platform, process.env),
} = {}) {
  const repoRoot = path.resolve(root);
  const logsRoot = path.resolve(diagnosticsRoot);
  const locks = new Set();
  const cache = new Map();
  let gitCheck;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_OPTIONAL_LOCKS: '0',
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=15',
    LC_ALL: 'C',
  });
  const gitOptions = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', '-c', 'http.followRedirects=false',
    '-c', 'protocol.ext.allow=never', '-c', `protocol.file.allow=${remoteUrlForTests ? 'always' : 'never'}`,
  ];

  async function git(args, cwd, { allowedFailure = false } = {}) {
    try {
      const result = await execBounded('git', [...gitOptions, ...args], {
        cwd, env, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
      });
      return result.stdout.trim();
    } catch (error) {
      if (allowedFailure && error.code === 1) return null;
      throw classifyLocalRepoFailure(error, { stage: gitStage(args), gitProcess: true });
    }
  }

  async function gitAvailable() {
    if (!gitCheck || Date.now() - gitCheck.at > 30_000) {
      try {
        await git(['--version']);
        gitCheck = { at: Date.now(), value: true };
      } catch (error) {
        gitCheck = { at: Date.now(), value: false, error };
      }
    }
    return gitCheck.value;
  }

  function repoPath(fullName) {
    return path.join(repoRoot, ...fullName.split('/'));
  }

  async function locationExists(fullName) {
    if (!await existingDirectory(repoRoot)) return false;
    if (!await existingDirectory(path.dirname(repoPath(fullName)))) return false;
    return existingDirectory(repoPath(fullName));
  }

  async function verifyRepository(fullName) {
    const directory = repoPath(fullName);
    if (!await locationExists(fullName)) throw new LocalRepoError('Install this repository first.', 404);
    if (!await existingDirectory(path.join(directory, '.git'))) {
      throw new LocalRepoError('This folder is not a standalone Git checkout. Move it aside or use Terminal to inspect it.');
    }
    const actual = await realpath(directory);
    const top = await git(['rev-parse', '--show-toplevel'], directory);
    if (await realpath(top) !== actual) throw new LocalRepoError('This folder belongs to a different Git checkout.');
    const common = await git(['rev-parse', '--git-common-dir'], directory);
    if (await realpath(path.resolve(directory, common)) !== await realpath(path.join(directory, '.git'))) {
      throw new LocalRepoError('This checkout shares Git metadata outside its folder. Manage it in Terminal.');
    }
    const configured = await git(['config', '--get-all', 'remote.origin.url'], directory, { allowedFailure: true });
    const resolved = await git(['remote', 'get-url', '--all', 'origin'], directory).catch(() => null);
    const expected = remoteUrlForTests?.(fullName);
    const matches = (value) => value && !value.includes('\n') && (expected ? value === expected : githubName(value) === fullName.toLowerCase());
    if (!matches(configured) || !matches(resolved)) {
      throw new LocalRepoError('The folder’s origin does not match this GitHub repository. Correct its origin in Terminal before updating.');
    }
    return directory;
  }

  /** Project's own app icon: the first favicon/logo candidate that is a real,
   * reasonably-sized file. Symlinks are never followed. */
  async function findProjectIcon(directory) {
    for (const candidate of ICON_CANDIDATES) {
      const file = path.join(directory, candidate);
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (info.size === 0 || info.size > ICON_MAX_BYTES) continue;
        return candidate;
      } catch { /* Try the next candidate. */ }
    }
    return null;
  }

  async function inspect(fullName) {
    const base = { fullName, path: repoPath(fullName), installed: false, state: 'not-installed', branch: null, dirty: false, detached: false, stashCount: 0, nestedRepos: [], ahead: 0, behind: 0, project: null, icon: false, message: 'Source has not been downloaded to this computer.' };
    try {
      if (!await locationExists(fullName)) return base;
      base.installed = true;
      const directory = await verifyRepository(fullName);
      base.icon = (await findProjectIcon(directory)) !== null;
      try { base.project = await projectInstaller.describe({ directory, fullName }); }
      catch (error) {
        base.project = { kind: 'unsupported', supported: false, ready: false,
          message: error instanceof ProjectInstallError ? error.message : 'Project setup could not be inspected. Check the project README.' };
      }
      const output = await git(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z'], directory);
      const records = output.split('\0').filter(Boolean);
      const header = (name) => records.find((record) => record.startsWith(`# branch.${name} `))?.slice(name.length + 10);
      const head = header('head');
      base.branch = head === '(detached)' ? null : head || null;
      base.detached = head === '(detached)';
      // An untracked folder that is itself a Git checkout (a repo cloned
      // inside another repo) can never be stashed and is not this repo's
      // dirty work; it does not block updates or fixes.
      const changes = [];
      for (const record of records) {
        if (record.startsWith('# ')) continue;
        if (record.startsWith('? ') && record.endsWith('/')) {
          const nested = record.slice(2, -1);
          if (!nested.includes('..') && await lstat(path.join(directory, nested, '.git')).then(() => true, () => false)) {
            base.nestedRepos.push(nested);
            continue;
          }
        }
        changes.push(record);
      }
      base.dirty = changes.length > 0;
      const stashes = await git(['stash', 'list'], directory, { allowedFailure: true });
      base.stashCount = stashes ? stashes.split('\n').filter(Boolean).length : 0;
      const counts = /^\+(\d+) -(\d+)$/.exec(header('ab') || '');
      if (counts) { base.ahead = Number(counts[1]); base.behind = Number(counts[2]); }
      if (head === '(detached)') return { ...base, state: 'blocked', message: 'Detached HEAD. Use Fix to return to the default branch (local work is preserved on a rescue branch first).' };
      if (header('oid') === '(initial)') return { ...base, state: 'blocked', message: 'This repository has no local commits yet. Create or fetch its first branch in Terminal.' };
      if (base.dirty) return { ...base, state: 'dirty', message: 'Local changes or untracked files need attention. Use Fix to stash, update, and restore them automatically.' };
      await upstream(directory, base.branch);
      if (base.ahead && base.behind) return { ...base, state: 'diverged', message: 'Local and remote history have diverged. Use Fix to rebase your commits onto the remote branch (a backup branch is created first).' };
      if (base.behind) return { ...base, state: 'behind', message: `${base.behind} incoming commit${base.behind === 1 ? '' : 's'} in the last fetched Git data.` };
      if (base.ahead) return { ...base, state: 'ahead', message: `${base.ahead} local commit${base.ahead === 1 ? '' : 's'} preserved. Update can check for incoming changes.` };
      return { ...base, state: 'ready', message: 'Clean checkout. Update checks GitHub for new commits.' };
    } catch (error) {
      return { ...base, state: 'blocked', message: error instanceof LocalRepoError ? error.message : 'This repository folder could not be inspected. Check its permissions in Terminal.' };
    }
  }

  async function upstream(directory, branch) {
    if (!branch) throw new LocalRepoError('Select a branch in Terminal before updating.');
    const remote = await git(['config', '--get', `branch.${branch}.remote`], directory, { allowedFailure: true });
    const merge = await git(['config', '--get', `branch.${branch}.merge`], directory, { allowedFailure: true });
    if (remote !== 'origin' || !merge?.startsWith('refs/heads/') || merge.includes('\n')) {
      throw new LocalRepoError('This branch must track a branch on origin. Configure its upstream in Terminal before updating.');
    }
    const tracking = `refs/remotes/origin/${merge.slice('refs/heads/'.length)}`;
    const resolved = await git(['rev-parse', '--symbolic-full-name', '@{upstream}'], directory).catch(() => null);
    if (resolved !== tracking) throw new LocalRepoError('The branch’s upstream is missing or does not match origin. Fix its tracking branch in Terminal.');
    return { tracking, remoteRef: merge };
  }

  async function status(fullNames) {
    if (!Array.isArray(fullNames) || fullNames.length > 1000) throw new LocalRepoError('Provide up to 1,000 GitHub repository names.', 400);
    const names = [...new Set(fullNames.map(validateFullName))];
    const available = await gitAvailable();
    const repos = new Array(names.length);
    // Entries for repositories that are no longer requested would otherwise
    // accumulate forever; drop expired ones before scanning.
    const now = Date.now();
    for (const [key, entry] of cache) {
      if (now - entry.at >= cacheTtlMs) cache.delete(key);
    }
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, names.length) }, async () => {
      for (;;) {
        const current = index++;
        if (current >= names.length) return;
        const name = names[current];
        const cached = cache.get(name.toLowerCase());
        if (cached && Date.now() - cached.at < cacheTtlMs) repos[current] = cached.value;
        else {
          repos[current] = await inspect(name);
          cache.set(name.toLowerCase(), { at: Date.now(), value: repos[current] });
        }
      }
    }));
    return { root: repoRoot, gitAvailable: available, repos };
  }

  async function cloneRepository(fullName) {
    const directory = repoPath(fullName);
    // Never reuse even an empty existing folder: it may contain the user’s work.
    if (await locationExists(fullName)) throw new LocalRepoError('This folder already exists. Open it or move it aside before downloading.');
    await mkdir(repoRoot, { recursive: true });
    await existingDirectory(repoRoot);
    await mkdir(path.dirname(directory), { recursive: true });
    await existingDirectory(path.dirname(directory));
    if (await locationExists(fullName)) throw new LocalRepoError('This folder already exists. Open it or move it aside before downloading.');
    const remote = remoteUrlForTests ? remoteUrlForTests(fullName) : `https://github.com/${fullName}.git`;
    const resolved = await git(['ls-remote', '--get-url', remote], repoRoot);
    if (remoteUrlForTests ? resolved !== remote : githubName(resolved) !== fullName.toLowerCase()) {
      throw new LocalRepoError('Your Git configuration rewrites this repository to a different host or repository. Correct the URL rewrite in Terminal before downloading.');
    }
    await git(['clone', '--no-recurse-submodules', '--origin', 'origin', '--template=', '--', remote, directory], repoRoot);
    await verifyRepository(fullName);
    return `Downloaded ${fullName}. Source-only download does not install app dependencies.`;
  }

  async function updateRepository(fullName) {
    const directory = await verifyRepository(fullName);
    const before = await inspect(fullName);
    if (before.dirty || before.state === 'blocked' || before.state === 'diverged') throw new LocalRepoError(before.message);
    const target = await upstream(directory, before.branch);
    // Only the tracked origin branch is fetched. Preserve local work and ignore
    // repository settings that would stash, squash or execute Git hooks.
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--upload-pack=git-upload-pack', 'origin', `+${target.remoteRef}:${target.tracking}`], directory);
    const afterFetch = await inspect(fullName);
    if (afterFetch.dirty || afterFetch.state === 'blocked' || afterFetch.state === 'diverged' || afterFetch.branch !== before.branch) {
      throw new LocalRepoError(afterFetch.branch !== before.branch ? 'The checked-out branch changed during the update. Retry after finishing your Terminal operation.' : afterFetch.message);
    }
    await git(['merge', '--ff-only', '--no-edit', '--no-autostash', '--no-squash', '--no-overwrite-ignore', target.tracking], directory);
    return afterFetch.behind ? `Updated ${fullName} with a fast-forward. Your local work was preserved.` : `${fullName} is up to date with its tracked branch. Local commits were preserved.`;
  }

  async function stashRepository(fullName) {
    const directory = await verifyRepository(fullName);
    const before = await inspect(fullName);
    // A detached HEAD is blocked for updates, but stashing its dirty work is
    // exactly how the automatic fix gets it back onto a branch.
    if (before.state === 'blocked' && !before.detached) throw new LocalRepoError(before.message);
    if (!before.dirty) throw new LocalRepoError('No local changes to stash. The checkout is already clean.', 409);
    // --include-untracked matches the dashboard's dirty definition (tracked
    // edits + untracked files). The message timestamps the stash so repeated
    // stashes are distinguishable in `git stash list`.
    const stashBefore = before.stashCount || 0;
    const pushStash = async () => {
      try {
        await git(['stash', 'push', '--include-untracked', '--message', `Repo Dashboard stash ${new Date().toISOString()}`], directory);
      } catch (error) {
        // Nothing stashable (for example only nested checkouts remain) is
        // not a failure; the inspect below decides whether we are clean.
        const diagnostic = error.cause?.stderr || '';
        if (/no local changes/i.test(diagnostic)) return;
        // Name Git's actual reason (first line only) instead of a generic
        // failure, so the next step is obvious without opening a terminal.
        const reason = diagnostic.split('\n').map((line) => line.trim()).find(Boolean);
        if (reason) {
          throw new LocalRepoError(`Stashing local changes failed: ${reason.replace(/^error:\s*/i, '')}`, 409, { cause: error });
        }
        throw error;
      }
    };
    await pushStash();
    let after = await inspect(fullName);
    if (after.dirty) {
      // Some leftovers (for example a second wave of untracked files exposed
      // by the first stash) clear with one more push.
      await pushStash();
      after = await inspect(fullName);
    }
    if (after.dirty) {
      const remaining = await git(['status', '--porcelain', '--untracked-files=normal'], directory, { allowedFailure: true });
      const paths = (remaining || '').split('\n').filter(Boolean).slice(0, 5)
        .map((line) => line.slice(3)).join(', ');
      // Roll back the stashes this attempt created so repeated fix attempts
      // do not pile up stash entries; the checkout returns to how it was.
      for (let created = (after.stashCount || 0) - stashBefore; created > 0; created--) {
        await git(['stash', 'pop', 'stash@{0}'], directory, { allowedFailure: true });
      }
      throw new LocalRepoError(
        `Stash did not clear all local changes${paths ? ` (remaining: ${paths})` : ''}. These are usually nested Git repositories, submodules, or files Git is configured to skip; inspect them in Terminal. The checkout was left as it was.`,
        409);
    }
    return `Stashed local changes in ${fullName}. Restore them with the Restore stash button, or 'git stash pop' in Terminal.`;
  }

  async function stashPopRepository(fullName) {
    const directory = await verifyRepository(fullName);
    const list = await git(['stash', 'list', '--format=%gd %s'], directory, { allowedFailure: true });
    const entries = (list || '').split('\n').filter(Boolean);
    if (!entries.length) throw new LocalRepoError('No stashed changes to restore.', 409);
    // Prefer the newest dashboard stash; fall back to the newest stash overall.
    const entry = entries.find((line) => line.includes('Repo Dashboard stash')) || entries[0];
    const ref = entry.split(' ')[0];
    try {
      await git(['stash', 'pop', ref], directory);
    } catch (error) {
      // A conflicting pop keeps the stash entry, so nothing is lost.
      throw new LocalRepoError('Restoring the stash hit conflicts with the current checkout. The stash was kept; resolve the conflicted files in Terminal, then drop the stash when done.', 409, { cause: error });
    }
    return `Restored stashed changes in ${fullName}.`;
  }

  async function fetchUpstream(directory, branch) {
    const target = await upstream(directory, branch);
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--upload-pack=git-upload-pack', 'origin', `+${target.remoteRef}:${target.tracking}`], directory);
    return target;
  }

  /** Rebase local commits onto the fetched upstream. A timestamped backup
   * branch always points at the pre-rebase tip, and a conflicting rebase is
   * aborted so the checkout returns exactly to its previous state. */
  async function rebaseOntoUpstream(fullName, directory, branch, tracking) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backup = `dashboard/backup-${branch.replace(/[^a-z\d._/-]/gi, '-')}-${stamp}`;
    await git(['branch', backup, 'HEAD'], directory);
    try {
      await git(['rebase', '--no-autostash', tracking], directory);
    } catch (error) {
      await git(['rebase', '--abort'], directory, { allowedFailure: true });
      throw new LocalRepoError(
        `Automatic rebase of ${fullName} hit conflicts, so it was aborted and nothing changed. Your commits are preserved on branch ${branch} and backup ${backup}; resolve the rebase in Terminal.`,
        409, { cause: error });
    }
    return backup;
  }

  async function defaultBranch(directory) {
    const head = await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], directory, { allowedFailure: true });
    const name = head?.replace('refs/remotes/origin/', '');
    if (name && !name.includes('\n')) return name;
    for (const candidate of ['main', 'master']) {
      if (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], directory, { allowedFailure: true })) return candidate;
    }
    return null;
  }

  /** One safe automatic fix pass for a checkout, whatever state it is in:
   * detached HEAD returns to the default branch (rescue branch first when
   * there is anything to lose), dirty work is stashed, updated and restored,
   * diverged history is rebased with a backup branch, and a clean checkout
   * fast-forwards. Anything that cannot be done safely stops with the
   * checkout preserved and a message saying what remains. */
  async function fixRepository(fullName) {
    const directory = await verifyRepository(fullName);
    const steps = [];
    let current = await inspect(fullName);

    if (current.detached) {
      const target = await defaultBranch(directory);
      if (!target) throw new LocalRepoError('Detached HEAD, and the default branch could not be determined. Select a branch in Terminal.');
      const head = await git(['rev-parse', 'HEAD'], directory);
      const onDefault = await git(['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${target}`], directory, { allowedFailure: true }) !== null
        || head === await git(['rev-parse', `refs/remotes/origin/${target}`], directory, { allowedFailure: true });
      if (current.dirty || !onDefault) {
        const rescue = `dashboard/rescue-${head.slice(0, 7)}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
        await git(['branch', rescue, 'HEAD'], directory);
        steps.push(`preserved the detached state on ${rescue}`);
      }
      if (current.dirty) {
        await stashRepository(fullName);
        steps.push('stashed local changes');
      }
      await git(['checkout', target], directory);
      steps.push(`returned to ${target}`);
      current = await inspect(fullName);
      if (steps.includes('stashed local changes')) {
        try {
          await stashPopRepository(fullName);
          steps.push('restored local changes');
        } catch (error) {
          return `Fixed ${fullName}: ${steps.join(', ')}. Restoring the stash needs attention: ${error.message}`;
        }
        current = await inspect(fullName);
      }
    }

    if (current.state === 'blocked') throw new LocalRepoError(current.message);

    let stashed = false;
    if (current.dirty) {
      await stashRepository(fullName);
      stashed = true;
      steps.push('stashed local changes');
      current = await inspect(fullName);
    }

    try {
      if (!current.branch) throw new LocalRepoError(current.message);
      const target = await fetchUpstream(directory, current.branch);
      current = await inspect(fullName);
      if (current.ahead && current.behind) {
        const backup = await rebaseOntoUpstream(fullName, directory, current.branch, target.tracking);
        steps.push(`rebased ${current.ahead} local commit${current.ahead === 1 ? '' : 's'} onto origin/${current.branch} (backup: ${backup})`);
      } else if (current.behind) {
        await git(['merge', '--ff-only', '--no-edit', '--no-autostash', '--no-squash', '--no-overwrite-ignore', target.tracking], directory);
        steps.push(`fast-forwarded ${current.behind} commit${current.behind === 1 ? '' : 's'}`);
      } else {
        steps.push(current.ahead ? 'already up to date; local commits preserved' : 'already up to date');
      }
    } catch (error) {
      if (stashed) {
        // Put the user's work back before reporting the failure.
        await stashPopRepository(fullName).catch(() => {});
      }
      throw error;
    }

    if (stashed) {
      try {
        await stashPopRepository(fullName);
        steps.push('restored local changes');
      } catch (error) {
        return `Fixed ${fullName}: ${steps.join(', ')}. Restoring the stash needs attention: ${error.message}`;
      }
    }
    return `Fixed ${fullName}: ${steps.join(', ')}.`;
  }

  async function excludeGeneratedDependencies(directory) {
    // Keep generated dependencies out of Git status without editing .gitignore
    // or hiding any tracked files. Refuse symlinked Git metadata destinations.
    const info = path.join(directory, '.git', 'info');
    if (!await existingDirectory(info)) await mkdir(info);
    const handle = await open(path.join(info, 'exclude'), constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o644);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new LocalRepoError('Git’s local exclude file needs attention before installing dependencies.');
      const current = await handle.readFile('utf8');
      if (!current.split(/\r?\n/).includes('/node_modules/')) {
        await handle.write('\n# Repo Dashboard generated dependencies\n/node_modules/\n');
      }
    } finally { await handle.close(); }
  }

  async function installProject(fullName) {
    const directory = await verifyRepository(fullName);
    const project = await projectInstaller.describe({ directory, fullName });
    if (!project.supported) {
      const detail = (project.message || 'This project needs manual setup; open its README.')
        .replace(/^Source (?:is )?downloaded(?:,\s*but|[.,])?\s*/i, '').replace(/^./, (first) => first.toUpperCase());
      throw new ProjectInstallError(`Source downloaded. ${detail}`, 422);
    }
    if (project.kind === 'node') await excludeGeneratedDependencies(directory);
    return projectInstaller.install({ directory, fullName });
  }

  async function runAction({ fullName, action } = {}) {
    validateFullName(fullName);
    if (!ACTIONS.has(action)) throw new LocalRepoError('Choose install, update app, launch, download source, update source, fix, stash, restore stash, repair lockfile, Finder, or Terminal.', 400);
    const key = fullName.toLowerCase();
    if (locks.has(key)) throw new LocalRepoError('An operation is already running for this repository. Wait for it to finish.');
    locks.add(key);
    cache.delete(key);
    let stage = 'local-files';
    try {
      if (!await gitAvailable()) throw gitCheck.error;
      const directory = repoPath(fullName);
      let message;
      if (action === 'install') {
        if (!await locationExists(fullName)) await cloneRepository(fullName);
        stage = 'install';
        const project = await installProject(fullName);
        message = project.message || `Installed ${fullName}. Its app launcher is ready.`;
      } else if (action === 'update-app') {
        const updated = await updateRepository(fullName);
        stage = 'install';
        try {
          const project = await installProject(fullName);
          message = `${updated} ${project.message || 'App dependencies and launcher are ready.'}`;
        } catch (error) {
          if (error instanceof ProjectInstallError) error.message = `Source update completed. App setup did not finish: ${error.message}`;
          throw error;
        }
      } else if (action === 'launch') {
        await verifyRepository(fullName);
        stage = 'launch';
        const result = await projectInstaller.launch({ directory, fullName });
        message = result.message || `Opened the launcher for ${fullName}.`;
      } else if (action === 'clone') {
        message = await cloneRepository(fullName);
      } else if (action === 'update') {
        message = await updateRepository(fullName);
      } else if (action === 'stash') {
        stage = 'stash';
        message = await stashRepository(fullName);
      } else if (action === 'stash-pop') {
        stage = 'stash';
        message = await stashPopRepository(fullName);
      } else if (action === 'fix') {
        stage = 'rebase';
        message = await fixRepository(fullName);
      } else if (action === 'repair-lockfile') {
        await verifyRepository(fullName);
        stage = 'install';
        const repaired = await projectInstaller.repairLockfile({ directory, fullName });
        message = repaired.message;
      } else {
        await verifyRepository(fullName);
        const target = desktopTarget(action, directory, platform);
        if (!target) throw new LocalRepoError('Opening the folder or a terminal is available when this dashboard runs on macOS or Windows.', 400);
        const openerName = platform === 'win32'
          ? (action === 'terminal' ? 'Command Prompt' : 'Explorer')
          : (action === 'terminal' ? 'Terminal' : 'Finder');
        try { await execBounded(target.file, target.args, { timeout: 10_000, maxBuffer: 64 * 1024, env: withoutDashboardPort(env) }); }
        catch { throw new LocalRepoError(`${openerName} could not open this folder. Open the displayed repository path manually.`, 502); }
        message = `Opened ${fullName} in ${openerName}.`;
      }
      cache.delete(key);
      return { message, repo: await inspect(fullName) };
    } catch (error) {
      const failure = error instanceof LocalRepoError || error instanceof ProjectInstallError ? error : classifyLocalRepoFailure(error, { stage });
      if (failure instanceof LocalRepoError && failure.cause) {
        // Keep detailed diagnostics on this computer. The HTTP response gets
        // the fixed classification and log path, never raw Git/helper output.
        const content = `Repository: ${fullName}\nAction: ${action}\nStage: ${failure.stage}\nReason: ${failure.reasonCode}\nExit: ${failure.exitCode ?? 'unavailable'}\nNode: ${process.version}\nPlatform: ${process.platform} ${process.arch}\n\n${failure.cause.stderr || failure.cause.message || 'No additional diagnostics.'}\n`;
        const logPath = await writeDiagnosticLog({ root: diagnosticsRoot, fullName, kind: 'git', content }).catch(() => null);
        throw new LocalRepoError(`${failure.message} ${logPath ? `Details: ${logPath}` : 'The diagnostic log could not be written; check folder permissions and disk space.'}`,
          failure.statusCode, { cause: failure.cause, stage: failure.stage, reasonCode: failure.reasonCode, exitCode: failure.exitCode });
      }
      throw failure;
    } finally {
      cache.delete(key);
      locks.delete(key);
    }
  }

  /** Tail of the install log for live progress streaming. Only the validated
   * owner/name pair selects the file; no caller-supplied paths are used. */
  async function readLog({ fullName } = {}) {
    validateFullName(fullName);
    const [owner, name] = fullName.split('/');
    const file = path.join(logsRoot, owner, `${name}.install.log`);
    if (!file.startsWith(logsRoot + path.sep)) throw new LocalRepoError('Choose a repository using its GitHub owner/name.', 400);
    let content;
    try {
      content = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { exists: false };
      throw new LocalRepoError('The install log could not be read.', 500);
    }
    const truncated = content.length > LOG_TAIL_BYTES;
    return { exists: true, truncated, log: truncated ? content.slice(-LOG_TAIL_BYTES) : content };
  }

  /** Project icon bytes for a repo card. Only allowlisted favicon/logo candidates
   * inside the verified checkout are served; no caller-supplied paths. */
  async function readIcon({ fullName } = {}) {
    validateFullName(fullName);
    const directory = await verifyRepository(fullName);
    const candidate = await findProjectIcon(directory);
    if (!candidate) return null;
    const bytes = await readFile(path.join(directory, candidate));
    if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) return null;
    return { bytes, contentType: ICON_CONTENT_TYPES[path.extname(candidate)] };
  }

  return { status, runAction, readLog, readIcon };
}
