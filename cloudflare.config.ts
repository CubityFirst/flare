import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the entrypoint (rather than a path string) lets cf infer the Durable Object types.
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

/**
 * Flare's Worker configuration (cf CLI / @cloudflare/vite-plugin 2.x).
 *
 * `mode` is "development" under `cf dev` and "production" under `cf build` / `cf deploy`.
 * Locally, only *secret* bindings read from `.dev.vars`; text values come from here.
 *
 * Secrets (production: `cf` secrets for the Worker; local: `.dev.vars`):
 *   OIDC_CLIENT_SECRET  the OIDC client secret, from `node scripts/oidc-client.mjs register`
 *   SESSION_SECRET      signs the short-lived OIDC login cookie
 *   VAPID_PUBLIC_KEY    Web Push key pair, from `npm run vapid`. The public half isn't
 *   VAPID_PRIVATE_KEY   sensitive, but storing both as secrets keeps each environment's pair together.
 *
 * Optional secret, deliberately not declared below (cf treats declared secrets as required,
 * and deploys refuse to run without them):
 *   FCM_SERVICE_ACCOUNT Firebase service account key (the JSON file) for pushes to the
 *                       Android app. Without it, only browsers get pushes. Set it with
 *                       `npx cf workers secrets update FCM_SERVICE_ACCOUNT --worker flare`.
 */

// ============================================================================================
// DEPLOYMENT SETTINGS. Everything specific to one deployment of Flare is in this block. To run
// your own copy, change these values (see "Deploy your own" in the README); nothing below the
// block needs editing.
// ============================================================================================
const DEPLOYMENT = {
	/** Public hostname. Must be in a zone on your Cloudflare account; APP_URL is https://<domain>. */
	domain: "flare.cubityfir.st",

	/**
	 * Production D1 database ID (`npx cf d1 create --name flare` prints one). This one was
	 * provisioned by the first `cf deploy` on 2026-11-18. Keep the `db:migrate:remote` script
	 * in package.json in step with it.
	 */
	d1Id: "8eb55f66-c864-40ec-ab65-eff42e749d2d",

	/** OIDC provider (authorization code + PKCE), configured from its discovery document. */
	oidcIssuer: "https://auth.cubityfir.st",
	oidcClientId: "oidc_b411d778a004b3f1bb4a5989",
	/** `roles` asks for the roles claim, which decides who is an admin. */
	oidcScopes: "openid profile email roles",

	/**
	 * Optional: a Worker in the same account that *is* the OIDC provider. Server-side OIDC
	 * requests (discovery, JWKS, token) then go through a service binding to it instead of the
	 * public URL. Set to null for any other provider.
	 */
	oidcWorker: "cubityfirst-auth" as string | null,

	/**
	 * Admin rights come from the provider's `roles` claim ("admin"). Other users wait for an
	 * admin's approval, unless their ID token has this claim containing this value (e.g.
	 * "roles" / "user" approves everyone the provider knows). Empty strings turn this off.
	 */
	oidcAccessClaim: "",
	oidcAccessValue: "",

	/** Contact for Web Push services, a mailto: or https: URL. */
	vapidSubject: "mailto:admin@cubityfir.st",

	/**
	 * The Android app, for the App Link that hands a finished sign-in back to it
	 * (/.well-known/assetlinks.json). The package name is `android.package` in
	 * mobile/app.config.ts. The fingerprints are SHA-256 of the certificates that sign the
	 * builds people install: `keytool -list -v -keystore <your upload key>`, or
	 * `keytool -printcert -jarfile flare.apk`. Leave the list empty if you don't ship the app.
	 */
	androidPackage: "st.cubityfir.flare",
	androidCertSha256: ["57:11:79:48:FE:5F:3C:B3:EC:94:EF:55:A3:D9:BE:22:DE:40:DE:47:86:93:0F:B5:72:39:9E:45:AD:2B:2C:23"],

	/**
	 * The Android app download offered on the Devices page. .github/workflows/android.yml
	 * publishes this one from `main`. The app only talks to the server it was built for
	 * (FLARE_URL), so point this at your own build, or leave it empty to hide the download.
	 */
	androidApkUrl: "https://github.com/CubityFirst/flare/releases/latest/download/flare.apk",
};
// ============================================================================================

