import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

// This check never imports a project module, invokes a package manager, loads
// .env into the dashboard or reports raw errors or configuration values.
async function text(file, maxBytes = 256 * 1024) {
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || info.size > maxBytes) throw new Error('Unsafe or oversized file');
  return readFile(file, 'utf8');
}

// Only handle stable numeric releases and common npm ranges. Report unknown
// for tags, prereleases, workspaces and other unsupported specifications.
function versionFits(version, range) {
  if (typeof range !== 'string' || range.length > 256 || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version)) return null;
  const current = version.split('.').map(Number);
  function compare(token) {
    if (/^[*x]$/i.test(token)) return true;
    const match = /^(>=|<=|>|<|=|~|\^)?v?(\d{1,9})(?:\.(\d{1,9}|[x*]))?(?:\.(\d{1,9}|[x*]))?$/i.exec(token);
    if (!match) return null;
    const [, op, ...parts] = match;
    if (/[x*]/i.test(parts[1]) && parts[2]) return null;
    const required = parts.filter(value => /^\d+$/.test(value)).map(Number);
    const differences = current.map((n, i) => n - (required[i] ?? 0));
    const delta = differences.find(Boolean) ?? 0;
    const samePrefix = differences.slice(0, required.length).every(n => !n);
    if (op === '>=') return delta >= 0;
    if (op === '<') return delta < 0;
    if (op === '>') return delta > 0 && !samePrefix;
    if (op === '<=') return delta <= 0 || samePrefix;
    if (op === '^' || op === '~') {
      const fixed = op === '~' ? Math.min(2, required.length)
        : Math.min(required.length, (required.findIndex(Boolean) + 1) || required.length);
      return delta >= 0 && differences.slice(0, fixed).every(n => !n);
    }
    return samePrefix;
  }
  const results = range.split('||').map(part => {
    const terms = part.trim().replace(/([<>=~^])\s+/g, '$1').split(/\s+/).map(compare);
    return terms.includes(null) ? null : terms.every(Boolean);
  });
  return results.includes(true) ? true : results.includes(null) ? null : false;
}

async function dependency(root, name, range) {
  if (!/^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/i.test(name)) return 'unverified';
  try {
    // pnpm uses in-project symlinks. Never read manifests beyond the project.
    const location = await realpath(path.join(root, 'node_modules', name));
    const relative = path.relative(root, location);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return 'unverified';
    const manifest = JSON.parse(await text(path.join(location, 'package.json')));
    if (typeof manifest?.version !== 'string' || !manifest.version) return 'broken';
    const result = versionFits(manifest.version, range);
    if (result === null) return 'unverified';
    if (manifest.name && manifest.name !== name) return 'broken';
    return result ? 'ok' : 'mismatch';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'broken';
  }
}

// Registry-style names only. A manifest can also contain specifiers, paths,
// malformed keys or strings resembling credentials. Never show those.
function displayableName(name) {
  return /^(?:@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,47}$/.test(name)
    && !/secret|token|passw(?:or)?d|credential|private|api[._-]?key|auth|session|bearer|[a-z0-9]{24}|[a-f0-9]{16}/.test(name)
    && !/(?:^|[@/._-])(?:gh[pousr]_|github_pat_|npm_|sk[-_]|pk[-_]|akia|asia[a-z0-9]{16}|eyj)/.test(name);
}

async function dependencies(directory, manifest, add) {
  for (const group of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies]) {
    if (group != null && (typeof group !== 'object' || Array.isArray(group))) {
      return add('Dependencies', 'error', 'Fix the dependency declarations in package.json before installing.', 'edit-manifest');
    }
  }
  const declared = { ...manifest.devDependencies, ...manifest.dependencies };
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) delete declared[name];
  const direct = Object.entries(declared);
  if (!direct.length) return add('Dependencies', 'ok', 'No required direct dependencies declared.');
  if ((await lstat(path.join(directory, '.pnp.cjs')).catch(() => null))?.isFile()) {
    return add('Dependencies', 'warn', 'Yarn Plug’n’Play is present. Verify its dependency map with Yarn.', 'repair-dependencies');
  }
  const root = await realpath(directory);
  const limit = 512;
  const counts = { ok: 0, broken: 0, missing: 0, mismatch: 0, unverified: Math.max(0, direct.length - limit) };
  const affected = [];
  for (let i = 0; i < Math.min(limit, direct.length); i += 16) {
    const batch = direct.slice(i, i + 16);
    const results = await Promise.all(batch.map(([name, range]) => dependency(root, name, range)));
    for (const [j, result] of results.entries()) {
      counts[result]++;
      const [name] = batch[j];
      if (result !== 'ok' && affected.length < 8 && displayableName(name)) {
        affected.push(name + ' (' + (result === 'mismatch' ? 'incompatible' : result) + ')');
      }
    }
  }
  const summary = [counts.missing + ' missing', counts.broken + ' broken', counts.mismatch + ' incompatible',
    counts.unverified + ' unverified'].filter(part => !part.startsWith('0 ')).join(', ');
  const details = affected.length ? ' Check ' + affected.join(', ') + '.' : '';
  if (!summary) add('Dependencies', 'ok', 'All ' + counts.ok + ' direct dependency manifests match.');
  else if (counts.missing || counts.mismatch || counts.broken) {
    add('Dependencies', 'error', summary + '.' + details + ' Review package.json and reinstall dependencies for this folder.', 'repair-dependencies');
  } else add('Dependencies', 'warn', summary + '.' + details + ' Verify custom versions and local packages with your package manager.', 'edit-manifest');
}

