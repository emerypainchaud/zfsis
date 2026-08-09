import { useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { StatusDot } from '@/components/ui/status-dot';
import {
  HardDrive,
  Key,
  Calendar,
  Check,
  RefreshCw,
  Power,
  Wrench,
  Trash2,
  Loader2,
  type LucideIcon,
} from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePoolStore } from '@/stores/poolStore';
import { useJobStore, selectRows } from '@/stores/jobStore';
import * as api from '@/lib/tauri';
import { formatBytes, getHealthStatus } from '@/lib/types';
import { useToast } from '@/hooks/use-toast';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HOURS = Array.from({ length: 24 }, (_, i) => i);

/** The word the Empty Trash confirm asks for - the action has no single name to repeat. */
const EMPTY_TRASH_WORD = 'EMPTY';

/**
 * "Sunday at 03:00" - the schedule as a human reads it back.
 *
 * Padded, because this string sits next to nothing else and a bare "3:00" is
 * ambiguous about which 3 o'clock is meant. Exported for the unit test: it is
 * the only branchy thing on this panel that is worth pinning down.
 */
export function formatScrubSchedule(day: number, hour: number): string {
  const dayName = DAYS[day] ?? DAYS[0];
  const paddedHour = Math.trunc(hour).toString().padStart(2, '0');
  return `${dayName} at ${paddedHour}:00`;
}

