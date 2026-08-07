import { create } from 'zustand';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { ConflictPolicy, JobKind, JobProgress, JobRecord } from '@/lib/types';
import * as api from '@/lib/tauri';
import {
  inHistory,
  inStrip,
  normalizeFsJob,
  sortRows,
  stripSummary,
  type FsJobFeed,
  type JobRow,
  type StripSummary,
} from '@/lib/pigeon/jobs-progress';

/**
 * File jobs: the one list the strip, the drawer and any count chip all read.
 *
 * The progress *grammar* lives in the ported `pigeon/jobs-progress.ts` and is not
 * reimplemented here. That module speaks pigeon's snake_case feed shape, so the
 * only thing this store adds on that front is the mapper below - forking the
 * util to accept our field names would have forked its 40-odd tests with it.
 */

// ---------------------------------------------------------------------------
// camelCase JobRecord -> the snake_case contract pigeon/jobs-progress.ts reads
// ---------------------------------------------------------------------------

/**
 * A job as the STORE holds it.
 *
 * Identical to the backend's `JobRecord` except that `kind` may be `null`, which
 * means "a progress event arrived for a job we have never seen a record for, and
 * the record is on its way". A progress event carries only an id and counters —
 * it does not say WHAT the job is — so the placeholder cannot know, and guessing
 * `move` mislabels every delete and every empty-trash that starts before the
 * list has hydrated. The UI renders an unlabeled verb until `getJob` answers.
 *
 * The IPC shapes are untouched: this type exists purely on this side of the wire.
 */
export type StoredJob = Omit<JobRecord, 'kind'> & { kind: JobKind | null };

/**
 * Map our job states onto the four pigeon knows.
 *
 * `completedWithErrors` deliberately maps to `failed` rather than `done`: the
 * ambient strip has one line, and "1 job done" for a run that could not move 200
 * files is precisely the kind of quiet lie the progress model exists to prevent.
 * The exact state is still on the record, and the drawer renders that.
 */
function feedState(state: JobRecord['state']): string {
  switch (state) {
    case 'completed':
      return 'done';
    case 'completedWithErrors':
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      // queued / planning / running are all "the machine is working on it".
      //
      // A QUEUED job deliberately keeps mapping to `running` even though the
      // queue is now real: pigeon's grammar decides retention (`inStrip`) and
      // cancellability off this one field, and a job waiting its turn must stay
      // in the strip and stay cancellable. WHAT it is doing is a separate
      // question, answered by `JobRowView.queued` below - which is why that flag
      // exists rather than a fifth pigeon state that would have forked the port.
      return 'running';
  }
}

/**
 * One `JobRecord` in the shape `jobs-progress.ts` consumes.
 *
 * `totalBytes`/`totalFiles` are passed through as null when the backend has not
 * measured them yet; `fsJobProgress` reads a null denominator as indeterminate,
 * which is the whole point of it being nullable on the wire.
 */
export function toFsJobFeed(record: StoredJob): FsJobFeed {
  return {
    job_id: record.id,
    // `undefined` rather than a stand-in when the kind is not known yet: the
    // normalizer's own default applies, and no component reads the row's verb —
    // they read `record.kind`, which stays honestly null.
    verb: record.kind ?? undefined,
    state: feedState(record.state),
    files_done: record.doneFiles,
    files_total: record.totalFiles,
    failed: record.errorCount,
    bytes: record.doneBytes,
    bytes_total: record.totalBytes,
    current: record.currentPath ?? '',
    error: record.errors[0] ?? '',
    failures: record.errors,
    // A job that has not started yet still needs a sortable timestamp, or it
    // would sink below every finished row in the drawer.
    started_at: record.startedAt ?? record.createdAt,
    finished_at: record.finishedAt,
  };
}

