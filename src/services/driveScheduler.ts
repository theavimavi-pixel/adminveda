export interface SchedulerStatus {
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt: string | null;
  lastRunImported: number;
  lastRunSkippedDuplicates: number;
  lastError: string | null;
}

export class DriveAutoSyncScheduler {
  private timer: NodeJS.Timeout | null = null;
  private status: SchedulerStatus = {
    enabled: false,
    intervalMinutes: 15,
    lastRunAt: null,
    lastRunImported: 0,
    lastRunSkippedDuplicates: 0,
    lastError: null,
  };

  constructor(private readonly runSyncCallback: () => Promise<{ imported: number; skippedDuplicates: number; failed?: string[] }>) {}

  public getStatus(): SchedulerStatus {
    return { ...this.status };
  }

  public start(intervalMinutes = 15): SchedulerStatus {
    this.stop();
    const safeMinutes = Math.max(1, Math.min(1440, Math.floor(intervalMinutes)));
    this.status.enabled = true;
    this.status.intervalMinutes = safeMinutes;
    this.timer = setInterval(() => {
      void this.triggerNow();
    }, safeMinutes * 60_000);
    // Avoid blocking Node process exit during tests
    this.timer.unref();
    return this.getStatus();
  }

  public stop(): SchedulerStatus {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.status.enabled = false;
    return this.getStatus();
  }

  private busy = false;

  public async triggerNow(): Promise<SchedulerStatus> {
    if (this.busy) return this.getStatus();
    this.busy = true;
    try {
      const res = await this.runSyncCallback();
      this.status.lastRunAt = new Date().toISOString();
      this.status.lastRunImported = res.imported;
      this.status.lastRunSkippedDuplicates = res.skippedDuplicates;
      this.status.lastError = res.failed?.length ? res.failed.join('; ').slice(0, 1000) : null;
    } catch (err) {
      this.status.lastRunAt = new Date().toISOString();
      this.status.lastError = (err as Error).message;
    } finally {
      this.busy = false;
    }
    return this.getStatus();
  }
}
