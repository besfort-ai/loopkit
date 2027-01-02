import test from 'node:test';

// Node runs several test files at once, but the tests of one file one after another, and some files hold so many
// slow ones that they alone decide how long everything takes. Such a file runs only one part of its tests, by
// default the first. Each of the files next to it imports it with "?part=2" and so on, and "node --test" runs all.
// "url" is the import.meta.url of the file with the tests, and "parts" the number of files.
export function testsInParts(url, parts) {
  const part = Number(new URL(url).searchParams.get('part') ?? 1);
  if (!(Number.isInteger(part) && part >= 1 && part <= parts)) throw new Error(`there is no part ${part} of ${parts}`);
  let count = 0;
  return (...args) => {
    if (count++ % parts === part - 1) test(...args);
  };
}
