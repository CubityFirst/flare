import { useInfiniteQuery } from "@tanstack/react-query";
import { Archive, ArrowLeft, ArchiveRestore, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { FeedItem } from "@shared/types";
import { Confirm } from "@/components/confirm";
import { archivedLabel, LoadError, LoadOlder, MessageBody, messageSource, RowMenu } from "@/components/feed-parts";
import { PageHeader } from "@/components/page";
import { PriorityIcon } from "@/components/priority";
import { SwipeRow } from "@/components/swipe-row";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { useFeedActions } from "@/hooks/use-feed-actions";
import { feedQuery } from "@/lib/feed-cache";
import { dateTime, timeAgo } from "@/lib/format";

export function ArchivePage() {
  const [deleting, setDeleting] = useState<FeedItem | null>(null);
  const { restore, deleteForever, emptyArchive } = useFeedActions();

  const archive = useInfiniteQuery(feedQuery("archived"));
  const items = archive.data?.pages.flatMap((p) => p.items) ?? [];
  const total = archive.data?.pages[0]?.archived ?? 0;

  // Restoring or deleting everything that's loaded leaves an empty list while there's more to show.
  const emptied = items.length === 0 && archive.hasNextPage;
  const { fetchNextPage } = archive;
  useEffect(() => {
    if (emptied && !archive.isFetching && !archive.isError) void fetchNextPage();
  }, [emptied, archive.isFetching, archive.isError, fetchNextPage]);

  return (
    <>
      <PageHeader
        title="Archive"
        description={total ? `${archivedLabel(total)} archived ${total === 1 ? "message" : "messages"}` : "Messages you archive land here"}
        actions={
          <>
            <Button asChild variant="outline" size="sm" className="max-sm:h-10">
              <Link to="/">
                <ArrowLeft /> Feed
              </Link>
            </Button>
            <Confirm
              title="Empty the archive?"
              description="Every archived message is deleted for good. This can't be undone."
              confirmLabel="Delete all"
              onConfirm={() => emptyArchive.mutateAsync()}
            >
              <Button variant="outline" size="sm" className="max-sm:h-10" disabled={!total || emptyArchive.isPending}>
                <Trash2 /> Empty archive
              </Button>
            </Confirm>
          </>
        }
      />

      <LoadError query={archive} />
      {emptied && archive.isError ? (
        <LoadOlder query={archive} />
      ) : archive.isPending || emptied ? (
        <ul className="space-y-2">
          {Array.from({ length: 3 }, (_, i) => (
            <li key={i} className="space-y-2 rounded-xl border p-4">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-full" />
            </li>
          ))}
        </ul>
      ) : !archive.data ? null : items.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Archive />
            </EmptyMedia>
            <EmptyTitle>Nothing archived</EmptyTitle>
            <EmptyDescription>Swipe a message to the left in the feed, or use its Archive action, to file it here.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row justify-center">
            <Button asChild variant="outline" size="sm">
              <Link to="/">Back to the feed</Link>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          <ul className="space-y-2">
            {items.map((item) => (
              <ArchiveRow
                key={item.id}
                item={item}
                onRestore={() => restore.mutate(item)}
                onDelete={() => setDeleting(item)}
              />
            ))}
          </ul>
          <LoadOlder query={archive} />
        </>
      )}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this message for good?</AlertDialogTitle>
            <AlertDialogDescription>
              It's removed from your archive and can't be brought back. Other recipients keep their copy.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                if (deleting) deleteForever.mutate(deleting);
                setDeleting(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ArchiveRow({ item, onRestore, onDelete }: { item: FeedItem; onRestore: () => void; onDelete: () => void }) {
  const meta = messageSource(item);
  return (
    <li>
      <SwipeRow
        left={{
          label: "Restore",
          icon: <ArchiveRestore className="size-4" />,
          className: "bg-sky-600",
          onSwipe: onRestore,
          removes: true,
        }}
        right={{ label: "Delete", icon: <Trash2 className="size-4" />, className: "bg-destructive", onSwipe: onDelete }}
      >
        <div className="flex gap-3 rounded-xl border bg-background p-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {item.priority !== 0 && <PriorityIcon priority={item.priority} className="shrink-0" />}
                  <h3 className="truncate text-sm font-medium">{item.title || item.appName || "Message"}</h3>
                </div>
                {meta && <p className="truncate text-xs text-muted-foreground">{meta}</p>}
              </div>
              <time className="shrink-0 pt-0.5 text-xs text-muted-foreground" title={dateTime(item.createdAt)}>
                {timeAgo(item.createdAt)}
              </time>
              <RowMenu>
                <DropdownMenuItem onSelect={onRestore}>
                  <ArchiveRestore /> Move to feed
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  <Trash2 /> Delete for good
                </DropdownMenuItem>
              </RowMenu>
            </div>
            <div className="line-clamp-4 text-muted-foreground">
              <MessageBody item={item} />
            </div>
            {item.archivedAt && (
              <p className="text-xs text-muted-foreground" title={dateTime(item.archivedAt)}>
                Archived {timeAgo(item.archivedAt)}
              </p>
            )}
          </div>
        </div>
      </SwipeRow>
    </li>
  );
}
