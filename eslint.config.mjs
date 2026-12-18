import { execFileSync } from 'node:child_process'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'
import nextTypeScript from 'eslint-config-next/typescript'

const root = fileURLToPath(new URL('.', import.meta.url))
const base = process.env.COMMENT_BASE || 'HEAD'
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const tracked = new Set(git('ls-tree', '-rz', '--name-only', base).split('\0'))

function originalComments(context) {
  const path = relative(root, context.filename).replaceAll('\\', '/')
  if (!tracked.has(path)) return []
  const original = git('show', `${base}:${path}`)
  if (original === context.sourceCode.text) return null

  const { parser, parserOptions } = context.languageOptions
  const { ast } = parser.parseForESLint(original, {
    ...parserOptions,
    filePath: context.filename,
    comment: true,
  })
  return ast.comments.map((c) => `${c.type}:${c.value}`)
}

const noNewComments = {
  create(context) {
    return {
      Program() {
        const comments = context.sourceCode.getAllComments()
        if (!comments.length) return
        const remaining = originalComments(context)
        if (!remaining) return
        comments.forEach((comment) => {
          if (comment.type === 'Shebang') return
          const index = remaining.indexOf(`${comment.type}:${comment.value}`)
          if (index >= 0) remaining.splice(index, 1)
          else
            context.report({
              loc: comment.loc,
              message: 'Remove this new comment.',
            })
        })
      },
    }
  },
}

const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypeScript,
  {
    plugins: { local: { rules: { 'no-new-comments': noNewComments } } },
    rules: { 'local/no-new-comments': 'error' },
  },
]

export default eslintConfig
