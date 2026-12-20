import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

function inside(root: string, file: string) {
  const tail = relative(root, file);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function checkSpelling(value: string, label: string) {
  const parts = value.slice(parse(value).root.length).split(sep === '\\' ? /[\\/]/ : '/');
  const root = parse(value).root;
  if (!value || value.includes('\0') || parts.includes('..') || (sep === '\\' && (
    (root && (!isAbsolute(root) || root.length === 1 || root.startsWith('\\\\?\\') || root.startsWith('\\\\.\\'))) ||
    parts.some((part) => part.includes(':') || (part !== '.' && /[. ]$/.test(part)))
  ))) throw new Error(`${label} must be a path inside an allowed folder, without '..' or special path segments.`);
}

export function parityPaths(cwd: string) {
  const crew = resolve(cwd);
  const roots = [{ path: crew, real: realpathSync(crew) }];
  let env: ReturnType<typeof parseEnv> = {};
  try { env = parseEnv(readFileSync(join(crew, '.env'), 'utf8')); }
  catch (error) { if (!missing(error)) throw error; }
  const copies = (env.GS_PARITY_ROOTS ?? '').split(delimiter);
  for (const entry of [...copies, env.GS_STATE_DIR ?? '']) {
    const value = entry.trim();
    if (!value) continue;
    checkSpelling(value, 'Parity folder in .env');
    const path = resolve(crew, value);
    if (inside(crew, path)) continue;
    // Trust only the named folder, not a different folder reached through a link.
    let real: string;
    try {
      real = realpathSync(path);
      if (relative(path, real) !== '' || !statSync(real).isDirectory()) throw new Error();
    } catch { throw new Error('Parity folders outside the crew folder must be existing directories named directly in .env.'); }
    roots.push({ path, real });
  }

  return (value: string, label: string) => {
    checkSpelling(value, label);
    const file = resolve(crew, value);
    const root = roots.find(({ path, real }) => inside(path, file) || inside(real, file));
    if (!root) throw new Error(`${label} must be inside the crew folder or a folder named in .env.`);
    let current = root.real;
    const tail = relative(inside(root.path, file) ? root.path : root.real, file);
    if (!tail) return current;
    for (const part of tail.split(sep)) {
      current = join(current, part);
      try { lstatSync(current); }
      catch (error) {
        // Missing files are reported by the reader. Unlike a dangling link, they cannot redirect it.
        if (missing(error)) continue;
        throw new Error(`${label} could not be checked inside its allowed folder.`, { cause: error });
      }
      try { current = realpathSync(current); }
      catch { throw new Error(`${label} has a link that could not be resolved.`); }
      if (!inside(root.real, current)) throw new Error(`${label} follows a link outside its allowed folder.`);
    }
    return current;
  };
}
