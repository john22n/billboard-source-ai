import { expect, it } from 'vitest'
import * as panels from './index'

it('keeps map panels out of the eager sales-call entry point', () => {
  // Webpack compiles map SDKs even when a re-export is never rendered.
  expect(
    Object.keys(panels).filter((name) => name.endsWith('MapPanel')),
  ).toEqual([])
})
