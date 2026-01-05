import { useState } from 'react';
import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  ChevronDown,
  ChevronRight,
  HardDrive,
  Layers,
  Database,
  AlertTriangle,
} from 'lucide-react';
import type { VdevInfo, DeviceInfo } from '@/lib/types';
import { getHealthStatus, type HealthStatus } from '@/lib/types';

interface PoolTopologyTreeProps {
  poolName: string;
  vdevs: VdevInfo[];
}

const statusColors: Record<HealthStatus, string> = {
  online: 'text-zfs-online',
  degraded: 'text-zfs-degraded',
  faulted: 'text-zfs-faulted',
  offline: 'text-zfs-offline',
  unknown: 'text-muted-foreground',
};

const statusBgColors: Record<HealthStatus, string> = {
  online: 'bg-zfs-online/10',
  degraded: 'bg-zfs-degraded/10',
  faulted: 'bg-zfs-faulted/10',
  offline: 'bg-zfs-offline/10',
  unknown: 'bg-muted',
};

function getVdevIcon(vdevType: string) {
  switch (vdevType) {
    case 'mirror':
      return Layers;
    case 'raidz1':
    case 'raidz2':
    case 'raidz3':
    case 'draid':
      return Database;
    default:
      return HardDrive;
  }
}

function formatVdevType(vdevType: string): string {
  switch (vdevType) {
    case 'mirror':
      return 'Mirror';
    case 'raidz1':
      return 'RAID-Z1';
    case 'raidz2':
      return 'RAID-Z2';
    case 'raidz3':
      return 'RAID-Z3';
    case 'draid':
      return 'dRAID';
    case 'stripe':
      return 'Stripe';
    case 'log':
      return 'Log';
    case 'cache':
      return 'Cache';
    case 'spare':
      return 'Spare';
    default:
      return vdevType;
  }
}

function DeviceNode({ device }: { device: DeviceInfo }) {
  const status = getHealthStatus(device.state);
  const hasErrors = device.readErrors > 0 || device.writeErrors > 0 || device.checksumErrors > 0;

  return (
    <div
      className={cn(
        'flex items-center gap-2 py-1.5 px-3 ml-8 rounded-md',
        statusBgColors[status]
      )}
    >
      <HardDrive className={cn('h-4 w-4', statusColors[status])} />
      <span className={cn('font-mono text-sm flex-1', statusColors[status])}>
        {device.name}
      </span>
      <span className={cn('text-xs', statusColors[status])}>{device.state}</span>
      {hasErrors && (
        <div className="flex items-center gap-1 text-xs text-destructive">
          <AlertTriangle className="h-3 w-3" />
          <span>
            R:{device.readErrors} W:{device.writeErrors} C:{device.checksumErrors}
          </span>
        </div>
      )}
    </div>
  );
}

function VdevNode({ vdev }: { vdev: VdevInfo }) {
  const [isExpanded, setIsExpanded] = useState(true);
  const status = getHealthStatus(vdev.state);
  const hasErrors = vdev.readErrors > 0 || vdev.writeErrors > 0 || vdev.checksumErrors > 0;
  const hasDevices = vdev.devices.length > 0;
  const VdevIcon = getVdevIcon(vdev.vdevType);

  return (
    <div className="mb-2">
      <button
        onClick={() => hasDevices && setIsExpanded(!isExpanded)}
        className={cn(
          'flex items-center gap-2 w-full py-2 px-3 rounded-md transition-colors',
          statusBgColors[status],
          hasDevices && 'hover:opacity-80 cursor-pointer',
          !hasDevices && 'cursor-default'
        )}
      >
        {hasDevices ? (
          isExpanded ? (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
          )
        ) : (
          <div className="w-4" />
        )}
        <VdevIcon className={cn('h-5 w-5', statusColors[status])} />
        <span className={cn('font-medium flex-1 text-left', statusColors[status])}>
          {vdev.name}
        </span>
        <span className="text-xs text-muted-foreground mr-2">
          {formatVdevType(vdev.vdevType)}
        </span>
        <span className={cn('text-sm', statusColors[status])}>{vdev.state}</span>
        {hasErrors && (
          <div className="flex items-center gap-1 text-xs text-destructive ml-2">
            <AlertTriangle className="h-3 w-3" />
          </div>
        )}
      </button>
      {isExpanded && hasDevices && (
        <div className="mt-1 space-y-1">
          {vdev.devices.map((device, index) => (
            <DeviceNode key={`${device.name}-${index}`} device={device} />
          ))}
        </div>
      )}
    </div>
  );
}

export function PoolTopologyTree({ poolName, vdevs }: PoolTopologyTreeProps) {
  // Group vdevs by type for organized display
  const dataVdevs = vdevs.filter(
    (v) => !['log', 'cache', 'spare'].includes(v.vdevType)
  );
  const logVdevs = vdevs.filter((v) => v.vdevType === 'log');
  const cacheVdevs = vdevs.filter((v) => v.vdevType === 'cache');
  const spareVdevs = vdevs.filter((v) => v.vdevType === 'spare');

  if (vdevs.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Database className="h-5 w-5" />
            Pool Topology
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-center py-4">
            No topology data available
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Database className="h-5 w-5" />
          Pool Topology
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Pool name header */}
        <div className="flex items-center gap-2 py-2 px-3 bg-muted rounded-md">
          <Layers className="h-5 w-5" />
          <span className="font-bold">{poolName}</span>
        </div>

        {/* Data vdevs */}
        {dataVdevs.length > 0 && (
          <div className="pl-4 border-l-2 border-muted">
            {dataVdevs.map((vdev, index) => (
              <VdevNode key={`${vdev.name}-${index}`} vdev={vdev} />
            ))}
          </div>
        )}

        {/* Log devices */}
        {logVdevs.length > 0 && (
          <div>
            <div className="text-sm font-medium text-muted-foreground mb-2 flex items-center gap-2">
              <span>Log Devices</span>
            </div>
            <div className="pl-4 border-l-2 border-muted">
              {logVdevs.map((vdev, index) => (
                <VdevNode key={`log-${vdev.name}-${index}`} vdev={vdev} />
              ))}
            </div>
          </div>
        )}

        {/* Cache devices */}
        {cacheVdevs.length > 0 && (
          <div>
            <div className="text-sm font-medium text-muted-foreground mb-2 flex items-center gap-2">
              <span>Cache Devices</span>
            </div>
            <div className="pl-4 border-l-2 border-muted">
              {cacheVdevs.map((vdev, index) => (
                <VdevNode key={`cache-${vdev.name}-${index}`} vdev={vdev} />
              ))}
            </div>
          </div>
        )}

        {/* Spare devices */}
        {spareVdevs.length > 0 && (
          <div>
            <div className="text-sm font-medium text-muted-foreground mb-2 flex items-center gap-2">
              <span>Hot Spares</span>
            </div>
            <div className="pl-4 border-l-2 border-muted">
              {spareVdevs.map((vdev, index) => (
                <VdevNode key={`spare-${vdev.name}-${index}`} vdev={vdev} />
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
