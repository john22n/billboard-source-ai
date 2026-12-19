export const scriptPattern =
  '{scripts/**/*.{sh,sql},.agents/setup,.agents/resume,.husky/pre-commit}'

const stagedChecks = {
  '*': ['prettier --ignore-unknown --write', 'eslint --no-warn-ignored'],
  [scriptPattern]: 'node tests/lint-comments.mjs',
}

export default stagedChecks
