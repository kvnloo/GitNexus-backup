import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const compilers = new Set(['clang', 'clang++', 'g++', 'dotnet', 'swiftc']);

// Windows reports synthetic POSIX permission bits independent of the ACL.
const writableByOthers = process.platform === 'win32' ? 0 : 0o002;

function externalTool(file) {
  const directory = dirname(file);
  return (
    !file.startsWith(checkout) &&
    !directory.split(sep).includes('node_modules') &&
    (statSync(directory).mode & writableByOthers) === 0
  );
}

// npm prepends checkout-local executables to PATH. Skip those and resolve
// the absolute path, before changing to a fixture or temporary directory.
export function compilerPath(name, search = process.env.PATH ?? '') {
  if (!compilers.has(name)) throw new Error('Unsupported compiler ' + name);
  const binary = process.platform === 'win32' ? name + '.exe' : name;
  for (const directory of search.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, binary);
    try {
      const file = statSync(candidate);
      if (!file.isFile() || (file.mode & writableByOthers) !== 0) continue;
      if (!externalTool(candidate) || !externalTool(realpathSync(candidate))) continue;
      accessSync(candidate, constants.X_OK);
      // clang++ and swiftc select their driver mode from the invoked name.
      return candidate;
    } catch {
      // An absent or inaccessible candidate cannot be used.
    }
  }
  throw new Error('No executable ' + name + ' in an external toolchain directory on PATH');
}
