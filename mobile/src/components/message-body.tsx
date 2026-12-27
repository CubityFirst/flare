import { Fragment, useMemo } from "react";
import { processColor, Text, type TextStyle } from "react-native";
import { openLink } from "../lib/dialogs";
import { parseRichText, type RichNode } from "../lib/rich-text";
import { useColors } from "../lib/theme";

/** A message's text, with the formatting and links an HTML message may have. */
export function MessageBody({ body, html }: { body: string; html: boolean }) {
  const c = useColors();
  const nodes = useMemo<RichNode[]>(() => (html ? parseRichText(body) : [body]), [body, html]);
  return (
    <Text selectable style={{ color: c.text, fontSize: 16, lineHeight: 24 }}>
      <Rich nodes={nodes} />
    </Text>
  );
}

function Rich({ nodes }: { nodes: RichNode[] }) {
  const c = useColors();
  return nodes.map((n, i) => {
    if (typeof n === "string") return <Fragment key={i}>{n}</Fragment>;
    const { href } = n;
    const style: TextStyle =
      n.tag === "b"
        ? { fontWeight: "700" }
        : n.tag === "i"
          ? { fontStyle: "italic" }
          : n.tag === "u"
            ? { textDecorationLine: "underline" }
            : href
              ? { color: c.accent, textDecorationLine: "underline" }
              : n.color && processColor(n.color) != null
                ? { color: n.color }
                : {};
    return (
      <Text key={i} style={style} {...(href && { accessibilityRole: "link" as const, onPress: () => openLink(href) })}>
        <Rich nodes={n.children} />
      </Text>
    );
  });
}
