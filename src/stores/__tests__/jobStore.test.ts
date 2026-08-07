import { describe, it, expect } from 'vitest';
import type { JobProgress, JobRecord } from '@/lib/types';
import {
  mergeProgress,
  queueSummary,
  queuedRows,
  runningRows,
  stripDetail,
  recordFromProgress,
  selectActiveRows,
  selectRows,
  selectStripSummary,
  toFsJobFeed,
  toJobRow,
} from '../jobStore';
import { fsJobProgress } from '@/lib/pigeon/jobs-progress';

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

describe('toFsJobFeed', () => {
  it('renames every field the ported progress module reads', () => {
    const feed = toFsJobFeed(
      record({
        doneFiles: 12,
        totalFiles: 40,
        doneBytes: 2048,
        totalBytes: 8192,
        errorCount: 3,
        currentPath: '/Volumes/tank/a/plate.1004.exr',
        errors: ['permission denied'],
      })
    );

    expect(feed.job_id).toBe('job-1');
    expect(feed.files_done).toBe(12);
    expect(feed.files_total).toBe(40);
    expect(feed.bytes).toBe(2048);
    expect(feed.bytes_total).toBe(8192);
    expect(feed.failed).toBe(3);
    expect(feed.current).toBe('/Volumes/tank/a/plate.1004.exr');
    expect(feed.error).toBe('permission denied');
    expect(feed.started_at).toBe('2026-08-06T10:00:01.000Z');
    expect(feed.finished_at).toBeNull();
  });

  it('falls back to createdAt so a queued job still sorts', () => {
    const feed = toFsJobFeed(record({ state: 'queued', startedAt: null }));
    expect(feed.started_at).toBe('2026-08-06T10:00:00.000Z');
  });

  it('keeps null denominators null, so an unmeasured job reads as indeterminate', () => {
    const feed = toFsJobFeed(record());
    expect(feed.bytes_total).toBeNull();
    expect(feed.files_total).toBeNull();
    expect(fsJobProgress(feed)).toEqual({ mode: 'indeterminate', pct: null });
  });

  it('prefers the byte denominator once one exists', () => {
    const feed = toFsJobFeed(
      record({ doneBytes: 500, totalBytes: 1000, doneFiles: 1, totalFiles: 10 })
    );
    expect(fsJobProgress(feed)).toEqual({ mode: 'bytes', pct: 50 });
  });

  it('uses files when only a file count is known', () => {
    const feed = toFsJobFeed(record({ doneFiles: 2, totalFiles: 8 }));
    expect(fsJobProgress(feed)).toEqual({ mode: 'files', pct: 25 });
  });

  it.each([
    ['queued', 'running'],
    ['planning', 'running'],
    ['running', 'running'],
    ['completed', 'done'],
    ['completedWithErrors', 'failed'],
    ['failed', 'failed'],
    ['cancelled', 'cancelled'],
  ] as Array<[JobRecord['state'], string]>)('maps %s to %s', (state, expected) => {
    expect(toFsJobFeed(record({ state })).state).toBe(expected);
  });

  it('does not let a partly-failed run report as a plain success', () => {
    // The strip has one line; "1 job done" for a run that could not move 200
    // files is the lie the progress model exists to prevent.
    const row = toJobRow(record({ state: 'completedWithErrors', errorCount: 200, finishedAt: 'x' }));
    expect(row.progress.mode).toBe('failed');
    expect(row.progress.pct).toBeNull();
    // The precise state survives on the record for the drawer to render
    expect(row.record.state).toBe('completedWithErrors');
  });
});

describe('toJobRow', () => {
  it('marks only a running job live and cancellable', () => {
    expect(toJobRow(record({ state: 'running' })).live).toBe(true);
    expect(toJobRow(record({ state: 'running' })).cancellable).toBe(true);
    expect(toJobRow(record({ state: 'completed' })).live).toBe(false);
    expect(toJobRow(record({ state: 'completed' })).cancellable).toBe(false);
  });

  it('carries the kind through as the verb', () => {
    expect(toJobRow(record({ kind: 'emptyTrash' })).verb).toBe('emptyTrash');
  });
});

describe('mergeProgress', () => {
  it('folds a progress event over the persisted record', () => {
    const merged = mergeProgress(
      record(),
      progress({
        state: 'running',
        doneBytes: 4096,
        totalBytes: 8192,
        doneFiles: 3,
        totalFiles: 9,
        renamedCount: 1,
        skippedCount: 2,
        errorCount: 1,
        tier: 'copy',
        currentPath: '/Volumes/tank/a/x.exr',
      })
    );

    expect(merged.doneBytes).toBe(4096);
    expect(merged.totalBytes).toBe(8192);
    expect(merged.renamedCount).toBe(1);
    expect(merged.skippedCount).toBe(2);
    expect(merged.tier).toBe('copy');
    expect(merged.currentPath).toBe('/Volumes/tank/a/x.exr');
    // Fields progress does not carry are untouched
    expect(merged.sources).toEqual(['/Volumes/tank/a/plate.exr']);
    expect(merged.createdAt).toBe('2026-08-06T10:00:00.000Z');
  });

  it('lets a denominator go back to unknown rather than sticking at a stale one', () => {
    const merged = mergeProgress(record({ totalBytes: 8192 }), progress({ totalBytes: null }));
    expect(merged.totalBytes).toBeNull();
  });
});

