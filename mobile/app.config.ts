/// <reference types="node" />
import { existsSync } from "node:fs";
import type { ExpoConfig } from "expo/config";

/**
 * Flare for Android.
 *
 * google-services.json (from the Firebase console) is gitignored, since this repo is public.
 * Without it the app still builds and runs, but can't receive pushes.
 */
const googleServicesFile = existsSync("./google-services.json") ? "./google-services.json" : undefined;

/**
 * The Flare server, as an origin (no default port, lower-case host) so that it matches the
 * server's own URLs. Debug builds can point elsewhere from the sign-in screen.
 */
// `||`, not `??`: CI may pass an unset variable as an empty string.
const server = new URL(process.env.FLARE_URL?.trim() || "https://flare.cubityfir.st");
const flareUrl = server.origin;

/**
 * The server hands a finished sign-in back at https://<host>/auth/app, an App Link that Android
 * opens only in a build signed with a certificate the server lists in
 * /.well-known/assetlinks.json (`androidCertSha256` in cloudflare.config.ts). An http server
 * (local development) uses the flare:// scheme instead.
 */
const appLink = server.protocol === "https:" ? { host: server.hostname, ...(server.port && { port: server.port }) } : null;

const config: ExpoConfig = {
  name: "Flare",
  slug: "flare",
  version: "0.1.0",
  orientation: "portrait",
  icon: "./assets/icon.png",
  scheme: "flare",
  userInterfaceStyle: "automatic",
  android: {
    package: "st.cubityfir.flare",
    versionCode: 1,
    adaptiveIcon: {
      backgroundColor: "#1a052a",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: true,
    ...(appLink && {
      intentFilters: [
        {
          action: "VIEW",
          autoVerify: true,
          data: [{ scheme: "https", ...appLink, path: "/auth/app" }],
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
    }),
    ...(googleServicesFile && { googleServicesFile }),
  },
  plugins: [
    "expo-router",
    "expo-web-browser",
    [
      "expo-splash-screen",
      {
        image: "./assets/splash-icon.png",
        imageWidth: 120,
        backgroundColor: "#1a052a",
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
  },
  extra: {
    flareUrl,
  },
};

export default config;
