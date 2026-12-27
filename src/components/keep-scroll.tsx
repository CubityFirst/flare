import { Component, createRef, type ReactNode } from "react";

/**
 * Keeps the rows (<li>) being read where they are on screen when others are added or removed
 * above them. Chrome and Firefox do this themselves, but Safari doesn't, so it's done here for
 * all of them. At the top of the list, new rows push the others down as usual.
 *
 * A class because only getSnapshotBeforeUpdate can measure just before the page changes.
 */
export class KeepScroll extends Component<{ resetKey: string; children: ReactNode }> {
  root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(prev: { resetKey: string }) {
    const rows = [...(this.root.current?.querySelectorAll("li") ?? [])];
    if (prev.resetKey !== this.props.resetKey || !rows.length || rows[0].getBoundingClientRect().top >= 0) return null;
    return rows
      .map((row) => ({ row, rect: row.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom > 0 && rect.top < window.innerHeight)
      .map(({ row, rect }) => ({ row, top: rect.top }));
  }

  componentDidUpdate(_props: unknown, _state: unknown, visible: { row: Element; top: number }[] | null) {
    const kept = visible?.find(({ row }) => row.isConnected);
    if (!kept) return;
    const moved = kept.row.getBoundingClientRect().top - kept.top;
    if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: "instant" });
  }

  render() {
    return (
      <div ref={this.root} className="[overflow-anchor:none]">
        {this.props.children}
      </div>
    );
  }
}
