#!/bin/sh
# Pusht de huidige code naar de map 'expo/' in de GitHub-repo, zonder de
# rest van de repo-inhoud (buiten 'expo/') aan te raken.
#
# Werkwijze: neem de boom van GitHub's huidige main, verwijder daarin het
# bestaande 'expo'-entry (indien aanwezig), en voeg de volledige lokale
# HEAD-boom toe als nieuwe 'expo'-map. Commit dat resultaat boven op
# GitHub's huidige main en push.
set -e

if [ -z "$GITHUB_TOKEN" ]; then
  echo "ERROR: GITHUB_TOKEN secret is niet ingesteld."
  exit 1
fi

REMOTE="https://oauth2:${GITHUB_TOKEN}@github.com/RikL93/CMDS_platform.git"
REPO_URL="https://github.com/RikL93/CMDS_platform.git"
BRANCH="test"

# Zet of update de github remote (robuuster dan remove+add)
if git remote get-url github >/dev/null 2>&1; then
  git remote set-url github "$REMOTE"
else
  git remote add github "$REMOTE"
fi

# Stel git-identiteit in (vereist voor commit-tree)
git config user.email "replit-agent@cmds.nl" 2>/dev/null || true
git config user.name "CMDS Replit" 2>/dev/null || true

echo ">>> GitHub synchroniseren..."
git fetch github "$BRANCH" --quiet 2>/dev/null || true

GITHUB_HEAD=$(git rev-parse "github/${BRANCH}" 2>/dev/null || echo "")

# Boom van de lokale HEAD (alle huidige projectbestanden)
LOCAL_TREE=$(git rev-parse HEAD^{tree})

if [ -n "$GITHUB_HEAD" ]; then
  GITHUB_TREE=$(git rev-parse "${GITHUB_HEAD}^{tree}")
  # Bouw de nieuwe root-boom: alle bestaande top-level entries van GitHub's
  # main, behalve een eventueel bestaand 'expo'-entry, plus de lokale boom
  # als nieuwe 'expo'-map.
  NEW_TREE=$( (git ls-tree "$GITHUB_TREE" | grep -v -P '\texpo$'; printf '040000 tree %s\texpo\n' "$LOCAL_TREE") | git mktree )
  NEW_COMMIT=$(git commit-tree "$NEW_TREE" -p "$GITHUB_HEAD" -m "Sync expo/ map vanuit Replit")
else
  NEW_TREE=$(printf '040000 tree %s\texpo\n' "$LOCAL_TREE" | git mktree)
  NEW_COMMIT=$(git commit-tree "$NEW_TREE" -m "Sync expo/ map vanuit Replit")
fi

echo ">>> Pushen naar GitHub..."
git push github "${NEW_COMMIT}:refs/heads/${BRANCH}" --force --quiet
echo ">>> Klaar! Code gepusht naar $REPO_URL (branch '$BRANCH', map 'expo/')"
