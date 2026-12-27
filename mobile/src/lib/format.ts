import type { Priority } from "../../../shared/types";
import { parseRichText, richToPlain } from "./rich-text";

/** "now", "5m", "3h", "Tue", "12 Mar" — compact, like a messaging app. */
export function shortTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  const d = new Date(ts);
  if (s < 6 * 86400) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function fullTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** A message's text without formatting, for the feed. */
export function plainText(body: string, html: boolean): string {
  return html ? richToPlain(parseRichText(body)) : body;
}

export const PRIORITY_LABEL: Record<Priority, string | null> = {
  [-2]: "Lowest",
  [-1]: "Quiet",
  0: null,
  1: "High",
  2: "Urgent",
};
