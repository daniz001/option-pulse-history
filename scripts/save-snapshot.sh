#!/usr/bin/env bash
# Adds chain/YYYY/MM/DD/HH.json.gz (UTC) to the "snapshots" branch, without checking out its thousands of files.
# A saved hour is never changed.
set -euo pipefail
branch=snapshots
path="chain/$(date -u +%Y/%m/%d/%H).json.gz"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
export GIT_INDEX_FILE="$tmp/index"

parent=""
# ls-remote fails loudly on a network problem, so that can never be mistaken for "the branch does not exist yet".
if [ -n "$(git ls-remote --heads origin "refs/heads/$branch")" ]; then
  git fetch -q --depth=1 --filter=blob:none origin "refs/heads/$branch"
  parent=$(git rev-parse FETCH_HEAD)
  git read-tree "$parent"
  if [ -n "$(git ls-files -- "$path")" ]; then echo "$path is already saved"; exit 0; fi
else
  git read-tree --empty
fi

node scripts/record-chain.mjs "$tmp/snapshot.gz"
blob=$(git hash-object -w "$tmp/snapshot.gz")
git update-index --add --cacheinfo "100644,$blob,$path"
tree=$(git write-tree --missing-ok)

export GIT_AUTHOR_NAME="option-pulse-history-bot" GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Option chain $(date -u +'%Y-%m-%d %H:00') UTC")
git push -q origin "$commit:refs/heads/$branch"
echo "Saved $path"
