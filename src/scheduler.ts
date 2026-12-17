import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import pg from "pg";
import { CronExpressionParser } from "cron-parser";
import { listCronEntries, deleteCronEntry } from "./database.js";
import { enqueueMessage } from "./queue.js";
import { TEMP_ATTACHMENTS_DIR, OUTPUT_DIR_PREFIX } from "./temp-dir.js";
import { log } from "./log.js";
import { runScriptForAgent, type ScriptRunResult } from "./scripts.js";

export interface ScheduledEntry {
  id: number;
  agentId: number;
  note: string;
  nextFireAt: Date;
  cronExpression: string | null;
  script: string;
  timeoutSeconds: number;
}

let scheduledEntries: ScheduledEntry[] = [];
let schedulerPool: pg.Pool | undefined;
const runningScriptEntryIds = new Set<number>();

function computeNextFireAt(cronExpression: string): Date {
  const interval = CronExpressionParser.parse(cronExpression);
  return interval.next().toDate();
}

// Cron expressions come from model output, so an invalid one is an expected result
// rather than an error to propagate. This must catch: an unparseable expression would
// otherwise be persisted and then crash the scheduler at startup.
export function isValidCronExpression(cronExpression: string): boolean {
  try {
    computeNextFireAt(cronExpression);
    return true;
  } catch {
    return false;
  }
}

async function loadEntries(pool: pg.Pool): Promise<void> {
  const entries = await listCronEntries(pool);
  scheduledEntries = entries.map((entry) => {
    if (entry.cronExpression !== null) {
      return {
        id: entry.id,
        agentId: entry.agentId,
        note: entry.note,
        nextFireAt: computeNextFireAt(entry.cronExpression),
        cronExpression: entry.cronExpression,
        script: entry.script,
        timeoutSeconds: entry.timeoutSeconds,
      };
    } else {
      return {
        id: entry.id,
        agentId: entry.agentId,
        note: entry.note,
        nextFireAt: entry.fireAt!,
        cronExpression: null,
        script: entry.script,
        timeoutSeconds: entry.timeoutSeconds,
      };
    }
  });
}

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

export async function cleanupOldUploads(): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(TEMP_ATTACHMENTS_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }

  const now = Date.now();
  for (const entry of entries) {
    const isUpload = entry.startsWith("upload-");
    const isOutputDir = entry.startsWith(OUTPUT_DIR_PREFIX);
    if (!isUpload && !isOutputDir) {
      continue;
    }
    const filePath = path.join(TEMP_ATTACHMENTS_DIR, entry);
    try {
      const stat = await fs.promises.stat(filePath);
      if (now - stat.mtimeMs > THREE_DAYS_MS) {
        if (isOutputDir) {
          await fs.promises.rm(filePath, { recursive: true, force: true });
          log.info("[stavrobot] Deleted old output directory:", filePath);
        } else {
          await fs.promises.unlink(filePath);
          log.info("[stavrobot] Deleted old upload:", filePath);
        }
      }
    } catch (error) {
      log.error("[stavrobot] Error processing upload file during cleanup:", filePath, error);
    }
  }
}

// The script cannot predict the random value, so it cannot print a line that
// closes its output block and then look like the app's part of the message.
function scriptOutputSection(content: string): string {
  const delimiter = `=== script output ${randomBytes(8).toString("hex")} ===`;
  return `Script output:\n${delimiter}\n${content}\n${delimiter}`;
}

function enqueueCronMessage(message: string, entry: ScheduledEntry): void {
  // enqueueMessage resolves only after the agent turn for that message has
  // finished, so it must not be awaited inside the script-run lock.
  let enqueuePromise: Promise<unknown>;
  try {
    enqueuePromise = Promise.resolve(enqueueMessage(message, "cron", undefined, undefined, entry.agentId));
  } catch (error) {
    log.error(`[stavrobot] Cron entry ${entry.id} message enqueue failed:`, error);
    return;
  }
  void enqueuePromise.catch((error: unknown) => {
    log.error(`[stavrobot] Cron entry ${entry.id} message enqueue failed:`, error);
  });
}

function enqueueScriptFailure(
  entry: ScheduledEntry,
  reason: string,
  stderr: string,
  stdout: string,
): void {
  const output = `stderr:\n${stderr}\nstdout:\n${stdout}`;
  const message =
    `[Cron entry ${entry.id} failed running script ${entry.script}] ${entry.note}\n` +
    `Reason: ${reason}\n${scriptOutputSection(output)}`;
  log.warn(`[stavrobot] Cron entry ${entry.id} script '${entry.script}' failed: ${reason}`);
  enqueueCronMessage(message, entry);
}

