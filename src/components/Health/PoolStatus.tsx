import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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

  const statusConfig = {
    online: { icon: CheckCircle2, color: 'text-zfs-online', bg: 'bg-zfs-online/10', label: 'Healthy' },
    degraded: { icon: AlertTriangle, color: 'text-zfs-degraded', bg: 'bg-zfs-degraded/10', label: 'Degraded' },
    faulted: { icon: XCircle, color: 'text-zfs-faulted', bg: 'bg-zfs-faulted/10', label: 'Faulted' },
    offline: { icon: XCircle, color: 'text-zfs-offline', bg: 'bg-zfs-offline/10', label: 'Offline' },
    unknown: { icon: Activity, color: 'text-muted-foreground', bg: 'bg-muted', label: 'Unknown' },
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
    <div className="p-6 overflow-y-auto h-full">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold">Pool Health</h1>
          <p className="text-muted-foreground">{selectedPool.name}</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={refreshHealth}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          <Button
            onClick={handleScrub}
            disabled={isStartingScrub || health?.scanStatus?.inProgress}
          >
            <Activity className="mr-2 h-4 w-4" />
            {health?.scanStatus?.inProgress ? 'Scrub Running' : 'Start Scrub'}
          </Button>
        </div>
      </div>

      {/* Status Overview */}
      <Card className={cn('mb-6', config.bg)}>
        <CardContent className="py-6">
          <div className="flex items-center gap-4">
            <StatusIcon className={cn('h-12 w-12', config.color)} />
            <div>
              <h2 className={cn('text-2xl font-bold', config.color)}>
                {health?.state || 'Checking...'}
              </h2>
              <p className="text-muted-foreground">{config.label}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Alerts */}
      {health && health.errors > 0 && (
        <Alert variant="destructive" className="mb-6">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Errors Detected</AlertTitle>
          <AlertDescription>
            {health.errors} error{health.errors !== 1 ? 's' : ''} found.
            Consider running a scrub to attempt repair.
          </AlertDescription>
        </Alert>
      )}

      {/* Scrub Status */}
      {health?.scanStatus && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity className="h-5 w-5" />
              {health.scanStatus.scanType === 'scrub' ? 'Scrub' : 'Resilver'}
              {' '}Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            {health.scanStatus.inProgress ? (
              <div>
                <div className="flex justify-between mb-2">
                  <span>Progress</span>
                  <span>{formatPercent(health.scanStatus.percentComplete)}</span>
                </div>
                <Progress value={health.scanStatus.percentComplete} className="mb-2" />
                {health.scanStatus.timeRemaining && (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Clock className="h-4 w-4" />
                    <span>Estimated time remaining: {health.scanStatus.timeRemaining}</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-muted-foreground">
                <p>Last {health.scanStatus.scanType}: {health.scanStatus.lastCompleted || 'Unknown'}</p>
                {health.scanStatus.errorsFound > 0 && (
                  <p className="text-destructive mt-1">
                    {health.scanStatus.errorsFound} errors repaired
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Stats Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Total Size
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatBytes(selectedPool.size)}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Used
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatBytes(selectedPool.allocated)}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Free
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatBytes(selectedPool.free)}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Capacity
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {health ? formatPercent(health.capacityPercent) : '...'}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Error Breakdown */}
      {health && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Error Statistics</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-3 gap-4">
              <div className="text-center p-4 rounded-lg bg-muted">
                <div className="text-3xl font-bold">{health.readErrors}</div>
                <div className="text-sm text-muted-foreground">Read Errors</div>
              </div>
              <div className="text-center p-4 rounded-lg bg-muted">
                <div className="text-3xl font-bold">{health.writeErrors}</div>
                <div className="text-sm text-muted-foreground">Write Errors</div>
              </div>
              <div className="text-center p-4 rounded-lg bg-muted">
                <div className="text-3xl font-bold">{health.checksumErrors}</div>
                <div className="text-sm text-muted-foreground">Checksum Errors</div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Pool Topology Tree */}
      {health && selectedPool && (
        <PoolTopologyTree poolName={selectedPool.name} vdevs={health.vdevs} />
      )}

      {/* Last Check */}
      {lastHealthCheck && (
        <p className="text-xs text-muted-foreground text-center mt-6">
          Last updated: {lastHealthCheck.toLocaleTimeString()}
        </p>
      )}
    </div>
  );
}