/** A `JobRecord` normalized to pigeon's row shape, with the record kept alongside. */
export interface JobRowView extends JobRow {
  /**
   * The full record, for the fields pigeon's shape has no slot for — and the
   * one the selectors have already folded live progress into, so a component
   * reading `row.record.currentPath` sees the latest tick.
   */
  record: StoredJob;
  /**
   * Waiting its turn rather than doing anything. Live, cancellable and visible
   * like a running job - it just has not started, and a spinner on it would be
   * the same class of lie as a bar with no denominator.
   */
  queued: boolean;
  /** 1 = next to run. `null` on everything that is not waiting. */
  queuePosition: number | null;
}

export function toJobRow(record: StoredJob): JobRowView {
  return {
    ...normalizeFsJob(toFsJobFeed(record)),
    record,
    queued: record.state === 'queued',
    queuePosition: record.state === 'queued' ? (record.queuePosition ?? null) : null,
  };
}

/**
 * Fold the latest progress event into a record.
 *
 * Progress events are batched and therefore always at least as fresh as the
 * persisted record they arrive for.
 */
export function mergeProgress(record: StoredJob, progress: JobProgress): StoredJob {
  return {
    ...record,
    state: progress.state,
    phase: progress.phase,
    doneFiles: progress.doneFiles,
    totalFiles: progress.totalFiles,
    doneBytes: progress.doneBytes,
    totalBytes: progress.totalBytes,
    currentPath: progress.currentPath,
    renamedCount: progress.renamedCount,
    skippedCount: progress.skippedCount,
    errorCount: progress.errorCount,
    tier: progress.tier,
    queuePosition: progress.queuePosition ?? null,
  };
}

/**
 * A placeholder record for a job we have only ever seen a progress event for.
 *
 * Happens when a job is enqueued before `hydrate()` has returned, or is started
 * by another window; without this the first seconds of it would be invisible.
 *
 * `kind` is `null`, NOT `'move'`. A progress event says how far along a job is,
 * never what it is, so the old hard-coded `move` labelled every delete and every
 * empty-trash that arrived this way as a move — in the drawer, in the strip, for
 * as long as the job ran. The store fetches the real record instead (see
 * `backfillJob`) and the UI says "Working on…" in the meantime.
 */
