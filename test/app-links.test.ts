import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../worker/lib/context";
import { b64urlEncode, utf8 } from "../worker/lib/encoding";
import { auth, mobileRedirect } from "../worker/routes/auth";
import { certFingerprints, wellKnown } from "../worker/routes/well-known";
import { sqliteEnv } from "./sqlite";

const FP = "57:11:79:48:FE:5F:3C:B3:EC:94:EF:55:A3:D9:BE:22:DE:40:DE:47:86:93:0F:B5:72:39:9E:45:AD:2B:2C:23";

/** Just the bindings a test needs. */
const envOf = (e: Partial<Env>) => e as Env;

const app = new Hono<AppEnv>().route("/.well-known", wellKnown).route("/auth", auth);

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

describe("app sign-in hand-off", () => {
  it("uses an App Link on https and the flare:// scheme only for local http", () => {
    expect(mobileRedirect(envOf({ APP_URL: "https://flare.example" }))).toBe("https://flare.example/auth/app");
    expect(mobileRedirect(envOf({ APP_URL: "http://localhost:5173" }))).toBe("flare://auth");
  });

  /** Signs in through the dev sign-in (the OIDC callback hands off the same way). */
  async function handOff(appUrl: Env["APP_URL"]) {
    const t = sqliteEnv();
    const env = envOf({ ...t.env, APP_URL: appUrl, DEV_AUTH: "true" });
    const verifier = "v".repeat(43);
    const challenge = b64urlEncode(await crypto.subtle.digest("SHA-256", utf8(verifier)));
    const res = await app.request(
      "http://localhost/auth/dev-login",
      { method: "POST", body: new URLSearchParams({ email: "a@example.com", mobile: challenge }) },
      env,
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    return { env, verifier, res };
  }

  it("redirects an https deployment's sign-in to the App Link, and the code works once", async () => {
    const { env, verifier, res } = await handOff("https://flare.example");
    expect(res.status).toBe(302);
    const code = /^https:\/\/flare\.example\/auth\/app\?code=([A-Za-z0-9_-]{43})$/.exec(res.headers.get("location") ?? "")?.[1];
    expect(code).toBeTruthy();

    const exchange = () =>
      app.request("/auth/mobile/token", { method: "POST", body: JSON.stringify({ code, verifier }) }, env);
    const first = await exchange();
    expect(first.status).toBe(200);
    expect((await first.json()) as { token: string }).toHaveProperty("token");
    expect((await exchange()).status).toBe(400);
  });

  it("keeps the flare:// scheme for a local http server", async () => {
    const { res } = await handOff("http://localhost:5173");
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/href="flare:\/\/auth\?code=[A-Za-z0-9_-]{43}"/);
  });

  it("sends an App Link that opened in the browser to a page whose button goes back to it", async () => {
    const env = envOf({ APP_URL: "https://flare.example" });
    const code = "c".repeat(43);

    // Not a page with a button: Chrome keeps a link from /auth/app to /auth/app in the tab.
    const app1 = await app.request(`/auth/app?code=${code}`, {}, env);
    expect(app1.status).toBe(302);
    expect(app1.headers.get("location")).toBe(`/auth/return?code=${code}`);

    const res = await app.request(`/auth/return?code=${code}`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const page = await res.text();
    expect(page).toContain(`href="https://flare.example/auth/app?code=${code}"`);
    expect(page).not.toContain("<script");

    for (const path of ["/auth/app", "/auth/return"]) {
      const bad = await app.request(`${path}?code=%22%3E%3Cscript%3E`, {}, env);
      expect(bad.status).toBe(400);
      expect(await bad.text()).not.toContain("<script>");
    }
  });
});
