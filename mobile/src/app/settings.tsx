import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEventListener } from "expo";
import Constants from "expo-constants";
import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import type { SendMessageResponse } from "../../../shared/types";
import FlarePush, { type PushStatus } from "../../modules/flare-push";
import { Button, Row, Section } from "../components/ui";
import { confirm } from "../lib/dialogs";
import { useMe, usePushRegistration, usePushStatus, useResumeDevice, useThisDevice } from "../lib/queries";
import { requestNotificationPermission } from "../lib/push";
import { useApi, useSession } from "../lib/session";
import { useColors } from "../lib/theme";

export default function Settings() {
  const c = useColors();
  const qc = useQueryClient();
  const { signOut, baseUrl } = useSession();
  const me = useMe();
  const registration = usePushRegistration(me.data?.user.status === "active");
  const status = usePushStatus();
  const s = status.data;
  const [previewing, setPreviewing] = useState(false);

  const reg = registration.data;
  const device = useThisDevice(reg?.state === "registered" ? reg.device : undefined);
  const resume = useResumeDevice();
  const on = Boolean(device?.enabled);

  const pushRow = (() => {
    if (registration.isPending) return { value: "Checking…", tone: "muted" as const, detail: undefined };
    if (!reg) return { value: "Unknown", tone: "muted" as const, detail: registration.error?.message };
    switch (reg.state) {
      case "registered":
        if (!device) return { value: "Off", tone: "warn" as const, detail: "This phone was removed from your devices, so it gets no alerts." };
        if (!device.enabled) return { value: "Paused", tone: "warn" as const, detail: `"${device.name}" is paused, so it gets no alerts.` };
        return { value: "On", tone: "ok" as const, detail: `Registered as "${device.name}"` };
      case "no-firebase":
        return {
          value: "Unavailable",
          tone: "warn" as const,
          detail: "This build has no Firebase config (google-services.json), so it can't receive pushes.",
        };
      case "error":
        return { value: "Failed", tone: "danger" as const, detail: reg.message };
    }
  })();

  const refreshStatus = () => void qc.invalidateQueries({ queryKey: ["push-status"] });

  async function allowNotifications() {
    const granted = await requestNotificationPermission();
    // Android only asks so many times, and doesn't ask at all if they were turned off in its settings.
    if (!granted || !FlarePush.getStatus().notificationsEnabled) FlarePush.openSettings("notifications");
    refreshStatus();
  }

  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
      <Section title="Account">
        <Row label={me.data?.user.name ?? "Signed in"} detail={me.data?.user.email ?? undefined} />
        <Row
          label="Sign out"
          last
          onPress={() =>
            confirm("Sign out?", "This phone stops getting your alerts until you sign in again.", "Sign out", () => void signOut())
          }
        />
      </Section>

      <Section
        title="This phone"
        footer="Manage your apps, API keys and groups in Flare on the web."
      >
        <Row label="Push notifications" value={pushRow.value} tone={pushRow.tone} detail={pushRow.detail} />
        {reg?.state === "registered" && !on ? (
          <View style={{ padding: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border }}>
            <Button
              title={device ? "Resume" : "Turn back on"}
              loading={resume.isPending}
              onPress={() => resume.mutate(device?.name)}
            />
          </View>
        ) : null}
        {s && !s.notificationsEnabled ? (
          <Row
            label="Allow notifications"
            detail="Android is blocking Flare's notifications."
            tone="danger"
            value="Off"
            onPress={() => void allowNotifications()}
          />
        ) : null}
        <Row label="Notification settings" detail="Sounds and pop-ups per priority" onPress={() => FlarePush.openSettings("notifications")} last />
      </Section>

      <Section
        title="Urgent alerts"
        footer="Urgent alerts play at alarm volume, so they ring even when the phone is on silent or vibrate."
      >
        <Row
          label="Play at full volume"
          detail="Turns the alarm volume up while an urgent alert plays, then puts it back"
          right={
            <Switch
              accessibilityLabel="Play at full volume"
              value={s?.overrideVolume ?? true}
              onValueChange={(v) => {
                FlarePush.setOverrideVolume(v);
                refreshStatus();
              }}
              trackColor={{ true: c.accent }}
              thumbColor="#fff"
            />
          }
        />
        <Row
          label="Break through Do Not Disturb"
          detail={s?.dndAccess ? "Allowed" : "Needs Do Not Disturb access for Flare"}
          value={s?.dndAccess ? "On" : "Off"}
          tone={s?.dndAccess ? "ok" : "warn"}
          onPress={() => FlarePush.openSettings("dnd")}
        />
        <Row
          label="Full-screen alerts"
          detail="Shows urgent alerts over the lock screen, like an alarm clock"
          value={s?.fullScreenAllowed ? "On" : "Off"}
          tone={s?.fullScreenAllowed ? "ok" : "warn"}
          onPress={() => FlarePush.openSettings("fullScreen")}
        />
        <Row
          label={previewing ? "Stop sound" : "Preview urgent sound"}
          detail="Plays the klaxon at alarm volume"
          last
          onPress={() => {
            if (previewing) {
              FlarePush.stopSound();
              setPreviewing(false);
            } else {
              void FlarePush.previewSound("klaxon", true);
              setPreviewing(true);
              setTimeout(() => setPreviewing(false), 15_000);
            }
          }}
        />
      </Section>

      <TestSection status={s} off={reg?.state !== "registered" || !on} onAllow={() => void allowNotifications()} />

      {__DEV__ ? (
        <Section title="Debug" footer="Shows a notification on this phone only, through the same code a push uses.">
          {([-1, 0, 1, 2] as const).map((priority, i, all) => (
            <Row
              key={priority}
              label={`Local ${["quiet", "normal", "high", "urgent"][i]} notification`}
              last={i === all.length - 1}
              onPress={() =>
                void FlarePush.showLocal(
                  JSON.stringify({
                    v: 1,
                    type: "message",
                    deliveryId: `local-${Date.now()}`,
                    messageId: `local-${Date.now()}`,
                    title: priority === 2 ? "Database down" : "Local test",
                    body: priority === 2 ? "Primary Postgres on db-01 is not answering health checks." : `Priority ${priority}`,
                    priority,
                    sound: null,
                    soundUrl: null,
                    url: priority === 0 ? "https://flare.cubityfir.st" : null,
                    receipt: priority === 2 ? "local-receipt" : null,
                    attempt: 1,
                    ts: Date.now(),
                  }),
                )
              }
            />
          ))}
        </Section>
      ) : null}

      <Text style={{ color: c.muted, fontSize: 12, textAlign: "center", marginTop: 24 }}>
        Flare {Constants.expoConfig?.version} · {baseUrl.replace(/^https?:\/\//, "")}
      </Text>
    </ScrollView>
  );
}

/** How long a push may take before the test says it hasn't arrived. */
const ARRIVAL_MS = 20_000;

/** The test buttons, and what became of the last test: sent, arrived here, or what's in its way. */
function TestSection({ status, off, onAllow }: { status: PushStatus | undefined; off: boolean; onAllow: () => void }) {
  const c = useColors();
  const api = useApi();
  const qc = useQueryClient();
  const [late, setLate] = useState(false);
  // A push can beat the answer to the request that sent it, so remember every arrival.
  const [arrived, setArrived] = useState<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEventListener(FlarePush, "onMessage", ({ payload }) => {
    const { messageId } = JSON.parse(payload) as { messageId?: string };
    if (messageId) setArrived((ids) => [...ids.slice(-20), messageId]);
  });

  const send = useMutation({
    mutationFn: (priority: 0 | 2) =>
      api.post<SendMessageResponse>("/api/messages", {
        to: "me",
        priority,
        title: priority === 2 ? "Urgent test" : "Test message",
        message:
          priority === 2
            ? "This is a test of an urgent alert. Acknowledge it to stop the repeats."
            : "This is a test message you sent from Settings.",
        ...(priority === 2 && { retry: 60, expire: 300 }),
      }),
    onMutate: () => {
      // It decides what the result says, so make sure it's current.
      void qc.invalidateQueries({ queryKey: ["push-status"] });
      setLate(false);
      clearTimeout(timer.current);
    },
    onSuccess: () => {
      timer.current = setTimeout(() => setLate(true), ARRIVAL_MS);
    },
  });

  const blocked =
    status && !status.notificationsEnabled
      ? "Android is blocking Flare's notifications on this phone, so you won't see or hear it."
      : status && !(send.variables === 2 ? status.urgentChannelEnabled : status.messagesChannelEnabled)
        ? `"${send.variables === 2 ? "Urgent alerts" : "Messages"}" is turned off in Android's notification settings for Flare, so you won't see it.`
        : null;
  const result = ((): { text: string; tone: "ok" | "warn" | "danger" | "muted" } | null => {
    if (send.error) return { text: `Couldn't send: ${send.error.message}`, tone: "danger" };
    if (!send.data) return null;
    if (send.data.recipients === 0) return { text: "Not sent: Flare couldn't find you as a recipient.", tone: "danger" };
    if (blocked) return { text: `Sent, but ${blocked}`, tone: "warn" };
    if (arrived.includes(send.data.id)) return { text: "Sent, and it arrived on this phone.", tone: "ok" };
    if (off) return { text: "Sent, but push notifications are off for this phone. It's in your feed.", tone: "warn" };
    if (late) return { text: "Sent, but it hasn't arrived on this phone yet. Check its connection. It's in your feed.", tone: "warn" };
    return { text: "Sent. Waiting for it to arrive on this phone…", tone: "muted" };
  })();

  return (
    <Section title="Test" footer="Sends a real message through Flare to all your devices.">
      <View style={{ padding: 16, gap: 12 }}>
        <Button
          title="Send a test message"
          variant="secondary"
          disabled={send.isPending}
          loading={send.isPending && send.variables === 0}
          onPress={() => send.mutate(0)}
        />
        <Button
          title="Send an urgent test"
          variant="secondary"
          disabled={send.isPending}
          loading={send.isPending && send.variables === 2}
          onPress={() => send.mutate(2)}
        />
        {result ? (
          <Text accessibilityLiveRegion="polite" style={{ color: c[result.tone], fontSize: 14, lineHeight: 20 }}>
            {result.text}
            {send.data?.warning ? ` ${send.data.warning}` : ""}
          </Text>
        ) : null}
        {send.data && blocked ? (
          <Button
            title={status?.notificationsEnabled ? "Open notification settings" : "Allow notifications"}
            onPress={status?.notificationsEnabled ? () => FlarePush.openSettings("notifications") : onAllow}
          />
        ) : null}
      </View>
    </Section>
  );
}
