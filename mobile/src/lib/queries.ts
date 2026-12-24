import { type InfiniteData, type QueryClient, type QueryKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEventListener } from "expo";
import type { Device, FeedItem, FeedPage, Me } from "../../../shared/types";
import FlarePush from "../../modules/flare-push";
import { useSnackbar } from "../components/snackbar";
import { ApiError } from "./api";
import { notify } from "./dialogs";
import { changeInPages, isPendingUrgent } from "./feed";
import { defaultDeviceName, registerDevice, requestNotificationPermission } from "./push";
import { useApi } from "./session";

/** How often the open app checks for changes no push told it about. */
const POLL_MS = 60_000;
/** While Flare can't be reached, so the app catches up soon after the connection is back. */
const RETRY_MS = 10_000;

export function useMe() {
  const api = useApi();
  return useQuery({
    queryKey: ["me"],
    queryFn: () => api.get<Me>("/api/me"),
    refetchInterval: (q) => (q.state.status === "error" ? RETRY_MS : false),
  });
}

// React Query only polls while the app is in the foreground (see focusManager in _layout.tsx).
export function useFeed() {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: FEED,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<FeedPage>(`/api/feed?limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    getNextPageParam: (last) => last.nextCursor,
    refetchOnWindowFocus: "always",
    // A refresh fetches every loaded page again, so go easier after scrolling far down.
    refetchInterval: (q) => (q.state.status === "error" ? RETRY_MS : POLL_MS * Math.min(q.state.data?.pages.length ?? 1, 3)),
  });
}

/** Archived messages, newest first. */
export function useArchive() {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ARCHIVE,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<FeedPage>(`/api/feed?archived=1&limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: (q) => (q.state.status === "error" ? RETRY_MS : false),
  });
}

const FEED = ["feed"] as const;
const ARCHIVE = ["feed", "archived"] as const;
const LISTS = [
  [FEED, "feed"],
  [ARCHIVE, "archive"],
] as const;
const itemKey = (id: string) => ["feed", "item", id] as const;

/** The copy of a message in the lists that are already loaded. */
function findListed(qc: QueryClient, id: string): FeedItem | undefined {
  return LISTS.flatMap(([key]) => qc.getQueryData<InfiniteData<FeedPage>>(key)?.pages ?? [])
    .flatMap((p) => [...p.items, ...(p.urgent ?? [])])
    .find((i) => i.id === id);
}

export function useFeedItem(id: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: itemKey(id),
    queryFn: async () => {
      const item = await api.get<FeedItem>(`/api/feed/${encodeURIComponent(id)}`);
      // The lists may be older: an alert acknowledged elsewhere shouldn't still be waiting there.
      const listed = findListed(qc, id);
      if (listed) changeListed(qc, id, listed, item);
      return item;
    },
    // Show the copy from the feed list straight away (and keep it if Flare can't be reached),
    // but treat it as old, so it's refreshed.
    initialData: () => findListed(qc, id),
    initialDataUpdatedAt: 0,
    refetchOnWindowFocus: "always",
    // Someone else may acknowledge an urgent alert while it's open here.
    refetchInterval: (q) => (q.state.status === "error" || (q.state.data && isPendingUrgent(q.state.data)) ? RETRY_MS : false),
  });
}

function changeListed(qc: QueryClient, id: string, before: FeedItem | null, after: FeedItem | null, insertIn: readonly QueryKey[] = []) {
  for (const [key, list] of LISTS) {
    qc.setQueryData<InfiniteData<FeedPage>>(
      key,
      (data) => data && { ...data, pages: changeInPages(data.pages, list, id, before, after, insertIn.includes(key)) },
    );
  }
}

/**
 * Changes a message everywhere it's shown, straight away. `change` returns null when it's deleted
 * for good; an open message stays on screen then. Returns a function that puts everything back,
 * for when the server refuses or can't be reached.
 */
