import { spawnSync } from 'node:child_process';

// Ends every process whose command line names something in "dir", for example a stand-in for Claude. It has a
// process group of its own and outlives a program that was killed before it could end it. Call this before "dir"
// is deleted.
export function killLeftovers(dir) {
  for (let round = 0; round < 5; round++) {
    const { stdout } = spawnSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const found = (stdout ?? '')
      .split('\n')
      .filter((line) => line.includes(`${dir}/`))
      .map((line) => Number.parseInt(line, 10))
      .filter((pid) => pid !== process.pid);
    if (!found.length) return;
    for (const pid of found) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}
