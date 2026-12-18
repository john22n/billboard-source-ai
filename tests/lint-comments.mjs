import { globSync, readFileSync } from 'node:fs'
import { scan } from 'libpg-query'
import { parse, walk } from 'sh-syntax'

function report(path, line) {
  console.error(`${path}:${line}: Remove this code comment.`)
  process.exitCode = 1
}

async function checkShell(path, source) {
  const script = await parse(source, { filepath: path, keepComments: true })
  walk(script, (node) => {
    if (node.type !== 'Comment') return
    if (node.start === 0 && node.text.startsWith('!')) return
    report(path, node.hash.line)
  })
}

async function checkSql(path, source) {
  const bytes = Buffer.from(source)
  const { tokens } = await scan(source)
  for (const token of tokens) {
    if (token.tokenName === 'SQL_COMMENT' || token.tokenName === 'C_COMMENT') {
      report(path, bytes.subarray(0, token.start).toString().split('\n').length)
    }
  }
}

const paths = process.argv.slice(2)
const entryPoints = [
  'scripts/**/*.{sh,sql}',
  '.agents/setup',
  '.agents/resume',
  '.husky/pre-commit',
]
for (const path of paths.length ? paths : globSync(entryPoints)) {
  const source = readFileSync(path, 'utf8')
  if (path.endsWith('.sql')) await checkSql(path, source)
  else await checkShell(path, source)
}
