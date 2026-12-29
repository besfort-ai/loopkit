// A made-up git. While the file "hang" is there, the named command never answers and has a helper process of
// its own, as git has with ssh. Everything else goes to the real git.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const running = (pid) => {
  try {
    // A process that has ended but was not collected yet doesn't run any more.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  }
};

// "only" narrows it down to the calls that also have this argument.
export function hangingGit(t, dir, command, only = command) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(dir, 'bin');
  const flag = join(dir, 'hang');
  const pids = join(dir, 'helpers');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" ${command} "*) case " $* " in *"${only}"*)
  if [ -e '${flag}' ]; then
    sleep 30 &
    echo $! >> '${pids}'
    wait
    exit 1
  fi
;; esac ;; esac
exec '${real}' "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  writeFileSync(flag, '');
  const helpers = () => (existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []);
  t.after(() => helpers().filter(running).forEach((pid) => process.kill(pid, 'SIGKILL')));
  return {
    path: `${bin}${delimiter}${process.env.PATH}`,
    answer: () => rmSync(flag),
    helpers,
    left: () => helpers().filter(running),
  };
}