function changeItem(qc: QueryClient, id: string, change: (i: FeedItem) => FeedItem | null): () => void {
  const before = findListed(qc, id) ?? qc.getQueryData<FeedItem>(itemKey(id));
  if (!before) return () => {};
  const after = change(before);
  const listedIn = LISTS.map(([key]) => key).filter((key) =>
    qc.getQueryData<InfiniteData<FeedPage>>(key)?.pages.some((p) => p.items.some((i) => i.id === id)),
  );
  changeListed(qc, id, before, after);
  qc.setQueryData<FeedItem>(itemKey(id), (i) => (i ? (after ?? i) : i));
  return () => {
    changeListed(qc, id, after, before, listedIn);
    qc.setQueryData<FeedItem>(itemKey(id), (i) => (i ? before : i));
  };
}

/**
 * Everything that changes messages. The outcome is reported from here, not from the screens: a
 * screen that closes itself straight away (the message view does) would never hear about it.
 */
export function useFeedActions() {
  const api = useApi();
  const qc = useQueryClient();
  const snack = useSnackbar();
  const refresh = () => qc.invalidateQueries({ queryKey: ["feed"] });

  const markRead = useMutation({
    mutationFn: (id: string) => api.post(`/api/feed/${encodeURIComponent(id)}/read`),
    onMutate: (id: string) => changeItem(qc, id, (i) => ({ ...i, readAt: i.readAt ?? Date.now() })),
    onError: (_e, _id, putBack) => putBack?.(),
    onSettled: refresh,
  });
  const markUnread = useMutation({
    mutationFn: (id: string) => api.post(`/api/feed/${encodeURIComponent(id)}/unread`),
    onMutate: (id: string) => changeItem(qc, id, (i) => ({ ...i, readAt: null })),
    onError: (e, _id, putBack) => {
      putBack?.();
      snack(`Couldn't mark it unread: ${e.message}`);
    },
    onSettled: refresh,
  });
  const restoreOptions = {
    scope: { id: "feed-archive" },
    mutationFn: (id: string) => api.post(`/api/feed/${encodeURIComponent(id)}/restore`),
    onMutate: (id: string) => changeItem(qc, id, (i) => ({ ...i, archivedAt: null })),
    onError: (e: Error, _id: string, putBack?: () => void) => {
      putBack?.();
      snack(`Couldn't restore: ${e.message}`);
    },
    onSettled: refresh,
  };
  const undoArchive = useMutation(restoreOptions);
  const restore = useMutation({ ...restoreOptions, onSuccess: () => snack("Moved back to the feed") });
  // Archive and restore share a scope, so an Undo waits for the archive it reverses.
  const archive = useMutation({
    scope: { id: "feed-archive" },
    mutationFn: (id: string) => api.post(`/api/feed/${encodeURIComponent(id)}/archive`),
    onMutate: (id: string) => changeItem(qc, id, (i) => ({ ...i, archivedAt: Date.now() })),
    onSuccess: (_d, id) => snack("Archived", { label: "Undo", onPress: () => undoArchive.mutate(id) }),
    onError: (e, _id, putBack) => {
      putBack?.();
      snack(`Couldn't archive: ${e.message}`);
    },
    onSettled: refresh,
  });
  const deleteForever = useMutation({
    mutationFn: (id: string) => api.del(`/api/feed/archive/${encodeURIComponent(id)}`),
    onMutate: (id: string) => changeItem(qc, id, () => null),
    onError: (e, _id, putBack) => {
      putBack?.();
      snack(`Couldn't delete: ${e.message}`);
    },
    onSettled: refresh,
  });
  const emptyArchive = useMutation({
    mutationFn: () => api.del("/api/feed/archive"),
    onSuccess: () => {
      qc.setQueryData<InfiniteData<FeedPage>>(ARCHIVE, (data) =>
        data && { ...data, pages: data.pages.map((p) => ({ ...p, items: [], archived: 0, nextCursor: null })) },
      );
      snack("Archive emptied");
    },
    onError: (e) => snack(`Couldn't empty the archive: ${e.message}`),
    onSettled: refresh,
  });
  const restoreBatch = useMutation({
    mutationFn: (at: number) => api.post("/api/feed/restore-batch", { at }),
    onSuccess: () => snack("Moved back to the feed"),
    onError: (e) => snack(`Couldn't restore: ${e.message}`),
    onSettled: refresh,
  });
  const archiveRead = useMutation({
    // Older servers answer without `at` and `count`.
    mutationFn: () => api.post<{ at?: number; count?: number }>("/api/feed/archive-read"),
    onSuccess: ({ at, count }) => {
      if (count === 0) snack("Nothing to archive");
      else {
        snack(
          count === undefined ? "Read messages archived" : `Archived ${count} ${count === 1 ? "message" : "messages"}`,
          at === undefined ? undefined : { label: "Undo", onPress: () => restoreBatch.mutate(at) },
        );
      }
    },
    onError: (e) => snack(`Couldn't archive: ${e.message}`),
    onSettled: refresh,
  });
  const readAll = useMutation({
    /** `before`: when the newest message on screen was sent, so one that just came in stays unread. */
    mutationFn: (before: number) => api.post("/api/feed/read-all", { before }),
    onError: (e) => snack(`Couldn't mark them read: ${e.message}`),
    onSettled: refresh,
  });
  const acknowledge = useMutation({
    mutationFn: async (receipt: string) => {
      try {
        await api.post(`/api/receipts/${encodeURIComponent(receipt)}/ack`);
        return "acknowledged";
      } catch (e) {
        // Someone else got there first, or it was cancelled or expired. Nothing is left to do.
        if (e instanceof ApiError && e.status === 409) return "closed";
        throw e;
      }
    },
    onSuccess: (outcome, receipt) => {
      FlarePush.dismissAlert(receipt);
      snack(outcome === "acknowledged" ? "Acknowledged" : "This alert was already closed");
    },
    onError: (e) => notify("Couldn't acknowledge", e.message),
    // Awaited, so the button stays busy until the alert shows as closed.
    onSettled: refresh,
  });
  return { markRead, markUnread, archive, restore, deleteForever, emptyArchive, archiveRead, readAll, acknowledge, refresh };
}

