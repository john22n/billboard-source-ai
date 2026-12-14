// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LoginScene } from './login-scene'

vi.mock('@splinetool/react-spline', () => ({
  default: ({ scene }: { scene: string }) => scene,
}))

it('restores the original scene on an open login page at midnight December 30 in Denver', () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const panel = document.createElement('div')
  const root = createRoot(panel)
  try {
    vi.setSystemTime(new Date('2026-12-30T06:59:59.999Z'))
    act(() => root.render(createElement(LoginScene)))
    expect(panel.textContent).toContain('@auroregmbt')
    act(() => vi.advanceTimersByTime(1))
    expect(panel.textContent).toBe(
      'https://prod.spline.design/1eapv4LnOygEqB66/scene.splinecode',
    )
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
