import { useInfiniteQuery } from "@tanstack/react-query";
import {
  Archive,
  BellRing,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Inbox,
  Mail,
  MailOpen,
  MoreHorizontal,
  Siren,
  Volume2,
} from "lucide-react";
import { memo, useEffect, useMemo } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import type { FeedItem } from "@shared/types";
import { archivedLabel, LoadError, LoadOlder, MessageBody, messageSource, RowMenu } from "@/components/feed-parts";
import { KeepScroll } from "@/components/keep-scroll";
import { PageHeader } from "@/components/page";
import { PriorityIcon, priorityAccent } from "@/components/priority";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { SwipeRow } from "@/components/swipe-row";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useFeedActions } from "@/hooks/use-feed-actions";
import { usePushActive } from "@/hooks/use-push-active";
import { feedQuery, isActiveUrgent } from "@/lib/feed-cache";
import { dateTime, timeAgo } from "@/lib/format";
import { playSound } from "@/lib/sounds";
import { cn } from "@/lib/utils";

function ReceiptStatus({ item }: { item: FeedItem }) {
  const r = item.receipt!;
  if (r.acknowledged) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <CheckCircle2 className="size-3.5 text-emerald-600" />
        Acknowledged by {r.acknowledgedBy ?? "someone"} {r.acknowledgedAt ? timeAgo(r.acknowledgedAt) : ""}
      </p>
    );
  }
  if (r.cancelled) return <p className="text-xs text-muted-foreground">Cancelled by the sender</p>;
  if (r.expired) return <p className="text-xs text-muted-foreground">Expired without acknowledgement</p>;
  return null;
}

/** Memoised: with hundreds of messages loaded, redrawing them all makes each change feel slow. */
const FeedRow = memo(function FeedRow({
  item,
  highlighted,
  acking,
  onRead,
  onUnread,
  onArchive,
  onAck,
}: {
  item: FeedItem;
  highlighted: boolean;
  acking: boolean;
  onRead: (item: FeedItem) => void;
  onUnread: (item: FeedItem) => void;
  onArchive: (item: FeedItem) => void;
  onAck: (item: FeedItem) => void;
  /** Not read here: a new value redraws the row, so that "5 minutes ago" stays right. */
  minute: number;
}) {
  const urgent = isActiveUrgent(item);
  const unread = !item.readAt;

  const meta = messageSource(item);

  return (
    <li data-item={item.id}>
      <SwipeRow
        // Urgent alerts that are still repeating stay put until they're acknowledged.
        left={
          urgent
            ? undefined
            : unread
              ? { label: "Read", icon: <MailOpen className="size-4" />, className: "bg-sky-600", onSwipe: () => onRead(item) }
              : { label: "Unread", icon: <Mail className="size-4" />, className: "bg-sky-600", onSwipe: () => onUnread(item) }
        }
        right={
          urgent
            ? undefined
            : {
                label: "Archive",
                icon: <Archive className="size-4" />,
                className: "bg-zinc-600",
                onSwipe: () => onArchive(item),
                removes: true,
              }
        }
      >
        <div
          onClick={() => unread && !urgent && onRead(item)}
          className={cn(
            "group relative flex gap-3 rounded-xl border bg-card p-4 transition-colors before:absolute before:inset-y-3 before:left-0 before:w-1 before:rounded-full",
            priorityAccent(item.priority),
            // Read rows sit flush with the page, but stay opaque so a swipe slides them over the action strip.
            unread ? "border-border" : "border-transparent bg-background",
            urgent && "border-red-500/40 bg-red-500/5",
            highlighted && "ring-2 ring-primary/50 ring-inset",
          )}
        >
          <div className="flex w-2 shrink-0 justify-center pt-1.5">
            {unread && <span className="size-2 rounded-full bg-primary" aria-label="Unread" />}
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-1.5">
                  {item.priority !== 0 && <PriorityIcon priority={item.priority} className="mt-0.5 shrink-0" />}
                  <h3 className={cn("min-w-0 text-sm wrap-anywhere", unread ? "font-semibold" : "font-medium")}>
                    {item.title || item.appName || "Message"}
                  </h3>
                </div>
                {meta && <p className="truncate text-xs text-muted-foreground">{meta}</p>}
              </div>
              <time className="shrink-0 pt-0.5 text-xs text-muted-foreground" title={dateTime(item.createdAt)}>
                {timeAgo(item.createdAt)}
              </time>
              {!urgent && (
                // One-click archive for mouse users; touch screens swipe instead.
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Archive"
                  title="Archive"
                  className="-my-1 hidden opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:inline-flex"
                  onClick={(e) => {
                    e.stopPropagation();
                    onArchive(item);
                  }}
                >
                  <Archive />
                </Button>
              )}
              <RowMenu>
                {unread ? (
                  <DropdownMenuItem onSelect={() => onRead(item)}>
                    <MailOpen /> Mark as read
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={() => onUnread(item)}>
                    <Mail /> Mark as unread
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => playSound(item.sound, item.soundUrl)}>
                  <Volume2 /> Play sound
                </DropdownMenuItem>
                {!urgent && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => onArchive(item)}>
                      <Archive /> Archive
                    </DropdownMenuItem>
                  </>
                )}
              </RowMenu>
            </div>

            <MessageBody item={item} />

            {item.url && (
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="inline-flex max-w-full items-center gap-1 text-sm font-medium text-primary hover:underline max-sm:min-h-10"
              >
                <ExternalLink className="size-3.5 shrink-0" />
                <span className="truncate">{item.urlTitle || item.url}</span>
              </a>
            )}

            {item.receipt && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {urgent ? (
                  <>
                    <Button
                      size="sm"
                      className="bg-red-600 text-white hover:bg-red-700 max-sm:h-10 max-sm:px-4"
                      disabled={acking}
                      onClick={(e) => {
                        e.stopPropagation();
                        onAck(item);
                      }}
                    >
                      <CheckCheck /> Acknowledge
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      {item.receipt.repeating ? "Repeating until acknowledged" : "Not repeating"} · sent {item.receipt.sentCount}×
                    </span>
                  </>
                ) : (
                  <ReceiptStatus item={item} />
                )}
              </div>
            )}
          </div>
        </div>
      </SwipeRow>
    </li>
  );
});

