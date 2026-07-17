---
name: EAS build .easignore fix for deep monorepo
description: When EAS can't find package.json in a deeply nested subdirectory, a .easignore at the repo root bypasses git archive and fixes it.
---

## The rule
When a repo has the Expo project deeply nested (e.g. `expo/artifacts/mobile/`), EAS's git archive mechanism fails to deliver `package.json` at the expected server path. Adding a `.easignore` at the **repo root** forces EAS to send all files directly (bypassing git archive), filtered only by `.easignore`.

**Why:** EAS uses `.gitignore` by default via `git archive`. With a deep subdirectory, the archive path resolution can break — the server looks for `package.json` at the full relative path (`expo/artifacts/mobile/package.json`) but doesn't find it. When `.easignore` exists, EAS switches to a direct file-send mode, ignoring `.gitignore` entirely.

**How to apply:** Place `.easignore` at the git root (same level as `.git/`), listing only what should NOT be sent:

```
node_modules/
expo/artifacts/mobile/node_modules/
.expo/
expo/artifacts/mobile/.expo/
dist/
expo/artifacts/mobile/dist/
.git/
*.local
.env
```

Also relevant: `catalog:` version references in `package.json` (pnpm workspace shorthand) must be replaced with real version numbers — EAS build server has no `pnpm-workspace.yaml`.