export function SettingsPanel() {
  const [password, setPassword] = useState('');
  const [isTestingCredentials, setIsTestingCredentials] = useState(false);
  const [hasCredentials, setHasCredentials] = useState<boolean | null>(null);
  const [isScheduleInstalled, setIsScheduleInstalled] = useState<boolean | null>(null);
  const [isLaunchAtStartup, setIsLaunchAtStartup] = useState<boolean | null>(null);
  const [isRepairingHygiene, setIsRepairingHygiene] = useState(false);
  const [isScanningTrash, setIsScanningTrash] = useState(false);
  const [trashUsage, setTrashUsage] = useState<api.TrashUsage | null>(null);
  const [showEmptyTrashConfirm, setShowEmptyTrashConfirm] = useState(false);
  const [trashJobId, setTrashJobId] = useState<string | null>(null);
  const { toast } = useToast();

  // The switches are `<button role="switch">`, which `<label for>` cannot name,
  // so the row's label column is pointed at by `aria-labelledby` instead.
  const uid = useId();
  const scrubLabelId = `${uid}-scrub`;
  const startupLabelId = `${uid}-startup`;
  const sleepLabelId = `${uid}-sleep`;
  const passwordFieldId = `${uid}-password`;

  const { settings, updateSettings } = useSettingsStore();
  const { pools, selectedPool, loadPools, selectPool } = usePoolStore();

  // Empty Trash is an ordinary file job, so it reports through the same store the
  // strip and the drawer read. This card only needs to know whether *its* job is
  // still running; the progress itself is shown by the shared surfaces.
  const jobs = useJobStore((state) => state.jobs);
  const live = useJobStore((state) => state.live);
  const startEmptyTrash = useJobStore((state) => state.startEmptyTrash);
  const setDrawerOpen = useJobStore((state) => state.setDrawerOpen);

  const trashRow = trashJobId ? selectRows({ jobs, live }).find((row) => row.jobId === trashJobId) : undefined;
  const trashRunning = !!trashRow?.live;

  // Check credentials and schedule status on mount
  useEffect(() => {
    api.hasCredentials().then(setHasCredentials);
    api.isScheduleInstalled().then(setIsScheduleInstalled);
    api.isLaunchAtStartupEnabled().then(setIsLaunchAtStartup);
  }, []);

  const handleSaveCredentials = async () => {
    if (!password.trim()) return;

    setIsTestingCredentials(true);
    try {
      await api.storeCredentials(password);
      setHasCredentials(true);
      setPassword('');
      toast({ title: 'Credentials saved', description: 'Your password has been stored securely in Keychain.' });
    } catch (error) {
      toast({
        title: 'Invalid password',
        description: 'The password was incorrect. Please try again.',
        variant: 'destructive'
      });
    } finally {
      setIsTestingCredentials(false);
    }
  };

  const handleClearCredentials = async () => {
    try {
      await api.clearCredentials();
      setHasCredentials(false);
      toast({ title: 'Credentials cleared', description: 'Your stored password has been removed.' });
    } catch (error) {
      toast({
        title: 'Failed to clear credentials',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    }
  };

  const handlePoolChange = async (poolName: string) => {
    selectPool(poolName);
    await updateSettings({ selectedPool: poolName });
  };

  const handleScheduleChange = async (enabled: boolean) => {
    if (!settings || !selectedPool) return;

    try {
      if (enabled) {
        await api.installScrubSchedule(selectedPool.name, settings.scrubDay, settings.scrubHour);
        setIsScheduleInstalled(true);
        toast({ title: 'Schedule enabled', description: 'Weekly scrub schedule has been installed.' });
      } else {
        await api.uninstallScrubSchedule();
        setIsScheduleInstalled(false);
        toast({ title: 'Schedule disabled', description: 'Weekly scrub schedule has been removed.' });
      }
      await updateSettings({ scrubScheduleEnabled: enabled });
    } catch (error) {
      toast({
        title: 'Schedule update failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    }
  };

  const handleScheduleTimeChange = async (day?: number, hour?: number) => {
    if (!settings || !selectedPool) return;

    const newDay = day ?? settings.scrubDay;
    const newHour = hour ?? settings.scrubHour;

    // Validate bounds
    if (newDay < 0 || newDay > 6 || !Number.isInteger(newDay)) {
      toast({ title: 'Invalid day', description: 'Day must be 0-6 (Sunday-Saturday)', variant: 'destructive' });
      return;
    }
    if (newHour < 0 || newHour > 23 || !Number.isInteger(newHour)) {
      toast({ title: 'Invalid hour', description: 'Hour must be 0-23', variant: 'destructive' });
      return;
    }

    try {
      if (settings.scrubScheduleEnabled) {
        await api.installScrubSchedule(selectedPool.name, newDay, newHour);
      }
      await updateSettings({ scrubDay: newDay, scrubHour: newHour });
      toast({ title: 'Schedule updated', description: `Scrub scheduled for ${DAYS[newDay]} at ${newHour}:00` });
    } catch (error) {
      toast({
        title: 'Schedule update failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    }
  };

  const handleLaunchAtStartupChange = async (enabled: boolean) => {
    try {
      if (enabled) {
        await api.enableLaunchAtStartup();
        setIsLaunchAtStartup(true);
        toast({ title: 'Launch at startup enabled', description: 'ZFS Manager will start automatically when you log in.' });
      } else {
        await api.disableLaunchAtStartup();
        setIsLaunchAtStartup(false);
        toast({ title: 'Launch at startup disabled', description: 'ZFS Manager will no longer start automatically.' });
      }
      await updateSettings({ launchAtStartup: enabled });
    } catch (error) {
      toast({
        title: 'Failed to update startup setting',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    }
  };

  const handleExportOnSleepChange = async (enabled: boolean) => {
    try {
      await updateSettings({ exportPoolOnSleep: enabled });
      toast(
        enabled
          ? {
              title: 'Export on sleep enabled',
              description: 'The pool is exported before the Mac sleeps and re-imported on wake.',
            }
          : {
              // Not phrased as a success: turning this off is the configuration
              // that panicked the machine in the first place.
              title: 'Export on sleep disabled',
              description: 'The pool will stay imported through sleep. A USB drive that drops while asleep can panic the kernel on wake.',
              variant: 'destructive',
            }
      );
    } catch (error) {
      toast({
        title: 'Failed to update sleep setting',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
    }
  };

  const handleRepairHygiene = async () => {
    if (!selectedPool) return;

    setIsRepairingHygiene(true);
    try {
      const treated = await api.reconcilePoolHygiene(selectedPool.name);
      toast({
        title: 'Volume hygiene repaired',
        description: `Spotlight turned off and Trash folders checked on ${treated} mounted dataset${treated === 1 ? '' : 's'}.`,
      });
    } catch (error) {
      toast({
        title: 'Repair failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
    } finally {
      setIsRepairingHygiene(false);
    }
  };

  // The confirm dialog shows what is about to be removed, so the sizes are measured
  // before it opens rather than after the user has already agreed
  const handleReviewTrash = async () => {
    if (!selectedPool) return;

    setIsScanningTrash(true);
    try {
      const usage = await api.getTrashUsage(selectedPool.name);
      if (usage.entries.length === 0) {
        toast({ title: 'Trash is empty', description: `Nothing to empty on ${selectedPool.name}.` });
        return;
      }
      setTrashUsage(usage);
      setShowEmptyTrashConfirm(true);
    } catch (error) {
      toast({
        title: 'Could not read the trash',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
    } finally {
      setIsScanningTrash(false);
    }
  };

  const handleEmptyTrash = async () => {
    if (!selectedPool) return;

    try {
      const jobId = await startEmptyTrash(selectedPool.name);
      setTrashJobId(jobId);
      toast({
        title: 'Emptying trash',
        description: `Removing ${formatBytes(trashUsage?.totalBytes ?? 0)} from ${selectedPool.name}. Progress is in the jobs strip.`,
      });
    } catch (error) {
      toast({
        title: 'Could not empty the trash',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      throw error; // keeps the confirm dialog open
    }
  };

  // The summary toast fires once, when the job this card started reaches a
  // terminal state. Everything else about it is the shared jobs surface's job.
  const trashState = trashRow?.record.state;
  useEffect(() => {
    if (!trashJobId || !trashState || !api.TERMINAL_JOB_STATES.includes(trashState)) return;

    const record = useJobStore.getState().jobs.find((job) => job.id === trashJobId);
    setTrashJobId(null);
    setTrashUsage(null);
    if (!record) return;

    if (record.state === 'completed') {
      toast({
        title: 'Trash emptied',
        description: `Freed ${formatBytes(record.doneBytes)} across ${record.doneFiles} dataset${record.doneFiles === 1 ? '' : 's'}.`,
      });
    } else {
      toast({
        title:
          record.state === 'cancelled'
            ? 'Empty Trash cancelled'
            : 'Empty Trash finished with errors',
        description: `Freed ${formatBytes(record.doneBytes)}; ${record.errorCount} error${record.errorCount === 1 ? '' : 's'}.`,
        variant: 'destructive',
      });
    }
  }, [trashJobId, trashState, toast]);

  if (!settings) {
    return (
      <SettingsPage>
        <Skeleton className="h-6 w-24" />
        {[0, 1, 2].map((index) => (
          <Card key={index}>
            <CardHeader>
              <Skeleton className="h-3 w-32" />
              <Skeleton className="h-3 w-64" />
            </CardHeader>
            <CardContent className="space-y-sp-3">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </CardContent>
          </Card>
        ))}
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <h1 className="text-fs-md font-semibold leading-none">Settings</h1>

      {/* Pool Selection */}
      <SettingsCard
        icon={HardDrive}
        title="Pool"
        description="The ZFS pool every other view in this app is about."
      >
        <SettingRow label="Managed pool">
          <Select value={selectedPool?.name || ''} onValueChange={handlePoolChange}>
            <SelectTrigger className="h-8 w-[16rem] rounded-md">
              <SelectValue placeholder="Select a pool" />
            </SelectTrigger>
            <SelectContent>
              {pools.map((pool) => (
                <SelectItem key={pool.name} value={pool.name}>
                  <PoolOption name={pool.name} health={pool.health} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon"
            onClick={loadPools}
            aria-label="Rescan for pools"
            title="Rescan for pools"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </SettingRow>
      </SettingsCard>

      {/* Credentials */}
      <SettingsCard
        icon={Key}
        title="Administrator credentials"
        description="ZFS operations run as root; the password is held in the macOS Keychain, never on disk."
      >
        {hasCredentials ? (
          <SettingRow label="Password">
            <QuietNote>Stored in Keychain</QuietNote>
            {/* Quiet at rest, destructive only under the pointer: a permanent red
                chip next to a setting that is FINE is a warning light wired to
                nothing. The action itself is unchanged. */}
            <Button
              variant="ghost"
              size="sm"
              onClick={handleClearCredentials}
              className="ml-auto text-overlay0 hover:bg-[color-mix(in_srgb,hsl(var(--destructive))_15%,transparent)] hover:text-destructive"
            >
              Clear
            </Button>
          </SettingRow>
        ) : (
          <SettingRow
            label="Password"
            labelFor={passwordFieldId}
            hint="Nothing is stored yet, so mount, create and delete are unavailable until a password is saved."
          >
            <Input
              id={passwordFieldId}
              type="password"
              placeholder="Enter your sudo password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-8 w-[16rem] rounded-md"
            />
            <Button
              onClick={handleSaveCredentials}
              disabled={isTestingCredentials || !password.trim()}
              className="h-8 shrink-0 rounded-md text-fs-sm"
            >
              {isTestingCredentials ? 'Verifying...' : 'Save'}
            </Button>
          </SettingRow>
        )}
      </SettingsCard>

      {/* Scrub Schedule */}
      <SettingsCard
        icon={Calendar}
        title="Scrub schedule"
        description="A weekly scrub reads every block back and repairs what it can. Off by default."
      >
        <SettingRow label="Weekly scrub" labelId={scrubLabelId}>
          <Switch
            checked={settings.scrubScheduleEnabled}
            onCheckedChange={handleScheduleChange}
            disabled={!selectedPool}
            aria-labelledby={scrubLabelId}
          />
          {/* "It is scheduled" is information, not an attention state - so it is
              a muted line with a check, not a tinted box. */}
          {isScheduleInstalled && settings.scrubScheduleEnabled && (
            <QuietNote>
              Scheduled for {formatScrubSchedule(settings.scrubDay, settings.scrubHour)}
            </QuietNote>
          )}
        </SettingRow>

        <SettingRow label="Day">
          <Select
            value={settings.scrubDay.toString()}
            onValueChange={(v) => handleScheduleTimeChange(parseInt(v), undefined)}
            disabled={!settings.scrubScheduleEnabled}
          >
            <SelectTrigger className="h-8 w-[11rem] rounded-md">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DAYS.map((day, index) => (
                <SelectItem key={index} value={index.toString()}>
                  {day}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingRow label="Time">
          <Select
            value={settings.scrubHour.toString()}
            onValueChange={(v) => handleScheduleTimeChange(undefined, parseInt(v))}
            disabled={!settings.scrubScheduleEnabled}
          >
            <SelectTrigger className="metric h-8 w-[11rem] rounded-md">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {HOURS.map((hour) => (
                <SelectItem key={hour} value={hour.toString()} className="metric">
                  {hour.toString().padStart(2, '0')}:00
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingsCard>

      {/* Startup & Sleep */}
      <SettingsCard
        icon={Power}
        title="Startup & Sleep"
        description="When ZFSIS runs, and what it does with the pool while the Mac is asleep."
      >
        <SettingRow
          label="Launch at login"
          labelId={startupLabelId}
          hint="ZFS Manager will run in the menu bar for quick access."
        >
          <Switch
            checked={!!isLaunchAtStartup}
            onCheckedChange={handleLaunchAtStartupChange}
            aria-labelledby={startupLabelId}
          />
        </SettingRow>

        <SettingRow
          label="Export pool on sleep"
          labelId={sleepLabelId}
          hint="Prevents kernel panics when a USB drive drops during sleep. The pool re-imports automatically on wake."
        >
          <Switch
            checked={settings?.exportPoolOnSleep ?? true}
            onCheckedChange={handleExportOnSleepChange}
            aria-labelledby={sleepLabelId}
          />
        </SettingRow>
      </SettingsCard>

      {/* Maintenance */}
      <SettingsCard
        icon={Wrench}
        title="Maintenance"
        description="Keep macOS out of the pool: Spotlight exclusion, working Finder Trash, and emptying it."
      >
        <SettingRow
          label="Volume hygiene"
          hint="Runs automatically whenever datasets are mounted: Spotlight indexing off, and the Trash folders Finder needs to move files instead of deleting them. Repair forces a full re-check and prunes records of datasets that no longer exist."
        >
          <Button
            variant="outline"
            onClick={handleRepairHygiene}
            disabled={!selectedPool || isRepairingHygiene}
            className="h-8 rounded-md text-fs-sm"
          >
            {isRepairingHygiene ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Repairing...
              </>
            ) : (
              'Repair'
            )}
          </Button>
        </SettingRow>

        <SettingRow
          label="Trash"
          hint={
            trashRunning ? (
              <>
                Emptying trash&hellip;{' '}
                <button
                  type="button"
                  className="underline hover:text-foreground"
                  onClick={() => setDrawerOpen(true)}
                >
                  show progress
                </button>
              </>
            ) : (
              'Permanently removes the Finder trash of every mounted dataset in this pool.'
            )
          }
        >
          <Button
            variant="outline"
            onClick={handleReviewTrash}
            disabled={!selectedPool || isScanningTrash || trashRunning}
            className="h-8 rounded-md text-fs-sm"
          >
            {isScanningTrash || trashRunning ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {isScanningTrash ? 'Measuring...' : 'Emptying...'}
              </>
            ) : (
              <>
                <Trash2 className="h-3.5 w-3.5" />
                Empty Trash...
              </>
            )}
          </Button>
        </SettingRow>
      </SettingsCard>

      <ConfirmDeleteDialog
        open={showEmptyTrashConfirm}
        onOpenChange={setShowEmptyTrashConfirm}
        onConfirm={handleEmptyTrash}
        itemName={selectedPool?.name ?? ''}
        confirmWord={EMPTY_TRASH_WORD}
        title="Empty Trash?"
        description={`This permanently removes everything in the Finder trash of ${selectedPool?.name ?? 'this pool'}.`}
        warning={<>Trashed files are deleted immediately and cannot be recovered.</>}
        details={
          trashUsage ? (
            <div className="space-y-sp-2">
              <div className="flex items-center justify-between text-fs-sm font-medium">
                <span>Total to free</span>
                <span className="metric">{formatBytes(trashUsage.totalBytes)}</span>
              </div>
              <div className="max-h-40 overflow-y-auto rounded-md border divide-y">
                {trashUsage.entries.map((entry) => (
                  <div
                    key={entry.datasetPath}
                    className="flex items-center justify-between gap-sp-4 px-sp-3 py-sp-2 text-fs-sm"
                  >
                    <span className="truncate font-mono text-fs-xs">{entry.datasetPath}</span>
                    <span className="metric text-muted-foreground whitespace-nowrap">
                      {formatBytes(entry.bytes)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null
        }
        confirmLabel="Empty Trash"
        busyLabel="Starting..."
      />
    </SettingsPage>
  );
}

/**
 * The page frame.
 *
 * A reading column, LEFT-aligned and pinned to the top of the pane rather than
 * centred in it. Centring a 640px column inside a 2500px window is what made
 * this view read as a dialog that lost its window: the eye has to travel to the
 * middle of an empty plane to find the first word, and every card then floats
 * with nothing to hang off. Left-aligned, it shares the sidebar's edge, which is
 * where every other view in the app starts.
 */
function SettingsPage({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="w-full max-w-3xl space-y-sp-4 p-sp-4">{children}</div>
    </div>
  );
}

/**
 * One section. Standard `Card` geometry - the shared header/content padding and
 * the uppercase micro-label title - so a settings section and a pool-health
 * panel are visibly the same kind of object. The icon rides in the header's
 * trailing slot (pigeon's `.card-icon`) rather than in front of the title, where
 * it competes with the label for the start of the line.
 */
function SettingsCard({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-sp-3">
        <div className="flex min-w-0 flex-col gap-sp-1">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        <Icon className="h-4 w-4 shrink-0 text-overlay0" aria-hidden="true" />
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * One setting, as a definition-list row (pigeon's `.setting-row`): a fixed label
 * column with the control immediately beside it, hairline-separated, rather than
 * `space-between` flinging every control at the card's far edge. With the labels
 * on a common left edge the controls line up too, which is what lets the eye
 * scan the column instead of ping-ponging across it.
 *
 * `labelFor` is for controls a `<label>` can actually name; `labelId` is for the
 * ones it cannot (a `<button role="switch">`), which point back with
 * `aria-labelledby`.
 */
function SettingRow({
  label,
  labelId,
  labelFor,
  hint,
  children,
}: {
  label: string;
  labelId?: string;
  labelFor?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  // `leading-8` centres the label against the 32px control row beside it without
  // needing either side to know the other's height.
  const labelClass = 'w-[10rem] shrink-0 text-fs-sm font-semibold leading-8 text-overlay0';

  return (
    <div className="flex items-start gap-sp-4 border-b border-surface0 py-sp-3 first:pt-0 last:border-b-0 last:pb-0">
      {labelFor ? (
        <Label htmlFor={labelFor} className={labelClass}>
          {label}
        </Label>
      ) : (
        <span id={labelId} className={labelClass}>
          {label}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-sp-2">
        <div className="flex min-h-8 items-center gap-sp-3">{children}</div>
        {hint && <p className="text-fs-xs leading-relaxed text-overlay0">{hint}</p>}
      </div>
    </div>
  );
}

/**
 * A confirmation that does not want anything.
 *
 * Muted ink and a hairline check glyph - no fill, no border, no hue. A tinted
 * green panel is an ATTENTION state, and spending one on "this is configured
 * exactly as you configured it" teaches the eye that tinted panels are wallpaper,
 * which is precisely the day a red one stops working.
 */
function QuietNote({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-sp-2 text-fs-xs text-overlay0">
      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {children}
    </span>
  );
}

/**
 * A pool in the picker.
 *
 * Healthy renders the NAME AND NOTHING ELSE. A permanent green "ONLINE" chip is
 * a light that is on every day of its life, so it says nothing on the day it
 * would matter - the same rule the header and `status-strip.tsx` follow. A pool
 * that is not simply fine still earns a quiet dot and its state word.
 */
function PoolOption({ name, health }: { name: string; health: string }) {
  const status = getHealthStatus(health);

  return (
    <span className="flex items-center gap-sp-2">
      <span>{name}</span>
      {status !== 'online' && (
        <>
          <StatusDot status={status} />
          <span className="text-fs-xs text-overlay0">{health}</span>
        </>
      )}
    </span>
  );
}