async function runCronScript(entry: ScheduledEntry): Promise<ScriptRunResult> {
  try {
    return await runScriptForAgent(entry.agentId, entry.script, {
      timeoutSeconds: entry.timeoutSeconds,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, error: message };
  }
}

function dispatchScriptResult(entry: ScheduledEntry, result: ScriptRunResult): void {
  if (result.error !== undefined) {
    if (result.errorStatus === 409) {
      log.info(`[stavrobot] Cron entry ${entry.id} skipped: script '${entry.script}' is already running`);
      return;
    }
    enqueueScriptFailure(entry, result.error, result.stderr, result.stdout);
    return;
  }

  if (result.timedOut) {
    enqueueScriptFailure(
      entry,
      `timed out after ${entry.timeoutSeconds} seconds`,
      result.stderr,
      result.stdout,
    );
    return;
  }

  if (result.exitCode !== 0) {
    const reason = result.exitCode === null
      ? "ended without an exit code"
      : `exited with code ${result.exitCode}`;
    enqueueScriptFailure(entry, reason, result.stderr, result.stdout);
    return;
  }

  if (result.stdout.trim() === "") {
    log.info(`[stavrobot] Cron entry ${entry.id} script '${entry.script}' produced no output`);
    return;
  }

  const message = `[Cron entry ${entry.id} ran script ${entry.script}] ${entry.note}\n\n${scriptOutputSection(result.stdout)}`;
  log.info(`[stavrobot] Cron entry ${entry.id} script '${entry.script}' reported output to agent ${entry.agentId}`);
  enqueueCronMessage(message, entry);
}

export async function runScriptCronEntry(entry: ScheduledEntry): Promise<void> {
  const result = await runCronScript(entry);
  dispatchScriptResult(entry, result);
}

export function fireScriptCronEntry(entry: ScheduledEntry): void {
  if (runningScriptEntryIds.has(entry.id)) {
    log.info(`[stavrobot] Cron entry ${entry.id} skipped: previous script run is still in progress`);
    return;
  }
  runningScriptEntryIds.add(entry.id);
  void (async (): Promise<void> => {
    let result: ScriptRunResult;
    try {
      result = await runCronScript(entry);
    } catch (error) {
      runningScriptEntryIds.delete(entry.id);
      log.error(`[stavrobot] Cron entry ${entry.id} script run failed unexpectedly:`, error);
      return;
    }
    runningScriptEntryIds.delete(entry.id);
    dispatchScriptResult(entry, result);
  })();
}

export function fireCronEntry(entry: ScheduledEntry): void {
  if (entry.script === "") {
    const framedNote = `[Cron entry ${entry.id} has fired] ${entry.note}`;
    void enqueueMessage(framedNote, "cron", undefined, undefined, entry.agentId);
    return;
  }
  fireScriptCronEntry(entry);
}

function tick(): void {
  const now = new Date();

  const toFire = scheduledEntries.filter((entry) => entry.nextFireAt <= now);

  if (toFire.length > 0) {
    log.info(`[stavrobot] Cron tick: firing ${toFire.length} entries (ids: ${toFire.map((e) => e.id).join(", ")})`);
  }

  // Update in-memory state synchronously before any async work.
  for (const entry of toFire) {
    if (entry.cronExpression !== null) {
      entry.nextFireAt = computeNextFireAt(entry.cronExpression);
    } else {
      // Remove from in-memory list immediately so the next tick won't
      // re-fire it, even if the DB deletion hasn't completed yet.
      scheduledEntries = scheduledEntries.filter((e) => e.id !== entry.id);
      void deleteCronEntry(schedulerPool!, entry.id);
    }
  }

  for (const entry of toFire) {
    fireCronEntry(entry);
  }

  void cleanupOldUploads();
}

export async function initializeScheduler(pool: pg.Pool): Promise<void> {
  schedulerPool = pool;
  await loadEntries(pool);
  setInterval(tick, 60_000);
  log.info(`[stavrobot] Scheduler initialized with ${scheduledEntries.length} entries.`);
}

export async function reloadScheduler(pool: pg.Pool): Promise<void> {
  await loadEntries(pool);
  log.info(`[stavrobot] Scheduler reloaded with ${scheduledEntries.length} entries.`);
}
