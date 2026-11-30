import { describe, expect, it } from 'vitest';
import { buildDelegationDiff } from './delegation-diff';

const file = (size: number) => Array.from({ length: size }, (_, i) => `line ${i + 1}\n`);

describe('delegation diff', () => {
  it.each([400, 500])('opens the single edit near the end of a %i-line file', size => {
    const before = file(size), after = before.slice();
    after[size - 3] = 'updated\n';
    const diff = buildDelegationDiff(before.join(''), after.join(''));
    expect(diff?.hunks).toHaveLength(1);
    expect(diff?.hunks[0].lines.map(l => [l.type, l.number])).toEqual([
      ['context', size - 5], ['context', size - 4], ['context', size - 3],
      ['removed', size - 2], ['added', size - 2], ['context', size - 1], ['context', size],
    ]);
  });

  it('merges touching windows and separates changes across a long unchanged region', () => {
    const before = file(5000), after = before.slice();
    for (const i of [0, 7, 4999]) after[i] = 'modified\n';
    const hunks = buildDelegationDiff(before.join(''), after.join(''))?.hunks;
    expect(hunks).toHaveLength(2);
    expect(hunks?.map(h => h.lines.at(-1)?.number)).toEqual([11, 5000]);
    expect(hunks?.[1].lines[0].number).toBe(4997);
    after[8] = 'new value\n'; after[7] = before[7];
    expect(buildDelegationDiff(before.join(''), after.join(''))?.hunks).toHaveLength(3);
  });

  it('handles whole-file additions, removals and a changed final newline', () => {
    const added = file(400).join('');
    expect(buildDelegationDiff(null, added)?.hunks[0].lines.at(-1)).toEqual({ type: 'added', number: 400, text: 'line 400' });
    expect(buildDelegationDiff('old\n', null)?.hunks[0].lines[0].type).toBe('removed');
    expect(buildDelegationDiff('a', 'a\n')?.hunks[0].lines.map(l => l.type)).toEqual(['removed', 'added']);
    expect(buildDelegationDiff('', null)).toEqual({ hunks: [] });
    expect(buildDelegationDiff(added, added.toUpperCase())).toBeNull();
  });
});
