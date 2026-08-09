import { describe, it, expect } from 'vitest';
import {
  MAX_DATASET_DEPTH,
  canHoldDatasets,
  childRoleAtDepth,
  datasetBreadcrumb,
  datasetDepth,
  datasetLocations,
  datasetPool,
  deriveNodeRole,
  moveTargets,
  nodeRoleLabel,
  subtreeHeight,
  type DatasetNode,
} from '../types';

/** Minimal node - the fields the role rules actually read. */
function node(fullPath: string, children: DatasetNode[] = []): DatasetNode {
  return {
    name: fullPath.split('/').pop() ?? fullPath,
    fullPath,
    mountpoint: `/Volumes/${fullPath}`,
    used: 0,
    available: 0,
    mounted: true,
    children,
  };
}

describe('deriveNodeRole', () => {
  it('treats a childless dataset straight on the pool as a global partition', () => {
    expect(deriveNodeRole(node('tank/SFX'), 1)).toBe('globalPartition');
    expect(deriveNodeRole(node('tank/TRANSFERT'), 1)).toBe('globalPartition');
  });

  it('treats a deeper childless dataset as a partition', () => {
    expect(deriveNodeRole(node('tank/2025/HR/HR_media'), 3)).toBe('partition');
    expect(deriveNodeRole(node('tank/HR/HR_media'), 2)).toBe('partition');
  });

  it('treats a node whose children are all leaves as a project', () => {
    const project = node('tank/2025/HEATED_RIVALRY', [
      node('tank/2025/HEATED_RIVALRY/HR_media'),
      node('tank/2025/HEATED_RIVALRY/HR_cache'),
    ]);
    expect(deriveNodeRole(project, 2)).toBe('project');
  });

  it('treats a node with at least one non-leaf child as a group', () => {
    const year = node('tank/2025', [
      node('tank/2025/SOLO_PROJECT'),
      node('tank/2025/HEATED_RIVALRY', [node('tank/2025/HEATED_RIVALRY/HR_media')]),
    ]);
    expect(deriveNodeRole(year, 1)).toBe('group');
  });

  it('renders an existing two-level pool exactly as before - the compat story', () => {
    const legacyProject = node('tank/PROJECT', [
      node('tank/PROJECT/Media_Bin_01'),
      node('tank/PROJECT/Media_Bin_02'),
    ]);
    expect(deriveNodeRole(legacyProject, 1)).toBe('project');
    expect(deriveNodeRole(legacyProject.children[0], 2)).toBe('partition');
  });

  it('does not depend on depth once a node has children', () => {
    const deep = node('tank/2025/a/b', [node('tank/2025/a/b/c')]);
    expect(deriveNodeRole(deep, 3)).toBe('project');
  });

  it('survives a node whose children array is missing', () => {
    const malformed = { ...node('tank/SFX'), children: undefined } as unknown as DatasetNode;
    expect(deriveNodeRole(malformed, 1)).toBe('globalPartition');
  });
});

/**
 * The depth floor is written down TWICE — once here in TypeScript and once in
 * Rust as `MAX_DATASET_DEPTH` in `src-tauri/src/commands/zfs.rs`, where
 * `validate_dataset_depth` enforces it. Two constants, one rule: if they ever
 * disagree the UI offers a "New partition" button the backend then refuses, or
 * hides one it would have accepted.
 *
 * There is no shared source to derive either from (no codegen, no schema), so
 * the next best thing is a pin on BOTH sides: this test fails if the TS value
 * moves, its Rust twin fails if the Rust value moves, and whoever changes one
 * is told to change the other. Deliberately a bare literal rather than anything
 * derived — a test that computes the answer from the constant it is checking
 * pins nothing.
 */
describe('MAX_DATASET_DEPTH — cross-language pin', () => {
  it('is 3, the same as MAX_DATASET_DEPTH in src-tauri/src/commands/zfs.rs', () => {
    expect(MAX_DATASET_DEPTH).toBe(3);
  });

  it('spells out the shape that number stands for: pool/group/project/partition', () => {
    // Read as: three segments BELOW the pool, so the deepest legal dataset name
    // has four segments in total and a partition can hold nothing.
    expect(datasetDepth('ZFSIS/2026/TCOTS/TCOTS_media')).toBe(MAX_DATASET_DEPTH);
    expect(canHoldDatasets(datasetDepth('ZFSIS/2026/TCOTS/TCOTS_media'))).toBe(false);
    expect(canHoldDatasets(datasetDepth('ZFSIS/2026/TCOTS'))).toBe(true);
  });
});

