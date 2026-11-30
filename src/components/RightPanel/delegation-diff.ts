import { diffArrays } from 'diff';

type DiffLine = { type: 'context' | 'removed' | 'added'; number: number; text: string };
type Hunk = { lines: DiffLine[] };
const context = 3;

// Compare the terminators too: adding a final newline is still a change.
function splitLines(text: string | null) {
  return text?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function buildDelegationDiff(before: string | null, after: string | null): { hunks: Hunk[] } | null {
  if (before === after) return { hunks: [] };
  const left = splitLines(before), right = splitLines(after);
  const sharedLength = Math.min(left.length, right.length);
  let prefix = 0, suffix = 0;
  while (prefix < sharedLength && left[prefix] === right[prefix]) prefix++;
  while (suffix < sharedLength - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++;
  // Remove unchanged outer regions before the bounded edit search. Keep
  // enough lines to display the first and last changed blocks.
  const start = Math.max(0, prefix - context);
  const trimEnd = Math.max(0, suffix - context);
  const oldMiddle = left.slice(prefix, left.length - suffix), newMiddle = right.slice(prefix, right.length - suffix);
  if (!oldMiddle.length && !newMiddle.length) return { hunks: [] };
  const changes = oldMiddle.length && newMiddle.length
    ? diffArrays(oldMiddle, newMiddle, { maxEditLength: 256 })
    : [{ value: oldMiddle.length ? oldMiddle : newMiddle, added: !oldMiddle.length, removed: !newMiddle.length }];
  if (!changes) return null;
  if (changes.some(change => (change.added || change.removed) && change.value.length > 1200)) return null;

  const hunks: Hunk[] = [];
  let oldLine = start, newLine = start;
  let lines: DiffLine[] = [];
  for (const change of [
    { value: left.slice(start, prefix), added: false, removed: false },
    ...changes,
    { value: left.slice(left.length - suffix, left.length - trimEnd), added: false, removed: false },
  ]) {
    const type = change.removed ? 'removed' : change.added ? 'added' : 'context';
    for (let i = 0; i < change.value.length; i++) {
      if (!change.added) oldLine++;
      if (!change.removed) newLine++;
      if (type === 'context' && i >= context && i < change.value.length - context) {
        if (i === context) { hunks.push({ lines }); lines = []; }
        continue;
      }
      lines.push({ type, number: change.removed ? oldLine : newLine, text: change.value[i].replace(/\r?\n$/u, '') });
    }
  }
  if (lines.length) hunks.push({ lines });
  return { hunks };
}
