import { describe, it, expect } from 'vitest';
import type { DirEntry } from '@/lib/types';
import {
  activatesPane,
  activateTab,
  activeTab,
  affectedTabIds,
  closeTab,
  cycleTab,
  duplicateTab,
  emptyTab,
  isPathAffected,
  isViewMode,
  knownTransferBytes,
  newPane,
  openTab,
  readViewMode,
  setTabViewMode,
  tabTitle,
  tabTooltip,
  verbPane,
  VIEW_MODES,
  withActiveTab,
  withTab,
  writeViewMode,
  type PaneState,
  type PrefStorage,
  type TabState,
} from '../fileBrowserTabs';

/** A tab rooted at `dataset`, sitting at `path` (defaults to the root). */
function rooted(dataset: string, mountpoint: string, path?: string): TabState {
  return { ...emptyTab(), rootDataset: dataset, rootPath: mountpoint, path: path ?? mountpoint };
}

/** A pane holding `tabs`, showing the first one. */
function paneOf(...tabs: TabState[]): PaneState {
  return { tabs, activeTabId: tabs[0].id };
}

describe('newPane / emptyTab', () => {
  it('starts as one empty tab, which is the tab it shows', () => {
    const pane = newPane();
    expect(pane.tabs).toHaveLength(1);
    expect(pane.activeTabId).toBe(pane.tabs[0].id);
    expect(activeTab(pane).rootDataset).toBeNull();
  });

  it('gives every tab its own identity', () => {
    expect(emptyTab().id).not.toBe(emptyTab().id);
  });
});

describe('openTab', () => {
  it('appends and switches to the new tab', () => {
    const pane = openTab(newPane());
    expect(pane.tabs).toHaveLength(2);
    expect(pane.activeTabId).toBe(pane.tabs[1].id);
  });

  it('opens in the picker state when given no dataset', () => {
    expect(activeTab(openTab(newPane())).rootDataset).toBeNull();
  });

  it('leaves the tabs it was given untouched', () => {
    const before = newPane();
    const first = before.tabs[0];
    const after = openTab(before, rooted('tank/vfx', '/tank/vfx'));
    expect(after.tabs[0]).toBe(first);
    expect(before.tabs).toHaveLength(1);
  });
});

describe('duplicateTab', () => {
  it('copies the location under a fresh identity, with nothing listed yet', () => {
    const source = { ...rooted('tank/vfx', '/tank/vfx', '/tank/vfx/shots'), showHidden: true };
    const copy = duplicateTab(source);
    expect(copy.id).not.toBe(source.id);
    expect(copy.path).toBe('/tank/vfx/shots');
    expect(copy.rootDataset).toBe('tank/vfx');
    expect(copy.showHidden).toBe(true);
    expect(copy.entries).toEqual([]);
    expect(copy.selection.size).toBe(0);
  });
});

describe('closeTab', () => {
  it('closing a background tab does not move you', () => {
    const [a, b, c] = [emptyTab(), emptyTab(), emptyTab()];
    const pane = { tabs: [a, b, c], activeTabId: b.id };
    const after = closeTab(pane, c.id);
    expect(after.tabs.map((tab) => tab.id)).toEqual([a.id, b.id]);
    expect(after.activeTabId).toBe(b.id);
  });

  it('closing the showing tab moves to the one that slides into its place', () => {
    const [a, b, c] = [emptyTab(), emptyTab(), emptyTab()];
    const after = closeTab({ tabs: [a, b, c], activeTabId: b.id }, b.id);
    expect(after.activeTabId).toBe(c.id);
  });

  it('closing the LAST tab in the strip falls back to the one before it', () => {
    const [a, b] = [emptyTab(), emptyTab()];
    const after = closeTab({ tabs: [a, b], activeTabId: b.id }, b.id);
    expect(after.tabs.map((tab) => tab.id)).toEqual([a.id]);
    expect(after.activeTabId).toBe(a.id);
  });

  it('the only tab does not close - it resets to the picker state', () => {
    const only = rooted('tank/vfx', '/tank/vfx');
    const after = closeTab(paneOf(only), only.id);
    expect(after.tabs).toHaveLength(1);
    expect(after.tabs[0].rootDataset).toBeNull();
    expect(after.tabs[0].path).toBeNull();
    // A NEW tab, so a listing still in flight for the old one cannot paint here.
    expect(after.tabs[0].id).not.toBe(only.id);
    expect(after.activeTabId).toBe(after.tabs[0].id);
  });

  it('an unknown id changes nothing', () => {
    const pane = newPane();
    expect(closeTab(pane, 'nope')).toBe(pane);
  });
});

