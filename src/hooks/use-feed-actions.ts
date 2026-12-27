import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { FeedItem } from "@shared/types";
import { useMe } from "@/hooks/use-me";
import { api, errorMessage } from "@/lib/api";
import { beginChange, endChange, updateItem } from "@/lib/feed-cache";

// Changes share a scope, so they reach the server in order: an undo waits for the archive it
// reverses. Offline they fail straight away rather than waiting for a connection, so the feed
// never keeps showing a change the server hasn't made.
const inOrder = { mutationKey: ["feed"], scope: { id: "feed" }, networkMode: "always" } as const;

/** A change to one message that shows at once and is put back if it can't be saved. */
function useItemAction(o: {
  save: (id: string) => Promise<unknown>;
  change: () => Partial<FeedItem> | null;
  failed: string;
  done?: (item: FeedItem) => void;
}) {
  const qc = useQueryClient();
  return useMutation({
    ...inOrder,
    mutationFn: (item: FeedItem) => o.save(item.id),
    onMutate: async (item) => {
      const loads = await beginChange(qc);
      return { loads, putBack: updateItem(qc, item, o.change()) };
    },
    onSuccess: (_res, item) => o.done?.(item),
    onError: (e, _item, ctx) => {
      ctx?.putBack();
      toast.error(o.failed, { description: errorMessage(e) });
    },
    onSettled: (_res, e, _item, ctx) => endChange(qc, ctx?.loads, Boolean(e)),
  });
}

/** A change to many messages at once: the lists are reloaded afterwards. */
function useBulkAction<Args, Result>(o: {
  save: (args: Args) => Promise<Result>;
  failed: string;
  done?: (res: Result) => void;
}) {
  const qc = useQueryClient();
  return useMutation({
    ...inOrder,
    mutationFn: o.save,
    onMutate: () => beginChange(qc),
    onSuccess: (res) => o.done?.(res),
    onError: (e) => toast.error(o.failed, { description: errorMessage(e) }),
    onSettled: (_res, _e, _args, loads) => endChange(qc, loads, true),
  });
}

const undoButton = (onClick: () => void) => ({
  action: { label: "Undo", onClick },
  classNames: { actionButton: "max-sm:h-10! max-sm:px-3!" },
});

export function useFeedActions() {
  const qc = useQueryClient();
  const { user } = useMe();

  const markRead = useItemAction({
    save: api.markRead,
    change: () => ({ readAt: Date.now() }),
    failed: "Couldn't mark the message as read",
  });
  const markUnread = useItemAction({
    save: api.markUnread,
    change: () => ({ readAt: null }),
    failed: "Couldn't mark the message as unread",
  });
  const restore = useItemAction({
    save: api.restoreItem,
    change: () => ({ archivedAt: null }),
    failed: "Couldn't move the message back to the feed",
  });
  const archive = useItemAction({
    save: api.archiveItem,
    change: () => ({ archivedAt: Date.now() }),
    failed: "Couldn't archive the message",
    done: (item) =>
      toast("Archived", {
        description: item.title || item.appName || undefined,
        ...undoButton(() => restore.mutate({ ...item, archivedAt: Date.now() })),
      }),
  });
  const deleteForever = useItemAction({
    save: api.deleteForever,
    change: () => null,
    failed: "Couldn't delete the message",
  });

  const acknowledge = useMutation({
    mutationKey: ["feed"],
    networkMode: "always",
    mutationFn: (item: FeedItem) => api.acknowledge(item.receipt!.id),
    onMutate: () => beginChange(qc),
    // Not shown until the server has it: until then the alert is still going.
    onSuccess: (_res, item) => {
      const now = Date.now();
      const by = user.name ?? user.email;
      updateItem(qc, item, {
        readAt: item.readAt ?? now,
        receipt: { ...item.receipt!, acknowledged: true, acknowledgedAt: now, acknowledgedBy: by },
      });
      toast.success("Acknowledged");
    },
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: (_res, e, _item, loads) => endChange(qc, loads, Boolean(e)),
  });

  const markAllRead = useBulkAction({ save: api.markAllRead, failed: "Couldn't mark the messages as read" });
  const restoreBatch = useBulkAction({
    save: api.restoreBatch,
    failed: "Couldn't move the messages back to the feed",
    done: () => toast.success("Moved back to the feed"),
  });
  const archiveRead = useBulkAction({
    save: (_: void) => api.archiveRead(),
    failed: "Couldn't archive the messages",
    done: ({ count, at }) => {
      if (!count) return void toast("No read messages to archive");
      toast(`Archived ${count} read ${count === 1 ? "message" : "messages"}`, {
        duration: 8000,
        ...undoButton(() => restoreBatch.mutate(at)),
      });
    },
  });
  const emptyArchive = useBulkAction({
    save: (_: void) => api.emptyArchive(),
    failed: "Couldn't empty the archive",
    done: () => toast.success("Archive emptied"),
  });

  return { markRead, markUnread, archive, restore, deleteForever, acknowledge, markAllRead, archiveRead, emptyArchive };
}
