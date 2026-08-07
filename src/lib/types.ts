export interface Pool {
  name: string;
  size: number;
  allocated: number;
  free: number;
  health: 'ONLINE' | 'DEGRADED' | 'FAULTED' | 'OFFLINE' | 'UNAVAIL' | 'REMOVED' | 'UNKNOWN';
}

/**
 * A dataset and its descendants, as returned by `get_dataset_tree`.
 *
 * The hierarchy has arbitrary depth: a pool can hold year groups
 * (`tank/2025/HEATED_RIVALRY/HR_media`) next to root-level global partitions
 * (`tank/SFX`). Role is derived from the shape of the tree (see
 * {@link deriveNodeRole}), never stored.
 */
export interface DatasetNode {
  name: string;
  fullPath: string;
  mountpoint: string;
  used: number;
  available: number;
  mounted: boolean;
  children: DatasetNode[];
}

/**
 * What a node *means* in the studio's layout. Derived, so an existing two-level
 * pool renders exactly as it did before this hierarchy existed.
 */
export type NodeRole = 'group' | 'project' | 'partition' | 'globalPartition';

/**
 * Classify a node by the shape of the tree around it.
 *
 * - a leaf directly under the pool is a **global partition** (`tank/SFX`)
 * - a node whose children are all leaves is a **project** (`tank/2025/HR`)
 * - a node with at least one non-leaf child is a **group** (`tank/2025`)
 * - any deeper leaf is a **partition** (`tank/2025/HR/HR_media`)
 *
 * @param node - the dataset to classify
 * @param depth - segments below the pool: the pool itself is 0, `tank/SFX` is 1
 */
export function deriveNodeRole(node: DatasetNode, depth: number): NodeRole {
  const children = node.children ?? [];

  if (children.length === 0) {
    // A childless dataset sitting straight on the pool is a shared global
    // partition (SFX, TRANSFERT); anything deeper is a project's partition.
    return depth <= 1 ? 'globalPartition' : 'partition';
  }

  // One non-leaf child is enough to make this a grouping level (a year), because
  // a project's children are partitions and partitions do not nest in practice.
  return children.some((child) => (child.children?.length ?? 0) > 0) ? 'group' : 'project';
}

/**
 * Deepest a dataset may sit below the pool: `pool/group/project/partition`.
 *
 * A partition is a floor, not a container - it is the thing an editor mounts and
 * writes files into. The backend refuses to create anything deeper (see
 * `validate_dataset_depth` in `zfs.rs`); the UI hides the affordance so the two
 * never disagree.
 */
export const MAX_DATASET_DEPTH = 3;

/**
 * May a dataset sitting `depth` segments below the pool hold datasets of its own?
 *
 * Deliberately a function of DEPTH, not of leaf-ness: a year group or a project
 * the user just created is empty, and an empty container has to keep offering the
 * thing it exists for. Leaf-ness only ever tells you what a node *currently*
 * holds, never what it is allowed to hold.
 */
export function canHoldDatasets(depth: number): boolean {
  return depth >= 0 && depth < MAX_DATASET_DEPTH;
}

/**
 * What a dataset created directly under a parent at `parentDepth` becomes, or
 * `null` when that parent is already at the floor.
 *
 * The pool root is ambiguous by design - a root-level dataset is a year group or
 * a shared global partition depending only on what the user later puts in it, and
 * both are the same `zfs create`. It is reported as `group`; the create dialog
 * offers the other wording alongside it.
 */
export function childRoleAtDepth(parentDepth: number): NodeRole | null {
  switch (parentDepth) {
    case 0:
      return 'group';
    case 1:
      return 'project';
    case 2:
      return 'partition';
    default:
      return null;
  }
}

/** A place the create dialog is allowed to put a new dataset. */
export interface DatasetLocation {
  /** Full ZFS path of the parent (`ZFSIS`, `ZFSIS/2026`, `ZFSIS/2026/TCOTS`). */
  path: string;
  /** Segments below the pool: the pool root is 0. */
  depth: number;
  /** Last path segment - the pool name for the root. */
  name: string;
  /** `' › '`-joined segments below the pool; empty for the pool root. */
  breadcrumb: string;
  /** Role a dataset created here would take. */
  childRole: NodeRole;
  /** `zfs create` under an unmounted parent has nowhere to put its files. */
  mounted: boolean;
}

/**
 * Every valid parent in a pool, in tree order: the pool root, its groups and
 * their projects. Partitions are excluded because a partition is the floor of the
 * hierarchy - nothing may be created inside one.
 *
 * Pure, so the "where does this go" rule is tested once instead of being
 * re-derived by each caller that opens the dialog.
 */
export function datasetLocations(tree: DatasetNode | null | undefined): DatasetLocation[] {
  if (!tree) return [];

  const locations: DatasetLocation[] = [];

  const visit = (node: DatasetNode, depth: number): void => {
    const childRole = childRoleAtDepth(depth);
    // `null` means this node is already at the floor: it is not a location, and
    // neither is anything under it (there should not be anything under it).
    if (!childRole) return;

    locations.push({
      path: node.fullPath,
      depth,
      name: node.name,
      breadcrumb: datasetBreadcrumb(node.fullPath),
      childRole,
      mounted: node.mounted,
    });

    for (const child of node.children ?? []) visit(child, depth + 1);
  };

  visit(tree, datasetDepth(tree.fullPath));
  return locations;
}

