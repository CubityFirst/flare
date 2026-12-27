import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../worker/lib/context";
import { certFingerprints, wellKnown } from "../worker/routes/well-known";

const FP = "57:11:79:48:FE:5F:3C:B3:EC:94:EF:55:A3:D9:BE:22:DE:40:DE:47:86:93:0F:B5:72:39:9E:45:AD:2B:2C:23";

/** Just the bindings a test needs. */
const envOf = (e: Partial<Env>) => e as Env;

const app = new Hono<AppEnv>().route("/.well-known", wellKnown);

describe("assetlinks.json", () => {
  const get = (env: Partial<Env>) => app.request("/.well-known/assetlinks.json", {}, envOf(env));

  it("lists the app's package and signing certificates", async () => {
    const res = await get({ ANDROID_PACKAGE: "st.cubityfir.flare", ANDROID_CERT_SHA256: `${FP.toLowerCase()}, ${FP}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: "st.cubityfir.flare", sha256_cert_fingerprints: [FP, FP] },
      },
    ]);
  });

  it("is missing when no certificate is configured", async () => {
    expect((await get({ ANDROID_PACKAGE: "st.cubityfir.flare", ANDROID_CERT_SHA256: "" })).status).toBe(404);
    expect((await get({ ANDROID_PACKAGE: "", ANDROID_CERT_SHA256: FP })).status).toBe(404);
  });

  it("ignores values that aren't SHA-256 fingerprints", () => {
    expect(certFingerprints("AB:CD, not a fingerprint, " + FP.replaceAll(":", ""))).toEqual([]);
    expect(certFingerprints(undefined)).toEqual([]);
  });
});