describe('canHoldDatasets', () => {
  it('allows the three rungs above the floor', () => {
    expect(canHoldDatasets(0)).toBe(true); // the pool root
    expect(canHoldDatasets(1)).toBe(true); // a year group
    expect(canHoldDatasets(2)).toBe(true); // a project
  });

  it('refuses a partition and anything deeper', () => {
    expect(canHoldDatasets(MAX_DATASET_DEPTH)).toBe(false);
    expect(canHoldDatasets(4)).toBe(false);
  });

  it('does not depend on whether the node currently has children', () => {
    // The whole point: an empty group the user just made is still a container.
    const emptyGroup = node('ZFSIS/2027');
    expect(canHoldDatasets(datasetDepth(emptyGroup.fullPath))).toBe(true);
  });

  it('rejects a nonsense depth rather than treating it as the root', () => {
    expect(canHoldDatasets(-1)).toBe(false);
  });
});

describe('childRoleAtDepth', () => {
  it('names what each level creates', () => {
    expect(childRoleAtDepth(0)).toBe('group');
    expect(childRoleAtDepth(1)).toBe('project');
    expect(childRoleAtDepth(2)).toBe('partition');
  });

  it('returns null at the floor, so callers can hide the affordance', () => {
    expect(childRoleAtDepth(MAX_DATASET_DEPTH)).toBeNull();
    expect(childRoleAtDepth(9)).toBeNull();
  });
});

describe('datasetLocations', () => {
  /** The live pool: ZFSIS/2026/TCOTS/{TCOTS_media,TCOTS_render} + two globals. */
  const pool = node('ZFSIS', [
    node('ZFSIS/2026', [
      node('ZFSIS/2026/TCOTS', [
        node('ZFSIS/2026/TCOTS/TCOTS_media'),
        node('ZFSIS/2026/TCOTS/TCOTS_render'),
      ]),
    ]),
    node('ZFSIS/SFX'),
    node('ZFSIS/TRANSFERT'),
  ]);

  it('offers the pool root, the groups and the projects - and nothing else', () => {
    expect(datasetLocations(pool).map((l) => l.path)).toEqual([
      'ZFSIS',
      'ZFSIS/2026',
      'ZFSIS/2026/TCOTS',
      'ZFSIS/SFX',
      'ZFSIS/TRANSFERT',
    ]);
  });

  it('never offers a partition as a location', () => {
    const paths = datasetLocations(pool).map((l) => l.path);
    expect(paths).not.toContain('ZFSIS/2026/TCOTS/TCOTS_media');
    expect(paths).not.toContain('ZFSIS/2026/TCOTS/TCOTS_render');
  });

  it('reports what each location would create', () => {
    const byPath = new Map(datasetLocations(pool).map((l) => [l.path, l]));
    expect(byPath.get('ZFSIS')?.childRole).toBe('group');
    expect(byPath.get('ZFSIS/2026')?.childRole).toBe('project');
    expect(byPath.get('ZFSIS/2026/TCOTS')?.childRole).toBe('partition');
    // A root-level leaf is indistinguishable from a group nobody filled yet
    expect(byPath.get('ZFSIS/SFX')?.childRole).toBe('project');
  });

  it('carries the depth, the name, the breadcrumb and the mount state', () => {
    const [root, , project] = datasetLocations(pool);
    expect(root).toMatchObject({ depth: 0, name: 'ZFSIS', breadcrumb: '' });
    expect(project).toMatchObject({
      depth: 2,
      name: 'TCOTS',
      breadcrumb: '2026 › TCOTS',
      mounted: true,
    });
  });

  it('surfaces an unmounted parent rather than dropping it', () => {
    const unmounted = { ...node('ZFSIS/TRANSFERT'), mounted: false };
    const locations = datasetLocations(node('ZFSIS', [unmounted]));
    expect(locations.map((l) => l.mounted)).toEqual([true, false]);
  });

  it('keeps an empty group and an empty project as valid locations', () => {
    // Freshly created and still empty - the case leaf-ness would have excluded
    const fresh = node('ZFSIS', [node('ZFSIS/2027', [node('ZFSIS/2027/NEW_SHOW')])]);
    expect(datasetLocations(fresh).map((l) => l.path)).toEqual([
      'ZFSIS',
      'ZFSIS/2027',
      'ZFSIS/2027/NEW_SHOW',
    ]);
  });

  it('does not descend past a partition even if one somehow has children', () => {
    // A pre-cap dataset created from the CLI still lists; it just is not a place
    // the dialog will offer to create into.
    const overDeep = node('ZFSIS', [
      node('ZFSIS/2026', [
        node('ZFSIS/2026/TCOTS', [
          node('ZFSIS/2026/TCOTS/TCOTS_media', [node('ZFSIS/2026/TCOTS/TCOTS_media/dailies')]),
        ]),
      ]),
    ]);
    const paths = datasetLocations(overDeep).map((l) => l.path);
    expect(paths).toEqual(['ZFSIS', 'ZFSIS/2026', 'ZFSIS/2026/TCOTS']);
  });

  it('handles no tree at all', () => {
    expect(datasetLocations(null)).toEqual([]);
    expect(datasetLocations(undefined)).toEqual([]);
  });

  it('survives a node whose children array is missing', () => {
    const malformed = { ...node('ZFSIS'), children: undefined } as unknown as DatasetNode;
    expect(datasetLocations(malformed).map((l) => l.path)).toEqual(['ZFSIS']);
  });
});

