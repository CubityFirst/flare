import { type InfiniteData, QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";
import type { FeedItem, FeedPage } from "@shared/types";
import { updateItem } from "./feed-cache";

let qc: QueryClient;
const item = (n: number, o: Partial<FeedItem> = {}) =>
  ({ id: `d${n}`, createdAt: n, readAt: null, archivedAt: null, receipt: null, ...o }) as FeedItem;
const page = (items: FeedItem[], o: Partial<FeedPage> = {}): FeedPage => ({
  items,
  nextCursor: null,
  unread: 3,
  archived: 0,
  urgent: [],
  ...o,
});
const set = (list: string, ...pages: FeedPage[]) => qc.setQueryData(["feed", list], { pages, pageParams: pages.map(() => null) });
const get = (list: string) => qc.getQueryData<InfiniteData<FeedPage>>(["feed", list])!.pages;
const ids = (list: string) => get(list).map((p) => p.items.map((i) => i.id).join());
const count = () => qc.getQueryData<{ unread: number }>(["feed", "count"])!.unread;

beforeEach(() => {
  qc = new QueryClient();
  // d5 is read; two pages in the full list, one in the others.
  set("all", page([item(5, { readAt: 1 }), item(4)], { nextCursor: "4_d4" }), page([item(3), item(1)], { unread: null, archived: null }));
  set("unread", page([item(4), item(3), item(1)]));
  set("archived", page([]));
  qc.setQueryData(["feed", "count"], { unread: 3 });
});

describe("updateItem", () => {
  it("marks a message read everywhere at once, and puts it back when undone", () => {
    const undo = updateItem(qc, item(3), { readAt: 9 });
    expect(get("all")[1].items[0].readAt).toBe(9);
    expect(ids("unread")).toEqual(["d4,d1"]);
    expect([get("all")[0].unread, get("all")[1].unread, count()]).toEqual([2, null, 2]);
    undo();
    expect(get("all")[1].items[0].readAt).toBeNull();
    expect(ids("unread")).toEqual(["d4,d3,d1"]);
    expect([get("all")[0].unread, count()]).toEqual([3, 3]);
  });

  it("counts a double click once", () => {
    const stale = item(4);
    updateItem(qc, stale, { readAt: 9 });
    updateItem(qc, stale, { readAt: 10 });
    expect(count()).toBe(2);
  });

  it("adds a message marked unread to the unread list, in its place", () => {
    updateItem(qc, item(5, { readAt: 1 }), { readAt: null });
    expect(ids("unread")).toEqual(["d5,d4,d3,d1"]);
    expect(count()).toBe(4);
  });

  it("doesn't add a message to a list that isn't loaded that far", () => {
    set("unread", page([item(4)], { nextCursor: "4_d4" }));
    updateItem(qc, item(3, { readAt: 1 }), { readAt: 2 });
    set("all", page([item(3, { readAt: 1 })]));
    updateItem(qc, item(3, { readAt: 1 }), { readAt: null });
    expect(ids("unread")).toEqual(["d4"]);
  });

  it("moves an archived message to the archive and back to the page it came from", () => {
    const undo = updateItem(qc, item(4), { archivedAt: 9 });
    expect([ids("all"), ids("archived"), get("all")[0].archived, count()]).toEqual([["d5", "d3,d1"], ["d4"], 1, 2]);
    undo();
    expect([ids("all"), ids("archived"), get("all")[0].archived, count()]).toEqual([["d5,d4", "d3,d1"], [""], 0, 3]);
  });

  it("leaves a full archive count alone", () => {
    set("all", page([item(4)], { archived: 101 }));
    updateItem(qc, item(4), { archivedAt: 9 });
    expect(get("all")[0].archived).toBe(101);
  });

  it("stops showing an alert as waiting once it's acknowledged", () => {
    const receipt = { id: "r", acknowledged: false, expired: false, cancelled: false } as FeedItem["receipt"];
    set("all", page([item(5)], { urgent: [item(1, { receipt })] }));
    updateItem(qc, item(1, { receipt }), { receipt: { ...receipt!, acknowledged: true } });
    expect(get("all")[0].urgent).toEqual([]);
  });

  it("deletes for good, and puts the message back when undone", () => {
    set("archived", page([item(9, { archivedAt: 9 })], { archived: 1 }));
    const undo = updateItem(qc, item(9, { archivedAt: 9 }), null);
    expect([ids("archived"), get("archived")[0].archived]).toEqual([[""], 0]);
    undo();
    expect([ids("archived"), get("archived")[0].archived]).toEqual([["d9"], 1]);
  });
});
