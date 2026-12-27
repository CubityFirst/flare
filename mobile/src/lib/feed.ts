import type { FeedItem, FeedPage } from "../../../shared/types";

/** An urgent alert that is still waiting for someone to acknowledge it. */
export function isPendingUrgent(item: FeedItem) {
  const r = item.receipt;
  return Boolean(r && !r.acknowledged && !r.expired && !r.cancelled);
}

const newestFirst = (a: FeedItem, b: FeedItem) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1);

/**
 * Splits the feed into urgent alerts still waiting, which are pinned at the top, and the rest.
 * The server lists the waiting ones, however old. Older servers don't, so the loaded items count too.
 */
export function splitFeed(pages: FeedPage[] | undefined): { urgent: FeedItem[]; items: FeedItem[] } {
  const loaded = pages?.flatMap((p) => p.items) ?? [];
  const urgent = new Map<string, FeedItem>();
  for (const i of [...(pages?.[0]?.urgent ?? []), ...loaded]) if (isPendingUrgent(i)) urgent.set(i.id, i);
  return { urgent: [...urgent.values()].sort(newestFirst), items: loaded.filter((i) => !urgent.has(i.id)) };
}

/** The server stops counting the archive at 101. */
export const countLabel = (n: number) => (n > 100 ? "100+" : String(n));

/** Puts an item back where it belongs in a newest-first list. */
function insertItem(pages: FeedPage[], item: FeedItem): FeedPage[] {
  const older = (i: FeedItem) => newestFirst(item, i) < 0;
  const found = pages.findIndex((p) => p.items.some(older));
  const page = found === -1 ? pages.length - 1 : found;
  return pages.map((p, n) => {
    if (n !== page) return p;
    const at = p.items.findIndex(older);
    const split = at === -1 ? p.items.length : at;
    return { ...p, items: [...p.items.slice(0, split), item, ...p.items.slice(split)] };
  });
}

const unread = (i: FeedItem | null) => Number(i !== null && i.readAt === null && i.archivedAt === null);
const archived = (i: FeedItem | null) => Number(i !== null && i.archivedAt !== null);

/**
 * Changes one item from `before` to `after` in a loaded list (null: it doesn't exist), along with
 * the counts. An item that no longer belongs in the list leaves it. With `insert`, one that isn't
 * there is put in its place, to undo a change.
 */
export function changeInPages(
  pages: FeedPage[],
  list: "feed" | "archive",
  id: string,
  before: FeedItem | null,
  after: FeedItem | null,
  insert = false,
): FeedPage[] {
  const belongs = after !== null && (after.archivedAt !== null) === (list === "archive");
  const swap = (items: FeedItem[]) => items.flatMap((i) => (i.id !== id ? [i] : belongs ? [after] : []));
  const present = pages.some((p) => p.items.some((i) => i.id === id));
  const unreadBy = unread(after) - unread(before);
  const archivedBy = archived(after) - archived(before);
  const next = pages.map((p) => ({
    ...p,
    items: swap(p.items),
    ...(p.urgent && { urgent: swap(p.urgent) }),
    unread: p.unread === null ? null : Math.max(0, p.unread + unreadBy),
    archived: p.archived === null || p.archived > 100 ? p.archived : Math.max(0, p.archived + archivedBy),
  }));
  return insert && belongs && !present ? insertItem(next, after) : next;
}
