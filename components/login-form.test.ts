// @vitest-environment jsdom
import { act, createElement } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { LoginForm } from './login-form'

vi.mock('next/navigation', () => ({ useRouter: () => ({}) }))
vi.mock('@/actions/auth', () => ({ signIn: vi.fn() }))

it('prevents native email submission until the login form is interactive', async () => {
  const container = document.createElement('div')
  container.innerHTML = renderToString(createElement(LoginForm))
  const email = container.querySelector('input')!
  const next = container.querySelector('button')!
  expect(next.disabled).toBe(true)
  expect(email.disabled).toBe(true)

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    const root = await act(async () =>
      hydrateRoot(container, createElement(LoginForm)),
    )
    try {
      expect(email.disabled).toBe(false)
      expect(next.disabled).toBe(false)
    } finally {
      act(() => root.unmount())
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