function FeedSkeleton() {
  return (
    <ul className="space-y-2">
      {Array.from({ length: 4 }, (_, i) => (
        <li key={i} className="space-y-2 rounded-xl border p-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </li>
      ))}
    </ul>
  );
}

export function FeedPage() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const filter = params.get("filter") === "unread" ? "unread" : "all";
  const highlight = params.get("item");
  const actions = useFeedActions();
  const pushActive = usePushActive();

  const feed = useInfiniteQuery({
    ...feedQuery(filter),
    // Pushes refresh the feed as they arrive (see app-shell). What they don't cover is quiet
    // messages, changes made on other devices, and someone else acknowledging a waiting alert.
    refetchInterval: (q) => (pushActive && !q.state.data?.pages[0]?.urgent?.length ? 5 * 60_000 : 30_000),
  });

  const { waiting, items, newest } = useMemo(() => {
    const loaded = feed.data?.pages.flatMap((p) => p.items) ?? [];
    const urgent = feed.data?.pages[0]?.urgent ?? [];
    const listed = new Set(urgent.map((i) => i.id));
    // The server lists the newest 20; any others that are loaded get pinned too.
    const waiting = [...urgent, ...loaded.filter((i) => isActiveUrgent(i) && !listed.has(i.id))];
    const pinned = new Set(waiting.map((i) => i.id));
    return {
      waiting,
      items: loaded.filter((i) => !pinned.has(i.id)),
      newest: Math.max(0, ...waiting.map((i) => i.createdAt), ...loaded.map((i) => i.createdAt)),
    };
  }, [feed.data]);
  const unread = feed.data?.pages[0]?.unread ?? 0;
  const archivedCount = feed.data?.pages[0]?.archived ?? 0;

  // Keep the home-screen icon badge in sync (supported by installed PWAs on iOS and Android).
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (unread > 0) void nav.setAppBadge?.(unread).catch(() => {});
    else void nav.clearAppBadge?.().catch(() => {});
  }, [unread]);

  // Opening a notification shows its message and marks it read. Once: the history entry remembers
  // that it's done, so the message can be marked unread again while ?item= is still in the URL.
  const opened = Boolean((location.state as { opened?: boolean } | null)?.opened);
  const markRead = actions.markRead.mutate;
  useEffect(() => {
    if (!highlight || opened) return;
    const item = [...waiting, ...items].find((i) => i.id === highlight);
    if (!item) return;
    document.querySelector(`[data-item="${CSS.escape(item.id)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    if (!item.readAt && !isActiveUrgent(item)) markRead(item);
    void navigate({ search: location.search }, { replace: true, state: { opened: true }, preventScrollReset: true });
  }, [highlight, opened, waiting, items, markRead, navigate, location.search]);

  // Reading or archiving everything that's loaded leaves an empty list while there's more to show.
  const emptied = items.length === 0 && feed.hasNextPage;
  const { fetchNextPage } = feed;
  useEffect(() => {
    if (emptied && !feed.isFetching && !feed.isError) void fetchNextPage();
  }, [emptied, feed.isFetching, feed.isError, fetchNextPage]);

  const waitingText = `${waiting.length} urgent ${waiting.length === 1 ? "alert" : "alerts"} waiting`;
  const rows = (list: FeedItem[]) => (
    <ul className="space-y-2">
      {list.map((item) => (
        <FeedRow
          key={item.id}
          item={item}
          highlighted={item.id === highlight}
          acking={actions.acknowledge.isPending && actions.acknowledge.variables.id === item.id}
          onRead={actions.markRead.mutate}
          onUnread={actions.markUnread.mutate}
          onArchive={actions.archive.mutate}
          onAck={actions.acknowledge.mutate}
          minute={Math.floor(Date.now() / 60_000)}
        />
      ))}
    </ul>
  );

  return (
    <KeepScroll resetKey={filter}>
      <PageHeader
        title="Feed"
        description={
          feed.isPending
            ? "Loading messages…"
            : !feed.data
              ? undefined
              : [waiting.length && waitingText, unread && `${unread} unread`].filter(Boolean).join(" · ") || "You're all caught up"
        }
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              className="max-sm:h-10"
              disabled={!unread || actions.markAllRead.isPending}
              onClick={() => actions.markAllRead.mutate(newest)}
            >
              <CheckCheck /> Mark all read
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon-sm" className="max-sm:size-10" aria-label="More feed actions">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto max-sm:[&_[role=menuitem]]:min-h-10">
                <DropdownMenuItem disabled={actions.archiveRead.isPending} onSelect={() => actions.archiveRead.mutate()}>
                  <Archive /> Archive read messages
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link to="/archive">
                    <Inbox /> Open archive
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      {waiting.length > 0 && (
        <section aria-label="Urgent alerts waiting" className="mb-6 space-y-2">
          <div className="flex items-center gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm">
            <Siren className="size-5 shrink-0 animate-pulse text-red-600" />
            <span className="flex-1">
              {waiting.length === 1
                ? "An urgent alert is waiting for acknowledgement."
                : `${waiting.length} urgent alerts are waiting for acknowledgement.`}
            </span>
          </div>
          {rows(waiting)}
        </section>
      )}

      <Tabs
        value={filter}
        onValueChange={(v) => setParams(v === "unread" ? { filter: "unread" } : {}, { replace: true })}
        className="mb-4"
      >
        <TabsList className="max-sm:h-12!">
          <TabsTrigger value="all" className="max-sm:min-w-12">All</TabsTrigger>
          <TabsTrigger value="unread">
            Unread
            {unread > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1.5 text-[10px]">
                {unread}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <LoadError query={feed} />
      {emptied && feed.isError ? (
        <LoadOlder query={feed} />
      ) : feed.isPending || emptied ? (
        <FeedSkeleton />
      ) : !feed.data ? null : items.length === 0 ? (
        // With only waiting alerts, which are shown above, there's nothing to add.
        waiting.length === 0 && (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">{filter === "unread" ? <Inbox /> : <BellRing />}</EmptyMedia>
              <EmptyTitle>{filter === "unread" ? "No unread messages" : "No messages yet"}</EmptyTitle>
              <EmptyDescription>
                {filter === "unread"
                  ? "New notifications will appear here."
                  : "Enable notifications on this device, then send yourself a test message."}
              </EmptyDescription>
            </EmptyHeader>
            {filter === "all" && (
              <EmptyContent className="flex-row justify-center">
                <Button asChild variant="outline" size="sm">
                  <Link to="/devices">Set up this device</Link>
                </Button>
                <Button asChild size="sm">
                  <Link to="/send">Send a message</Link>
                </Button>
              </EmptyContent>
            )}
          </Empty>
        )
      ) : (
        <>
          {rows(items)}
          <LoadOlder query={feed} />
        </>
      )}

      {feed.data && !feed.hasNextPage && archivedCount > 0 && <ArchiveLink count={archivedCount} />}
    </KeepScroll>
  );
}

function ArchiveLink({ count }: { count: number }) {
  return (
    <Link
      to="/archive"
      className="mt-6 flex items-center gap-3 rounded-xl border border-dashed px-4 py-3 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
    >
      <Archive className="size-4 shrink-0" />
      <span className="flex-1">Archive</span>
      <span className="tabular-nums">{archivedLabel(count)}</span>
      <ChevronRight className="size-4 shrink-0" />
    </Link>
  );
}