describe('activateTab', () => {
  it('switches to the named tab', () => {
    const [a, b] = [emptyTab(), emptyTab()];
    expect(activateTab({ tabs: [a, b], activeTabId: a.id }, b.id).activeTabId).toBe(b.id);
  });

  it('an unknown id is a no-op, not a reset', () => {
    const pane = newPane();
    expect(activateTab(pane, 'nope')).toBe(pane);
  });
});

describe('cycleTab', () => {
  it('wraps forwards past the last tab', () => {
    const [a, b, c] = [emptyTab(), emptyTab(), emptyTab()];
    const pane = { tabs: [a, b, c], activeTabId: c.id };
    expect(cycleTab(pane, 1).activeTabId).toBe(a.id);
  });

  it('wraps backwards past the first', () => {
    const [a, b, c] = [emptyTab(), emptyTab(), emptyTab()];
    const pane = { tabs: [a, b, c], activeTabId: a.id };
    expect(cycleTab(pane, -1).activeTabId).toBe(c.id);
  });

  it('does nothing with a single tab', () => {
    const pane = newPane();
    expect(cycleTab(pane, 1)).toBe(pane);
  });
});

describe('withTab / withActiveTab', () => {
  it('patches one tab and leaves its siblings identical', () => {
    const [a, b] = [emptyTab(), emptyTab()];
    const after = withTab({ tabs: [a, b], activeTabId: a.id }, b.id, { showHidden: true });
    expect(after.tabs[0]).toBe(a);
    expect(after.tabs[1].showHidden).toBe(true);
    expect(b.showHidden).toBe(false); // the input is not mutated
  });

  it('withActiveTab targets the showing tab', () => {
    const [a, b] = [emptyTab(), emptyTab()];
    const after = withActiveTab({ tabs: [a, b], activeTabId: b.id }, { anchor: 4 });
    expect(activeTab(after).anchor).toBe(4);
    expect(after.tabs[0].anchor).toBe(-1);
  });
});

describe('tabTitle', () => {
  it('names an empty tab for what it is', () => {
    expect(tabTitle(emptyTab())).toEqual({ prefix: '', label: 'New tab' });
  });

  it('at the dataset root: pool as the prefix, dataset as the label', () => {
    expect(tabTitle(rooted('tank/projects/adelaide', '/tank/projects/adelaide'))).toEqual({
      prefix: 'tank',
      label: 'adelaide',
    });
  });

  it('below the root: the dataset becomes the prefix, the folder the label', () => {
    expect(
      tabTitle(rooted('tank/projects/adelaide', '/tank/projects/adelaide', '/tank/projects/adelaide/shots/sh010'))
    ).toEqual({ prefix: 'adelaide', label: 'sh010' });
  });

  it('a trailing slash does not name the tab after an empty segment', () => {
    expect(tabTitle(rooted('tank/vfx', '/tank/vfx', '/tank/vfx/shots/'))).toEqual({
      prefix: 'vfx',
      label: 'shots',
    });
  });

  it('a single-segment dataset has no pool prefix to show', () => {
    expect(tabTitle(rooted('tank', '/tank'))).toEqual({ prefix: '', label: 'tank' });
  });
});

describe('tabTooltip', () => {
  it('says what an empty tab needs', () => {
    expect(tabTooltip(emptyTab())).toMatch(/pick a dataset/i);
  });

  it('carries the whole location', () => {
    expect(tabTooltip(rooted('tank/vfx', '/tank/vfx', '/tank/vfx/a'))).toBe('tank/vfx · /tank/vfx/a');
  });
});