describe('subtreeHeight', () => {
  it('counts the levels below a node, not the nodes', () => {
    expect(subtreeHeight(node('ZFSIS/SFX'))).toBe(0);
    expect(subtreeHeight(node('ZFSIS/2026/TCOTS', [node('ZFSIS/2026/TCOTS/TCOTS_media')]))).toBe(1);
    expect(
      subtreeHeight(
        node('ZFSIS/2026', [node('ZFSIS/2026/TCOTS', [node('ZFSIS/2026/TCOTS/TCOTS_media')])])
      )
    ).toBe(2);
  });

  it('takes the deepest branch, not the first', () => {
    const lopsided = node('ZFSIS/2026', [
      node('ZFSIS/2026/SOLO'),
      node('ZFSIS/2026/TCOTS', [node('ZFSIS/2026/TCOTS/TCOTS_media')]),
    ]);
    expect(subtreeHeight(lopsided)).toBe(2);
  });

  it('survives a node whose children array is missing', () => {
    const malformed = { ...node('ZFSIS/SFX'), children: undefined } as unknown as DatasetNode;
    expect(subtreeHeight(malformed)).toBe(0);
  });
});

describe('moveTargets', () => {
  //  ZFSIS
  //  ├── 2026
  //  │   └── TCOTS
  //  │       ├── TCOTS_media
  //  │       └── TCOTS_render
  //  ├── 2027
  //  ├── SFX
  //  └── TRANSFERT
  const media = node('ZFSIS/2026/TCOTS/TCOTS_media');
  const tcots = node('ZFSIS/2026/TCOTS', [media, node('ZFSIS/2026/TCOTS/TCOTS_render')]);
  const y2026 = node('ZFSIS/2026', [tcots]);
  const y2027 = node('ZFSIS/2027');
  const sfx = node('ZFSIS/SFX');
  const pool = node('ZFSIS', [y2026, y2027, sfx, node('ZFSIS/TRANSFERT')]);

  it('offers the pool root to a partition, which is how it becomes a global one', () => {
    // A partition is childless, so it fits at any depth - and landing straight
    // on the pool root is exactly what makes it a shared global partition
    const targets = moveTargets(pool, media).map((l) => l.path);
    expect(targets).toContain('ZFSIS');
    expect(deriveNodeRole(media, 1)).toBe('globalPartition');

    expect(targets).toEqual([
      'ZFSIS',
      'ZFSIS/2026',
      'ZFSIS/2027',
      'ZFSIS/SFX',
      'ZFSIS/TRANSFERT',
    ]);
  });

  it('excludes the parent the dataset is already in', () => {
    // `ZFSIS/2026/TCOTS` is where TCOTS_media already lives - going back there
    // is a no-op, not a move
    expect(moveTargets(pool, media).map((l) => l.path)).not.toContain('ZFSIS/2026/TCOTS');
  });

  it('excludes the dataset itself and everything under it', () => {
    const targets = moveTargets(pool, tcots).map((l) => l.path);
    expect(targets).not.toContain('ZFSIS/2026/TCOTS');
    // Its own partitions are not locations at all, but be explicit about it
    expect(targets.some((path) => path.startsWith('ZFSIS/2026/TCOTS/'))).toBe(false);
    // ...and the parent it already has is gone too
    expect(targets).not.toContain('ZFSIS/2026');
    expect(targets).toEqual(['ZFSIS', 'ZFSIS/2027', 'ZFSIS/SFX', 'ZFSIS/TRANSFERT']);
  });

  it('refuses a destination where the subtree would fall past the floor', () => {
    // A year group carries two levels below it, so it fits nowhere but the pool
    // root - which is the parent it already has
    expect(moveTargets(pool, y2026)).toEqual([]);

    // The same group under a pool that has an empty sibling group is still
    // refused: 2028 sits at depth 1, so 2026's partitions would land at 4
    const twoGroups = node('ZFSIS', [y2026, node('ZFSIS/2028')]);
    expect(moveTargets(twoGroups, y2026)).toEqual([]);
  });

  it('lets an empty group move like the container it is', () => {
    // 2027 has no children yet, so it may go anywhere except the root it is on
    expect(moveTargets(pool, y2027).map((l) => l.path)).toEqual([
      'ZFSIS/2026',
      'ZFSIS/2026/TCOTS',
      'ZFSIS/SFX',
      'ZFSIS/TRANSFERT',
    ]);
  });

  it('does not treat a prefix sibling as part of the subtree', () => {
    const hr = node('ZFSIS/HR');
    const hrOld = node('ZFSIS/HR_OLD');
    const withSiblings = node('ZFSIS', [hr, hrOld]);
    // `ZFSIS/HR_OLD` is not below `ZFSIS/HR` - it is a perfectly good destination
    expect(moveTargets(withSiblings, hr).map((l) => l.path)).toEqual(['ZFSIS/HR_OLD']);
  });

  it('reports the destination as mounted or not, straight from the tree', () => {
    const unmountedYear = { ...node('ZFSIS/2028'), mounted: false };
    const withUnmounted = node('ZFSIS', [unmountedYear, sfx]);
    expect(moveTargets(withUnmounted, sfx).map((l) => l.mounted)).toEqual([false]);
  });

  it('handles no tree at all', () => {
    expect(moveTargets(null, sfx)).toEqual([]);
    expect(moveTargets(undefined, sfx)).toEqual([]);
  });
});

