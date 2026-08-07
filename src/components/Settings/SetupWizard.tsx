import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Progress } from '@/components/ui/progress';
import {
  HardDrive,
  Key,
  Calendar,
  CheckCircle2,
  ArrowRight,
  ArrowLeft,
  Loader2,
  Power,
} from 'lucide-react';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePoolStore } from '@/stores/poolStore';
import { useToast } from '@/hooks/use-toast';
import * as api from '@/lib/tauri';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function SetupWizard() {
  const [step, setStep] = useState(1);
  const [selectedPoolName, setSelectedPoolName] = useState<string>('');
  const [password, setPassword] = useState('');
  const [isTestingPassword, setIsTestingPassword] = useState(false);
  const [passwordValid, setPasswordValid] = useState(false);
  const [scrubDay, setScrubDay] = useState(0);
  const [scrubHour, setScrubHour] = useState(3);
  const [enableStartup, setEnableStartup] = useState(true);
  const [isFinishing, setIsFinishing] = useState(false);

  const { updateSettings, completeFirstLaunch } = useSettingsStore();
  const { pools, loadPools, selectPool } = usePoolStore();
  const { toast } = useToast();

  useEffect(() => {
    loadPools();
  }, [loadPools]);

  const totalSteps = 4;
  const progress = (step / totalSteps) * 100;

  const handlePasswordTest = async () => {
    if (!password.trim()) return;

    setIsTestingPassword(true);
    try {
      await api.storeCredentials(password);
      setPasswordValid(true);
      // The password now lives in the Keychain - don't keep a copy in React state
      setPassword('');
    } catch {
      setPasswordValid(false);
      toast({
        title: 'Password verification failed',
        description: 'The password was rejected by sudo. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsTestingPassword(false);
    }
  };

  const handleFinish = async () => {
    if (!selectedPoolName) return;

    setIsFinishing(true);
    try {
      // Save settings
      await updateSettings({
        selectedPool: selectedPoolName,
        scrubScheduleEnabled: true,
        scrubDay,
        scrubHour,
        launchAtStartup: enableStartup,
      });

      // Install scrub schedule
      await api.installScrubSchedule(selectedPoolName, scrubDay, scrubHour);

      // Enable launch at startup if selected
      if (enableStartup) {
        await api.enableLaunchAtStartup();
      }

      // Select the pool
      selectPool(selectedPoolName);

      // Mark setup complete
      await completeFirstLaunch();
    } catch (error) {
      console.error('Setup failed:', error);
      toast({
        title: 'Setup failed',
        description: error instanceof Error ? error.message : 'An unexpected error occurred',
        variant: 'destructive',
      });
    } finally {
      setIsFinishing(false);
    }
  };

  const canProceed = () => {
    switch (step) {
      case 1:
        return !!selectedPoolName;
      case 2:
        return passwordValid;
      case 3:
        return true;
      case 4:
        return true;
      default:
        return false;
    }
  };

  return (
    <div className="flex items-center justify-center min-h-screen bg-background p-8">
      <div className="w-full max-w-lg">
        <div className="text-center mb-8">
          <div className="inline-flex items-center gap-3 mb-4">
            <div className="bg-primary p-3 rounded-lg">
              <HardDrive className="h-8 w-8 text-primary-foreground" />
            </div>
          </div>
          <h1 className="text-2xl font-bold mb-2">ZFSIS</h1>
          <p className="text-muted-foreground">Let's set up your ZFS storage</p>
        </div>

        <Progress value={progress} className="mb-8" />

        {/* Step 1: Pool Selection */}
        {step === 1 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <HardDrive className="h-5 w-5" />
                Select Your Pool
              </CardTitle>
              <CardDescription>
                Choose the ZFS pool you want to use for Avid projects.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {pools.length === 0 ? (
                <Alert>
                  <AlertDescription>
                    No ZFS pools found. Make sure OpenZFS is installed and you have at least one pool created.
                  </AlertDescription>
                </Alert>
              ) : (
                <div className="space-y-2">
                  {pools.map((pool) => (
                    <div
                      key={pool.name}
                      className={`p-4 rounded-lg border cursor-pointer transition-colors ${
                        selectedPoolName === pool.name
                          ? 'border-primary bg-primary/10'
                          : 'hover:bg-muted'
                      }`}
                      onClick={() => setSelectedPoolName(pool.name)}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <HardDrive className="h-5 w-5" />
                          <span className="font-medium">{pool.name}</span>
                        </div>
                        <Badge variant={pool.health === 'ONLINE' ? 'success' : 'destructive'}>
                          {pool.health}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Step 2: Credentials */}
        {step === 2 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Key className="h-5 w-5" />
                Administrator Password
              </CardTitle>
              <CardDescription>
                Your password will be stored securely in macOS Keychain for ZFS operations.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Once stored, the password is cleared from memory here, so the
                  confirmation must not depend on the field still being filled */}
              {passwordValid ? (
                <Alert>
                  <CheckCircle2 className="h-4 w-4 text-green-600" />
                  <AlertDescription>
                    Password verified and saved to your Keychain.
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <div>
                    <Label htmlFor="password">Sudo Password</Label>
                    <Input
                      id="password"
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      className="mt-2"
                    />
                  </div>

                  <Button
                    onClick={handlePasswordTest}
                    disabled={isTestingPassword || !password.trim()}
                    className="w-full"
                  >
                    {isTestingPassword ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Verifying...
                      </>
                    ) : (
                      'Verify Password'
                    )}
                  </Button>
                </>
              )}
            </CardContent>
          </Card>
        )}

        {/* Step 3: Scrub Schedule */}
        {step === 3 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Calendar className="h-5 w-5" />
                Scrub Schedule
              </CardTitle>
              <CardDescription>
                Configure automatic weekly scrubs to maintain data integrity.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label>Day</Label>
                  <Select value={scrubDay.toString()} onValueChange={(v) => setScrubDay(parseInt(v))}>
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
                  <Select value={scrubHour.toString()} onValueChange={(v) => setScrubHour(parseInt(v))}>
                    <SelectTrigger className="mt-2">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 24 }, (_, i) => (
                        <SelectItem key={i} value={i.toString()}>
                          {i.toString().padStart(2, '0')}:00
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <Alert>
                <Calendar className="h-4 w-4" />
                <AlertDescription>
                  Scrub will run every {DAYS[scrubDay]} at {scrubHour.toString().padStart(2, '0')}:00
                </AlertDescription>
              </Alert>
            </CardContent>
          </Card>
        )}

        {/* Step 4: Launch at Startup */}
        {step === 4 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Power className="h-5 w-5" />
                Launch at Startup
              </CardTitle>
              <CardDescription>
                Start ZFS Manager automatically when you log in to your Mac.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <div
                  className={`p-4 rounded-lg border cursor-pointer transition-colors ${
                    enableStartup
                      ? 'border-primary bg-primary/10'
                      : 'hover:bg-muted'
                  }`}
                  onClick={() => setEnableStartup(true)}
                >
                  <div className="flex items-center gap-3">
                    <CheckCircle2 className={`h-5 w-5 ${enableStartup ? 'text-primary' : 'text-muted-foreground'}`} />
                    <div>
                      <span className="font-medium">Yes, start automatically</span>
                      <p className="text-sm text-muted-foreground mt-1">
                        Recommended for quick access to your ZFS pools
                      </p>
                    </div>
                  </div>
                </div>

                <div
                  className={`p-4 rounded-lg border cursor-pointer transition-colors ${
                    !enableStartup
                      ? 'border-primary bg-primary/10'
                      : 'hover:bg-muted'
                  }`}
                  onClick={() => setEnableStartup(false)}
                >
                  <div className="flex items-center gap-3">
                    <Power className={`h-5 w-5 ${!enableStartup ? 'text-primary' : 'text-muted-foreground'}`} />
                    <div>
                      <span className="font-medium">No, I'll start it manually</span>
                      <p className="text-sm text-muted-foreground mt-1">
                        You can always change this later in Settings
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Navigation */}
        <div className="flex justify-between mt-6">
          <Button
            variant="outline"
            onClick={() => setStep(step - 1)}
            disabled={step === 1}
          >
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back
          </Button>

          {step < totalSteps ? (
            <Button onClick={() => setStep(step + 1)} disabled={!canProceed()}>
              Next
              <ArrowRight className="ml-2 h-4 w-4" />
            </Button>
          ) : (
            <Button onClick={handleFinish} disabled={isFinishing}>
              {isFinishing ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Setting up...
                </>
              ) : (
                <>
                  <CheckCircle2 className="mr-2 h-4 w-4" />
                  Get Started
                </>
              )}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
