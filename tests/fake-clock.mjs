// Loaded into the runner with --import. Date.now() is then as many days later as $HOME/days says, so that a
// test can let time pass.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const real = Date.now;
Date.now = () => real() + Number(readFileSync(join(process.env.HOME, 'days'), 'utf8')) * 24 * 60 * 60_000;
