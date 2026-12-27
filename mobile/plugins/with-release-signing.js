// Signs release builds with the Flare upload key when its Gradle properties are set
// (CI passes them as ORG_GRADLE_PROJECT_FLARE_UPLOAD_* environment variables).
// Without them, release builds keep Expo's default debug signing, so local builds work as before.
const { withAppBuildGradle } = require("expo/config-plugins");

const RELEASE_SIGNING = `signingConfigs {
        release {
            if (findProperty('FLARE_UPLOAD_STORE_FILE')) {
                storeFile file(findProperty('FLARE_UPLOAD_STORE_FILE'))
                storePassword findProperty('FLARE_UPLOAD_STORE_PASSWORD')
                keyAlias findProperty('FLARE_UPLOAD_KEY_ALIAS')
                keyPassword findProperty('FLARE_UPLOAD_KEY_PASSWORD')
            }
        }`;

function addReleaseSigning(gradle) {
  if (gradle.includes("FLARE_UPLOAD_STORE_FILE")) return gradle;

  // Point the release build type at the upload key. buildTypes' release block is the
  // first "release {" in Expo's template, since signingConfigs only defines debug.
  const buildType = /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/;
  if (!buildType.test(gradle)) throw new Error("with-release-signing: release buildType not found in app/build.gradle");
  gradle = gradle.replace(
    buildType,
    "$1signingConfig(findProperty('FLARE_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug)",
  );

  if (!/signingConfigs\s*\{/.test(gradle)) throw new Error("with-release-signing: signingConfigs not found in app/build.gradle");
  return gradle.replace(/signingConfigs\s*\{/, RELEASE_SIGNING);
}

module.exports = (config) =>
  withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") throw new Error("with-release-signing: expected a Groovy app/build.gradle");
    config.modResults.contents = addReleaseSigning(config.modResults.contents);
    return config;
  });

module.exports.addReleaseSigning = addReleaseSigning;
