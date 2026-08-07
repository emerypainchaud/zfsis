import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  SkipForward,
  Tag,
  X,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { formatBytes, type JobRecord } from '@/lib/types';
import { formatDateTime, relativeAge } from '@/lib/pigeon/datetime';
import {
  useJobStore,
  selectHistoryRows,
  queuedRows,
  runningRows,
  type JobRowView,
  type StoredJob,
} from '@/stores/jobStore';
import { useToast } from '@/hooks/use-toast';
import { TransferProgress } from './TransferProgress';

const TICK_MS = 1000;

const VERB_LABEL: Record<string, string> = {
  move: 'Move',
  delete: 'Delete',
  emptyTrash: 'Empty Trash',
};

/**
 * What a row calls itself.
 *
 * `null` is a job we have only ever seen a progress event for — its record is
 * being fetched. Naming it "Move" on the way past is how a delete used to
 * announce itself as a move; an unlabeled verb is the honest placeholder, and it
 * is replaced the moment `get_job` answers.
 */
function verbLabel(kind: StoredJob['kind']): string {
  if (!kind) return 'Working…';
  return VERB_LABEL[kind] ?? kind;
}

const STATE_LABEL: Record<JobRecord['state'], string> = {
  queued: 'Queued',
  planning: 'Planning',
  running: 'Running',
  completed: 'Completed',
  completedWithErrors: 'Completed with errors',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/**
 * The tint each state wears. Presentation only - the same chip geometry
 * everywhere, the hue carries the meaning.
 *
 * Colour is spent ONLY where it buys something: a job in flight, and a job that
 * ended badly. Queued, planning, cancelled and - crucially - COMPLETED wear the
 * whisper chip, because a green pill on every finished row turns the drawer into
 * a wall of confetti and buries the one red row that matters.
 */
const STATE_TINT: Record<JobRecord['state'], string> = {
  queued: 'chip-quiet',
  planning: 'chip-quiet',
  running: 'tint-info',
  completed: 'chip-quiet',
  completedWithErrors: 'tint-warning',
  failed: 'tint-destructive',
  cancelled: 'chip-quiet',
};

/**
 * The jobs drawer: live jobs plus the last 24h, with per-row cancel.
 *
 * Non-modal on purpose - a transfer running in the background must not stop
 * someone from carrying on browsing while they watch it.
 */
export function JobsDrawer() {
  const open = useJobStore((state) => state.drawerOpen);
  const setDrawerOpen = useJobStore((state) => state.setDrawerOpen);
  const jobs = useJobStore((state) => state.jobs);
  const live = useJobStore((state) => state.live);
  const hydrate = useJobStore((state) => state.hydrate);
  const cancel = useJobStore((state) => state.cancel);
  const { toast } = useToast();

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    hydrate();
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [open, hydrate]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, setDrawerOpen]);

  if (!open) return null;

  const rows = selectHistoryRows({ jobs, live }, now);
  // Three tiers, in the order the machine will get to them: what is waiting,
  // what is happening, what already happened. Pigeon puts live work above
  // history for the same reason - the top of the panel should answer "what is
  // going on right now", not "what was going on this morning".
  const queued = queuedRows(rows);
  const running = runningRows(rows);
  const history = rows.filter((row) => !row.live);

  const handleCancel = async (row: JobRowView) => {
    try {
      await cancel(row.jobId);
      toast({ title: 'Cancelling', description: 'The job stops after the current file.' });
    } catch (error) {
      toast({
        title: 'Could not cancel',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
    }
  };

  return (
    <aside
      role="complementary"
      aria-label="Jobs"
      // Pigeon's `.wb-drawer` chrome: the base plane against a surface0 edge,
      // a long soft shadow cast leftward, and the 0.22s slide in from the edge
      // it is anchored to. It stays IN the content frame rather than going
      // viewport-fixed, so the header and sidebar remain reachable.
      className="animate-drawer-slide absolute bottom-0 right-0 top-0 z-40 flex w-[420px] max-w-[94vw] flex-col border-l border-surface0 bg-base shadow-[-16px_0_50px_-12px_rgba(0,0,0,0.45)]"
    >
      <div className="flex shrink-0 items-center gap-sp-2 border-b border-surface0 px-sp-4 py-sp-3">
        <h2 className="inline-flex shrink-0 items-center gap-sp-1 text-fs-sm font-bold">Jobs</h2>
        <span className="chip chip-quiet metric shrink-0">{rows.length}</span>
        <p className="min-w-0 flex-1 truncate text-fs-xs text-overlay0">
          Live and the last 24 hours
        </p>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0 rounded-sm"
          aria-label="Close the jobs drawer"
          onClick={() => setDrawerOpen(false)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto">
        {rows.length === 0 && (
          <p className="m-0 p-sp-4 text-fs-xs leading-relaxed text-overlay0">
            No file jobs in the last 24 hours. Jobs outlive this window — a
            transfer keeps running when the window is closed to the tray.
          </p>
        )}

        {queued.length > 0 && (
          <>
            <SectionHeader label="Queued" count={queued.length} />
            {queued.map((row, index) => (
              <QueuedDrawerRow
                key={row.id}
                row={row}
                // The backend's number when it has arrived, the row's own place
                // as a fallback - a queue that renders "position —" while an
                // event is in flight is worse than one that counts.
                position={row.queuePosition ?? index + 1}
                onCancel={handleCancel}
              />
            ))}
          </>
        )}

        {running.length > 0 && (
          <>
            <SectionHeader label="Running" count={running.length} />
            {running.map((row) => (
              <JobsDrawerRow key={row.id} row={row} onCancel={handleCancel} />
            ))}
          </>
        )}

        {history.length > 0 && (
          <>
            <SectionHeader label="Recent · last 24 hours" count={history.length} />
            {history.map((row) => (
              <JobsDrawerRow key={row.id} row={row} onCancel={handleCancel} />
            ))}
          </>
        )}
      </div>

      {/* `.drawer-f`: the mantle foot, one fact and nothing clickable. */}
      <div className="flex shrink-0 items-center gap-sp-2 border-t border-surface0 bg-mantle px-sp-4 py-sp-2">
        <span className="metric flex-1 text-[0.64rem] text-overlay0">
          {running.length} running
          {queued.length > 0 ? ` · ${queued.length} queued` : ''} · one job runs at a time, and
          jobs are owned by the daemon, so every window shows the same list
        </span>
      </div>
    </aside>
  );
}

/**
 * A tier label. Pigeon's `.dgroup` band, minus the disclosure: every section here
 * stays open, because the only thing a collapsed drawer saves you is the
 * information you opened it for.
 */
function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-center gap-sp-2 border-b border-surface0 bg-mantle px-[13px] py-[5px]">
      <span className="text-[0.62rem] font-bold uppercase tracking-[0.08em] text-overlay0">
        {label}
      </span>
      <span className="chip chip-quiet metric">{count}</span>
    </div>
  );
}

