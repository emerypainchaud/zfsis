import { describe, it, expect } from 'vitest';
import { staleColumns, walkLevels } from '../FileColumns';

/**
 * The Miller walk's invalidation rule.
 *
 * The bug this pins: only the DEEPEST column was ever refreshed, because it is
 * the tab's own directory and the store hands its listing down as `liveEntries`.
 * Every ancestor column was left alone on the assumption that "a move never
 * changes what a PARENT directory contains except through the child you are
 * already looking at" — which stopped being true the moment every folder in
 * every column became a drop target. Dropping files into a column two levels up,
 * or creating a folder there from its own context menu, changed a directory that
 * stayed on screen showing the listing from before.
 */
describe('staleColumns', () => {
  const walk = ['/tank/p', '/tank/p/seq', '/tank/p/seq/sh010'];
  const deepest = '/tank/p/seq/sh010';

  it('refreshes an ancestor column whose directory the batch names', () => {
    expect(staleColumns(walk, ['/tank/p/seq'], deepest)).toEqual(['/tank/p/seq']);
  });

  it('leaves the deepest column to the store, which already refetched it', () => {
    // Both would otherwise list the same directory for the same event: the tab
    // through `refreshAffected`, and the walk through here.
    expect(staleColumns(walk, [deepest], deepest)).toEqual([]);
  });

  it('refreshes several columns when one batch touches several', () => {
    expect(staleColumns(walk, ['/tank/p', '/tank/p/seq'], deepest)).toEqual([
      '/tank/p',
      '/tank/p/seq',
    ]);
  });

  it('does not refresh an ancestor for a change below it', () => {
    // The event names the parent of what moved, so a change inside
    // `/tank/p/seq/sh010` says nothing about what `/tank/p` contains. Refreshing
    // every ancestor of every event is how a quiet copy becomes a listing storm.
    expect(staleColumns(['/tank/p', '/tank/p/seq'], ['/tank/p/seq/sh010'], deepest)).toEqual([]);
  });

  it('refreshes a column sitting BELOW a directory that changed', () => {
    // Same rule the tabs use (`isPathAffected`): a column parked inside a
    // directory that has just been moved away is showing something that is gone.
    // The changed directory itself is in the walk too, so both come back — and
    // the deepest one still does not, because the store owns it.
    expect(staleColumns(walk, ['/tank/p'], deepest)).toEqual(['/tank/p', '/tank/p/seq']);
  });

  it('is not fooled by a sibling whose name shares a prefix', () => {
    expect(staleColumns(['/tank/plates_old'], ['/tank/plates'], null)).toEqual([]);
  });

  it('does nothing for an empty batch', () => {
    expect(staleColumns(walk, [], deepest)).toEqual([]);
  });

  it('treats every column as fair game when no column is the live one', () => {
    // A walk whose deepest column is not (yet) the tab's directory — mid
    // navigation — has nobody else refreshing it.
    expect(staleColumns(walk, [deepest], null)).toEqual([deepest]);
  });
});

describe('walkLevels', () => {
  it('lists every directory from the root down to the path, inclusive', () => {
    expect(walkLevels('/tank/p', '/tank/p/seq/sh010')).toEqual([
      '/tank/p',
      '/tank/p/seq',
      '/tank/p/seq/sh010',
    ]);
  });

  it('is just the root when the walk has not descended', () => {
    expect(walkLevels('/tank/p', '/tank/p')).toEqual(['/tank/p']);
  });

  it('refuses to walk above the root it was given', () => {
    expect(walkLevels('/tank/p', '/somewhere/else')).toEqual(['/tank/p']);
  });
});