/** Refreshes the feed whenever a push arrives while the app is open. */
export function useLiveFeed() {
  const qc = useQueryClient();
  useEventListener(FlarePush, "onMessage", () => {
    void qc.invalidateQueries({ queryKey: ["feed"] });
  });
}

let askedForPermission = false;

/**
 * Registers this phone for pushes once the account is approved, and again whenever Google
 * rotates the token. The result is shown in Settings.
 */
export function usePushRegistration(enabled: boolean) {
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: REGISTRATION,
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    // A failed attempt (no connection, say) is tried again, or this phone would get no alerts.
    refetchInterval: (q) => (q.state.data?.state === "error" ? POLL_MS : false),
    queryFn: async () => {
      if (!askedForPermission) await requestNotificationPermission();
      askedForPermission = true;
      return registerDevice(api, deviceName());
    },
  });
  useEventListener(FlarePush, "onToken", () => {
    void qc.invalidateQueries({ queryKey: REGISTRATION });
  });
  return query;
}

const REGISTRATION = ["registration"] as const;
const deviceName = () => FlarePush.getSession().deviceName ?? defaultDeviceName();

/**
 * This phone as Flare has it now: it can be paused or removed from another device. Null when
 * it was removed, undefined while that isn't known.
 */
export function useThisDevice(registered: Device | undefined) {
  const api = useApi();
  const devices = useQuery({
    // By token, so a list from before Google swapped it doesn't make this phone look removed.
    queryKey: ["devices", registered?.endpoint],
    enabled: registered !== undefined,
    queryFn: () => api.get<Device[]>("/api/devices"),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  if (!registered || !devices.data) return registered;
  return devices.data.find((d) => d.endpoint === registered.endpoint) ?? null;
}

/** Turns pushes to this phone back on, after it was paused or removed. */
export function useResumeDevice() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    // Resuming takes the name we send, so send the one it has.
    mutationFn: async (name: string | undefined) => {
      const result = await registerDevice(api, name ?? deviceName(), true);
      if (result.state === "error") throw new Error(result.message);
      return result;
    },
    onSuccess: (result) => {
      qc.setQueryData(REGISTRATION, result);
      return qc.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (e) => notify("Couldn't turn on push notifications", e.message),
  });
}

/** Android's notification settings, checked again when the user comes back from the Settings app. */
export function usePushStatus() {
  return useQuery({ queryKey: ["push-status"], queryFn: () => FlarePush.getStatus(), refetchOnWindowFocus: "always" });
}