/**
 * A job waiting its turn.
 *
 * Deliberately NOT the running row with a different chip: a queued job has no
 * progress, no current file and no tier, so four fifths of that row would be
 * blanks. Pigeon's `QueuedTransferModal` makes the same call - the queue rows
 * are one dense line each, position first, and the only verb available on them
 * is the one that takes them out of the line again.
 */
function QueuedDrawerRow({
  row,
  position,
  onCancel,
}: {
  row: JobRowView;
  position: number;
  onCancel: (row: JobRowView) => void;
}) {
  const record = row.record;

  return (
    <div className="relative flex items-center gap-sp-2 border-b border-surface0 py-sp-2 pl-[13px] pr-[10px] text-fs-sm transition-colors duration-token hover:bg-white/[0.025] before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-[2.5px] before:bg-surface1 before:content-['']">
      {/* The place in the line, as a number. It is the one fact this row has
          that the running rows do not, so it leads. */}
      <span
        className="metric grid h-[18px] w-[18px] shrink-0 place-items-center rounded-pill bg-surface0 text-[0.62rem] font-bold text-subtext0"
        aria-hidden="true"
      >
        {position}
      </span>

      <p className="min-w-0 flex-1 truncate font-semibold text-foreground">
        {verbLabel(record.kind)}
        {record.destDir ? ` → ${record.destDir.split('/').pop()}` : ''}
        <span className="metric ml-sp-2 font-normal text-overlay0">
          {position === 1 ? 'next in line' : `position ${position}`}
        </span>
      </p>

      <span className="chip chip-quiet shrink-0">Queued</span>

      {/* No confirm and no consequence: nothing has run, so removing it from the
          line cannot leave anything half-done. */}
      <button
        type="button"
        onClick={() => onCancel(row)}
        title="Remove this job from the queue — it has not started"
        className="focus-token shrink-0 rounded-pill border border-surface1 px-[9px] py-[3px] text-[0.66rem] font-semibold text-overlay1 transition-colors duration-token hover:border-[color:color-mix(in_srgb,hsl(var(--destructive))_45%,transparent)] hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,transparent)] hover:text-destructive"
      >
        Cancel
      </button>
    </div>
  );
}

