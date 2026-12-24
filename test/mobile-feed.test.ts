import { describe, expect, it } from "vitest";
import { changeInPages, countLabel, splitFeed } from "../mobile/src/lib/feed";
import { parseRichText, richToPlain } from "../mobile/src/lib/rich-text";
import type { FeedItem, FeedPage, Receipt } from "../shared/types";

const receipt = (over: Partial<Receipt> = {}) =>
  ({ id: "r", acknowledged: false, expired: false, cancelled: false, ...over }) as Receipt;
const item = (id: string, createdAt: number, over: Partial<FeedItem> = {}) =>
  ({ id, createdAt, readAt: null, archivedAt: null, receipt: null, ...over }) as FeedItem;
const page = (items: FeedItem[], over: Partial<FeedPage> = {}): FeedPage => ({
  items, nextCursor: null, urgent: [], unread: 0, archived: 0, ...over,
});
const ids = (items: FeedItem[]) => items.map((i) => i.id).join();

describe("the app's pinned urgent alerts", () => {
  const waiting = item("u", 5, { receipt: receipt() });

  it("pins waiting alerts once, newest first, and takes them out of the list", () => {
    const old = item("old", 1, { receipt: receipt() });
    const s = splitFeed([page([item("a", 9), waiting, item("b", 3)], { urgent: [waiting, old] })]);
    expect(ids(s.urgent)).toBe("u,old");
    expect(ids(s.items)).toBe("a,b");
  });

  it("finds them among the loaded messages when the server doesn't list them", () => {
    const { urgent: _, ...older } = page([item("a", 9), waiting]);
    expect(ids(splitFeed([older as FeedPage]).urgent)).toBe("u");
  });

  it("leaves closed alerts in the list", () => {
    const closed = [{ acknowledged: true }, { expired: true }, { cancelled: true }].map((r, n) => item(`c${n}`, 9 - n, { receipt: receipt(r) }));
    expect(ids(splitFeed([page(closed)]).items)).toBe("c0,c1,c2");
  });
});

describe("changing a message in the app's loaded lists", () => {
  const b = item("b", 5);
  const pages = [page([item("a", 9), b], { unread: 2, archived: 4 }), page([item("c", 3, { readAt: 4 })], { unread: null, archived: null })];

  it("keeps the unread count in step", () => {
    const read = { ...b, readAt: 10 };
    const after = changeInPages(pages, "feed", "b", b, read);
    expect(after.map((p) => p.unread)).toEqual([1, null]);
    expect(changeInPages(after, "feed", "b", read, read)[0].unread).toBe(1);
  });

  it("moves an archived message out, and undo puts it back in place", () => {
    const gone = { ...b, archivedAt: 10 };
    const after = changeInPages(pages, "feed", "b", b, gone);
    expect([ids(after[0].items), after[0].unread, after[0].archived]).toEqual(["a", 1, 5]);
    const back = changeInPages(after, "feed", "b", gone, b, true);
    expect([ids(back.flatMap((p) => p.items)), back[0].unread, back[0].archived]).toEqual(["a,b,c", 2, 4]);
  });

  it("takes a deleted message off the archive count, but not once that stopped counting", () => {
    const old = item("x", 1, { archivedAt: 2 });
    expect(changeInPages([page([old], { archived: 3 })], "archive", "x", old, null)[0]).toMatchObject({ items: [], archived: 2 });
    expect(changeInPages([page([old], { archived: 101 })], "archive", "x", old, null)[0].archived).toBe(101);
    expect([countLabel(100), countLabel(101)]).toEqual(["100", "100+"]);
  });
});

describe("HTML messages in the app", () => {
  it("keeps the allowed tags, nested, with safe links", () => {
    expect(parseRichText(`<b>Disk <i>full</i></b> on <a href="https://x.test/?a=1&amp;b=2" onclick="y">db-01</a>`)).toEqual([
      { tag: "b", children: ["Disk ", { tag: "i", children: ["full"] }] },
      " on ",
      { tag: "a", href: "https://x.test/?a=1&b=2", children: ["db-01"] },
    ]);
  });

  it("drops the address of links that aren't web or mail links", () => {
    for (const href of ["javascript:alert(1)", " java\nscript:x", "intent://x", "flare://item/1", "file:///etc"]) {
      expect(parseRichText(`<a href="${href}">x</a>`)).toEqual([{ tag: "a", children: ["x"] }]);
    }
  });

  it("accepts font colours with or without the #", () => {
    expect(parseRichText(`<font color=ff0000>a</font><font color="green">b</font><font color="url(x)">c</font>`)).toEqual([
      { tag: "font", color: "#ff0000", children: ["a"] },
      { tag: "font", color: "green", children: ["b"] },
      { tag: "font", children: ["c"] },
    ]);
  });

  it("copes with stray, unclosed and unknown tags, and plain < signs", () => {
    const text = (h: string) => richToPlain(parseRichText(h));
    expect(text("a < b && c > d")).toBe("a < b && c > d");
    expect(text("<b>one<br>two</i> <span class='x'>three")).toBe("one\ntwo three");
    expect(text("<p>one</p>\n<p>two</p><!-- no --> ")).toBe("one\n\ntwo");
    expect(text("&lt;b&gt; &amp;lt; &#39;&#x1F6A8; &bogus; &#0;")).toBe("<b> &lt; '🚨 &bogus; &#0;");
  });
});