async function configuration(directory, env, add) {
  const keys = new Set();
  const configured = new Set(Object.keys(env).filter(name => env[name]));
  async function readKeys(files, dest, template) {
    for (const name of files) {
      const source = await text(path.join(directory, name));
      if (!source) continue;
      for (const line of source.split(/\r?\n/)) {
        const declaration = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
        if (!declaration) continue;
        if (template || !/^(?:''|""|#.*)?$/.test(declaration[2].trim())) dest.add(declaration[1]);
      }
    }
  }
  await readKeys(['.env.example', '.env.sample', '.env.template'], keys, true);
  if (!keys.size) return;
  await readKeys(['.env', '.env.local'], configured, false);
  const missing = [...keys].filter(key => !configured.has(key)).length;
  if (missing) add('Configuration', 'warn', missing + ' template settings appear unset. Check the .env template and README for required values.', 'edit-config');
  else add('Configuration', 'ok', 'All settings listed in the environment template appear to be set.');
}

async function checkNode(directory, add) {
  const manifest = JSON.parse(await text(path.join(directory, 'package.json'), 32 * 1024 * 1024));
  const range = manifest.engines?.node ?? (await text(path.join(directory, '.nvmrc')))?.trim()
    ?? (await text(path.join(directory, '.node-version')))?.trim();
  const fits = range == null || versionFits(process.versions.node, range);
  const runtime = 'Dashboard Node.js ' + process.versions.node;
  if (fits === null) add('Runtime', 'warn', runtime + '. Check the project’s Node version requirement manually.', 'edit-manifest');
  else if (!fits) add('Runtime', 'error', runtime + ' is incompatible. This project needs ' + range.trim() + '. Restart the dashboard after switching versions.', 'node');
  else add('Runtime', 'ok', runtime + (range == null ? '. No version requirement found.' : ' meets the version requirement.'));
  await dependencies(directory, manifest, add);
}

export async function diagnoseProject({ directory, project, env, findTool }) {
  const checks = [];
  const add = (name, status, message, fix) => checks.push({
    name, status, message, ...(status !== 'ok' ? { fix: fix || 'show-folder' } : {})
  });
  const { kind } = project;
  if (kind === 'node') {
    const manager = await findTool(project.manager);
    if (manager) add('Package manager', 'ok', project.manager + ' is available.');
    else add('Package manager', 'error', 'Install ' + project.manager + ' or add it to PATH and restart the dashboard.', project.manager);
    try { await checkNode(directory, add); }
    catch { add('Project files', 'error', 'Check that package.json and Node version files are readable regular files.', 'edit-manifest'); }
  } else if (kind === 'godot') {
    if (!project.godotPath) add('Runtime', 'error', project.message, 'godot');
    else {
      add('Runtime', 'ok', 'Found a Godot executable.');
      if (project.supported) add('Main scene', 'ok', 'A main scene is configured.');
      else add('Main scene', 'warn', project.message, 'godot-editor');
    }
  } else if (kind === 'static') {
    add('Static site', 'ok', 'Found index.html. The dashboard can serve this site without a package install.');
  } else if (kind === 'python') {
    const found = await findTool('python3') || await findTool('python') || await findTool('py');
    if (!found) add('Runtime', 'warn', 'Python was not found on PATH. Check the project’s virtual environment.', 'python');
    add('Project setup', 'warn', project.message);
  } else {
    const manifest = await lstat(path.join(directory, 'package.json')).catch(() => null);
    add('Project setup', 'error', project.message, manifest?.isFile() ? 'edit-manifest' : 'show-folder');
  }
  try { await configuration(directory, env, add); }
  catch { add('Configuration', 'warn', 'Check that environment templates and local settings are readable regular files.'); }
  const status = ['error', 'warn', 'ok'].find(level => checks.some(check => check.status === level));
  return { kind, status, checks, ...(kind === 'node' ? { manager: project.manager } : {}) };
}
