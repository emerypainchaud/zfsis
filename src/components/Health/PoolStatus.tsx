import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  RefreshCw,
  Clock,
  XCircle,
} from 'lucide-react';
import { usePoolStore } from '@/stores/poolStore';
import { formatBytes, formatPercent, getHealthStatus } from '@/lib/types';
import { useToast } from '@/hooks/use-toast';
import { useState } from 'react';
import { PoolTopologyTree } from './PoolTopologyTree';

export function PoolStatus() {
  const [isStartingScrub, setIsStartingScrub] = useState(false);
  const { selectedPool, health, refreshHealth, triggerScrub, lastHealthCheck } = usePoolStore();
  const { toast } = useToast();

  if (!selectedPool) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        <div className="text-center">
          <HardDrive className="h-12 w-12 mx-auto mb-4 opacity-50" />
          <p>No pool selected</p>
          <p className="text-sm mt-1">Select a pool in settings to view health status</p>
        </div>
      </div>
    );
  }

  const healthStatus = health ? getHealthStatus(health.state) : 'unknown';

  // Presentation only: the semantic hue + tint chip that each health state wears.
  // Raw palette classes (emerald/amber/red) are gone so a theme retune carries.
  const statusConfig = {
    online: { icon: CheckCircle2, color: 'text-success', bg: 'bg-success/5', tint: 'tint-success', label: 'Healthy' },
    degraded: { icon: AlertTriangle, color: 'text-warning', bg: 'bg-warning/5', tint: 'tint-warning', label: 'Degraded' },
    faulted: { icon: XCircle, color: 'text-destructive', bg: 'bg-destructive/5', tint: 'tint-destructive', label: 'Faulted' },
    offline: { icon: XCircle, color: 'text-muted-foreground', bg: 'bg-mantle', tint: 'tint-neutral', label: 'Offline' },
    unknown: { icon: Activity, color: 'text-muted-foreground', bg: 'bg-mantle', tint: 'tint-neutral', label: 'Unknown' },
  };

  const config = statusConfig[healthStatus];
  const StatusIcon = config.icon;

  const handleScrub = async () => {
    setIsStartingScrub(true);
    try {
      await triggerScrub();
      toast({ title: 'Scrub started', description: 'Pool scrub is now running.' });
    } catch (error) {
      toast({
        title: 'Failed to start scrub',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsStartingScrub(false);
    }
  };

  return (
    <div className="p-sp-4 overflow-y-auto h-full space-y-sp-4">
      <div className="flex items-center justify-between gap-sp-3">
        <div className="min-w-0">
          <h1 className="text-fs-md font-semibold leading-tight">Pool Health</h1>
          <p className="text-fs-sm text-muted-foreground truncate">{selectedPool.name}</p>
        </div>
        <div className="flex gap-sp-2 shrink-0">
          <Button variant="outline" onClick={refreshHealth} className="h-8 rounded-md text-fs-sm">
            <RefreshCw className="mr-2 h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button
            onClick={handleScrub}
            disabled={isStartingScrub || health?.scanStatus?.inProgress}
            className="h-8 rounded-md text-fs-sm"
          >
            <Activity className="mr-2 h-3.5 w-3.5" />
            {health?.scanStatus?.inProgress ? 'Scrub Running' : 'Start Scrub'}
          </Button>
        </div>
      </div>

      {/* Status Overview */}
      <Card className={cn('rounded-md p-sp-4', config.bg)}>
        <div className="flex items-center gap-sp-3">
          <StatusIcon className={cn('h-6 w-6 shrink-0', config.color)} />
          <div className="flex flex-wrap items-center gap-sp-2 min-w-0">
            <h2 className={cn('chip', config.tint)}>
              {health?.state || 'Checking...'}
            </h2>
            <p className="text-fs-sm text-muted-foreground">{config.label}</p>
          </div>
        </div>
      </Card>

      {/* Alerts */}
      {health && health.errors > 0 && (
        <Alert variant="destructive" className="rounded-md">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle className="text-fs-sm font-semibold">Errors Detected</AlertTitle>
          <AlertDescription className="text-fs-sm">
            <span className="metric">{health.errors}</span> error{health.errors !== 1 ? 's' : ''} found.
            Consider running a scrub to attempt repair.
          </AlertDescription>
        </Alert>
      )}

      {/* Scrub Status */}
      {health?.scanStatus && (
        <Card className="rounded-md p-sp-4">
          <div className="section-label flex items-center gap-sp-1 mb-sp-3">
            <Activity className="h-3 w-3" />
            {health.scanStatus.scanType === 'scrub' ? 'Scrub' : 'Resilver'}
            {' '}Status
          </div>
          {health.scanStatus.inProgress ? (
            <div className="space-y-sp-2">
              <div className="flex justify-between text-fs-sm">
                <span className="text-muted-foreground">Progress</span>
                <span className="metric font-medium">{formatPercent(health.scanStatus.percentComplete)}</span>
              </div>
              <Progress value={health.scanStatus.percentComplete} className="h-1.5" />
              {health.scanStatus.timeRemaining && (
                <div className="flex items-center gap-sp-2 text-fs-xs text-muted-foreground">
                  <Clock className="h-3 w-3" />
                  <span>Estimated time remaining: <span className="metric">{health.scanStatus.timeRemaining}</span></span>
                </div>
              )}
            </div>
          ) : (
            <div className="text-fs-sm text-muted-foreground space-y-sp-1">
              <p>Last {health.scanStatus.scanType}: <span className="metric">{health.scanStatus.lastCompleted || 'Unknown'}</span></p>
              {health.scanStatus.errorsFound > 0 && (
                <p className="text-destructive">
                  <span className="metric">{health.scanStatus.errorsFound}</span> errors repaired
                </p>
              )}
            </div>
          )}
        </Card>
      )}

      {/* Stats Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-sp-3">
        <StatTile label="Total Size" value={formatBytes(selectedPool.size)} />
        <StatTile label="Used" value={formatBytes(selectedPool.allocated)} />
        <StatTile label="Free" value={formatBytes(selectedPool.free)} />
        <StatTile
          label="Capacity"
          value={health ? formatPercent(health.capacityPercent) : '...'}
        />
      </div>

      {/* Error Breakdown */}
      {health && (
        <Card className="rounded-md p-sp-4">
          <div className="section-label mb-sp-3">Error Statistics</div>
          <div className="grid grid-cols-3 gap-sp-3">
            <ErrorTile label="Read Errors" count={health.readErrors} />
            <ErrorTile label="Write Errors" count={health.writeErrors} />
            <ErrorTile label="Checksum Errors" count={health.checksumErrors} />
          </div>
        </Card>
      )}

      {/* Pool Topology Tree */}
      {health && selectedPool && (
        <PoolTopologyTree poolName={selectedPool.name} vdevs={health.vdevs} />
      )}

      {/* Last Check */}
      {lastHealthCheck && (
        <p className="text-fs-xs text-muted-foreground text-center">
          Last updated: <span className="metric">{lastHealthCheck.toLocaleTimeString()}</span>
        </p>
      )}
    </div>
  );
}

/** One figure in the capacity row. Label above, metric below, one geometry. */
function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <Card className="rounded-md p-sp-4">
      <div className="section-label">{label}</div>
      <div className="metric mt-sp-1 text-lg font-semibold leading-tight">{value}</div>
    </Card>
  );
}

/** An error counter: neutral at zero, destructive the moment it is not. */
function ErrorTile({ label, count }: { label: string; count: number }) {
  return (
    <div className="rounded-md bg-muted p-sp-3 text-center">
      <div className={cn('metric text-xl font-semibold leading-tight', count > 0 && 'text-destructive')}>
        {count}
      </div>
      <div className="section-label mt-sp-1">{label}</div>
    </div>
  );
}
