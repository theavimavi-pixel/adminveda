"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DriveAutoSyncScheduler = void 0;
class DriveAutoSyncScheduler {
    runSyncCallback;
    timer = null;
    status = {
        enabled: false,
        intervalMinutes: 15,
        lastRunAt: null,
        lastRunImported: 0,
        lastRunSkippedDuplicates: 0,
        lastError: null,
    };
    constructor(runSyncCallback) {
        this.runSyncCallback = runSyncCallback;
    }
    getStatus() {
        return { ...this.status };
    }
    start(intervalMinutes = 15) {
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
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.status.enabled = false;
        return this.getStatus();
    }
    busy = false;
    async triggerNow() {
        if (this.busy)
            return this.getStatus();
        this.busy = true;
        try {
            const res = await this.runSyncCallback();
            this.status.lastRunAt = new Date().toISOString();
            this.status.lastRunImported = res.imported;
            this.status.lastRunSkippedDuplicates = res.skippedDuplicates;
            this.status.lastError = res.failed?.length ? res.failed.join('; ').slice(0, 1000) : null;
        }
        catch (err) {
            this.status.lastRunAt = new Date().toISOString();
            this.status.lastError = err.message;
        }
        finally {
            this.busy = false;
        }
        return this.getStatus();
    }
}
exports.DriveAutoSyncScheduler = DriveAutoSyncScheduler;