/** Human label for a role, for dialog copy and section headings. */
export function nodeRoleLabel(role: NodeRole): string {
  switch (role) {
    case 'group':
      return 'Group';
    case 'project':
      return 'Project';
    case 'globalPartition':
      return 'Global Partition';
    default:
      return 'Partition';
  }
}

/** One entry of a directory listing. */
export interface DirEntry {
  name: string;
  size: number;
  mtimeMs: number;
  /** `file` | `dir` | `symlink` | `other` */
  kind: string;
  isDir: boolean;
  isHidden: boolean;
}

/** One page of a directory listing. */
export interface DirPage {
  entries: DirEntry[];
  total: number;
  hasMore: boolean;
}

export type JobKind = 'move' | 'delete' | 'emptyTrash';

export type JobState =
  | 'queued'
  | 'planning'
  | 'running'
  | 'completed'
  | 'completedWithErrors'
  | 'failed'
  | 'cancelled';

export type JobPhase = 'queued' | 'planning' | 'transferring' | 'deleting' | 'cleanup' | 'done';

/** Which denominator the backend says a percentage may be computed against. */
export type ProgressKind = 'bytes' | 'files' | 'indeterminate';

/** Which rung of the move ladder actually ran. */
export type MoveTier = 'rename' | 'clone' | 'copy';

export type ConflictPolicy = 'fail' | 'renameSuffix' | 'skip' | 'overwrite';

/** A file job as the backend records it - one row in the jobs strip/drawer. */
export interface JobRecord {
  id: string;
  kind: JobKind;
  state: JobState;
  phase: JobPhase;
  sources: string[];
  destDir: string | null;
  totalFiles: number | null;
  doneFiles: number;
  totalBytes: number | null;
  doneBytes: number;
  renamedCount: number;
  skippedCount: number;
  errorCount: number;
  tier: MoveTier | null;
  errors: string[];
  sudoUsed: boolean;
  currentPath: string | null;
  /**
   * Place in the single-slot FIFO while this job waits: 1 = next to run.
   * `null` once it is the job running, and on everything already finished.
   */
  queuePosition: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Payload of the batched `file-job-progress` event. */
export interface JobProgress {
  jobId: string;
  state: JobState;
  phase: JobPhase;
  progressKind: ProgressKind;
  doneBytes: number;
  totalBytes: number | null;
  doneFiles: number;
  totalFiles: number | null;
  currentPath: string | null;
  renamedCount: number;
  skippedCount: number;
  errorCount: number;
  tier: MoveTier | null;
  /** Place in the FIFO, so the drawer renumbers a queue without refetching. */
  queuePosition: number | null;
}

/** How a copy-on-write clone is performed on this pool, or why it cannot be. */
export interface CloneCapability {
  pool: string;
  supported: boolean;
  method: 'clonefile' | 'cpClone' | null;
  /** Raw value of `feature@block_cloning` (`enabled`, `active`, `disabled`, ...). */
  feature: string;
  /** Human-readable reason, shown when `supported` is false. */
  detail: string;
}

export interface DeviceInfo {
  name: string;
  state: string; // ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
}

export interface VdevInfo {
  name: string;
  vdevType: string; // mirror, raidz1, raidz2, raidz3, stripe, log, cache, spare
  state: string;
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
  devices: DeviceInfo[];
}

export interface PoolHealth {
  state: string;
  scanStatus: ScanStatus | null;
  errors: number;
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
  capacityPercent: number;
  vdevs: VdevInfo[];
}

export interface ScanStatus {
  scanType: 'scrub' | 'resilver';
  inProgress: boolean;
  percentComplete: number;
  timeRemaining: string | null;
  errorsFound: number;
  lastCompleted: string | null;
}

export interface AppSettings {
  selectedPool: string | null;
  scrubScheduleEnabled: boolean;
  scrubDay: number; // 0 = Sunday
  scrubHour: number; // 0-23
  healthPollInterval: number; // seconds
  firstLaunchComplete: boolean;
  launchAtStartup: boolean;
}

export type HealthStatus = 'online' | 'degraded' | 'faulted' | 'offline' | 'unknown';

export function getHealthStatus(state: string): HealthStatus {
  switch (state.toUpperCase()) {
    case 'ONLINE':
      return 'online';
    case 'DEGRADED':
      return 'degraded';
    case 'FAULTED':
      return 'faulted';
    case 'OFFLINE':
    case 'UNAVAIL':
    case 'REMOVED':
      return 'offline';
    default:
      return 'unknown';
  }
}

export function formatBytes(bytes: number): string {
  // Handle zero and invalid values
  if (bytes === 0) return '0 B';
  if (bytes < 0 || !Number.isFinite(bytes)) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(k)),
    sizes.length - 1
  );

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

/**
 * Breadcrumb label for a dataset: every segment after the pool, ' › '-joined.
 * `tank/2025/HEATED_RIVALRY` -> `2025 › HEATED_RIVALRY`. Matches the tray labels.
 */
export function datasetBreadcrumb(path: string): string {
  return path.split('/').filter(Boolean).slice(1).join(' › ');
}

/** How many segments below the pool a dataset sits. The pool itself is 0. */
export function datasetDepth(path: string): number {
  return Math.max(0, path.split('/').filter(Boolean).length - 1);
}

/** The pool a dataset path belongs to. */
export function datasetPool(path: string): string {
  return path.split('/')[0] ?? '';
}
