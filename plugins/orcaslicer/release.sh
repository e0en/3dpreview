#!/usr/bin/env bash
# Publish from a maintainer's GitHub CLI session so release.published fires.
set -euo pipefail

cd "$(dirname "$0")/../.."
tag=${1:?Usage: plugins/orcaslicer/release.sh orcaslicer-vX.Y.Z}
[[ "$tag" =~ ^orcaslicer-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
unset GH_REPO
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
test "$repo" = e0en/3dpreview
export GH_REPO="$repo"
commit=$(git rev-parse HEAD)
git show HEAD:plugins/orcaslicer/build.py | grep -Fx "VERSION = \"${tag#orcaslicer-v}\""
test "$(gh api "repos/$GH_REPO/commits/main" --jq .sha)" = "$commit"
test -n "$(gh variable get ORCACLOUD_PLUGIN_ID)"
if git ls-remote --exit-code origin "refs/tags/$tag"; then
  echo "Tag already exists: $tag" >&2
  exit 1
else
  test "$?" = 2
fi

watch_run() {
  local run i
  for ((i=0; i<30; i++)); do
    run=$(gh run list --workflow "$1" --event "$2" --commit "$commit" \
      --json headBranch,databaseId --jq ".[] | select(.headBranch == \"$tag\") | .databaseId")
    if [[ "$run" =~ ^[0-9]+$ ]]; then
      gh run watch "$run" --interval 10 --exit-status
      return
    fi
    sleep 5
  done
  echo "No $1 run found for $tag. Check GitHub Actions." >&2
  return 1
}

git push origin "$commit:refs/tags/$tag"
watch_run orcaslicer.yml push
test "$(gh api "repos/$GH_REPO/commits/$tag" --jq .sha)" = "$commit"
draft=$(gh release view "$tag" --json isDraft --jq .isDraft)
if [[ "$draft" == true ]]; then
  gh release edit "$tag" --draft=false
fi
watch_run orcacloud.yml release