/** Local-only D1 ID. Must match the `db:migrate:local` script in package.json. */
const LOCAL_D1_ID = "00000000-0000-4000-8000-00000000f1a3";

export default defineConfig(({ mode }) => {
	const dev = mode === "development";

	return {
		worker: {
			name: "flare",
			compatibilityDate: "2026-11-01",
			compatibilityFlags: ["nodejs_compat"],
			entrypoint,
			observability: { enabled: false },

			// The SPA is served from static assets. API, auth and the Pushover-compatible endpoint
			// run in the Worker first; everything else falls back to index.html.
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/api/*", "/auth/*", "/1/*", "/.well-known/assetlinks.json"],
			},
			domains: [DEPLOYMENT.domain],

			// Daily cleanup of old messages and expired sessions.
			triggers: [triggers.scheduled({ schedule: "17 3 * * *" })],

			env: {
				APP_URL: bindings.text(dev ? "http://localhost:5173" : `https://${DEPLOYMENT.domain}`),
				APP_NAME: bindings.text("Flare"),

				// Sign-in (OIDC, authorization code + PKCE). The client's callback URL is
				// <APP_URL>/auth/callback (see scripts/oidc-client.mjs for the full metadata).
				OIDC_ISSUER: bindings.text(DEPLOYMENT.oidcIssuer),
				OIDC_CLIENT_ID: bindings.text(DEPLOYMENT.oidcClientId),
				OIDC_SCOPES: bindings.text(DEPLOYMENT.oidcScopes),
				// Confidential client. Without it in .dev.vars, `cf dev` uses the dev sign-in instead.
				OIDC_CLIENT_SECRET: bindings.secret(),
				// The provider's Worker, if it runs in this account (DEPLOYMENT.oidcWorker). Not under
				// `cf dev`, where that Worker isn't running: there requests use the public URL.
				...(dev || !DEPLOYMENT.oidcWorker ? {} : { OIDC: bindings.worker({ worker: DEPLOYMENT.oidcWorker }) }),

				OIDC_ACCESS_CLAIM: bindings.text(DEPLOYMENT.oidcAccessClaim),
				OIDC_ACCESS_VALUE: bindings.text(DEPLOYMENT.oidcAccessValue),

				// Local dev sign-in at /auth/dev-login, used when OIDC isn't configured. Only ever
				// on under `cf dev`, and the Worker additionally refuses it on anything but localhost.
				DEV_AUTH: bindings.text(dev ? "true" : "false"),

				SESSION_SECRET: bindings.secret(),
				VAPID_PUBLIC_KEY: bindings.secret(),
				VAPID_PRIVATE_KEY: bindings.secret(),
				VAPID_SUBJECT: bindings.text(DEPLOYMENT.vapidSubject),
				ANDROID_PACKAGE: bindings.text(DEPLOYMENT.androidPackage),
				ANDROID_CERT_SHA256: bindings.text(DEPLOYMENT.androidCertSha256.join(",")),
				ANDROID_APK_URL: bindings.text(DEPLOYMENT.androidApkUrl),
				RETENTION_DAYS: bindings.text("30"),

				// Production: DEPLOYMENT.d1Id. Apply migrations with `npm run db:migrate:remote`.
				// Development: a fixed placeholder ID, because `cf d1 migrations apply --local`
				// only accepts UUIDs (see the db:migrate:local script). Migrations live in ./migrations.
				DB: bindings.d1({ name: "flare", id: dev ? LOCAL_D1_ID : DEPLOYMENT.d1Id }),
				SOUNDS: bindings.r2({ name: "flare-sounds" }),
				URGENT: bindings.durableObject({ worker: "flare", exportName: "UrgentAlert" }),

				// Abuse limits (worker/lib/limits.ts; keep the numbers in step with shared/limits.ts).
				// Namespace IDs are account-wide, so these are numbers no other Worker should pick.
				// Counted per Cloudflare location.
				SEND_LIMIT: bindings.rateLimit({ namespace: "7311001", simple: { limit: 120, period: 60 } }),
				TOKEN_LIMIT: bindings.rateLimit({ namespace: "7311002", simple: { limit: 10, period: 60 } }),
			},
			exports: {
				// Repeats urgent alerts until acknowledged. See worker/durable/urgent.ts.
				UrgentAlert: exports.durableObject({ storage: "sqlite" }),
			},
		},
	};
});
