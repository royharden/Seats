// Node cannot fsync directory descriptors on this host. Native Win32 barrier is
// isolated to directory metadata: no credential file bytes enter its process.
import * as fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {childEnvironment} from './subprocess-boundary.mjs';

export function createWindowsStorageIO({python, helper, privateRoot, authorize, run = spawnSync, environment = childEnvironment}) {
  const directories = new Map(); let sequence = -100000;
  return {...fs,
    openSync(file, flags, mode) {
      if (flags === 'r' && fs.lstatSync(file).isDirectory()) {
        const resolved = fs.realpathSync(file), base = fs.realpathSync(privateRoot);
        const relative = path.relative(base, resolved);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Directory barrier route rejected.');
        const fd = --sequence; directories.set(fd, resolved); return fd;
      }
      return fs.openSync(file, flags, mode);
    },
    closeSync(fd) { if (directories.delete(fd)) return; fs.closeSync(fd); },
    fsyncSync(fd) {
      if (!directories.has(fd)) return fs.fsyncSync(fd);
      authorize('windows-directory-barrier');
      const result = run(python, [helper], {encoding: 'utf8', windowsHide: true, timeout: 20000, env: environment(),
        input: JSON.stringify({root: privateRoot, directory: directories.get(fd)})});
      // Never forward stdout/stderr/error/stack, even for a failed boundary.
      if (result.error || result.status !== 0 || result.stdout.trim() !== '{"directory_barrier":"flushed"}')
        throw Error('Native directory barrier UNKNOWN; private material retained.');
    }
  };
}
