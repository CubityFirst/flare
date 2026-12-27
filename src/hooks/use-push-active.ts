import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { currentSubscription } from "@/lib/push";

/**
 * Whether new messages reach this browser as pushes, which also refresh the feed. Under the
 * ["devices"] key so that turning notifications on, off or pausing them updates it.
 */
export function usePushActive() {
  const q = useQuery({
    queryKey: ["devices", "push-active"],
    queryFn: async () => {
      const sub = await currentSubscription();
      if (!sub || Notification.permission !== "granted") return false;
      return (await api.devices()).some((d) => d.endpoint === sub.endpoint && d.enabled && !d.lastError);
    },
    staleTime: 5 * 60_000,
  });
  return q.data ?? false;
}
