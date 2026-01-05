import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { HardDrive, Key, Calendar, CheckCircle2, XCircle, RefreshCw, Power } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePoolStore } from '@/stores/poolStore';
import * as api from '@/lib/tauri';
import { useToast } from '@/hooks/use-toast';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HOURS = Array.from({ length: 24 }, (_, i) => i);

export function SettingsPanel() {
  const [password, setPassword] = useState('');
  const [isTestingCredentials, setIsTestingCredentials] = useState(false);
  const [hasCredentials, setHasCredentials] = useState<boolean | null>(null);
  const [isScheduleInstalled, setIsScheduleInstalled] = useState<boolean | null>(null);
  const [isLaunchAtStartup, setIsLaunchAtStartup] = useState<boolean | null>(null);
  const { toast } = useToast();

  const { settings, updateSettings } = useSettingsStore();
  const { pools, selectedPool, loadPools, selectPool } = usePoolStore();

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

  if (!settings) {
    return (
      <div className="p-6 overflow-y-auto h-full max-w-2xl mx-auto">
        <Skeleton className="h-8 w-32 mb-6" />
        {/* Pool Selection skeleton */}
        <Card className="mb-6">
          <CardHeader>
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-4 w-64 mt-2" />
          </CardHeader>
          <CardContent>
            <Skeleton className="h-10 w-full" />
          </CardContent>
        </Card>
        {/* Credentials skeleton */}
        <Card className="mb-6">
          <CardHeader>
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-72 mt-2" />
          </CardHeader>
          <CardContent>
            <Skeleton className="h-16 w-full" />
          </CardContent>
        </Card>
        {/* Schedule skeleton */}
        <Card className="mb-6">
          <CardHeader>
            <Skeleton className="h-6 w-36" />
            <Skeleton className="h-4 w-80 mt-2" />
          </CardHeader>
          <CardContent className="space-y-4">
            <Skeleton className="h-10 w-full" />
            <div className="grid grid-cols-2 gap-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 overflow-y-auto h-full max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold mb-6">Settings</h1>

      {/* Pool Selection */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <HardDrive className="h-5 w-5" />
            Pool Selection
          </CardTitle>
          <CardDescription>
            Select the ZFS pool to manage with this application.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex gap-2">
            <Select value={selectedPool?.name || ''} onValueChange={handlePoolChange}>
              <SelectTrigger className="flex-1">
                <SelectValue placeholder="Select a pool" />
              </SelectTrigger>
              <SelectContent>
                {pools.map((pool) => (
                  <SelectItem key={pool.name} value={pool.name}>
                    <div className="flex items-center gap-2">
                      <span>{pool.name}</span>
                      <Badge variant={pool.health === 'ONLINE' ? 'default' : 'destructive'}>
                        {pool.health}
                      </Badge>
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" onClick={loadPools}>
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Credentials */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Key className="h-5 w-5" />
            Administrator Credentials
          </CardTitle>
          <CardDescription>
            Store your sudo password securely in macOS Keychain for ZFS operations.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {hasCredentials ? (
            <Alert>
              <CheckCircle2 className="h-4 w-4 text-green-600" />
              <AlertDescription className="flex items-center justify-between">
                <span>Credentials are stored securely in Keychain.</span>
                <Button variant="destructive" size="sm" onClick={handleClearCredentials}>
                  Clear
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-4">
              <Alert variant="destructive">
                <XCircle className="h-4 w-4" />
                <AlertDescription>
                  No credentials stored. Enter your password to enable ZFS operations.
                </AlertDescription>
              </Alert>
              <div className="flex gap-2">
                <Input
                  type="password"
                  placeholder="Enter your sudo password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="flex-1"
                />
                <Button
                  onClick={handleSaveCredentials}
                  disabled={isTestingCredentials || !password.trim()}
                >
                  {isTestingCredentials ? 'Verifying...' : 'Save'}
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Scrub Schedule */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Calendar className="h-5 w-5" />
            Scrub Schedule
          </CardTitle>
          <CardDescription>
            Configure automatic weekly pool scrubs to maintain data integrity.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <Label>Enable Weekly Scrub</Label>
            <Button
              variant={settings.scrubScheduleEnabled ? 'default' : 'outline'}
              onClick={() => handleScheduleChange(!settings.scrubScheduleEnabled)}
              disabled={!selectedPool}
            >
              {settings.scrubScheduleEnabled ? 'Enabled' : 'Disabled'}
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label>Day</Label>
              <Select
                value={settings.scrubDay.toString()}
                onValueChange={(v) => handleScheduleTimeChange(parseInt(v), undefined)}
                disabled={!settings.scrubScheduleEnabled}
              >
                <SelectTrigger className="mt-2">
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
            </div>

            <div>
              <Label>Time</Label>
              <Select
                value={settings.scrubHour.toString()}
                onValueChange={(v) => handleScheduleTimeChange(undefined, parseInt(v))}
                disabled={!settings.scrubScheduleEnabled}
              >
                <SelectTrigger className="mt-2">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HOURS.map((hour) => (
                    <SelectItem key={hour} value={hour.toString()}>
                      {hour.toString().padStart(2, '0')}:00
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {isScheduleInstalled && settings.scrubScheduleEnabled && (
            <Alert>
              <CheckCircle2 className="h-4 w-4 text-green-600" />
              <AlertDescription>
                Scrub scheduled for {DAYS[settings.scrubDay]} at {settings.scrubHour.toString().padStart(2, '0')}:00
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Launch at Startup */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Power className="h-5 w-5" />
            Launch at Startup
          </CardTitle>
          <CardDescription>
            Automatically start ZFS Manager when you log in to your Mac.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between">
            <div>
              <Label>Start automatically at login</Label>
              <p className="text-sm text-muted-foreground mt-1">
                ZFS Manager will run in the menu bar for quick access.
              </p>
            </div>
            <Button
              variant={isLaunchAtStartup ? 'default' : 'outline'}
              onClick={() => handleLaunchAtStartupChange(!isLaunchAtStartup)}
            >
              {isLaunchAtStartup ? 'Enabled' : 'Disabled'}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
