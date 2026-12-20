#!/usr/bin/env bash
# Exercise the release driver without repository or network access.
set -euo pipefail
cd "$(dirname "$0")"
git() {
  case "$1" in
    rev-parse) echo tested ;;
    show) echo 'VERSION = "1.2.3"' ;;
    ls-remote) return 2 ;;
    push) [[ "$3" == tested:refs/tags/orcaslicer-v1.2.3 ]] ;;
    *) return 1 ;;
  esac
}
gh() {
  case "$1 $2" in
    'repo view') echo e0en/3dpreview ;;
    'variable get') echo plugin ;;
    'api '*) echo tested ;;
    'run list') if [[ "$4" == orcaslicer.yml ]]; then echo 1; else echo 2; fi ;;
    'run watch') echo "watch $3"; [[ "$3" != "$FAIL" ]] ;;
    'release view') echo "$DRAFT" ;;
    'release edit') echo "$*" ;;
    *) return 1 ;;
  esac
}
export -f gh git
run() {
  DRAFT=$1 FAIL=$2 bash release.sh orcaslicer-v1.2.3
}
draft_output=$(run true 0)
[[ "$draft_output" == *$'watch 1\nrelease edit orcaslicer-v1.2.3 --draft=false\nwatch 2' ]]
published=$(run false 0)
[[ "$published" == *$'watch 1\nwatch 2' ]]
if failed=$(run true 1); then exit 1; fi
[[ "$failed" == *'watch 1' && "$failed" != *'release edit'* ]]
if run true 2 >/dev/null; then exit 1; fi