describe('recordFromProgress', () => {
  it('synthesizes a record for a job seen before the list was hydrated', () => {
    const synthetic = recordFromProgress(
      progress({ jobId: 'job-9', doneFiles: 5, totalFiles: 10, state: 'running' })
    );
    expect(synthetic.id).toBe('job-9');
    expect(synthetic.doneFiles).toBe(5);
    expect(synthetic.totalFiles).toBe(10);
    expect(synthetic.sources).toEqual([]);
    expect(toJobRow(synthetic).live).toBe(true);
  });

  it('admits it does not know what the job IS', () => {
    // A progress event carries an id and counters. The placeholder used to say
    // `move` regardless, so a delete announced itself as a move for as long as
    // it took the real record to arrive. `null` is the only true answer here;
    // the store fetches the record behind it.
    expect(recordFromProgress(progress({ jobId: 'job-9' })).kind).toBeNull();
  });
});

describe('selectors', () => {
  const live = record({ id: 'live', state: 'running', startedAt: '2026-08-06T10:00:00.000Z' });
  const older = record({
    id: 'older',
    state: 'completed',
    startedAt: '2026-08-06T09:00:00.000Z',
    finishedAt: '2026-08-06T09:05:00.000Z',
  });
  const newest = record({
    id: 'newest',
    state: 'completed',
    startedAt: '2026-08-06T09:30:00.000Z',
    finishedAt: '2026-08-06T09:35:00.000Z',
  });

  it('puts live rows first, then newest-first', () => {
    const rows = selectRows({ jobs: [older, newest, live], live: new Map() });
    expect(rows.map((row) => row.jobId)).toEqual(['live', 'newest', 'older']);
  });

  it('folds the live progress map over the stored records', () => {
    const rows = selectRows({
      jobs: [live],
      live: new Map([['live', progress({ doneBytes: 10, totalBytes: 20 })]]),
    });
    expect(rows[0].progress).toEqual({ mode: 'bytes', pct: 50 });
  });

  it('reports only running jobs as active', () => {
    const rows = selectActiveRows({ jobs: [older, live], live: new Map() });
    expect(rows.map((row) => row.jobId)).toEqual(['live']);
  });

  it('averages only the rows that carry a real measurement', () => {
    const measured = record({ id: 'a', state: 'running', doneBytes: 25, totalBytes: 100 });
    const unmeasured = record({ id: 'b', state: 'running' });
    const summary = selectStripSummary({ jobs: [measured, unmeasured], live: new Map() });

    expect(summary.meter).toBe('determinate');
    expect(summary.pct).toBe(25);
    expect(summary.text).toBe('2 jobs running');
  });

  it('animates rather than guessing when nothing live can be measured', () => {
    const summary = selectStripSummary({ jobs: [record({ state: 'running' })], live: new Map() });
    expect(summary.meter).toBe('indeterminate');
    expect(summary.pct).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

function queuedRecord(id: string, position: number | null, extra: Partial<JobRecord> = {}) {
  return record({
    id,
    state: 'queued',
    phase: 'queued',
    queuePosition: position,
    startedAt: null,
    ...extra,
  });
}

describe('queuedRows', () => {
  it('orders by the position the BACKEND assigned, not by arrival', () => {
    const rows = [
      toJobRow(queuedRecord('c', 3)),
      toJobRow(queuedRecord('a', 1)),
      toJobRow(queuedRecord('b', 2)),
    ];
    expect(queuedRows(rows).map((row) => row.jobId)).toEqual(['a', 'b', 'c']);
  });

  it('a job whose position has not arrived yet waits at the back, not the front', () => {
    const rows = [
      toJobRow(queuedRecord('unnumbered', null, { createdAt: '2026-08-06T09:00:00.000Z' })),
      toJobRow(queuedRecord('first', 1)),
    ];
    expect(queuedRows(rows).map((row) => row.jobId)).toEqual(['first', 'unnumbered']);
  });

  it('two unnumbered jobs fall back to the order they were created in', () => {
    const rows = [
      toJobRow(queuedRecord('later', null, { createdAt: '2026-08-06T11:00:00.000Z' })),
      toJobRow(queuedRecord('earlier', null, { createdAt: '2026-08-06T10:00:00.000Z' })),
    ];
    expect(queuedRows(rows).map((row) => row.jobId)).toEqual(['earlier', 'later']);
  });

  it('leaves running and finished jobs out entirely', () => {
    const rows = [
      toJobRow(record({ id: 'running', state: 'running' })),
      toJobRow(record({ id: 'done', state: 'completed', finishedAt: '2026-08-06T10:05:00.000Z' })),
      toJobRow(queuedRecord('waiting', 1)),
    ];
    expect(queuedRows(rows).map((row) => row.jobId)).toEqual(['waiting']);
    expect(runningRows(rows).map((row) => row.jobId)).toEqual(['running']);
  });
});

describe('toJobRow queue flags', () => {
  it('a queued job stays LIVE and CANCELLABLE — it just is not doing anything', () => {
    const row = toJobRow(queuedRecord('a', 2));
    expect(row.queued).toBe(true);
    expect(row.queuePosition).toBe(2);
    // Both come from pigeon's grammar and both have to survive queueing, or a
    // waiting job would vanish from the strip and lose its Cancel button.
    expect(row.live).toBe(true);
    expect(row.cancellable).toBe(true);
    // Nothing has been measured, so nothing may be drawn
    expect(row.progress.mode).toBe('indeterminate');
    expect(row.progress.pct).toBeNull();
  });

  it('a running job carries no position, even if the backend left one behind', () => {
    const row = toJobRow(record({ state: 'running', queuePosition: 4 }));
    expect(row.queued).toBe(false);
    expect(row.queuePosition).toBeNull();
  });
});

describe('queueSummary', () => {
  const now = Date.parse('2026-08-06T10:00:30.000Z');

  it('counts the queue separately from the work', () => {
    const rows = [
      toJobRow(record({ id: 'running', state: 'running', totalBytes: 100, doneBytes: 40 })),
      toJobRow(queuedRecord('q1', 1)),
      toJobRow(queuedRecord('q2', 2)),
    ];
    const summary = queueSummary(rows, now);

    expect(summary.running).toBe(1);
    expect(summary.queued).toBe(2);
    expect(summary.text).toBe('1 job running · 2 queued');
  });

  it('the meter averages only what is measurable — a queue cannot dilute it', () => {
    const rows = [
      toJobRow(record({ id: 'running', state: 'running', totalBytes: 100, doneBytes: 40 })),
      toJobRow(queuedRecord('q1', 1)),
      toJobRow(queuedRecord('q2', 2)),
    ];
    const summary = queueSummary(rows, now);

    expect(summary.meter).toBe('determinate');
    // 40%, not 40/3 — the two queued rows carry no measurement at all
    expect(summary.pct).toBe(40);
  });

  it('a queue with nothing running still says so, and still animates', () => {
    const summary = queueSummary([toJobRow(queuedRecord('q1', 1))], now);
    expect(summary.text).toBe('1 queued');
    expect(summary.running).toBe(0);
    expect(summary.meter).toBe('indeterminate');
  });

  it('with no queue it says exactly what pigeon said', () => {
    const rows = [toJobRow(record({ state: 'running' }))];
    expect(queueSummary(rows, now).text).toBe('1 job running');
    expect(queueSummary([], now).text).toBe('No jobs');
  });

  it('a finished job still reports as done rather than as an empty queue', () => {
    const rows = [
      toJobRow(record({ state: 'completed', finishedAt: '2026-08-06T10:00:10.000Z' })),
    ];
    expect(queueSummary(rows, now).text).toBe('1 job done');
  });
});

describe('stripDetail', () => {
  const running = (extra: Partial<JobRecord> = {}) =>
    toJobRow(record({ state: 'running', ...extra }));

  it('describes the job that is actually working', () => {
    const rows = [
      running({ totalFiles: 150, doneFiles: 42, currentPath: '/Volumes/ZFSIS/a/sh0470.1042.exr' }),
      toJobRow(queuedRecord('q1', 1)),
    ];
    expect(stripDetail(rows)).toBe('Moving 42/150 files · sh0470.1042.exr');
  });

  it('says it is still counting rather than claiming zero files', () => {
    expect(stripDetail([running()])).toBe('Moving — counting files');
  });

  it('names the verb the job actually has', () => {
    expect(stripDetail([running({ kind: 'delete', totalFiles: 3, doneFiles: 1 })])).toBe(
      'Deleting 1/3 files'
    );
  });

  it('uses an unlabeled verb for a job whose record has not arrived yet', () => {
    // Not "Moving": the kind is genuinely unknown until `getJob` answers, and
    // the old placeholder's hard-coded `move` made every delete lie about
    // itself in the strip.
    const unknown = toJobRow(
      recordFromProgress(progress({ jobId: 'job-9', state: 'running', doneFiles: 12 }))
    );
    expect(stripDetail([unknown])).toBe('Working on 12 files');
  });

  it('does not even claim to be working ON something before the counts exist', () => {
    const unknown = toJobRow(recordFromProgress(progress({ jobId: 'job-9', state: 'running' })));
    expect(stripDetail([unknown])).toBe('Working — counting files');
  });

  it('when only the queue is live, it says what the queue is waiting on', () => {
    expect(stripDetail([toJobRow(queuedRecord('q1', 1))])).toBe(
      'Waiting for the current job to finish'
    );
  });

  it('nothing live, nothing to say', () => {
    expect(stripDetail([toJobRow(record({ state: 'completed' }))])).toBe('');
  });
});
