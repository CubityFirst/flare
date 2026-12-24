/** Loading the feed, and changing cached messages straight away instead of reloading every page. */
import { infiniteQueryOptions, type InfiniteData, type QueryClient, queryOptions } from "@tanstack/react-query";
import type { FeedItem, FeedPage } from "@shared/types";
import { api } from "@/lib/api";

export type FeedList = "all" | "unread" | "archived";
type Pages = InfiniteData<FeedPage, string | null>;

/** Feed loads started so far, so a change can tell whether one ran while it was being saved. */
let loads = 0;
/** Something may have loaded out-of-date messages, so reload once all changes are saved. */
let reload = false;

export const feedQuery = (list: FeedList) =>
  infiniteQueryOptions({
    queryKey: ["feed", list],
    queryFn: ({ pageParam }) => {
      loads++;
      return api.feed({ cursor: pageParam, unread: list === "unread", archived: list === "archived" });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchOnWindowFocus: "always",
  });

/** Under the ["feed"] key so every feed invalidation refreshes it too. */
export const unreadCountQuery = queryOptions({
  queryKey: ["feed", "count"],
  queryFn: () => {
    loads++;
    return api.unreadCount();
  },
  refetchOnWindowFocus: "always",
});

/** Call before changing messages. Stops loads that would bring back how they were before. */
export async function beginChange(qc: QueryClient) {
  if (qc.isFetching({ queryKey: ["feed"] })) reload = true;
  await qc.cancelQueries({ queryKey: ["feed"] });
  return loads;
}

/**
 * Call once a change is saved or has failed, with what beginChange returned. Reloads the open
 * lists only if they may be wrong; the others are refreshed when they're next opened.
 */
export function endChange(qc: QueryClient, loadsBefore: number | undefined, mustReload: boolean) {
  if (mustReload || loads !== loadsBefore) reload = true;
  const last = qc.isMutating({ mutationKey: ["feed"] }) <= 1;
  void qc.invalidateQueries({ queryKey: ["feed"], refetchType: reload && last ? "active" : "none" });
  if (last) reload = false;
}

export function isActiveUrgent(item: FeedItem) {
  const r = item.receipt;
  return Boolean(r && !r.acknowledged && !r.expired && !r.cancelled);
}

type Position = Pick<FeedItem, "id" | "createdAt">;
const isOlder = (a: Position, b: Position) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

/** Puts an item where it belongs in a newest-first list, unless that's further down than what's loaded. */
function insertItem(pages: FeedPage[], item: FeedItem): FeedPage[] {
  const page = pages.findIndex((p) => {
    if (!p.nextCursor) return true;
    // The cursor is the position of the page's last message.
    const [ts, id] = p.nextCursor.split("_");
    return !isOlder(item, { createdAt: Number(ts), id });
  });
  return pages.map((p, n) => {
    if (n !== page) return p;
    const at = p.items.findIndex((i) => isOlder(i, item));
    return { ...p, items: at === -1 ? [...p.items, item] : p.items.toSpliced(at, 0, item) };
  });
}

function belongs(item: FeedItem | null, list: unknown): item is FeedItem {
  if (!item) return false;
  if (list === "archived") return item.archivedAt !== null;
  return item.archivedAt === null && (list !== "unread" || item.readAt === null);
}

const isUnread = (item: FeedItem | null) => (belongs(item, "unread") ? 1 : 0);
const isArchived = (item: FeedItem | null) => (belongs(item, "archived") ? 1 : 0);
const add = (count: number | null, n: number) => (count === null ? null : Math.max(0, count + n));

const cachedLists = (qc: QueryClient) =>
  qc.getQueriesData<Pages>({ queryKey: ["feed"] }).flatMap(([key, data]) => (data?.pages ? [{ key, data }] : []));

function setItem(qc: QueryClient, id: string, before: FeedItem | null, after: FeedItem | null) {
  const unread = isUnread(after) - isUnread(before);
  const archived = isArchived(after) - isArchived(before);
  for (const { key, data } of cachedLists(qc)) {
    const stays = belongs(after, key[1]);
    const present = data.pages.some((p) => p.items.some((i) => i.id === id));
    const pages = data.pages.map((p) => ({
      ...p,
      items: stays ? p.items.map((i) => (i.id === id ? after : i)) : p.items.filter((i) => i.id !== id),
      urgent: (p.urgent ?? []).flatMap((i) => (i.id !== id ? [i] : after && !after.archivedAt && isActiveUrgent(after) ? [after] : [])),
      unread: add(p.unread, unread),
      // 101 means "more than 100", so there's nothing to add to.
      archived: p.archived !== null && p.archived > 100 ? p.archived : add(p.archived, archived),
    }));
    qc.setQueryData<Pages>(key, { ...data, pages: stays && !present ? insertItem(pages, after) : pages });
  }
  qc.setQueryData<{ unread: number }>(["feed", "count"], (c) => c && { unread: Math.max(0, c.unread + unread) });
}

/**
 * Changes a message in every cached list (null deletes it), moving it between them and keeping
 * the counts right. Returns a function that undoes it, for when the server refuses or can't be reached.
 */
export function updateItem(qc: QueryClient, item: FeedItem, change: Partial<FeedItem> | null) {
  // The caller's copy can be behind the cache, for example after a double click.
  const cached = cachedLists(qc)
    .flatMap(({ data }) => data.pages.flatMap((p) => [...p.items, ...(p.urgent ?? [])]))
    .find((i) => i.id === item.id);
  const before = cached ?? item;
  const after = change && { ...before, ...change };
  setItem(qc, item.id, before, after);
  return () => setItem(qc, item.id, after, before);
}
