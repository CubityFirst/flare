import { Hono } from "hono";
import type { AppEnv } from "../lib/context";

export const wellKnown = new Hono<AppEnv>();

const fingerprintRe = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** SHA-256 signing-certificate fingerprints from a comma-separated setting, as "AB:CD:…". */
export function certFingerprints(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => fingerprintRe.test(s));
}

/**
 * Digital Asset Links for the Android app. Android checks this file when the app is installed,
 * and only then lets the app (signed with one of these certificates) open
 * https://<domain>/auth/app links, which is how the browser hands a finished sign-in back.
 */
wellKnown.get("/assetlinks.json", (c) => {
  const fingerprints = certFingerprints(c.env.ANDROID_CERT_SHA256);
  if (!c.env.ANDROID_PACKAGE || !fingerprints.length) return c.json({ error: "Not found" }, 404);
  c.header("Cache-Control", "public, max-age=3600");
  return c.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: c.env.ANDROID_PACKAGE, sha256_cert_fingerprints: fingerprints },
    },
  ]);
});
