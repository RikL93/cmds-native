---
name: Expo mobile app entry point config (CMDS)
description: Working config for artifacts/mobile production Android builds after fixing "main has not been registered" crash. Read before changing package.json main, babel.config.js, or expo-router version in this app.
---

## Working configuration (confirmed working: versionCode 23)

For `artifacts/mobile` (single-screen WebView + native GPS module app), the production build only becomes stable with:

- `package.json` `"main"`: `"./index.js"` — a hand-written entry file that calls `registerRootComponent(Root)` directly, wrapping the app in `SafeAreaProvider` + `ErrorBoundary` + `GestureHandlerRootView`, and importing `app/index.tsx`'s default export directly (not through expo-router).
- `expo-router` dependency: kept at `~5.0.0` (v5.0.7 resolved) for peer-dep compatibility with Expo SDK 54 — but it is NOT used as the entry point anymore.
- `babel.config.js`: plain `presets: ["babel-preset-expo"]` — no `unstable_transformImportMeta` flag (that flag is only needed for expo-router v6 React Server Components and was suspected to interfere with Hermes bytecode in production).

**Why:** `"main": "expo-router/entry"` caused a silent JS module-initialization failure in production (Hermes) builds only — visible as `Invariant Violation: "main" has not been registered`, with no further detail since prod swallows the underlying error. Downgrading expo-router v6→v5 alone did not fix it; only bypassing expo-router as the entry mechanism did. This app has one screen, so file-based routing was unnecessary complexity.

**How to apply:** Do not reintroduce `"main": "expo-router/entry"` or re-add `unstable_transformImportMeta` in this app unless multi-screen routing is genuinely needed — if so, test a production (not just preview/dev) build carefully before rolling out, since this class of bug only reproduces in production Hermes builds, not Expo Go/dev client.