describe('isPathAffected', () => {
  it('the changed directory itself is affected', () => {
    expect(isPathAffected('/tank/vfx/shots', '/tank/vfx/shots')).toBe(true);
  });

  it('anything below the changed directory is affected', () => {
    expect(isPathAffected('/tank/vfx/shots/sh010', '/tank/vfx/shots')).toBe(true);
  });

  it('an ANCESTOR is not: one file changing deep down is not a reason to relist', () => {
    expect(isPathAffected('/tank/vfx', '/tank/vfx/shots')).toBe(false);
  });

  it('a sibling that merely shares a prefix is not affected', () => {
    expect(isPathAffected('/tank/vfx-archive', '/tank/vfx')).toBe(false);
  });

  it('a tab with no directory is never affected', () => {
    expect(isPathAffected(null, '/tank/vfx')).toBe(false);
  });
});

describe('affectedTabIds', () => {
  it('finds every tab in the pane the change touches, whether showing or not', () => {
    const here = rooted('tank/vfx', '/tank/vfx', '/tank/vfx/shots');
    const below = rooted('tank/vfx', '/tank/vfx', '/tank/vfx/shots/sh010');
    const elsewhere = rooted('tank/edit', '/tank/edit');
    const pane = paneOf(here, below, elsewhere);
    expect(affectedTabIds(pane, ['/tank/vfx/shots'])).toEqual([here.id, below.id]);
  });

  it('returns nothing when the change is somewhere nobody is looking', () => {
    expect(affectedTabIds(paneOf(rooted('tank/vfx', '/tank/vfx')), ['/tank/edit'])).toEqual([]);
  });
});

/**
 * Regression for the stale-pane bug (job `bfa8eff8`: 150 files,
 * `/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/plates/sh0010` -> `.../edit`).
 *
 * The matching rule below was never wrong - refusing to relist an ancestor is
 * deliberate. What was wrong was the payload: the backend only reported the
 * parent of every FILE it touched, which for a directory move is always inside
 * the moved tree. These tests pin BOTH shapes against the two panes that were
 * open, so a future change to either side has to break one of them.
 */
describe('fs-changed payload shapes (stale-pane regression)', () => {
  const SOURCE_PANE = '/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/plates';
  const DEST_PANE = '/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/edit';

  it('the payload the bug shipped refreshed neither open pane', () => {
    const buggy = [`${SOURCE_PANE}/sh0010`, `${DEST_PANE}/sh0010`];
    expect(buggy.some((path) => isPathAffected(SOURCE_PANE, path))).toBe(false);
    expect(buggy.some((path) => isPathAffected(DEST_PANE, path))).toBe(false);
  });

  it('naming the two directories themselves refreshes both panes', () => {
    const fixed = [DEST_PANE, SOURCE_PANE];
    expect(fixed.some((path) => isPathAffected(SOURCE_PANE, path))).toBe(true);
    expect(fixed.some((path) => isPathAffected(DEST_PANE, path))).toBe(true);
  });

  it('a tab parked inside the folder that moved away is refreshed too', () => {
    // Still carried by the per-file notes, which the fix keeps rather than
    // replaces: a pane three levels into the moved tree is showing a lie.
    const inside = `${SOURCE_PANE}/sh0010`;
    expect(isPathAffected(inside, `${SOURCE_PANE}/sh0010`)).toBe(true);
    expect(isPathAffected(`${inside}/plates`, `${SOURCE_PANE}/sh0010`)).toBe(true);
  });

  it('an unrelated dataset in the other pane is left alone', () => {
    expect(isPathAffected('/Volumes/ZFSIS/TRANSFERT', SOURCE_PANE)).toBe(false);
    expect(isPathAffected('/Volumes/ZFSIS/TRANSFERT', DEST_PANE)).toBe(false);
  });
});

