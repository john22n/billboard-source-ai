import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'
import nextTypeScript from 'eslint-config-next/typescript'

function isJsdomHeader(context, comment) {
  return (
    comment.range[0] === 0 &&
    /\.test\.tsx?$/.test(context.filename) &&
    context.sourceCode.getText(comment) === '// @vitest-environment jsdom'
  )
}

const noComments = {
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === 'Shebang' || isJsdomHeader(context, comment))
            continue
          context.report({
            loc: comment.loc,
            message: 'Remove this code comment.',
          })
        }
      },
    }
  },
}

const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypeScript,
  { ignores: ['.amp/in/**'] },
  {
    linterOptions: { noInlineConfig: true },
    plugins: { local: { rules: { 'no-new-comments': noComments } } },
    rules: { 'local/no-new-comments': 'error' },
  },
]

export default eslintConfig
