#!/usr/bin/env bash
set -euo pipefail

repo=john22n/billboard-source-ai
base=$1
case "$base" in
  staging)
    head=$(git branch --show-current)
    case "$head" in
      ''|staging|main) echo 'Switch to a feature branch first.' >&2; exit 1 ;;
    esac
    git push -u origin "HEAD:refs/heads/$head"
    details=(--fill)
    ;;
  main)
    head=staging
    sha=$(gh api "repos/$repo/git/ref/heads/staging" --jq .object.sha)
    GITHUB_SHA="$sha" node scripts/verify-staging.mjs release
    details=(--title 'Release staging to main' --body 'Review the verified staging deployment before merging. Production migration and traffic approvals remain separate.')
    ;;
  *) exit 1 ;;
esac

existing=$(gh pr list --repo "$repo" --base "$base" --head "$head" --state open --json url --jq '.[0].url // empty')
if [[ -n "$existing" ]]; then
  echo "$existing"
else
  gh pr create --repo "$repo" --base "$base" --head "$head" "${details[@]}"
fi