// --------------------------------------------------------------- view modes
//
// MUTATION NOTE, as above: each block names what it fails against.
//   * setTabViewMode identity → returning a fresh pane on every click would
//     invalidate the pane's memoised rows (and restart the columns walk) each
//     time the already-active view button is pressed.
//   * closeTab keeps the view → the reducer used to hand back a plain
//     `newPane()`, so emptying a columns pane silently snapped it to list.
//   * readViewMode fallback   → an unparseable or hand-edited value must land
//     on list rather than on `undefined`, which would render no view at all.

/** A `localStorage` stand-in, since the unit run has no DOM. */
function fakeStorage(seed?: string): PrefStorage & { value: string | null } {
  return {
    value: seed ?? null,
    getItem() {
      return this.value;
    },
    setItem(_key: string, value: string) {
      this.value = value;
    },
  };
}

describe('view mode — the tab field', () => {
  it('offers exactly the three pigeon views, in the switcher order', () => {
    expect(VIEW_MODES).toEqual(['list', 'columns', 'grid']);
  });

  it('opens a tab in list unless told otherwise', () => {
    expect(emptyTab().viewMode).toBe('list');
    expect(emptyTab('columns').viewMode).toBe('columns');
    expect(newPane('grid').tabs[0].viewMode).toBe('grid');
  });

  it('carries the view into a duplicate — same place, same geometry', () => {
    const tab = { ...rooted('tank/a', '/mnt/a'), viewMode: 'columns' as const };
    expect(duplicateTab(tab).viewMode).toBe('columns');
  });

  it('recognises only the three real views', () => {
    expect(isViewMode('list')).toBe(true);
    expect(isViewMode('columns')).toBe(true);
    expect(isViewMode('grid')).toBe(true);
    expect(isViewMode('miller')).toBe(false);
    expect(isViewMode(null)).toBe(false);
    expect(isViewMode(undefined)).toBe(false);
  });
});

describe('setTabViewMode', () => {
  it('switches the SHOWING tab and leaves the pane\'s others alone', () => {
    const a = rooted('tank/a', '/mnt/a');
    const b = rooted('tank/b', '/mnt/b');
    const next = setTabViewMode(paneOf(a, b), 'grid');
    expect(activeTab(next).viewMode).toBe('grid');
    expect(next.tabs[1].viewMode).toBe('list');
  });

  it('returns the SAME pane when the view is already the one asked for', () => {
    const pane = paneOf(rooted('tank/a', '/mnt/a'));
    expect(setTabViewMode(pane, 'list')).toBe(pane);
  });

  it('never mutates the pane it was handed', () => {
    const pane = paneOf(rooted('tank/a', '/mnt/a'));
    setTabViewMode(pane, 'columns');
    expect(activeTab(pane).viewMode).toBe('list');
  });

  it('keeps the view when the last tab is closed and the pane resets', () => {
    const pane = setTabViewMode(paneOf(rooted('tank/a', '/mnt/a')), 'columns');
    const emptied = closeTab(pane, pane.activeTabId);
    expect(emptied.tabs).toHaveLength(1);
    expect(activeTab(emptied).rootDataset).toBeNull();
    expect(activeTab(emptied).viewMode).toBe('columns');
  });
});

describe('readViewMode / writeViewMode', () => {
  it('round-trips a stored default', () => {
    const store = fakeStorage();
    writeViewMode(store, 'k', 'columns');
    expect(readViewMode(store, 'k')).toBe('columns');
  });

  it('falls back to list for an absent, unknown or hand-edited value', () => {
    expect(readViewMode(fakeStorage(), 'k')).toBe('list');
    expect(readViewMode(fakeStorage('miller'), 'k')).toBe('list');
    expect(readViewMode(fakeStorage(''), 'k')).toBe('list');
    expect(readViewMode(null, 'k')).toBe('list');
  });

  it('survives a storage that throws (private mode) on both halves', () => {
    const hostile: PrefStorage = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };
    expect(readViewMode(hostile, 'k')).toBe('list');
    expect(() => writeViewMode(hostile, 'k', 'grid')).not.toThrow();
  });
});

