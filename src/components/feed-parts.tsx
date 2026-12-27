/** Pieces shared by the feed and the archive. */
import { MoreHorizontal, TriangleAlert } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { FeedItem } from "@shared/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { errorMessage } from "@/lib/api";
import { sanitizeHtml } from "@/lib/html";

export function MessageBody({ item }: { item: FeedItem }) {
  const html = useMemo(() => (item.html ? sanitizeHtml(item.body) : null), [item.html, item.body]);
  if (html !== null) {
    return <div className="message-html text-sm break-words whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return <p className="text-sm break-words whitespace-pre-wrap">{item.body}</p>;
}

/** Where a message came from: the app, the sender when that's someone else, and the group. */
export function messageSource(item: FeedItem) {
  return [
    item.appName,
    !item.fromMe && item.senderName ? `from ${item.senderName}` : null,
    item.groupName ? `via ${item.groupName}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The archive count stops at 101. */
export const archivedLabel = (n: number) => (n > 100 ? "100+" : String(n));

/**
 * The "…" menu of a message. On touch screens it opens on a tap: Radix opens menus as soon as a
 * finger lands, which would also happen when starting to scroll or swipe there.
 */
export function RowMenu({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const touched = useRef(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        asChild
        onPointerDown={(e) => {
          touched.current = e.pointerType !== "mouse";
          if (touched.current) e.preventDefault();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (touched.current) setOpen(true);
        }}
      >
        <Button
          variant="ghost"
          size="icon-xs"
          className="relative max-sm:after:absolute max-sm:after:-inset-2.5"
          aria-label="Message actions"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-auto max-sm:min-w-44 max-sm:[&_[role=menuitem]]:min-h-10"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The parts of a list query these need. */
interface ListQuery {
  data: unknown;
  error: Error | null;
  isError: boolean;
  isFetching: boolean;
  isFetchNextPageError: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  refetch: () => unknown;
  fetchNextPage: () => unknown;
}

/** Shown when messages couldn't be loaded: in place of the list, or as a line above it if it's already there. */
export function LoadError({ query }: { query: ListQuery }) {
  if (!query.isError || (query.data && query.isFetchNextPageError)) return null;
  const retry = (
    <Button
      variant="outline"
      size="sm"
      className="text-foreground max-sm:h-10"
      disabled={query.isFetching}
      onClick={() => void query.refetch()}
    >
      {query.isFetching ? "Trying again…" : "Try again"}
    </Button>
  );
  if (query.data) {
    return (
      <div role="status" className="mb-2 flex items-center gap-3 rounded-xl border px-4 py-2 text-sm text-muted-foreground">
        <TriangleAlert className="size-4 shrink-0" />
        <span className="flex-1">Couldn't refresh. These messages may be out of date.</span>
        {retry}
      </div>
    );
  }
  return (
    <Alert>
      <TriangleAlert />
      <AlertTitle>Couldn't load messages</AlertTitle>
      <AlertDescription>
        <p>{errorMessage(query.error)}</p>
        {retry}
      </AlertDescription>
    </Alert>
  );
}

export function LoadOlder({ query }: { query: ListQuery }) {
  if (!query.hasNextPage) return null;
  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      {query.isFetchNextPageError && <p className="text-sm text-muted-foreground">Couldn't load older messages.</p>}
      <Button
        variant="outline"
        className="max-sm:h-10"
        onClick={() => void query.fetchNextPage()}
        disabled={query.isFetchingNextPage}
      >
        {query.isFetchingNextPage ? "Loading…" : query.isFetchNextPageError ? "Try again" : "Load older messages"}
      </Button>
    </div>
  );
}
