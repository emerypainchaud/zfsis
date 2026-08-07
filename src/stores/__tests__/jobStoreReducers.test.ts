import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { JobProgress, JobRecord } from '@/lib/types';

// The reducers reach the backend for exactly one thing - backfilling the record
// behind a placeholder - so that is the only command this file has to stand in
// for. The rest of the store's grammar is pure and tested in jobStore.test.ts.
const getJob = vi.fn();
vi.mock('@/lib/tauri', () => ({
  getJob: (jobId: string) => getJob(jobId),
  listJobs: vi.fn(async () => []),
  FILE_JOB_PROGRESS_EVENT: 'file-job-progress',
  FILE_JOB_FINISHED_EVENT: 'file-job-finished',
  validateJobProgress: () => true,
  validateJobRecord: () => true,
}));

const { useJobStore, selectRows, stripDetail, selectActiveRows } = await import('../jobStore');

function record(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    kind: 'move',
    state: 'running',
    phase: 'transferring',
    sources: ['/Volumes/tank/a/plate.exr'],
    destDir: '/Volumes/tank/b',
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
    createdAt: '2026-08-06T10:00:00.000Z',
    startedAt: '2026-08-06T10:00:01.000Z',
    finishedAt: null,
    ...overrides,
  };
}

function progress(overrides: Partial<JobProgress> = {}): JobProgress {
  return {
    jobId: 'job-1',
    state: 'running',
    phase: 'transferring',
    progressKind: 'bytes',
    doneBytes: 0,
    totalBytes: null,
    doneFiles: 0,
    totalFiles: null,
    currentPath: null,
    renamedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    tier: null,
    queuePosition: null,
    ...overrides,
  };
}

/** A promise the test decides when to settle, standing in for `get_job`. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  getJob.mockReset();
  useJobStore.setState({ jobs: [], live: new Map(), isHydrated: false, error: null });
});

/**
 * A progress event for a job nobody has a record for.
 *
 * The bug: `recordFromProgress` hard-coded `kind: 'move'`. A progress event
 * carries an id and counters and nothing else - it does not say what the job IS
 * - so every delete and every empty-trash that started before the list had
 * hydrated (or was started by another window) announced itself as a move, in the
 * strip and in the drawer, for as long as it ran.
 */
describe('applyProgress: a job seen only through its progress', () => {
  it('does not claim the job is a move', async () => {
    getJob.mockReturnValue(new Promise(() => {})); // never answers, this test is about the placeholder
    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-1' }));

    const rows = selectRows(useJobStore.getState());
    expect(rows).toHaveLength(1);
    expect(rows[0].record.kind).toBeNull();
  });

  it('says so in words a person reads, rather than guessing a verb', async () => {
    getJob.mockReturnValue(new Promise(() => {}));
    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-2', doneFiles: 12 }));

    expect(stripDetail(selectRows(useJobStore.getState()))).toBe('Working on 12 files');
  });

  it('backfills the real record, and the real verb, when the backend answers', async () => {
    const answer = deferred<JobRecord>();
    getJob.mockReturnValue(answer.promise);

    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-3', doneFiles: 3 }));
    expect(getJob).toHaveBeenCalledWith('unknown-3');

    answer.resolve(record({ id: 'unknown-3', kind: 'delete', sources: ['/tank/a/x'] }));
    await answer.promise;
    await Promise.resolve();

    const rows = selectRows(useJobStore.getState());
    expect(rows[0].record.kind).toBe('delete');
    expect(rows[0].record.sources).toEqual(['/tank/a/x']);
    // The progress that was already in flight is still folded on top of it.
    expect(rows[0].filesDone).toBe(3);
    expect(stripDetail(rows)).toBe('Deleting 3 files');
  });

  it('asks once, however many progress events arrive while it is asking', async () => {
    const answer = deferred<JobRecord>();
    getJob.mockReturnValue(answer.promise);

    const store = useJobStore.getState();
    store.applyProgress(progress({ jobId: 'unknown-4', doneFiles: 1 }));
    store.applyProgress(progress({ jobId: 'unknown-4', doneFiles: 2 }));
    store.applyProgress(progress({ jobId: 'unknown-4', doneFiles: 3 }));

    expect(getJob).toHaveBeenCalledTimes(1);

    answer.resolve(record({ id: 'unknown-4', kind: 'move' }));
    await answer.promise;
    await Promise.resolve();

    // And once the record is known, later events do not ask again.
    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-4', doneFiles: 4 }));
    expect(getJob).toHaveBeenCalledTimes(1);
  });

  it('survives a backend that cannot answer', async () => {
    const answer = deferred<JobRecord>();
    getJob.mockReturnValue(answer.promise);
    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-5' }));

    answer.reject(new Error('no such job'));
    await answer.promise.catch(() => {});
    await Promise.resolve();

    // The row is still there and still honest: a label that never arrived is
    // not worth losing the running job over.
    const rows = selectRows(useJobStore.getState());
    expect(rows[0].record.kind).toBeNull();
    expect(useJobStore.getState().error).toBeNull();
  });

  it('never overwrites a finished record with a late answer', async () => {
    const answer = deferred<JobRecord>();
    getJob.mockReturnValue(answer.promise);
    useJobStore.getState().applyProgress(progress({ jobId: 'unknown-6' }));

    // The job ends while the fetch is in flight; the finished event is the
    // authoritative final word.
    useJobStore.getState().applyFinished(
      record({ id: 'unknown-6', kind: 'emptyTrash', state: 'completed', doneFiles: 9, finishedAt: '2026-08-06T10:05:00.000Z' })
    );

    answer.resolve(record({ id: 'unknown-6', kind: 'emptyTrash', state: 'running', doneFiles: 2 }));
    await answer.promise;
    await Promise.resolve();

    const rows = selectRows(useJobStore.getState());
    expect(rows[0].record.state).toBe('completed');
    expect(rows[0].record.doneFiles).toBe(9);
  });
});

