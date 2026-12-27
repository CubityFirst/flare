import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { Stack, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import Animated, { LinearTransition } from "react-native-reanimated";
import { FeedRow, FeedSeparator } from "../components/feed-row";
import { ARCHIVE_GREY, SwipeRow } from "../components/swipe-row";
import { Button, Centered, IconButton, RefreshNotice, TextButton } from "../components/ui";
import { countLabel, splitFeed } from "../lib/feed";
import { useFeed, useFeedActions, useLiveFeed, useMe, usePushRegistration } from "../lib/queries";
import { useSession } from "../lib/session";
import { useColors } from "../lib/theme";

export default function Feed() {
  const c = useColors();
  const router = useRouter();
  const me = useMe();
  const active = me.data?.user.status === "active";
  usePushRegistration(active);
  useLiveFeed();

  const header = (
    <Stack.Screen
      options={{
        headerRight: () => (
          <View style={{ flexDirection: "row" }}>
            {active ? <IconButton icon="archive-outline" label="Archive" onPress={() => router.push("/archive")} /> : null}
            <IconButton icon="cog-outline" label="Settings" onPress={() => router.push("/settings")} />
          </View>
        ),
      }}
    />
  );

  // Between attempts the query goes back to "pending"; keep the explanation up rather than flicker.
  if (me.isPending && me.errorUpdateCount === 0) {
    return (
      <Centered>
        {header}
        <ActivityIndicator color={c.accent} />
      </Centered>
    );
  }
  if (!me.data) {
    return (
      <Centered>
        {header}
        <Text style={[styles.emptyTitle, { color: c.text }]}>Can't load your account</Text>
        <Text style={[styles.emptyText, { color: c.muted }]}>{me.error?.message ?? "Trying again…"}</Text>
        <Button title="Try again" variant="secondary" onPress={() => me.refetch()} />
      </Centered>
    );
  }
  if (!active) return <NotApproved status={me.data.user.status} onRefresh={() => me.refetch()} header={header} />;
  return (
    <>
      {header}
      <FeedList />
    </>
  );
}

function NotApproved({ status, onRefresh, header }: { status: string; onRefresh: () => void; header: React.ReactNode }) {
  const c = useColors();
  const { signOut } = useSession();
  return (
    <Centered>
      {header}
      <MaterialCommunityIcons name={status === "disabled" ? "account-cancel-outline" : "account-clock-outline"} size={48} color={c.muted} />
      <Text style={[styles.emptyTitle, { color: c.text }]}>
        {status === "disabled" ? "Your account is disabled" : "Waiting for approval"}
      </Text>
      <Text style={[styles.emptyText, { color: c.muted }]}>
        {status === "disabled"
          ? "Ask a Flare admin to re-enable it."
          : "A Flare admin needs to approve your account. You'll be able to get alerts once they have."}
      </Text>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Button title="Check again" variant="secondary" onPress={onRefresh} />
        <Button title="Sign out" variant="ghost" onPress={() => void signOut()} />
      </View>
    </Centered>
  );
}

function FeedList() {
  const c = useColors();
  const router = useRouter();
  const feed = useFeed();
  const me = useMe();
  const [pulling, setPulling] = useState(false);
  const { readAll, markRead, markUnread, archive, archiveRead, acknowledge } = useFeedActions();
  const { urgent, items } = useMemo(() => splitFeed(feed.data?.pages), [feed.data]);
  const unread = feed.data?.pages[0]?.unread ?? 0;
  const archived = feed.data?.pages[0]?.archived ?? 0;
  const anyRead = items.some((i) => i.readAt !== null);
  const newest = Math.max(0, ...[...urgent, ...items].map((i) => i.createdAt));
  const error = feed.error ?? me.error;

  if (feed.isPending && feed.errorUpdateCount === 0) {
    return (
      <Centered>
        <ActivityIndicator color={c.accent} />
      </Centered>
    );
  }
  if (!feed.data) {
    return (
      <Centered>
        <Text style={[styles.emptyTitle, { color: c.text }]}>Can't load messages</Text>
        <Text style={[styles.emptyText, { color: c.muted }]}>{feed.error?.message ?? "Trying again…"}</Text>
        <Button title="Try again" variant="secondary" onPress={() => feed.refetch()} />
      </Centered>
    );
  }

  const refresh = () => Promise.all([feed.isFetchNextPageError ? feed.fetchNextPage() : feed.refetch(), me.error && me.refetch()]);

  return (
    <>
      {error ? <RefreshNotice message={error.message} busy={feed.isFetching || me.isFetching} onRetry={() => void refresh()} /> : null}
      <Animated.FlatList
        data={items}
        keyExtractor={(i) => i.id}
        // Rows below a swiped-away message slide up into its place.
        itemLayoutAnimation={LinearTransition.duration(200)}
        renderItem={({ item }) => (
          <SwipeRow
            left={
              item.readAt === null
                ? { label: "Read", icon: "email-open-outline", color: c.accent, onSwipe: () => markRead.mutate(item.id) }
                : { label: "Unread", icon: "email-outline", color: c.accent, onSwipe: () => markUnread.mutate(item.id) }
            }
            right={{
              label: "Archive",
              icon: "archive-arrow-down-outline",
              color: ARCHIVE_GREY,
              onSwipe: () => archive.mutate(item.id),
              removes: true,
            }}
          >
            <FeedRow item={item} onPress={() => router.push(`/item/${item.id}`)} />
          </SwipeRow>
        )}
        ItemSeparatorComponent={FeedSeparator}
        refreshControl={
          <RefreshControl
            refreshing={pulling}
            onRefresh={() => {
              setPulling(true);
              void feed.refetch().finally(() => setPulling(false));
            }}
            colors={[c.accent]}
          />
        }
        onEndReachedThreshold={0.5}
        onEndReached={() => {
          if (feed.hasNextPage && !feed.isFetchingNextPage) void feed.fetchNextPage();
        }}
        ListHeaderComponent={
          <>
            {/* Pinned until someone acknowledges them, so there's nothing to swipe. */}
            {urgent.map((item) => (
              <View key={item.id} style={[styles.urgent, { backgroundColor: c.dangerSoft, borderColor: c.danger }]}>
                <FeedRow item={item} onPress={() => router.push(`/item/${item.id}`)} />
                <Button
                  title="Acknowledge"
                  variant="danger"
                  style={styles.acknowledge}
                  loading={acknowledge.isPending && acknowledge.variables === item.receipt?.id}
                  onPress={() => item.receipt && acknowledge.mutate(item.receipt.id)}
                />
              </View>
            ))}
            {unread > 0 || anyRead ? (
              <View style={styles.listHeader}>
                <Text style={{ color: c.muted, fontSize: 14, flexGrow: 1 }}>{unread > 0 ? `${unread} unread` : ""}</Text>
                {unread > 0 ? <TextButton title="Mark all read" onPress={() => readAll.mutate(newest)} disabled={readAll.isPending} /> : null}
                {anyRead ? <TextButton title="Archive read" onPress={() => archiveRead.mutate()} disabled={archiveRead.isPending} /> : null}
              </View>
            ) : null}
          </>
        }
        ListFooterComponent={
          feed.isFetchingNextPage ? (
            <ActivityIndicator style={{ margin: 16 }} color={c.accent} />
          ) : !feed.hasNextPage && archived > 0 ? (
            <ArchiveLink count={archived} onPress={() => router.push("/archive")} />
          ) : undefined
        }
        ListEmptyComponent={
          // Not "all caught up" while an alert waits above.
          urgent.length > 0 ? undefined : (
            <View style={styles.empty}>
              <MaterialCommunityIcons name={archived > 0 ? "check-all" : "bell-outline"} size={48} color={c.muted} />
              <Text style={[styles.emptyTitle, { color: c.text }]}>{archived > 0 ? "All caught up" : "No messages yet"}</Text>
              <Text style={[styles.emptyText, { color: c.muted }]}>
                {archived > 0
                  ? "New messages show up here. Older ones are in the archive."
                  : "Messages sent to you show up here. Send yourself a test from Settings."}
              </Text>
            </View>
          )
        }
        contentContainerStyle={items.length === 0 ? { flexGrow: 1 } : { paddingBottom: 32 }}
      />
    </>
  );
}

function ArchiveLink({ count, onPress }: { count: number; onPress: () => void }) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={`Archive, ${countLabel(count)} ${count === 1 ? "message" : "messages"}`}
      android_ripple={{ color: "rgba(127,127,127,0.15)" }}
      style={[styles.archiveLink, { borderTopColor: c.border }]}
    >
      <MaterialCommunityIcons name="archive-outline" size={20} color={c.muted} />
      <Text style={{ flex: 1, color: c.text, fontSize: 15 }}>Archive</Text>
      <Text style={{ color: c.muted, fontSize: 15, fontVariant: ["tabular-nums"] }}>{countLabel(count)}</Text>
      <MaterialCommunityIcons name="chevron-right" size={20} color={c.muted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Wraps at large text sizes.
  listHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, paddingLeft: 16, paddingRight: 8 },
  urgent: { marginHorizontal: 12, marginTop: 12, borderRadius: 14, borderWidth: 1, overflow: "hidden" },
  acknowledge: { marginHorizontal: 12, marginBottom: 12 },
  archiveLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 16,
    marginTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 12 },
  emptyTitle: { fontSize: 18, fontWeight: "600", textAlign: "center" },
  emptyText: { fontSize: 15, lineHeight: 21, textAlign: "center", maxWidth: 320 },
});
