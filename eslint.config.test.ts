import { ESLint } from 'eslint'
import { expect, test } from 'vitest'

const eslint = new ESLint()

async function commentLines(filePath: string, source: string) {
  const [result] = await eslint.lintText(source, { filePath })
  expect(result.fatalErrorCount).toBe(0)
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

test.each([
  '/* eslint-disable */',
  '/* eslint-disable local/no-new-comments */',
  '/* eslint local/no-new-comments: "off" */',
  '// eslint-disable-next-line local/no-new-comments',
])('rejects the suppression and the comment after %s', async (directive) => {
  expect(await commentLines('example.ts', `${directive}\n// note`)).toEqual([
    1, 2,
  ])
})

test('accepts only the jsdom header in test files, regardless of their path', async () => {
  const header = ['// @vitest-environment', 'jsdom'].join(' ')
  for (const path of ['original.test.ts', 'nested/renamed.test.tsx']) {
    expect(await commentLines(path, `${header}\n${header}`)).toEqual([2])
    expect(await commentLines(path, `${header} extra`)).toEqual([1])
  }
  expect(await commentLines('example.ts', header)).toEqual([1])
})