export function recordFromProgress(progress: JobProgress): StoredJob {
  return mergeProgress(
    {
      id: progress.jobId,
      kind: null,
      state: progress.state,
      phase: progress.phase,
      sources: [],
      destDir: null,
      totalFiles: null,
      doneFiles: 0,
      totalBytes: null,
      doneBytes: 0,
      renamedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      tier: null,
      errors: [],
      sudoUsed: false,
      currentPath: null,
      queuePosition: null,
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
    },
    progress
  );
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface JobStoreState {
  /**
   * Hydrated history plus every job seen this session. Newest-first is a
   * selector's job — and so is folding `live` in: these are the records as the
   * BACKEND last stated them, never a locally-merged copy.
   */
  jobs: StoredJob[];
  /**
   * Latest progress per job id.
   *
   * The ONE place in-flight progress lives. It used to be two — `applyProgress`
   * also wrote a merged record into `jobs`, and the selectors merged again on
   * every read — which meant two answers to "how far along is this job" that
   * were only equal by luck, and an `applyFinished` that had to delete one of
   * them to stop the other winning. Now progress goes here and nowhere else, and
   * the fold happens exactly once, in `selectRows`.
   */
  live: Map<string, JobProgress>;
  isHydrated: boolean;
  isLoading: boolean;
  error: string | null;
  drawerOpen: boolean;

  hydrate: () => Promise<void>;
  applyProgress: (progress: JobProgress) => void;
  applyFinished: (record: JobRecord) => void;

  startMove: (
    sources: string[],
    destDir: string,
    conflictPolicy?: ConflictPolicy
  ) => Promise<string>;
  startDelete: (paths: string[]) => Promise<string>;
  startEmptyTrash: (pool: string) => Promise<string>;
  cancel: (jobId: string) => Promise<void>;

  setDrawerOpen: (open: boolean) => void;
}

/** Merge a record into the list, replacing any earlier version of the same job. */
function upsert(jobs: StoredJob[], record: StoredJob): StoredJob[] {
  const index = jobs.findIndex((job) => job.id === record.id);
  if (index === -1) return [record, ...jobs];
  const next = [...jobs];
  next[index] = record;
  return next;
}

/**
 * Job ids whose record is being fetched right now.
 *
 * Progress events are batched but frequent, and every one of them for an unknown
 * job would otherwise start its own `get_job` round trip — a placeholder that
 * takes two seconds to backfill would spend those two seconds asking repeatedly
 * for the same answer.
 */
const backfilling = new Set<string>();

/**
 * Fetch the real record behind a placeholder.
 *
 * Only ever replaces a placeholder: if the job finished while the fetch was in
 * flight, `applyFinished` has already landed the authoritative final record and
 * a `get_job` answer taken before it would be a step backwards.
 *
 * A failure is deliberately silent. The next `hydrate()` — on window focus, on
 * the drawer opening, on the next job being started — re-reads the whole list,
 * and a toast about a label that has not arrived yet would be noise about
 * nothing the user can act on.
 */
async function backfillJob(jobId: string): Promise<void> {
  if (backfilling.has(jobId)) return;
  backfilling.add(jobId);
  try {
    const record = await api.getJob(jobId);
    const current = useJobStore.getState().jobs.find((job) => job.id === jobId);
    if (current && current.kind === null) {
      useJobStore.setState({ jobs: upsert(useJobStore.getState().jobs, record) });
    }
  } catch {
    /* the next hydrate re-reads the list; a missing label is not worth a toast */
  } finally {
    backfilling.delete(jobId);
  }
}

export const useJobStore = create<JobStoreState>((set, get) => ({
  jobs: [],
  live: new Map(),
  isHydrated: false,
  isLoading: false,
  error: null,
  drawerOpen: false,

  hydrate: async () => {
    set({ isLoading: true, error: null });
    try {
      const jobs = await api.listJobs();

      // The records go in exactly as the backend stated them. Progress events
      // that arrived while the fetch was in flight are newer than what came
      // back, and they are still in `live` — `selectRows` folds them on top on
      // the next read, which is the only place that fold happens.
      set({ jobs, isHydrated: true, isLoading: false });
    } catch (error) {
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load jobs',
      });
    }
  },

  applyProgress: (progress) => {
    const live = new Map(get().live);
    live.set(progress.jobId, progress);

    // The record is NOT merged here — `selectRows` folds `live` over `jobs` on
    // every read, and doing it in both places is what made the two disagree.
    const jobs = get().jobs;
    if (jobs.some((job) => job.id === progress.jobId)) {
      set({ live });
      return;
    }

    // First sighting: a row has to exist for the strip to show anything at all,
    // so a placeholder goes in and the real record is fetched behind it.
    set({ live, jobs: upsert(jobs, recordFromProgress(progress)) });
    backfillJob(progress.jobId);
  },

  applyFinished: (record) => {
    // The finished event carries the authoritative final record, so the live
    // entry is dropped: keeping it would let a stale in-flight counter override
    // the final one on the next selector run.
    const live = new Map(get().live);
    live.delete(record.id);
    set({ live, jobs: upsert(get().jobs, record) });
  },

  startMove: async (sources, destDir, conflictPolicy) => {
    try {
      const jobId = await api.enqueueMoveJob(sources, destDir, conflictPolicy);
      set({ error: null });
      // A job that lands in the QUEUE may not run for minutes, and until it does
      // the only thing progress events carry is a bare id - so the real record
      // (its kind, its sources, its destination) is fetched now rather than when
      // the window next happens to take focus.
      get().hydrate();
      return jobId;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to start the move' });
      throw error;
    }
  },

  startDelete: async (paths) => {
    try {
      const jobId = await api.enqueueDeleteJob(paths);
      set({ error: null });
      get().hydrate();
      return jobId;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to start the delete' });
      throw error;
    }
  },

  startEmptyTrash: async (pool) => {
    try {
      const jobId = await api.emptyTrash(pool);
      set({ error: null });
      get().hydrate();
      return jobId;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to empty the trash' });
      throw error;
    }
  },

  cancel: async (jobId) => {
    await api.cancelJob(jobId);
  },

  setDrawerOpen: (open) => set({ drawerOpen: open }),
}));

