/**
 * Message HTML as a small tree, limited to the tags the web app allows (src/lib/html.ts):
 * <b> <strong> <i> <em> <u> <br> <a href> <font color>. Other tags are dropped and their text kept.
 */
export type RichNode = string | { tag: "b" | "i" | "u" | "a" | "font"; href?: string; color?: string; children: RichNode[] };
type Element = Exclude<RichNode, string>;

const TAGS: Record<string, Element["tag"]> = { b: "b", strong: "b", i: "i", em: "i", u: "u", a: "a", font: "font" };

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", times: "×", deg: "°",
  euro: "€", pound: "£", copy: "©", reg: "®", trade: "™",
};

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (raw, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? raw;
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}

function attribute(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  const value = m?.[1] ?? m?.[2] ?? m?.[3];
  return value === undefined ? undefined : decode(value).trim();
}

export function parseRichText(html: string): RichNode[] {
  const source = html
    .replace(/<!--[\s\S]*?-->/g, "")
    // Paragraphs and the like aren't kept as tags, but the line breaks they make are.
    .replace(/<\/p\s*>\s*/gi, "<br><br>")
    .replace(/<\/(?:div|li|tr|h[1-6])\s*>\s*/gi, "<br>")
    .replace(/(?:\s|<br\s*\/?>)+$/i, "")
    .trimStart();
  const root: RichNode[] = [];
  const open: { name: string; children: RichNode[] }[] = [];
  const add = (node: RichNode) => {
    if (node !== "") (open.at(-1)?.children ?? root).push(node);
  };
  let end = 0;
  for (const m of source.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi)) {
    add(decode(source.slice(end, m.index)));
    end = m.index + m[0].length;
    const name = m[2].toLowerCase();
    if (name === "br") {
      add("\n");
      continue;
    }
    const tag = TAGS[name];
    if (!tag) continue;
    if (m[1]) {
      const at = open.findLastIndex((e) => e.name === name);
      if (at !== -1) open.length = at;
      continue;
    }
    const node: Element = { tag, children: [] };
    if (tag === "a") {
      const href = attribute(m[3], "href");
      if (href && /^(https?:\/\/|mailto:)/i.test(href)) node.href = href;
    } else if (tag === "font") {
      const color = attribute(m[3], "color");
      // As in HTML, the # is optional.
      if (color && /^#?[a-z0-9]{3,20}$/i.test(color)) node.color = /^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? `#${color}` : color;
    }
    add(node);
    open.push({ name, children: node.children });
  }
  add(decode(source.slice(end)));
  return root;
}

/** Just the words, for previews in lists. */
export function richToPlain(nodes: RichNode[]): string {
  return nodes.map((n) => (typeof n === "string" ? n : richToPlain(n.children))).join("");
}
