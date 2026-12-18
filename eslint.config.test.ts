import { readFileSync } from 'node:fs'
import { ESLint } from 'eslint'
import { expect, test } from 'vitest'

const eslint = new ESLint()

async function commentLines(filePath: string, source: string) {
  const [result] = await eslint.lintText(source, { filePath })
  return result.messages
    .filter((message) => message.ruleId === 'local/no-new-comments')
    .map((message) => message.line)
}

test('rejects new comments without matching strings or URLs', async () => {
  const source = `const url = 'https://example.org' // explanation
/** docs */
const view = <div>{/* label */}{url}</div>
const text = '/* literal */'`
  expect(await commentLines('example.tsx', source)).toEqual([1, 2, 3])
  expect(await commentLines('example.mjs', '// oldCall()')).toEqual([1])
})

test('allows existing comments to shift but rejects a second copy', async () => {
  const file = 'tests/end-to-end/environment.ts'
  const source = readFileSync(file, 'utf8')
  const firstLine = source.split('\n')[0]
  expect(await commentLines(file, `\n${source}`)).toEqual([])
  expect(await commentLines(file, `${firstLine}\n${source}`)).toEqual([2])
})
