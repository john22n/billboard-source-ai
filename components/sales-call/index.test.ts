import { expect, it } from 'vitest'
import * as panels from './index'

it('keeps map panels out of the eager sales-call entry point', () => {
  expect(
    Object.keys(panels).filter((name) => name.endsWith('MapPanel')),
  ).toEqual([])
})
