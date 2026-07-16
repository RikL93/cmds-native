---
name: CMDS GitHub push workflow
description: How to push mobile app code to the user's GitHub repo (RikL93/CMDS_platform)
---

# CMDS GitHub push workflow

The user builds the Expo app locally via `eas build --profile production` from code hosted on GitHub, not from this workspace. Every code change must therefore be pushed to GitHub or the user never gets it.

**How to apply:**
- Repo: `RikL93/CMDS_platform`, branch `test`. Branch `main` is the live Lovable web app — never write to it.
- All local paths get an `expo/` prefix in the repo: `artifacts/mobile/...` → `expo/artifacts/mobile/...`.
- Push via inline Python (urllib) using the GitHub Contents API with env var `GITHUB_PERSONAL_ACCESS_TOKEN` (available in bash/Python; NOT available in the code_execution sandbox).
- GET the existing file first to obtain its `sha`, include it in the PUT body when updating.
- The `test` branch root also contains the Lovable web code (`src/`, `supabase/`); the edge functions `ingest-location` / `whoami-unit` live there and are identical on `main` and `test`.

**Why:** discovered over multiple sessions; pushing without the `expo/` prefix or to `main` would corrupt the live web app.