function JobsDrawerRow({
  row,
  onCancel,
}: {
  row: JobRowView;
  onCancel: (row: JobRowView) => void;
}) {
  const record = row.record;
  const terminal = !row.live;

  return (
    // Pigeon's `.jr`: a 2.5px exception stripe inset from the row's top and
    // bottom edges — blue while running, red when it failed — so a list of
    // twenty rows can be scanned down the left margin alone.
    <div
      className={cn(
        'relative border-b border-surface0 py-sp-2 pl-[13px] pr-[10px] text-fs-sm transition-colors duration-token hover:bg-white/[0.025]',
        'before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-[2.5px] before:content-[""]',
        row.live
          ? 'before:bg-info'
          : record.state === 'failed'
            ? 'before:bg-destructive'
            : 'before:bg-transparent'
      )}
    >
      {/* Line 1: what it is, and where it stands. */}
      <div className="flex items-center justify-between gap-sp-2">
        <span
          className={cn(
            'grid h-[18px] w-[18px] shrink-0 place-items-center rounded-pill',
            row.live
              ? 'tint-info'
              : record.state === 'failed'
                ? 'tint-destructive'
                : record.state === 'completedWithErrors'
                  ? 'tint-warning'
                  : 'tint-success'
          )}
          aria-hidden="true"
        >
          {row.live ? (
            <RefreshCw className="h-[11px] w-[11px] animate-spin" strokeWidth={2} />
          ) : record.state === 'failed' ? (
            <XCircle className="h-[11px] w-[11px]" strokeWidth={2} />
          ) : (
            <CheckCircle2 className="h-[11px] w-[11px]" strokeWidth={2} />
          )}
        </span>

        <p className="min-w-0 flex-1 truncate font-semibold text-foreground">
          {verbLabel(record.kind)}
          {record.destDir ? ` → ${record.destDir.split('/').pop()}` : ''}
        </p>

        <span
          className={cn(
            'chip shrink-0',
            // A live row is always the "in flight" hue, exactly as before; the
            // per-state map covers everything terminal.
            row.live ? 'tint-info' : STATE_TINT[record.state]
          )}
        >
          {STATE_LABEL[record.state]}
        </span>
      </div>

      {/* Line 2: the summary, in the muted register. */}
      <p className="metric mt-[3px] truncate pl-[26px] text-[0.68rem] text-subtext0">
        {record.sources.length > 0
          ? `${record.sources.length} source${record.sources.length === 1 ? '' : 's'}`
          : 'No sources recorded'}
        {' · '}
        {formatDateTime(record.startedAt ?? record.createdAt)}
        {terminal && record.finishedAt ? ` · ${relativeAge(record.finishedAt)}` : ''}
      </p>

      {/* A lane is drawn only while something is in flight. A terminal row's
          story is its state chip and the disclosures below - fifteen full bars
          reading "100% Done" is noise pretending to be information. */}
      {!terminal && (
        <div className="pl-[26px] pt-1">
          <TransferProgress
            progress={row.progress}
            bytes={row.bytes}
            bytesTotal={row.bytesTotal}
            filesDone={row.filesDone}
            filesTotal={row.filesTotal}
            startedAt={row.startedAt}
          />
        </div>
      )}

      {row.live && record.currentPath && (
        <p className="mt-1 truncate pl-[26px] font-mono text-[0.64rem] text-overlay0">
          {record.currentPath}
        </p>
      )}

      {/* The honesty disclosures. A silent rename or skip is the fastest way to
          lose someone's trust in every other number on this row. */}
      {terminal && (
        <div className="mt-1 flex flex-wrap items-center gap-x-sp-3 gap-y-sp-1 pl-[26px] text-[0.68rem] text-subtext0">
          {record.tier && (
            <span>{record.tier === 'copy' ? 'Copied' : record.tier === 'clone' ? 'Block-cloned' : 'Renamed in place'}</span>
          )}
          {record.doneBytes > 0 && <span className="metric">{formatBytes(record.doneBytes)}</span>}
          {record.renamedCount > 0 && (
            <span className="metric flex items-center gap-sp-1 text-warning">
              <Tag className="h-3 w-3" aria-hidden="true" />
              {record.renamedCount} renamed
            </span>
          )}
          {record.skippedCount > 0 && (
            <span className="metric flex items-center gap-sp-1">
              <SkipForward className="h-3 w-3" aria-hidden="true" />
              {record.skippedCount} skipped
            </span>
          )}
          {record.sudoUsed && (
            <span className="flex items-center gap-sp-1 text-warning">
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              admin rights were needed
            </span>
          )}
        </div>
      )}

      {record.errorCount > 0 && (
        <details className="mt-1 pl-[26px] text-[0.68rem]">
          <summary className="metric cursor-pointer text-destructive flex items-center gap-sp-1">
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            {record.errorCount} error{record.errorCount === 1 ? '' : 's'}
          </summary>
          <ul className="mt-sp-1 space-y-0.5 pl-4 list-disc text-muted-foreground">
            {record.errors.map((error, index) => (
              <li key={index} className="break-all">
                {error}
              </li>
            ))}
            {record.errorCount > record.errors.length && (
              <li className="metric">…and {record.errorCount - record.errors.length} more</li>
            )}
          </ul>
        </details>
      )}

      {row.cancellable && (
        // `.jr-cancel`: a quiet pill that only becomes red on hover — cancelling
        // a running transfer should take a deliberate move, not a stray click.
        <button
          type="button"
          onClick={() => onCancel(row)}
          title="Cancel this job — it stops between files"
          className="focus-token mt-sp-2 ml-[26px] rounded-pill border border-surface1 px-[9px] py-[3px] text-[0.66rem] font-semibold text-overlay1 transition-colors duration-token hover:border-[color:color-mix(in_srgb,hsl(var(--destructive))_45%,transparent)] hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,transparent)] hover:text-destructive"
        >
          Cancel
        </button>
      )}
    </div>
  );
}
