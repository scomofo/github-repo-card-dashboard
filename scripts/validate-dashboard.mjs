// Run the current installation's validator, never the staged server or its
// scripts. One parser process checks all files, including the inline browser JS.
import { readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { Script, SourceTextModule } from 'node:vm';

const files = new Set(JSON.parse(process.argv[2]));
for (const file of files) {
  if (file !== 'index.html' && !file.endsWith('.mjs') && !file.endsWith('.js')) continue;
  try {
    const source = await readFile(file, 'utf8');
    if (!source.trim()) throw new Error('Empty script');
    if (file === 'index.html') {
      for (const [, attributes, inline] of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const src = attributes.match(/\bsrc=["']([^"']+)["']/i)?.[1];
        if (src && !files.has(path.posix.normalize(src))) throw new Error('Missing browser script');
        if (!src) new Script(inline);
      }
    } else if (file.endsWith('.js')) {
      new Script(source);
    } else {
      const parsed = new SourceTextModule(source);
      const imports = parsed.moduleRequests?.map(item => item.specifier) ?? parsed.dependencySpecifiers;
      for (const request of imports) {
        if (isBuiltin(request)) continue;
        if (!request.startsWith('.') || !files.has(path.posix.join(path.posix.dirname(file), request))) {
          throw new Error('Missing module');
        }
      }
    }
  } catch {
    // Return only the known file name, never error excerpts from remote code.
    process.stdout.write(file);
    process.exitCode = 1;
    break;
  }
}
