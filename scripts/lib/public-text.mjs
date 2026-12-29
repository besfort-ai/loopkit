// The title and the public text of a change go into its commit and pull request. The builder's work notes
// don't. This finds work notes that ended up in the wrong place. The list is narrow on purpose: it matches
// phrases, because words such as "queue" or "temporary" have honest uses, and the reviewer judges the rest.
export const MAX_PUBLIC_TEXT = 1500;

const TEMP = 'temp(?:orary)? (?:test |scratch |build )?(?:files?|folders?|director(?:y|ies))';
const HERE = '(?:on|in) this (?:machine|computer)';
// A space stands for any white space, so that a wrapped line is found too. White space that may be missing is
// written as \s*, because " ?" would become "\s+?", which still needs some.
const PHRASES = [
  // A sandbox as the place of work, not as a feature of the code.
  '\\b(?:the|this|my|our) sandbox\\b(?![ -](?:attribute|flag|option|setting|mode|polic|api))',
  '\\bsandbox used\\b',
  '\\bsandboxed shell\\b',
  `\\b${TEMP} (?:are|is|were|was) still\\b`,
  `\\bstill in (?:the|a) ${TEMP}`,
  `\\b(?:my|our) ${TEMP}`,
  `\\b${TEMP} outside (?:of )?(?:the |this )?repo(?:sitory)?\\b`,
  `\\b(?:fail(?:s|ed)?|pass(?:es|ed)?|ran|runs?|tested|checked|built|start|work)(?: only)? ${HERE}\\b`,
  `\\bnot (?:installed|available|possible) ${HERE}\\b`,
  '\\bthis (?:machine|computer) (?:has|had|lacks|does not|doesn\'t)\\b',
  '\\b(?:queue|task|ticket)\\s*#\\d+',
  '\\b(?:queue|task|ticket)[ -](?:number|no\\.|item|entry)\\s*#?\\d+',
  '\\btask \\d{2,}\\b',
  // The id of a task in the mailbox.
  '\\b\\d{8}T\\d{9}Z-[0-9a-f]{8}\\b',
  '(?<![\\w/.-])runbooks?(?![\\w/-]|\\.\\w)',
  '\\b(?:kept|maintained) (?:somewhere )?outside (?:of )?(?:this|the) repo(?:sitory)?\\b',
  '\\b(?:is|are|lives?) outside (?:of )?this repo(?:sitory)?\\b',
].map((source) => new RegExp(source.replaceAll(' ', '\\s+'), 'gi'));

// Headings count only as headings: at the start of a line, followed by a colon or nothing.
// One mark per step, so that a long line of marks can be split in only one way.
const HEADING = /^[ \t]*(?:[#>*_-][ \t]*)*((?:still to do|left to do|left behind)(?:[*_]*:|(?=[*_ \t\r]*$)))/gim;

// Returns the words that were found, or an empty string.
export function findWorkNotes(text) {
  const found = new Set([...text.matchAll(HEADING)].map((match) => match[1]));
  for (const phrase of PHRASES) for (const match of text.matchAll(phrase)) found.add(match[0].replace(/\s+/g, ' '));
  return [...found].slice(0, 20).join(', ');
}

// Returns why this title and public text can't be published, or an empty string.
export function textProblem({ title, publicText }) {
  const text = publicText.trim();
  if (!text) return 'there is no public text';
  if (text.length > MAX_PUBLIC_TEXT) return `the public text has ${text.length} characters, and the limit is ${MAX_PUBLIC_TEXT}`;
  const found = findWorkNotes(`${title}\n${text}`);
  return found ? `the title or the public text holds work notes: ${found}` : '';
}
