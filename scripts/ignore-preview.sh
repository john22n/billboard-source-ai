#!/bin/sh
[ "$VERCEL_ENV" = preview ] || exit 1
case "$VERCEL_GIT_COMMIT_REF" in
  ''|main|staging) exit 1 ;;
  preview/?*) ;;
  *) exit 0 ;;
esac
[ -n "$VERCEL_GIT_PREVIOUS_SHA" ] || exit 1

git diff --quiet --no-renames "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- . \
  ':(exclude,glob)*.md' ':(exclude)docs/' ':(exclude).github/' \
  ':(exclude).husky/' ':(exclude).fallowrc.json' ':(exclude)lint-staged.config.mjs' \
  ':(exclude)justfile' ':(exclude)mise.toml' ':(exclude)scripts/open-pr.sh' \
  ':(exclude)scripts/release.mjs' ':(exclude)scripts/verify-staging.mjs' \
  ':(exclude)scripts/release-policy.mjs' \
  ':(exclude)scripts/verify-production-promotion.mjs' \
  ':(exclude)tests/end-to-end/' ':(exclude,glob)**/*.test.ts' \
  ':(exclude,glob)**/*.test.tsx' || exit 1
