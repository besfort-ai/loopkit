// Loaded into the runner with --import. statfs then says what $HOME/free.json holds: free GB per folder, and
// under "*" for every other folder. With "writesFail" every write to a file fails as on a disk without a free
// block, also in loop-mail. So a test can fill and empty a disk without touching a real one.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

// For the programs that the runner starts with its own environment, which is only loop-mail.
process.env.NODE_OPTIONS = `--import=${import.meta.url}`;

const disk = () => JSON.parse(fs.readFileSync(join(process.env.HOME, 'free.json'), 'utf8'));
const real = fs.statfsSync;
fs.statfsSync = (path, ...rest) => {
  const stats = real(path, ...rest);
  const free = disk();
  return { ...stats, bsize: 1024, bavail: (free[path] ?? free['*'] ?? 100) * 1024 * 1024 };
};
for (const name of ['writeSync', 'writeFileSync']) {
  const write = fs[name];
  fs[name] = (...args) => {
    if (disk().writesFail) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' });
    return write(...args);
  };
}
syncBuiltinESMExports();
