import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Importing a JSON file must not give the browser permission to choose an
// executable. Only this installation can authorize previously accepted paths.
async function signingKey(root, create) {
  const file = path.join(root, '.link-backup.key');
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  const invalid = () => Object.assign(new Error('Check the private link backup key in Repo Dashboard Projects.'), { statusCode: 409 });
  if (!(await lstat(root)).isDirectory()) throw invalid();
  if (create) {
    try {
      await writeFile(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!(await lstat(file)).isFile()) throw invalid();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== 32 || info.nlink !== 1
      || (process.platform !== 'win32' && (info.mode & 0o077))) throw invalid();
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Serialize only the fields needed to restore the link and its profile ID.
// Keep the order stable if a backup has been reformatted.
function linkFields({ id, fullName, name, target, kind }) {
  return { id, fullName, name, target, kind };
}

function sign(items, key) {
  return createHmac('sha256', key).update(JSON.stringify({ version: 1, items })).digest();
}

export async function exportLinks(root, current) {
  const items = current.map(linkFields);
  const signature = sign(items, await signingKey(root, true)).toString('hex');
  return { version: 1, items, signature };
}

export async function verifiedLinks(root, backup) {
  if (backup?.version !== 1 || !Array.isArray(backup.items)
    || backup.items.some(item => typeof item?.id !== 'string' || typeof item.name !== 'string'
      || typeof item.kind !== 'string' || typeof item.target !== 'string'
      || (item.fullName !== null && typeof item.fullName !== 'string'))
    || typeof backup.signature !== 'string' || !/^[a-f0-9]{64}$/.test(backup.signature)) return null;
  const key = await signingKey(root, false).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!key) return null;
  const items = backup.items.map(linkFields);
  return timingSafeEqual(sign(items, key), Buffer.from(backup.signature, 'hex')) ? items : null;
}