// ---------------------------------------------------------------------------
// Selectors - three views of ONE list, so they cannot disagree
// ---------------------------------------------------------------------------

/** Every known job as a normalized row, live first then newest-first. */
export function selectRows(state: Pick<JobStoreState, 'jobs' | 'live'>): JobRowView[] {
  const rows = state.jobs.map((job) => {
    const progress = state.live.get(job.id);
    return toJobRow(progress ? mergeProgress(job, progress) : job);
  });
  return sortRows(rows) as JobRowView[];
}

/** Rows the ambient strip shows: running now, plus recently finished ones. */
export function selectStripRows(
  state: Pick<JobStoreState, 'jobs' | 'live'>,
  now: number = Date.now()
): JobRowView[] {
  return selectRows(state).filter((row) => inStrip(row, now));
}

/** Rows the drawer shows: everything live, plus the last 24h. */
export function selectHistoryRows(
  state: Pick<JobStoreState, 'jobs' | 'live'>,
  now: number = Date.now()
): JobRowView[] {
  return selectRows(state).filter((row) => inHistory(row, now));
}

export function selectActiveRows(state: Pick<JobStoreState, 'jobs' | 'live'>): JobRowView[] {
  return selectRows(state).filter((row) => row.live);
}

// ---------------------------------------------------------------------------
// The queue - three pure functions, so the ordering can be asserted
// ---------------------------------------------------------------------------

/**
 * Jobs waiting their turn, in the order they will run.
 *
 * Sorted by the position the BACKEND assigned, because the backend owns the
 * FIFO - re-deriving an order here from timestamps would give the drawer a
 * second opinion about which job runs next, and one of the two would be wrong.
 * A row whose position has not arrived yet sorts last rather than first: an
 * unnumbered job jumping the queue is worse than one arriving a tick late.
 */
export function queuedRows(rows: JobRowView[]): JobRowView[] {
  return rows
    .filter((row) => row.queued)
    .sort((a, b) => {
      const left = a.queuePosition ?? Number.MAX_SAFE_INTEGER;
      const right = b.queuePosition ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
      return (a.record.createdAt ?? '').localeCompare(b.record.createdAt ?? '');
    });
}

/** The job actually doing something. At most one, by construction. */
export function runningRows(rows: JobRowView[]): JobRowView[] {
  return rows.filter((row) => row.live && !row.queued);
}

/** `stripSummary` plus the count it has no word for. */
export interface QueueSummary extends StripSummary {
  queued: number;
}

/**
 * What the one-line strip says once a queue exists.
 *
 * Built ON pigeon's `stripSummary` rather than beside it, so the meter, the
 * retention window and the aggregate percentage stay that module's single
 * decision. The only thing rewritten is the SENTENCE: pigeon counts every live
 * row as running, and with a real FIFO "3 jobs running" would be a lie about two
 * of them. Queued rows carry no measurement, so they cannot reach the meter's
 * average - the honest reading of "1 running · 2 queued" is one job's progress.
 */
export function queueSummary(rows: JobRowView[], now: number = Date.now()): QueueSummary {
  const base = stripSummary(rows, now);
  const visible = base.rows as JobRowView[];

  const queued = visible.filter((row) => row.queued).length;
  const running = Math.max(0, base.running - queued);

  const parts: string[] = [];
  if (running) parts.push(`${running} job${running === 1 ? '' : 's'} running`);
  if (queued) parts.push(`${queued} queued`);
  if (base.needsYou) parts.push(`${base.needsYou} needs you`);
  if (base.failed) parts.push(`${base.failed} failed`);
  if (!parts.length && base.done) parts.push(`${base.done} job${base.done === 1 ? '' : 's'} done`);

  return {
    ...base,
    running,
    queued,
    // A queue with nothing running yet still animates: the machine IS about to
    // do something, and `none` would drop the strip's only sign of life.
    meter: base.meter === 'none' && queued > 0 ? 'indeterminate' : base.meter,
    text: parts.join(' · ') || 'No jobs',
  };
}