describe('nodeRoleLabel', () => {
  it('names every role', () => {
    expect(nodeRoleLabel('group')).toBe('Group');
    expect(nodeRoleLabel('project')).toBe('Project');
    expect(nodeRoleLabel('partition')).toBe('Partition');
    expect(nodeRoleLabel('globalPartition')).toBe('Global Partition');
  });
});

describe('dataset path helpers', () => {
  it('builds the same breadcrumb the tray labels use', () => {
    expect(datasetBreadcrumb('tank/PROJECT')).toBe('PROJECT');
    expect(datasetBreadcrumb('tank/2025/HEATED_RIVALRY')).toBe('2025 › HEATED_RIVALRY');
    expect(datasetBreadcrumb('tank/2025/HR/HR_media')).toBe('2025 › HR › HR_media');
    expect(datasetBreadcrumb('tank')).toBe('');
  });

  it('counts segments below the pool', () => {
    expect(datasetDepth('tank')).toBe(0);
    expect(datasetDepth('tank/SFX')).toBe(1);
    expect(datasetDepth('tank/2025/HR/HR_media')).toBe(3);
  });

  it('reads the pool off a path', () => {
    expect(datasetPool('tank/2025/HR')).toBe('tank');
    expect(datasetPool('tank')).toBe('tank');
  });
});
