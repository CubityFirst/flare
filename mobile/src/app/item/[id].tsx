import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import type { Receipt } from "../../../../shared/types";
import FlarePush from "../../../modules/flare-push";
import { MessageBody } from "../../components/message-body";
import { Button, Centered, IconButton, PriorityBadge, RefreshNotice } from "../../components/ui";
import { ApiError } from "../../lib/api";
import { confirm, openLink } from "../../lib/dialogs";
import { isPendingUrgent } from "../../lib/feed";
import { fullTime } from "../../lib/format";
import { useFeedActions, useFeedItem } from "../../lib/queries";
import { useColors } from "../../lib/theme";

export default function Item() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const c = useColors();
  const router = useRouter();
  const item = useFeedItem(id);
  const { markRead, markUnread, archive, restore, deleteForever, acknowledge } = useFeedActions();
  const data = item.data;

  // Opening a message reads it, as in the web app.
  useEffect(() => {
    if (data && data.readAt === null) markRead.mutate(data.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.id]);

  // Acknowledged or cancelled elsewhere: this phone can stop ringing too.
  const closed = data?.receipt && !isPendingUrgent(data) ? data.receipt.id : null;
  useEffect(() => {
    if (closed) FlarePush.dismissAlert(closed);
  }, [closed]);

  if (!data) {
    const missing = item.error instanceof ApiError && item.error.status === 404;
    return (
      <Centered>
        {item.isPending && item.errorUpdateCount === 0 ? (
          <ActivityIndicator color={c.accent} />
        ) : missing ? (
          <>
            <Text style={[styles.title, { color: c.text }]}>Message not found</Text>
            <Text style={{ color: c.muted }}>It may have expired or been deleted for good.</Text>
          </>
        ) : (
          <>
            <Text style={[styles.title, { color: c.text }]}>Can't load this message</Text>
            <Text style={{ color: c.muted, textAlign: "center" }}>{item.error?.message ?? "Trying again…"}</Text>
            <Button title="Try again" variant="secondary" onPress={() => void item.refetch()} />
          </>
        )}
      </Centered>
    );
  }

  const receipt = data.receipt;
  const pendingAck = isPendingUrgent(data);
  const missed = receipt && receipt.expired && !receipt.acknowledged && !receipt.cancelled;
  const from = [data.appName, data.senderName && `sent by ${data.senderName}`, data.groupName && `to ${data.groupName}`]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () =>
            data.archivedAt !== null ? (
              <View style={{ flexDirection: "row" }}>
                <IconButton
                  icon="archive-arrow-up-outline"
                  label="Move back to the feed"
                  onPress={() => {
                    restore.mutate(data.id);
                    router.back();
                  }}
                />
                <IconButton
                  icon="delete-forever-outline"
                  label="Delete for good"
                  onPress={() =>
                    confirm("Delete this message for good?", "It's removed from your archive and can't be brought back.", "Delete", () => {
                      deleteForever.mutate(data.id);
                      router.back();
                    })
                  }
                />
              </View>
            ) : (
              <View style={{ flexDirection: "row" }}>
                <IconButton
                  icon="email-mark-as-unread"
                  label="Mark unread"
                  onPress={() => {
                    markUnread.mutate(data.id);
                    router.back();
                  }}
                />
                {/* An urgent alert that is still repeating has to be acknowledged, not filed away. */}
                {pendingAck ? null : (
                  <IconButton
                    icon="archive-arrow-down-outline"
                    label="Archive"
                    onPress={() => {
                      archive.mutate(data.id);
                      router.back();
                    }}
                  />
                )}
              </View>
            ),
        }}
      />
      {item.error ? <RefreshNotice message={item.error.message} busy={item.isFetching} onRetry={() => void item.refetch()} /> : null}
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.meta}>
          <PriorityBadge priority={data.priority} />
          <Text style={{ color: c.muted, fontSize: 13 }}>{fullTime(data.createdAt)}</Text>
        </View>
        {from ? <Text style={{ color: c.muted, fontSize: 14 }}>{from}</Text> : null}
        {data.title ? <Text style={[styles.title, { color: c.text }]}>{data.title}</Text> : null}
        <MessageBody body={data.body} html={data.html} />

        {data.url ? (
          <Button
            title={data.urlTitle || "Open link"}
            variant="secondary"
            icon={<MaterialCommunityIcons name="open-in-new" size={18} color={c.text} />}
            onPress={() => openLink(data.url!)}
          />
        ) : null}

        {receipt ? (
          <View
            style={[
              styles.receipt,
              { borderColor: pendingAck ? c.danger : c.border, backgroundColor: pendingAck ? c.dangerSoft : missed ? c.warnSoft : c.surface },
            ]}
          >
            <Text style={{ color: pendingAck ? c.danger : missed ? c.warn : c.text, fontWeight: "600", fontSize: 15 }}>
              {receiptSummary(receipt)}
            </Text>
            {pendingAck ? (
              <>
                <Text style={{ color: c.muted, fontSize: 14, lineHeight: 20 }}>
                  {receipt.repeating
                    ? "This alert keeps repeating until someone acknowledges it."
                    : "This alert was sent once and won't repeat."}
                </Text>
                <Button
                  title="Acknowledge"
                  variant="danger"
                  loading={acknowledge.isPending}
                  onPress={() => acknowledge.mutate(receipt.id)}
                />
              </>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </>
  );
}

function receiptSummary(r: Receipt): string {
  if (r.acknowledged) {
    const who = r.acknowledgedBy ? ` by ${r.acknowledgedBy}` : "";
    return `Acknowledged${who}${r.acknowledgedAt ? `, ${fullTime(r.acknowledgedAt)}` : ""}`;
  }
  if (r.cancelled) return "Cancelled by the sender";
  if (r.expired) return `Nobody acknowledged this. It stopped after ${r.sentCount} ${r.sentCount === 1 ? "alert" : "alerts"}.`;
  return `Urgent: sent ${r.sentCount} ${r.sentCount === 1 ? "time" : "times"} so far`;
}

const styles = StyleSheet.create({
  content: { padding: 20, gap: 14 },
  meta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 },
  title: { fontSize: 22, fontWeight: "700", lineHeight: 28 },
  receipt: { borderWidth: 1, borderRadius: 14, padding: 16, gap: 10, marginTop: 8 },
});