/** The present participle each kind of job is described by. */
const KIND_VERB: Record<JobKind, string> = {
  move: 'Moving',
  delete: 'Deleting',
  emptyTrash: 'Emptying',
};

/**
 * The phase line the strip adds after the counts - pigeon's `detail`.
 *
 * It describes the LEADING job and nothing else. A job that has not finished
 * walking its sources has no counts yet, and "Moving 0 files" reads as broken,
 * so that case says what is actually happening instead.
 *
 * A job whose record has not arrived yet has no verb either — it is a job id and
 * a pair of counters — so it gets an unlabeled one. "Moving" as the fallback is
 * how a delete came to announce itself as a move for the first seconds of its
 * life; "Working on 12 files" says the same amount of true things and none of
 * the false ones.
 */
export function stripDetail(rows: JobRowView[]): string {
  const running = runningRows(rows)[0];

  if (!running) {
    const waiting = queuedRows(rows)[0];
    return waiting ? 'Waiting for the current job to finish' : '';
  }

  const counted = !!(running.filesTotal || running.filesDone);
  const kind = running.record.kind;
  const verb = kind ? KIND_VERB[kind] : counted ? 'Working on' : 'Working';
  const of = running.filesTotal
    ? `${running.filesDone}/${running.filesTotal} files`
    : running.filesDone
      ? `${running.filesDone} files`
      : '— counting files';
  const leaf = running.current ? running.current.split('/').filter(Boolean).pop() : '';

  return `${verb} ${of}${leaf ? ` · ${leaf}` : ''}`;
}

/** What the one-line strip says, and the single meter it is allowed to draw. */
export function selectStripSummary(
  state: Pick<JobStoreState, 'jobs' | 'live'>,
  now: number = Date.now()
): QueueSummary {
  return queueSummary(selectRows(state), now);
}

/**
 * The two numbers any ambient chip needs: what is working, what is waiting.
 *
 * Split because "3 running" for one transfer and two jobs that have not started
 * is the same overstatement the strip's sentence exists to avoid, and a chip in
 * the corner of a pane gets read more often than either.
 */
export function selectQueueCounts(state: Pick<JobStoreState, 'jobs' | 'live'>): {
  running: number;
  queued: number;
} {
  const rows = selectActiveRows(state);
  const queued = rows.filter((row) => row.queued).length;
  return { running: rows.length - queued, queued };
}

// ---------------------------------------------------------------------------
// Event wiring - registered once, from MainWindow
// ---------------------------------------------------------------------------

/**
 * Subscribe to the job events, once, for the lifetime of the window.
 *
 * The caller (MainWindow) owns the ref-guard that keeps a strict-mode double
 * effect from registering twice - registration is async, so the guard has to sit
 * where the unlisten handle can be dropped if the component unmounted meanwhile.
 */
export async function registerJobListeners(): Promise<UnlistenFn> {
  const unlisteners: UnlistenFn[] = [];

  unlisteners.push(
    await listen<unknown>(api.FILE_JOB_PROGRESS_EVENT, (event) => {
      if (!api.validateJobProgress(event.payload)) {
        console.warn('Ignoring malformed file-job-progress payload:', event.payload);
        return;
      }
      useJobStore.getState().applyProgress(event.payload);
    })
  );

  unlisteners.push(
    await listen<unknown>(api.FILE_JOB_FINISHED_EVENT, (event) => {
      if (!api.validateJobRecord(event.payload)) {
        console.warn('Ignoring malformed file-job-finished payload:', event.payload);
        // A missed summary would leave the row stuck at its last progress tick,
        // so fall back to re-reading the list rather than showing a lie.
        useJobStore.getState().hydrate();
        return;
      }
      useJobStore.getState().applyFinished(event.payload);
    })
  );

  return () => unlisteners.forEach((unlisten) => unlisten());
}
