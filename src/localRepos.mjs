import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createProjectInstaller, ProjectInstallError, withoutDashboardPort } from './projectInstall.mjs';
import { ensureIdleCheckout, LocalRepoError, offlineOrigin, protectRestoredPaths, rollbackStore } from './checkoutSafety.mjs';
import { checkoutStorage, systemTrash } from './checkoutStorage.mjs';
import { editProjectFile } from './projectFiles.mjs';
import { writeDiagnosticLog } from './diagnostics.mjs';
import { dashboardProjectsRoot, isWindowsReservedName } from './platformPaths.mjs';
export { LocalRepoError };
const ACTIONS = new Set(['clone', 'update', 'rollback', 'open', 'terminal', 'install', 'update-app', 'launch', 'stash', 'repair-lockfile']);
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
const DEPENDENCY_FILES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'bun.lock', 'bun.lockb', 'deno.json', 'deno.lock', 'requirements.txt', 'pyproject.toml', 'poetry.lock', 'uv.lock',
  'Pipfile', 'Pipfile.lock', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock', 'go.mod', 'go.sum', 'composer.json',
  'composer.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Package.swift', 'Package.resolved'
]);

// Specs can include private registry URLs, credentials, and local file paths.
// Only disclose ordinary numeric version ranges. Null means absent.
function displayVersion(value) {
  if (value === undefined) return null;
  return typeof value === 'string' && value.length <= 80 && /^[0-9.*xXv~^<>=| -]+$/.test(value) ? value : 'hidden';
}

async function dependencySummary(files, readManifest) {
  const dependencies = files.filter(file => DEPENDENCY_FILES.has(path.posix.basename(file.path)));
  const manifests = dependencies.filter(file => path.posix.basename(file.path) === 'package.json');
  const changes = [];
  let incomplete = manifests.length > 12;
  for (const file of manifests.slice(0, 12)) {
    try {
      const [before, after] = await readManifest(file);
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const old = before[section] || {};
        const next = after[section] || {};
        for (const name of new Set([...Object.keys(old), ...Object.keys(next)])) {
          const from = Object.hasOwn(old, name) ? old[name] : undefined;
          const to = Object.hasOwn(next, name) ? next[name] : undefined;
          if (from === to) continue;
          if (changes.length >= 100 || name.length > 214 || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) {
            incomplete = true;
            continue;
          }
          changes.push({ file: file.path, section, name, from: displayVersion(from), to: displayVersion(to) });
        }
      }
    } catch { incomplete = true; } // Invalid or oversized manifest. Keep the Git preview usable.
  }
  return { dependencies: dependencies.slice(0, 100).map(file => file.path), dependencyChanges: changes,
    dependencyChangesIncomplete: incomplete || dependencies.length > 100 };
}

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

export function validateFullName(value) {
  if (typeof value !== 'string' || value.length > 140) {
    throw new LocalRepoError('Choose a repository using its GitHub owner/name.', 400);
  }
  const parts = value.split('/');
  const [owner, name] = parts;
  if (parts.length !== 2 || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner)
    || !/^[a-z\d_.-]{1,100}$/i.test(name) || name === '.' || name === '..' || name.toLowerCase() === '.git') {
    throw new LocalRepoError('Choose a repository using its GitHub owner/name.', 400);
  }
  if (isWindowsReservedName(owner) || isWindowsReservedName(name)) {
    throw new LocalRepoError('Local actions are unavailable because the owner or repository name is a reserved Windows device name.', 400);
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
      : { file: '/usr/bin/open', args: /\.app$/i.test(directory) ? ['-R', directory] : [directory] };
  }
  if (platform === 'win32') {
    if (action === 'open') return { file: 'explorer.exe', args: [directory] };
    // Open a new console window rooted at the checkout; cmd /k keeps it open.
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', '/d', directory, 'cmd', '/k'] };
  }
  return null;
}

