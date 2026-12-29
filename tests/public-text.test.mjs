import assert from 'node:assert/strict';
import test from 'node:test';
import { findWorkNotes } from '../scripts/lib/public-text.mjs';

test('work notes are found, also across a line break and in any case', () => {
  for (const text of [
    'The linter could not start in the sandbox.',
    'Git is read-only inside this sandbox.',
    'The sandbox used for the build has no network.',
    'Two temporary folders are still there.\nThe temporary files are still in the build folder.',
    'My temp files were not removed.',
    'A temporary directory outside the repository holds a copy.',
    'The end-to-end run fails on this machine.',
    'Docker is not installed on this\ncomputer.',
    'This machine has no display.',
    'STILL TO DO:\n- one more page',
    '**Left behind:** a draft',
    '## Still to do',
    'Follow-up of task #12.',
    'Belongs to queue item 4.',
    'Follow-up of task#41.',
    'Closes ticket#7.',
    'Comes from queue#3.',
    'See task no.12.',
    'See task no. 12.',
    'Belongs to queue item#4.',
    'Belongs to queue item #4.',
    'Belongs to queue-entry 4.',
    'Follow-up of task\n#12.',
    'See ticket number 12.',
    'See ticket no. 12.',
    'See ticket no.12.',
    'Belongs to ticket item #4.',
    'See task 20260102T030405006Z-0123abcd.',
    'The deploy runbook needs the same change.',
    'The guide is kept outside this repository.',
  ]) {
    assert.notEqual(findWorkNotes(text), '', text);
  }
});

test('honest sentences about code pass', () => {
  for (const text of [
    'Retry when the queue is full.',
    'Queue 100 messages at most.',
    'Shows the ticket number next to the price.',
    'The task runner starts task 2 after task 1.',
    'Write to temporary files first and rename them, so a reader never sees half a file.',
    'Removes the temporary directory when an upload fails.',
    'Adds the sandbox attribute to the preview frame.',
    'Runs each plugin in a sandbox.',
    'The settings are stored on the computer of the user, not on a server.',
    'Refuses a path that points outside the repository.',
    'Lists the entries that are still to do in the sidebar.',
    'Files left behind by a failed run are removed.',
  ]) {
    assert.equal(findWorkNotes(text), '', text);
  }
});

test('the words that were found are named', () => {
  assert.equal(findWorkNotes('Left behind: a draft. See task #3 and task #3.'), 'Left behind:, task #3');
});

test('a long line of markdown marks is read at once', () => {
  const start = Date.now();
  assert.equal(findWorkNotes(`${'-'.repeat(40)}x\n${'# '.repeat(5000)}x`), '');
  assert.ok(Date.now() - start < 1000);
});
