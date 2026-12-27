import { toast } from "sonner";
import { api } from "./api";
import { currentSubscription } from "./push";

/** Rejects if `work` takes longer than `ms`, so a stuck request can't hold up signing out. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out")), ms))]);
}

async function removeThisDevice(endpoint: string) {
  const mine = (await api.devices()).find((d) => d.endpoint === endpoint);
  if (mine) await api.deleteDevice(mine.id);
}

/**
 * Signs out and stops this browser getting the account's notifications. The device is removed
 * first, while the session still allows it. The browser's own subscription is only dropped once
 * signed out, so a sign-out that fails doesn't quietly cost someone their alerts. Either one is
 * enough to stop them: pushes to a dropped subscription bounce, and the server then forgets it.
 */
export async function signOut() {
  const sub = await within(1000, currentSubscription()).catch(() => null);
  if (sub) await within(2500, removeThisDevice(sub.endpoint)).catch(() => {});
  let redirect: string | null;
  try {
    ({ redirect } = await within(10_000, api.logout()));
  } catch {
    toast.error("Couldn't sign you out", { description: "Check your connection and try again." });
    return;
  }
  if (sub) await within(1500, sub.unsubscribe()).catch(() => {});
  window.location.href = redirect ?? "/";
}
