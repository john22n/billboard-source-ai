#!/bin/sh
# Vercel skips the build only on exit 0. Keep release checks and first previews.
[ "$VERCEL_ENV" = preview ] || exit 1
case "$VERCEL_GIT_COMMIT_REF" in
  ''|main|staging) exit 1 ;;
esac
[ -n "$VERCEL_GIT_PREVIOUS_SHA" ] || exit 1

# Compare the entire push with the branch's last successful deployment.
# Missing history in a shallow clone must trigger a build too.
git diff --quiet --no-renames "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- . \
  ':(exclude,glob)*.md' ':(exclude)docs/' ':(exclude).github/' \
  ':(exclude)tests/end-to-end/' ':(exclude,glob)**/*.test.ts' \
  ':(exclude,glob)**/*.test.tsx' || exit 1
