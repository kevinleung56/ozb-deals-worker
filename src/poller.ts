/**
 * Durable Object that self-schedules an alarm to run the pipeline every
 * POLL_INTERVAL_SECONDS (default 20 s), cutting alert latency well below the
 * 1-minute cron minimum while staying inside Workers Free limits.
 */
import { loadConfig } from "./config";
import { defaultLogger, runCycle, type Logger } from "./pipeline";
import type { CycleSummary, Env } from "./types";

export const POLLER_INSTANCE_NAME = "default";

export interface PollerIssue {
  key: string;
  message: string;
  at: number;
}

interface StoredPollerState {
  enabled?: boolean;
  runs?: number;
  lastRunAt?: number | null;
  lastSummary?: CycleSummary | null;
  lastError?: string | null;
  consecutiveErrors?: number;
  issues?: PollerIssue[];
}

export interface PollerSnapshot {
  enabled: boolean;
  interval_seconds: number;
  alarm_at: number | null;
  running: boolean;
  runs: number;
  last_run_at: number | null;
  last_summary: CycleSummary | null;
  last_error: string | null;
  consecutive_errors: number;
  recent_issues: PollerIssue[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export class DealPoller {
  private running = false;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
    private readonly logger: Logger = defaultLogger,
  ) {}

  private get storage() {
    return this.state.storage;
  }

  private async readState(): Promise<StoredPollerState> {
    return (await this.storage.get<StoredPollerState>("state")) ?? {};
  }

  private async snapshot(): Promise<PollerSnapshot> {
    const stored = await this.readState();
    return {
      enabled: stored.enabled !== false,
      interval_seconds: loadConfig(this.env).pollIntervalSeconds,
      alarm_at: await this.storage.getAlarm(),
      running: this.running,
      runs: stored.runs ?? 0,
      last_run_at: stored.lastRunAt ?? null,
      last_summary: stored.lastSummary ?? null,
      last_error: stored.lastError ?? null,
      consecutive_errors: stored.consecutiveErrors ?? 0,
      recent_issues: stored.issues ?? [],
    };
  }

  /** Internal control surface called by the Worker via the POLLER binding. */
  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.replace(/^\/+|\/+$/g, "") || "status";
    if (request.method === "GET" && action === "status") {
      return json(await this.snapshot());
    }
    if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);

    if (action === "ensure") {
      const stored = await this.readState();
      if (stored.enabled === false) return json(await this.snapshot());
      if (!this.running && (await this.storage.getAlarm()) === null) {
        await this.storage.setAlarm(Date.now() + 1000);
      }
      return json(await this.snapshot());
    }

    if (action === "start") {
      const stored = await this.readState();
      await this.storage.put("state", { ...stored, enabled: true });
      if (!this.running && (await this.storage.getAlarm()) === null) {
        await this.storage.setAlarm(Date.now() + 1000);
      }
      return json(await this.snapshot());
    }

    if (action === "stop") {
      const stored = await this.readState();
      await this.storage.put("state", { ...stored, enabled: false });
      await this.storage.deleteAlarm();
      return json(await this.snapshot());
    }

    return json({ ok: false, error: "unknown action" }, 404);
  }

  /**
   * Runs one pipeline cycle, records the outcome and schedules the next alarm.
   * Never lets a failed cycle throw out of the handler, so the alarm chain
   * cannot exhaust its automatic retries and stop.
   */
  async alarm(): Promise<void> {
    this.running = true;
    const startedMs = Date.now();
    const now = Math.floor(startedMs / 1000);
    const config = loadConfig(this.env);
    const stored = await this.readState();
    if (stored.enabled === false) {
      this.running = false;
      await this.storage.deleteAlarm();
      return;
    }

    let next: StoredPollerState = { ...stored, runs: (stored.runs ?? 0) + 1, lastRunAt: now };
    const priorIssues = (stored.issues ?? []).filter((issue) => now - issue.at < 3600);
    let cycleIssues: PollerIssue[] = [];
    try {
      const summary = await runCycle(this.env, now);
      next = { ...next, lastSummary: summary, lastError: null, consecutiveErrors: 0 };
      this.logger("info", "cycle complete", { source: "poller", ...summary });
      if (summary.classifier_errors >= 2) {
        cycleIssues.push({
          key: "classifier_errors",
          message: `Workers AI classification failed ${summary.classifier_errors} times in one cycle`,
          at: now,
        });
      }
      if (summary.notifications_failed > 0) {
        cycleIssues.push({
          key: "notification_failed",
          message: `${summary.notifications_failed} Telegram alert(s) failed permanently`,
          at: now,
        });
      }
      if (summary.feed.startsWith("error:")) {
        cycleIssues.push({
          key: "feed_error",
          message: `OzBargain feed error: ${summary.feed.slice(0, 200)}`,
          at: now,
        });
      }
    } catch (err) {
      const message = errorMessage(err);
      next = {
        ...next,
        lastError: message,
        consecutiveErrors: (stored.consecutiveErrors ?? 0) + 1,
      };
      cycleIssues = [
        { key: "poller_cycle_crashed", message: `poller cycle crashed: ${message}`, at: now },
      ];
      this.logger("error", "poller cycle crashed", {
        error: message,
        consecutive_errors: next.consecutiveErrors,
      });
    } finally {
      this.running = false;
    }

    const mergedIssues = new Map<string, PollerIssue>();
    for (const issue of priorIssues) mergedIssues.set(issue.key, issue);
    for (const issue of cycleIssues) mergedIssues.set(issue.key, issue);
    next = { ...next, issues: [...mergedIssues.values()].slice(-10) };

    try {
      await this.storage.put("state", next);
    } catch (err) {
      this.logger("error", "poller state save failed", { error: errorMessage(err) });
    }

    if (next.enabled === false) {
      await this.storage.deleteAlarm();
      return;
    }
    const intervalMs = Math.max(5, config.pollIntervalSeconds) * 1000;
    await this.storage.setAlarm(Math.max(Date.now() + 500, startedMs + intervalMs));
  }
}
