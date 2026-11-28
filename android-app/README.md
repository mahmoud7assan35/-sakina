# Sakina — Android wrapper (Capacitor)

**This APK is the current «سكينة» web app exactly as-is — same design,
same screens, same flows, no redesign.** The `www/` directory is a
byte-for-byte copy of the already-built client
(`ts-spaces/mental-health-app/client/dist/`). No screen or feature was
changed. To update the app, copy a fresh `client/dist/` over `www/`
and run `npx cap sync android`, then rebuild.

## What was built

- Capacitor 6.2.4 wrapper, app id `app.sakina`, app name `سكينة`
- Debug APK (debug-signed only, no real keystore):
  `android/app/build/outputs/apk/debug/app-debug.apk` (3.8 MB)
- `package='app.sakina'`, version 1.0, minSdk 22 (Android 5.1 — old
  and new phones), targetSdk/compileSdk 34

## Toolchain installed on this VM

- Java: OpenJDK 17.0.21.1 (`apt install openjdk-17-jdk-headless`)
- Android SDK in `~/Android`: cmdline-tools 12.0, platform
  android-34 (API 34, ext 7, rev 3), build-tools 34.0.0, platform-tools
  (adb 1.0.41). Licences accepted via `~/Android/licenses/`.
- Gradle 8.2.1 in `~/gradle-8.2.1` (downloaded binary; the `gradlew`
  wrapper is not used because it downloads via Java, see below).
- Node 24.22.1, npm 10.9.4, bun 1.4.4 (pre-existing).

## VM quirks — read before rebuilding

1. **Java loopback is intercepted unless IPv4 is forced.** By default
   Java opens dual-stack IPv6 sockets; on this VM a loopback TCP
   connection from a JVM gets answered with garbage bytes spelling
   "muse" instead of reaching the peer. Symptom: Gradle fails with
   `Could not receive a message from the daemon` /
   `Unexpected type tag 109`. Fix: `-Djava.net.preferIPv4Stack=true`
   on every JVM (see `build-debug.sh`). Python is unaffected.
2. **Java cannot use the egress proxy via env vars** (`sdkmanager`
   fails in `HttpURLConnection.doTunneling`). `curl`/npm work fine.
   The SDK packages were therefore downloaded with `curl` from
   `dl.google.com` and unzipped by hand. Gradle dependency downloads
   work when the proxy is passed as `-DsystemProp.*` arguments (see
   `build-debug.sh`) — the proxy credentials are read from the
   `https_proxy` env var at build time and are **not** stored in any
   file.
3. **`/tmp` is only a 512 MB tmpfs** (was 100% full at one point) —
   never download/unzip SDK or Gradle archives there; use `~`.

## Rebuild

```sh
./build-debug.sh
```

## Known limitation (not a build problem)

The bundled web app calls the Hatch space backend via relative
fetch/server actions. Inside the APK those calls have no backend to
reach until the app is pointed at a public backend (separate work).
The UI shell, design and flows are the current app unchanged.
