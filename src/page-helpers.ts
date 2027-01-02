import type { CronEntry } from "./database.js";
import { escapeHtml } from "./shell.js";

// The scheduler reads cron expressions in the server's local time zone, so
// showing every time in that zone keeps schedules and timestamps comparable.
export const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: TIME_ZONE,
});

export function formatTime(date: Date): string {
  return escapeHtml(TIME_FORMAT.format(date));
}

export const CHEVRON_ICON =
  '<svg class="sb-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"></path></svg>';

export function renderItem(title: string, aside: string = "", details: string[] = []): string {
  const detailLines = details.map((detail) => `<span class="sb-agent-detail">${detail}</span>`).join("");
  return `<li><span class="sb-agent-line">${title}${aside}</span>${detailLines}</li>`;
}

export function renderGroup(label: string, items: string[], emptyText: string = ""): string {
  const body = items.length > 0
    ? `<ul class="sb-agent-list">${items.join("")}</ul>`
    : `<p class="sb-agent-empty">${emptyText}</p>`;
  return `<section class="sb-agent-group"><h3 class="sb-h3">${label}</h3>${body}</section>`;
}

export function formatCronSchedule(entry: CronEntry): string {
  return entry.fireAt !== null
    ? `Once, ${formatTime(entry.fireAt)}`
    : `<span class="sb-mono">${escapeHtml(entry.cronExpression ?? "")}</span>`;
}