describe('verbPane / activatesPane', () => {
  // The bug: a row click in the EMBEDDED pane (the one the dataset detail page
  // draws inline) called `setActivePane('embedded')`. From then on ⌘T, ⌘W,
  // Ctrl+Tab and the New tab button all acted on a pane with no tab strip,
  // sitting on another screen — tabs opened and closed where nobody could see
  // them. `activatesPane` is the guard at the click; `verbPane` is the defence
  // at the verb, so a future caller cannot re-open the hole.
  it('never lets the embedded pane be a workbench verb target', () => {
    expect(verbPane('embedded')).toBe('left');
  });

  it('leaves a real pane alone', () => {
    expect(verbPane('left')).toBe('left');
    expect(verbPane('right')).toBe('right');
  });

  it('refuses activation from an embedded host, whichever slot drives it', () => {
    expect(activatesPane('embedded', true)).toBe(false);
    // Both facts are checked because they can disagree: `embedded` is the flag
    // the host passes, the slot is what the store is keyed by.
    expect(activatesPane('embedded', false)).toBe(false);
    expect(activatesPane('left', true)).toBe(false);
  });

  it('allows activation from a workbench pane', () => {
    expect(activatesPane('left', false)).toBe(true);
    expect(activatesPane('right', false)).toBe(true);
  });
});

describe('knownTransferBytes', () => {
  /** A tab listing `entries` at `path`. */
  function listed(path: string, entries: Array<Partial<DirEntry> & { name: string }>) {
    return {
      path,
      entries: entries.map(
        (entry): DirEntry => ({
          name: entry.name,
          isDir: entry.isDir ?? false,
          size: entry.size ?? 0,
          mtimeMs: 0,
          kind: entry.isDir ? 'dir' : 'file',
          isHidden: false,
        })
      ),
    };
  }

  const tab = listed('/tank/a', [
    { name: 'plate.exr', size: 1000 },
    { name: 'roto.exr', size: 500 },
    // A directory's dirent size is the size of the ENTRY, not of the tree
    // inside it. This is the number that used to be reported as the size of a
    // folder move.
    { name: 'renders', isDir: true, size: 96 },
  ]);

  it('adds up the files it can actually see', () => {
    expect(knownTransferBytes([tab], ['/tank/a/plate.exr', '/tank/a/roto.exr'])).toBe(1500);
  });

  it('reports NOTHING for a folder rather than its 96-byte dirent', () => {
    // 0 is the dialog's no-denominator signal: it says "Copied, then the source
    // is removed" instead of promising a 96-byte move of a 4 TB tree.
    expect(knownTransferBytes([tab], ['/tank/a/renders'])).toBe(0);
  });

  it('will not report a partial sum for a selection that contains a folder', () => {
    // The half it can measure is not "the size of this move", and presenting it
    // as one is the same lie in a smaller font.
    expect(knownTransferBytes([tab], ['/tank/a/plate.exr', '/tank/a/renders'])).toBe(0);
  });

  it('gives up on a source no open tab has listed', () => {
    expect(knownTransferBytes([tab], ['/tank/a/plate.exr', '/tank/b/other.exr'])).toBe(0);
  });

  it('consults every open tab, not just the one dragged from', () => {
    const other = listed('/tank/b', [{ name: 'other.exr', size: 250 }]);
    expect(knownTransferBytes([tab, other], ['/tank/a/plate.exr', '/tank/b/other.exr'])).toBe(1250);
  });

  it('handles a tab rooted at a path with a trailing separator', () => {
    const root = listed('/', [{ name: 'x.exr', size: 7 }]);
    // `listed` builds `//x.exr` for its own entries, so address the real one.
    const rooted = { path: '/', entries: [{ ...root.entries[0], name: 'x.exr' }] };
    expect(knownTransferBytes([rooted], ['/x.exr'])).toBe(7);
  });

  it('is 0 for an empty selection and for tabs that have listed nothing', () => {
    expect(knownTransferBytes([tab], [])).toBe(0);
    expect(knownTransferBytes([{ path: null, entries: [] }], ['/tank/a/plate.exr'])).toBe(0);
  });
});
