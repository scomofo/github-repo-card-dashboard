import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const problem = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const configLimit = 256 * 1024;
const templates = ['.env.example', '.env.sample', '.env.template'];

async function inspect(file, limit = configLimit) {
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || path.relative(file, await realpath(file))) {
    throw problem('Only regular, unlinked project files can be edited.');
  }
  if (info.size > limit) throw problem('This project file is too large to edit from the dashboard.');
  return info;
}

function sameFile(before, after) {
  return after?.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino;
}

// Only templates are read. Discard all values, including quoted continuations.
async function blankSettings(root) {
  const keys = new Set();
  for (const name of templates) {
    const file = path.join(root, name);
    const before = await inspect(file);
    if (!before) continue;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(file, flags);
    let source;
    try {
      const info = await handle.stat();
      if (!sameFile(before, info) || info.size !== before.size) throw problem('Template changed. Try again.');
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead !== info.size) throw problem('Cannot read the full settings template.');
      source = buffer.toString('utf8');
    } finally { await handle.close(); }
    let quote = '';
    for (let line of source.split(/\r\n?|\n/)) {
      if (!quote) {
        const declaration = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/.exec(line);
        if (!declaration) continue;
        keys.add(declaration[1]);
        line = line.slice(declaration[0].length);
        if (!/^['"\x60]/.test(line)) continue;
        quote = line[0];
        line = line.slice(1);
      }
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') i++;
        else if (line[i] === quote) { quote = ''; break; }
      }
    }
  }
  const settings = Array.from(keys, key => key + '=\n').join('');
  if (settings.length > configLimit) throw problem('Too many template settings to create .env safely.');
  return settings;
}

async function selectFile(root, action) {
  if (action === 'edit-manifest') {
    const file = path.join(root, 'package.json');
    const limit = 32 * 1024 * 1024;
    const info = await inspect(file, limit);
    if (!info) throw problem('This project has no package.json.', 404);
    return { file, info, limit };
  }
  const file = path.join(root, '.env');
  const localFile = path.join(root, '.env.local');
  const existing = await inspect(file);
  const local = await inspect(localFile);
  if (existing) return { file, info: existing };
  if (local) return { file: localFile, info: local };

  const settings = await blankSettings(root);
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(settings);
    return { file, info: await handle.stat(), created: true };
  } finally { await handle.close(); }
}

async function launchEditor(command, args, options) {
  if (command === '/usr/bin/open') {
    await promisify(execFile)(command, args, { ...options, timeout: 15000 });
    return;
  }
  // Notepad may stay running until the user closes the document.
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// The caller verifies project ownership. Paths, editor choice and arguments
// are never taken from the request. The second argument is a test seam.
export async function editProjectFile({ directory, action, platform = process.platform, env = process.env }, launch = launchEditor) {
  if (!['edit-config', 'edit-manifest'].includes(action)) throw problem('Unknown file action.', 400);
  if (!['darwin', 'win32'].includes(platform)) throw problem('Editing requires macOS or Windows.', 501);
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\r\n\0]|^[\\/]{2}/.test(directory)) {
    throw problem('Choose a local project directory.', 400);
  }
  const root = path.resolve(directory);
  let selected;
  try {
    if (!(await lstat(root)).isDirectory() || path.relative(root, await realpath(root))) {
      throw problem('Choose a project folder without links.');
    }
    selected = await selectFile(root, action);
    if (!sameFile(selected.info, await inspect(selected.file, selected.limit))) {
      throw problem('Project file changed. Try again.');
    }
  } catch (error) {
    if (error.statusCode) throw error;
    throw problem('Cannot access this project file. Check folder permissions and try again.');
  }

  const { file, created } = selected;
  const editorEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:HOME|USER|LOGNAME|LANG|TMPDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERNAME|USERPROFILE|SYSTEMROOT|WINDIR)$/i.test(key)));
  try {
    if (platform === 'darwin') {
      await launch('/usr/bin/open', ['-e', file], { shell: false, env: editorEnv });
    } else {
      const windows = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
      if (!/^[a-z]:\\/i.test(windows)) throw new Error();
      await launch(path.win32.join(windows, 'System32', 'notepad.exe'), [file], { shell: false, env: editorEnv });
    }
  } catch {
    throw problem((created ? 'Created .env. ' : '') + 'Could not open the system text editor.', 502);
  }
  const message = created ? 'Created and opened .env. Keep this file out of source control.'
    : 'Opened ' + path.basename(file) + ' in the system text editor.';
  return { message };
}