/**
 * One source of truth for progress.
 *
 * `applyProgress` used to write the progress into `live` AND fold it into a
 * merged copy of the record in `jobs`; the selectors then folded `live` over
 * that copy again. Two mechanisms, two answers to "how far along is this job",
 * equal only by luck - and an `applyFinished` that had to delete one of them to
 * stop the other from winning. The fold now happens in exactly one place.
 */
describe('applyProgress: where progress lives', () => {
  it('leaves the stored record as the backend stated it', () => {
    useJobStore.setState({ jobs: [record({ id: 'job-1', doneFiles: 0 })] });
    useJobStore.getState().applyProgress(progress({ jobId: 'job-1', doneFiles: 7 }));

    // The record itself is untouched...
    expect(useJobStore.getState().jobs[0].doneFiles).toBe(0);
    // ...and the number anyone reads comes from the one fold in the selectors.
    expect(selectRows(useJobStore.getState())[0].filesDone).toBe(7);
    expect(selectRows(useJobStore.getState())[0].record.doneFiles).toBe(7);
  });

  it('does not grow the list for a job it already knows', () => {
    useJobStore.setState({ jobs: [record({ id: 'job-1' })] });
    useJobStore.getState().applyProgress(progress({ jobId: 'job-1', doneFiles: 1 }));
    useJobStore.getState().applyProgress(progress({ jobId: 'job-1', doneFiles: 2 }));

    expect(useJobStore.getState().jobs).toHaveLength(1);
    expect(getJob).not.toHaveBeenCalled();
  });

  it('drops the live entry when the job finishes, so nothing can override the final record', () => {
    useJobStore.setState({ jobs: [record({ id: 'job-1' })] });
    useJobStore.getState().applyProgress(progress({ jobId: 'job-1', doneFiles: 40, totalFiles: 100 }));

    useJobStore.getState().applyFinished(
      record({
        id: 'job-1',
        state: 'completed',
        doneFiles: 100,
        totalFiles: 100,
        finishedAt: '2026-08-06T10:05:00.000Z',
      })
    );

    expect(useJobStore.getState().live.has('job-1')).toBe(false);
    const rows = selectRows(useJobStore.getState());
    expect(rows[0].filesDone).toBe(100);
    expect(selectActiveRows(useJobStore.getState())).toHaveLength(0);
  });
});
