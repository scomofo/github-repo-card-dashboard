import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

async function executable(file, platform) {
  if (!file || !path.isAbsolute(file)) return null;
  if (platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(file)) return null;
  try {
    if (!(await stat(file)).isFile()) return null;
    await access(file, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

function previouslyUsedOnWindows(file) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return Promise.resolve(false);
  const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
  const key = 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Compatibility Assistant\\Store';
  // Query only this executable's exact value name. A new download must be
  // chosen explicitly before it can be used as the engine for a project.
  return new Promise(resolve => {
    execFile(reg, ['query', key, '/v', file], { timeout: 2000, windowsHide: true }, error => resolve(!error));
  });
}

async function portableGodot(downloads, arch, wasUsed) {
  const suffix = { x64: 'win64', ia32: 'win32', arm64: 'windows_arm64' }[arch];
  if (!suffix) return null;
  const officialName = new RegExp(`^Godot_v4(?:\\.\\d+){1,2}-stable_${suffix}\\.exe$`, 'i');
  const entries = await readdir(downloads, { withFileTypes: true }).catch(() => []);
  // Explorer's "Extract All" commonly creates a folder with the .exe suffix.
  const releases = entries.filter(entry => officialName.test(entry.name))
    .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  for (const entry of releases) {
    if (!entry.isFile() && !entry.isDirectory()) continue;
    const location = path.join(downloads, entry.name);
    const file = entry.isDirectory() ? path.join(location, entry.name) : location;
    if (await executable(file, 'win32') && await wasUsed(file)) return file;
  }
  return null;
}

export async function findGodotExecutable({ env = process.env, platform = process.platform, arch = process.arch, wasUsed = previouslyUsedOnWindows } = {}) {
  if (env.REPO_DASHBOARD_GODOT) return executable(env.REPO_DASHBOARD_GODOT, platform);

  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const names = platform === 'win32'
    ? ['godot4.exe', 'godot.exe', 'godot4.cmd', 'godot.cmd', 'godot4.bat', 'godot.bat']
    : ['godot4', 'godot'];
  for (const folder of (env[pathKey] || '').split(path.delimiter).filter(part => path.isAbsolute(part))) {
    for (const name of names) {
      const file = await executable(path.join(folder, name), platform);
      if (file) return file;
    }
  }
  if (platform === 'darwin') {
    const applications = ['/Applications'];
    if (env.HOME && path.isAbsolute(env.HOME)) applications.unshift(path.join(env.HOME, 'Applications'));
    for (const folder of applications) {
      const file = await executable(path.join(folder, 'Godot.app', 'Contents', 'MacOS', 'Godot'), platform);
      if (file) return file;
    }
  }
  if (platform === 'win32' && env.USERPROFILE && path.isAbsolute(env.USERPROFILE)) {
    return portableGodot(path.join(env.USERPROFILE, 'Downloads'), arch, wasUsed);
  }
  return null;
}
