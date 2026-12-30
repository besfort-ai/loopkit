// The sign of life in the mailbox. Between two states it repeats the last one with a new time, so that whoever looks
// from outside can tell a busy program from one that hangs.
import { wrote } from './disk.mjs';
import { mail, oneLine } from './proc.mjs';

// Below a minute, so that together with the time for writing it stays within one.
const MAX_SECONDS = 55;
const MIN_SECONDS = 1;

let timer;

// Shows a state. On a full disk the old one stays until the next repeat, which is no reason to stop.
// The repeat runs in this process and writes before anything else goes on. So it ends with the process, stops when
// the process hangs, and can't come after a newer state.
// "more" are further options for loop-mail beat.
export function beat(config, state, note = '', more = []) {
  clearTimeout(timer);
  const write = () => mail(config, ['beat', '--state', state, '--note', oneLine(note), ...more]);
  const seconds = Math.max(MIN_SECONDS, Math.min(config.pollSeconds, MAX_SECONDS));
  let failed = false;
  const repeatLater = () => {
    timer = setTimeout(() => {
      try {
        write();
        failed = false;
      } catch (err) {
        // Whatever it is, the work goes on. One line is enough until it works again.
        if (!failed) console.error(`${new Date().toISOString()} could not repeat the sign of life, will try again: ${err.message}`);
        failed = true;
      }
      repeatLater();
    }, seconds * 1000);
    // It must not keep a program alive that is finished.
    timer.unref();
  };
  repeatLater();
  return wrote(write);
}
