<p align="center">
  <img src="assets/readme-header.png" alt="Flare" width="100%">
</p>

Flare sends self-hosted push notifications, in the spirit of Pushover. Your scripts and services call an HTTP API,
and the message lands on your phone and browsers and in a feed of recent notifications.

It runs as one Cloudflare Worker on `flare.cubityfir.st`, serving both the API and a React PWA. There's also an
Android app in `mobile/`. Sign-in is through cubityfir.st.

## Features

- **Feed** of recent notifications with unread state, read/unread and delete.
- **Apps and API keys:** one app per service, each with its own revocable keys.
- **Priorities** from feed-only to urgent. Urgent alerts repeat until someone acknowledges them.
- **Groups** to notify several people at once. People join by accepting an invitation, and each member can mute a group.
- **Sounds:** built-in sounds plus your own uploads.
- **Pushover compatible**, so Home Assistant, Uptime Kuma and similar tools can point at Flare.

## Sending

```sh
curl https://flare.cubityfir.st/api/v1/messages \
  -H "Authorization: Bearer $FLARE_KEY" \
  -d title="Backup finished" -d message="Nightly backup completed in 4m 12s"
```

The full API reference is on the **API docs** page in the app.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in the secrets (npm run vapid makes the VAPID keys)
npm run db:migrate:local
npm run dev                      # http://localhost:5173
```

Other scripts: `npm test`, `npm run typecheck`, `npm run preview`, and `node scripts/gen-icons.mjs` to regenerate
the icons.

## Android app

Download the latest APK from the **Devices** page, or straight from
[GitHub releases](https://github.com/CubityFirst/flare/releases/latest/download/flare.apk).
The [Android workflow](.github/workflows/android.yml) builds every change to `mobile/` and publishes a release for each
one that lands on `main`. It needs these repository secrets: `GOOGLE_SERVICES_JSON` (the file's contents),
`ANDROID_UPLOAD_KEYSTORE` (the PKCS12 upload key, base64, with alias `upload`) and `ANDROID_UPLOAD_PASSWORD`.

To build it yourself you need JDK 17 and the Android SDK. Put your Firebase `google-services.json` in `mobile/`, then from `mobile/`:

```sh
npm install
npx expo prebuild --platform android
npx expo run:android
```

## Deploying

Pushes to `main` deploy automatically through Cloudflare Workers Builds. Secrets live on the Worker; change one
with `npx cf workers secrets update <NAME> --worker flare`.

Builds don't apply database migrations. After adding a file in `migrations/`, run `npm run db:migrate:remote`.

## Deploy your own

The config is set up for `flare.cubityfir.st`. To run your own copy on Cloudflare:

1. Create the database with `npx cf d1 create --name flare`.
2. Edit the **deployment settings** block at the top of `cloudflare.config.ts`: your domain (a zone on your
   account), the D1 ID, your OIDC issuer, client ID and scopes, and `vapidSubject`. Set `oidcWorker` to `null`
   unless your provider is a Worker in the same account. Put the same D1 ID in the `db:migrate:remote` script
   in `package.json`.
3. Apply the migrations with `npm run db:migrate:remote`.
4. Put the secrets in a gitignored `.prod.secrets`: `SESSION_SECRET` (any long random string),
   `OIDC_CLIENT_SECRET`, and `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` from `npm run vapid`. Then run
   `npm run deploy -- --secrets-file .prod.secrets`. `FCM_SERVICE_ACCOUNT` is optional, and only needed for the
   Android app.

Sign-in works with any OpenID Connect provider that supports the authorization code flow with PKCE. Register
Flare as a confidential client (`client_secret_basic`) with the callback `https://<domain>/auth/callback` and
the post-logout URL `https://<domain>/`. `scripts/oidc-client.mjs` does this by dynamic client registration,
but it's written for cubityfir.st, so most providers need it done by hand.

Flare takes admin rights from a `roles` claim in the ID token: users whose roles include `admin` are admins.
Everyone else waits for an admin to approve them, unless you set `oidcAccessClaim` and `oidcAccessValue` to
approve users automatically. If your provider doesn't know the `roles` scope, drop it from `oidcScopes` and add
the claim another way.

For the Android app, build with `FLARE_URL=https://<domain>` and your own `google-services.json`, and set
`FCM_SERVICE_ACCOUNT` to a service account key from the same Firebase project. Set `androidApkUrl` in the deployment
settings to where you host your APK, or to an empty string to hide the download on the Devices page.

## Not done yet

- An iOS app
- Quiet hours
- Attachments and images
- Per-device priority filters