export async function openProjectFolder(directory, { platform, env }) {
  const target = desktopTarget('open', directory, platform);
  if (!target) throw new LocalRepoError('Opening folders requires macOS or Windows.', 400);
  try {
    if (platform === 'win32') {
      // Explorer may hand off the request to a running shell and return a
      // nonzero exit code, or stay alive for the lifetime of the window.
      await new Promise((resolve, reject) => {
        const file = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', target.file);
        const child = spawn(file, target.args, { shell: false, stdio: 'ignore', detached: true, env });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
    } else {
      await execBounded(target.file, target.args, { timeout: 10_000, maxBuffer: 64 * 1024, env });
    }
  } catch {
    throw new LocalRepoError('Could not open this project folder. Check its location and permissions.', 502);
  }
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
  'local-files': 'accessing local repository files',
  install: 'preparing app installation',
  launch: 'opening the app launcher',
});

function gitStage(args) {
  return ({ '--version': 'git-version', 'ls-remote': 'remote-url', clone: 'clone', fetch: 'fetch', merge: 'merge',
    status: 'status', config: 'config', remote: 'origin', 'rev-parse': 'revision', stash: 'stash' })[args[0]] || 'local-files';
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
  processManager,
  trash,
  openFolder = openProjectFolder,
  projectInstaller = createProjectInstaller({ platform, processManager }),
  diagnosticsRoot = dashboardProjectsRoot(platform, process.env),
} = {}) {
  const repoRoot = path.resolve(root);
  const logsRoot = path.resolve(diagnosticsRoot);
  const checkpoints = rollbackStore(logsRoot);
  const locks = new Set();
  const cache = new Map();
  let gitCheck;
  const env = Object.fromEntries(Object.entries(withoutDashboardPort()).filter(([key]) => !key.startsWith('GIT_')));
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
  const moveToTrash = trash ?? systemTrash(platform, env);

  async function git(args, cwd, { allowedFailure = false, timeout = timeoutMs, raw = false } = {}) {
    try {
      const result = await execBounded('git', [...gitOptions, ...args], {
        cwd, env, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
      });
      return raw ? result.stdout : result.stdout.trim();
    } catch (error) {
      if (allowedFailure && error.code === 1) return null;
      throw classifyLocalRepoFailure(error, { stage: gitStage(args), gitProcess: true });
    }
  }

  async function gitAvailable(refresh = false) {
    if (refresh || !gitCheck || Date.now() - gitCheck.at > 30_000) {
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

  async function checkoutDirectory(fullName) {
    const directory = repoPath(fullName);
    if (!await locationExists(fullName)) throw new LocalRepoError('Install this repository first.', 404);
    if (!await existingDirectory(path.join(directory, '.git'))) {
      throw new LocalRepoError('This folder is not a standalone Git checkout. Move it aside or use Terminal to inspect it.');
    }
    return directory;
  }

  function matchesOrigin(fullName, value) {
    const expected = remoteUrlForTests?.(fullName);
    return value && !value.includes('\n') && (expected ? value === expected : githubName(value) === fullName.toLowerCase());
  }

  async function verifiedCheckout(fullName) {
    const directory = await checkoutDirectory(fullName);
    const actual = await realpath(directory);
    const top = await git(['rev-parse', '--show-toplevel'], directory);
    if (await realpath(top) !== actual) throw new LocalRepoError('This folder belongs to a different Git checkout.');
    const common = await git(['rev-parse', '--git-common-dir'], directory);
    if (await realpath(path.resolve(directory, common)) !== await realpath(path.join(directory, '.git'))) {
      throw new LocalRepoError('This checkout shares Git metadata outside its folder. Manage it in Terminal.');
    }
    const configured = await git(['config', '--get-all', 'remote.origin.url'], directory, { allowedFailure: true });
    const resolved = await git(['remote', 'get-url', '--all', 'origin'], directory).catch(() => null);
    if (!matchesOrigin(fullName, configured) || !matchesOrigin(fullName, resolved)) {
      throw new LocalRepoError('The folder’s origin does not match this GitHub repository. Correct its origin in Terminal before updating.');
    }
    return { directory, remote: resolved };
  }

  async function verifyRepository(fullName) {
    return (await verifiedCheckout(fullName)).directory;
  }

  // Never fall back on a failed origin or worktree check when Git is present.
  // Without Git, only previously installed or explicitly launched apps qualify.
  async function launchDirectory(fullName, available) {
    if (available) return verifyRepository(fullName);
    const directory = await checkoutDirectory(fullName);
    if (await realpath(directory) !== path.join(await realpath(repoRoot), fullName) ||
      !matchesOrigin(fullName, await offlineOrigin(directory).catch(() => null))) {
      throw new LocalRepoError('Git is unavailable and the checkout’s location or origin could not be verified. Restore Git before launching.');
    }
    if (!await projectInstaller.isTrusted?.({ directory, fullName })) {
      throw new LocalRepoError('Restore Git to verify this app before its first launch on this computer.');
    }
    return directory;
  }

  async function doctor(fullName) {
    validateFullName(fullName);
    const directory = await launchDirectory(fullName, await gitAvailable(true));
    return projectInstaller.doctor({ fullName, directory });
  }

  async function projectAction(fullName, operation) {
    const key = validateFullName(fullName).toLowerCase();
    if (locks.has(key)) throw new LocalRepoError('An operation is already running for this repository. Wait for it to finish.');
    locks.add(key);
    try {
      const directory = await launchDirectory(fullName, await gitAvailable(true));
      return await operation(directory);
    } finally {
      cache.delete(key);
      locks.delete(key);
    }
  }

  async function repairDependencies(fullName) {
    return projectAction(fullName, async directory => {
      if (running(fullName, directory)) throw new LocalRepoError('Stop the app before reinstalling dependencies.');
      const { message } = await projectInstaller.repairDependencies({ fullName, directory });
      return { message };
    });
  }

  async function editFile(fullName, action) {
    if (!['edit-config', 'edit-manifest'].includes(action)) throw new LocalRepoError('Select a project file to edit.', 400);
    return projectAction(fullName, directory => editProjectFile({ directory, action, platform, env }));
  }

  async function storage({ action, fullName, items } = {}) {
    const key = validateFullName(fullName).toLowerCase();
    if (locks.has(key)) throw new LocalRepoError('An operation is already running for this repository. Wait for it to finish.');
    locks.add(key);
    try {
      if (!await gitAvailable()) throw gitCheck.error;
      return await checkoutStorage({ action, fullName, items }, { verifyRepository, git, running, trash: moveToTrash });
    } catch (error) {
      if (error instanceof LocalRepoError) throw error;
      throw new LocalRepoError('Could not inspect checkout storage. Check folder permissions and scan again.');
    } finally {
      if (action === 'clean') cache.delete(key);
      locks.delete(key);
    }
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

  function emptyStatus(fullName) {
    return { fullName, path: null, installed: false, verified: false, state: 'not-installed', branch: null, dirty: false,
      ahead: 0, behind: 0, project: null, rollback: null, icon: false, message: 'Source has not been downloaded to this computer.' };
  }

  async function inspect(fullName) {
    const base = { ...emptyStatus(fullName), path: repoPath(fullName) };
    try {
      if (!await locationExists(fullName)) return base;
      base.installed = true;
      const available = await gitAvailable();
      const directory = await launchDirectory(fullName, available);
      // Launching an existing checkout only requires a verified location and
      // origin. A detached HEAD or missing upstream still blocks updates.
      base.verified = true;
      base.icon = available && (await findProjectIcon(directory)) !== null;
      try { base.project = await projectInstaller.describe({ directory, fullName }); }
      catch (error) {
        base.project = { kind: 'unsupported', supported: false, ready: false,
          message: error instanceof ProjectInstallError ? error.message : 'Project setup could not be inspected. Check the project README.' };
      }
      if (!available) return { ...base, state: 'blocked', message: 'Git is unavailable. A previously trusted app can launch, but updates require Git.' };
      const output = await git(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z'], directory);
      const records = output.split('\0').filter(Boolean);
      const header = (name) => records.find((record) => record.startsWith(`# branch.${name} `))?.slice(name.length + 10);
      const head = header('head');
      base.branch = head === '(detached)' ? null : head || null;
      base.dirty = records.some((record) => !record.startsWith('# '));
      const counts = /^\+(\d+) -(\d+)$/.exec(header('ab') || '');
      if (counts) { base.ahead = Number(counts[1]); base.behind = Number(counts[2]); }
      if (head === '(detached)') return { ...base, state: 'blocked', message: 'Detached HEAD. Select a branch in Terminal before updating.' };
      if (header('oid') === '(initial)') return { ...base, state: 'blocked', message: 'This repository has no local commits yet. Create or fetch its first branch in Terminal.' };
      base.rollback = await checkpoints.read(fullName, directory, base.branch, header('oid'));
      if (base.dirty) return { ...base, state: 'dirty', message: 'Local changes or untracked files need attention. Commit or move them in Terminal before updating.' };
      await upstream(directory, base.branch);
      if (base.ahead && base.behind) return { ...base, state: 'diverged', message: 'Local and remote history have diverged. Resolve this in Terminal; your commits will be preserved.' };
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

  function uniqueNames(fullNames) {
    if (!Array.isArray(fullNames) || fullNames.length > 1000) throw new LocalRepoError('Provide up to 1,000 GitHub repository names.', 400);
    return [...new Set(fullNames)];
  }

  async function status(fullNames) {
    const names = uniqueNames(fullNames);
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
        // A GitHub name that cannot be represented locally must not cancel
        // other scans. Validate before looking up a cache key or building a path.
        try { validateFullName(name); }
        catch (error) {
          if (!(error instanceof LocalRepoError)) throw error;
          repos[current] = { ...emptyStatus(typeof name === 'string' ? name : null), state: 'blocked', message: error.message };
          continue;
        }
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

  async function previewDetails(run, localSha, remoteSha, behind, diverged) {
    // On divergence, show only the upstream side, never the inverse of local edits.
    const base = diverged ? await run(['merge-base', localSha, remoteSha], { allowedFailure: true }) : localSha;
    if (!base) return { message: 'The branches have unrelated histories. Resolve them manually before updating.' };
    const history = await run(['log', '--no-show-signature', '--no-decorate', '-z', '-n', '30',
      '--format=%H%x00%s', `${localSha}..${remoteSha}`, '--']);
    const commits = [];
    const parts = history.split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) commits.push({ sha: parts[i], subject: parts[i + 1].slice(0, 240) });
    const diff = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, remoteSha, '--']);
    const names = diff.split('\0');
    const files = [];
    for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i], path: names[i + 1] });
    const summary = await dependencySummary(files, async file => {
      const read = async sha => JSON.parse(await run(['cat-file', 'blob', `${sha}:${file.path}`]));
      return [file.status === 'A' ? {} : await read(base), file.status === 'D' ? {} : await read(remoteSha)];
    });
    return { commits, commitCount: behind, files: files.slice(0, 100), fileCount: files.length,
      truncated: behind > commits.length || files.length > 100, ...summary };
  }

  async function compareUpdate(fullName, preview) {
    validateFullName(fullName);
    const { directory, remote } = await verifiedCheckout(fullName);
    const head = await git(['symbolic-ref', '--quiet', 'HEAD'], directory, { allowedFailure: true });
    if (!head?.startsWith('refs/heads/')) throw new LocalRepoError('Detached HEAD. Select a branch before checking for updates.');
    const branch = head.slice('refs/heads/'.length);
    const { remoteRef } = await upstream(directory, branch);
    const localSha = await git(['rev-parse', '--verify', head], directory);

    // Run network commands outside the checkout, without its local Git
    // configuration. Only this disposable bare repository can receive a fetch.
    const temp = await mkdtemp(path.join(tmpdir(), 'repo-dashboard-preview-'));
    const run = (args, options) => git(args, temp, options);
    try {
      await run(['init', '--bare', '--template=', `--object-format=${localSha.length === 64 ? 'sha256' : 'sha1'}`]);
      if (await run(['ls-remote', '--get-url', remote]) !== remote) {
        throw new LocalRepoError('Git rewrites the verified origin. Check your Git configuration before previewing updates.');
      }
      const refs = await run(['ls-remote', '--refs', '--upload-pack=git-upload-pack', remote, remoteRef],
        { timeout: Math.min(20_000, timeoutMs) });
      const remoteSha = refs.split('\n').find(line => line.endsWith(`\t${remoteRef}`))?.split('\t')[0];
      if (!remoteSha || remoteSha.length !== localSha.length || !/^[0-9a-f]+$/.test(remoteSha)) {
        throw new LocalRepoError('The tracked branch was not found on origin. Check its upstream before updating.');
      }
      const result = { fullName, branch, localSha, remoteSha };
      if (localSha === remoteSha) return { ...result, status: 'current', message: 'Up to date with origin.', ahead: 0, behind: 0, diverged: false };

      // Borrow local objects read-only. Never write tracking refs, FETCH_HEAD,
      // the index or downloaded objects into the user's repository.
      const objects = path.join(directory, '.git', 'objects');
      if (/[\r\n]/.test(objects) || !await existingDirectory(objects)) throw new LocalRepoError('Cannot read the local Git object store.');
      await writeFile(path.join(temp, 'objects', 'info', 'alternates'), objects.split(path.sep).join('/') + '\n');
      const known = await run(['rev-parse', '--verify', '--quiet', `${remoteSha}^{commit}`], { allowedFailure: true });
      if (!known) {
        if (!preview) return { ...result, status: 'available', message: 'Origin changed. Preview to check incoming commits and branch history.' };
        await run(['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--upload-pack=git-upload-pack',
          `--negotiation-tip=${localSha}`, remote, remoteRef]);
        if (await run(['rev-parse', '--verify', 'FETCH_HEAD']) !== remoteSha) {
          throw new LocalRepoError('The remote branch changed during the preview. Check again.');
        }
      }
      const counts = await run(['rev-list', '--left-right', '--count', `${localSha}...${remoteSha}`]);
      const [ahead, behind] = counts.split(/\s+/).map(Number);
      const diverged = ahead > 0 && behind > 0;
      const details = preview && behind ? await previewDetails(run, localSha, remoteSha, behind, diverged) : {};
      const message = diverged ? 'Local and remote histories have diverged. Resolve them manually before updating.'
        : behind ? `${behind} incoming commit${behind === 1 ? '' : 's'} on origin.`
        : 'No incoming commits. The local branch is ahead of origin.';
      return { ...result, status: diverged ? 'blocked' : behind ? 'available' : 'current', message, ahead, behind, diverged, ...details };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  async function checkOne(fullName, preview = false) {
    try { return await compareUpdate(fullName, preview); }
    catch (error) {
      const safe = error instanceof LocalRepoError;
      return { fullName: typeof fullName === 'string' ? fullName : null, status: safe && !error.cause ? 'blocked' : 'unknown',
        message: safe ? error.message : 'Could not compare this checkout with origin. Try again later.' };
    }
  }

  async function checkUpdates(fullNames) {
    const names = uniqueNames(fullNames);
    const repos = [];
    for (let i = 0; i < names.length; i += 4) {
      repos.push(...await Promise.all(names.slice(i, i + 4).map(name => checkOne(name))));
    }
    return { repos };
  }

  async function previewUpdate(fullName) {
    validateFullName(fullName);
    return { commits: [], files: [], dependencies: [], dependencyChanges: [], ...await checkOne(fullName, true) };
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

  async function updateRepository(fullName, { requireManaged = false } = {}) {
    const directory = await verifyRepository(fullName);
    const before = await inspect(fullName);
    if (before.dirty || before.state === 'blocked' || before.state === 'diverged') throw new LocalRepoError(before.message);
    if (requireManaged && !before.project?.managed) {
      throw new LocalRepoError('This checkout is source-only. Choose Install locally to enable app updates, or Update source only to fetch code without running setup.');
    }
    const target = await upstream(directory, before.branch);
    const previous = await git(['rev-parse', '--verify', 'HEAD'], directory);
    // Only the tracked origin branch is fetched. Preserve local work and ignore
    // repository settings that would stash, squash or execute Git hooks.
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--upload-pack=git-upload-pack', 'origin', `+${target.remoteRef}:${target.tracking}`], directory);
    const afterFetch = await inspect(fullName);
    if (afterFetch.dirty || afterFetch.state === 'blocked' || afterFetch.state === 'diverged' || afterFetch.branch !== before.branch) {
      throw new LocalRepoError(afterFetch.branch !== before.branch ? 'The checked-out branch changed during the update. Retry after finishing your Terminal operation.' : afterFetch.message);
    }
    const incoming = await git(['rev-parse', '--verify', target.tracking], directory);
    if (incoming === previous || await git(['merge-base', '--is-ancestor', incoming, previous], directory, { allowedFailure: true }) !== null) {
      return `${fullName} is up to date with its tracked branch. Local commits were preserved.`;
    }
    const checkpoint = { from: incoming, to: previous, branch: before.branch, managed: requireManaged };
    await checkpoints.record(fullName, directory, checkpoint, async () => {
      if (await git(['symbolic-ref', '--quiet', 'HEAD'], directory) !== 'refs/heads/' + before.branch ||
          await git(['rev-parse', '--verify', 'HEAD'], directory) !== previous) {
        throw new LocalRepoError('The branch or commit changed during the update. Check your checkout before retrying.');
      }
      await git(['merge', '--ff-only', '--no-edit', '--no-autostash', '--no-squash', '--no-overwrite-ignore', incoming], directory);
    });
    return `Updated ${fullName} with a fast-forward. Your local work was preserved.`;
  }

  function running(fullName, directory) {
    return Boolean(processManager?.isRunning?.(fullName, directory));
  }

  async function rollback(fullName, from, to) {
    const directory = await verifyRepository(fullName);
    const current = await inspect(fullName);
    if (current.dirty || current.state === 'blocked') throw new LocalRepoError(current.message);
    const saved = current.rollback;
    if (!saved) throw new LocalRepoError('No rollback point matches this checkout, branch and commit.');
    if ((from !== undefined || to !== undefined) && (saved.from !== from || saved.to !== to)) {
      throw new LocalRepoError('The rollback point changed. Review the current version before rolling back.');
    }
    if (saved.managed && !current.project?.managed) {
      throw new LocalRepoError('The previous app installation could not be verified. Check the app setup record.');
    }
    await ensureIdleCheckout(directory);
    if (await git(['merge-base', '--is-ancestor', saved.to, saved.from], directory, { allowedFailure: true }) === null) {
      throw new LocalRepoError('The rollback point does not belong to the current branch history.');
    }
    await protectRestoredPaths(directory, saved, git);
    if (await git(['symbolic-ref', '--quiet', 'HEAD'], directory) !== 'refs/heads/' + saved.branch ||
      await git(['rev-parse', '--verify', 'HEAD'], directory) !== saved.from) {
      throw new LocalRepoError('The branch or commit changed. Refresh the checkout before trying again.');
    }
    if (running(fullName, directory)) throw new LocalRepoError('Stop the running app before rolling back.');
    await git(['reset', '--keep', '--no-recurse-submodules', saved.to], directory);
    await checkpoints.clear(fullName);
    if (saved.managed) {
      try { await installProject(fullName); }
      catch (error) {
        if (error instanceof ProjectInstallError || error instanceof LocalRepoError) {
          error.message = 'Source rolled back. Setup failed. Retry Install locally. ' + error.message;
          throw error;
        }
        throw new LocalRepoError('Source rolled back. Setup failed. Retry Install locally.');
      }
    }
    return `Restored ${fullName} to ${saved.to.slice(0, 8)}.` + (saved.managed ? ' App setup completed.' : ' Source only.');
  }

  async function stashRepository(fullName) {
    const directory = await verifyRepository(fullName);
    const before = await inspect(fullName);
    if (before.state === 'blocked') throw new LocalRepoError(before.message);
    if (!before.dirty) throw new LocalRepoError('No local changes to stash. The checkout is already clean.', 409);
    // --include-untracked matches the dashboard's dirty definition (tracked
    // edits + untracked files). The message timestamps the stash so repeated
    // stashes are distinguishable in `git stash list`.
    await git(['stash', 'push', '--include-untracked', '--message', `Repo Dashboard stash ${new Date().toISOString()}`], directory);
    const after = await inspect(fullName);
    if (after.dirty) throw new LocalRepoError('Stash did not clear all local changes. Inspect the remaining files in Terminal.', 409);
    return `Stashed local changes in ${fullName}. Restore them later with 'git stash pop' in Terminal.`;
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

  async function runAction({ fullName, action, profile, from, to } = {}) {
    validateFullName(fullName);
    if (!ACTIONS.has(action)) throw new LocalRepoError('Choose install, update app, launch, download source, update source, rollback, stash, repair lockfile, Finder, or Terminal.', 400);
    const key = fullName.toLowerCase();
    if (locks.has(key)) throw new LocalRepoError('An operation is already running for this repository. Wait for it to finish.');
    locks.add(key);
    cache.delete(key);
    let stage = 'local-files';
    try {
      const offlineAllowed = ['launch', 'open', 'repair-lockfile'].includes(action);
      const available = await gitAvailable(offlineAllowed);
      if (!available && !offlineAllowed) throw gitCheck.error;
      const directory = repoPath(fullName);
      let message;
      if (action === 'install') {
        if (!await locationExists(fullName)) await cloneRepository(fullName);
        stage = 'install';
        const project = await installProject(fullName);
        message = project.message || `Installed ${fullName}. Its app launcher is ready.`;
      } else if (action === 'update-app') {
        const updated = await updateRepository(fullName, { requireManaged: true });
        stage = 'install';
        try {
          const project = await installProject(fullName);
          message = `${updated} ${project.message || 'App dependencies and launcher are ready.'}`;
        } catch (error) {
          if (error instanceof ProjectInstallError) error.message = `Source update completed. App setup did not finish: ${error.message}`;
          throw error;
        }
      } else if (action === 'rollback') {
        message = await rollback(fullName, from, to);
      } else if (action === 'launch') {
        await launchDirectory(fullName, available);
        stage = 'launch';
        const result = await projectInstaller.launch({ directory, fullName, profile });
        message = result.message || `Opened the launcher for ${fullName}.`;
      } else if (action === 'clone') {
        message = await cloneRepository(fullName);
      } else if (action === 'update') {
        message = await updateRepository(fullName);
      } else if (action === 'stash') {
        stage = 'stash';
        message = await stashRepository(fullName);
      } else if (action === 'repair-lockfile') {
        await launchDirectory(fullName, available);
        if (running(fullName, directory)) throw new LocalRepoError('Stop the app before repairing its lockfile.');
        stage = 'install';
        const repaired = await projectInstaller.repairLockfile({ directory, fullName });
        message = repaired.message;
      } else if (action === 'open') {
        await launchDirectory(fullName, available);
        await openFolder(directory, { platform, env });
        message = `Opened ${fullName} in ${platform === 'win32' ? 'Explorer' : 'Finder'}.`;
      } else {
        await verifyRepository(fullName);
        const target = desktopTarget(action, directory, platform);
        if (!target) throw new LocalRepoError('Opening a terminal requires macOS or Windows.', 400);
        const openerName = platform === 'win32' ? 'Command Prompt' : 'Terminal';
        try { await execBounded(target.file, target.args, { timeout: 10_000, maxBuffer: 64 * 1024, env }); }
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

  return { root: repoRoot, status, checkUpdates, previewUpdate, runAction, readLog, readIcon, doctor, storage,
    repairDependencies, editFile };
}
