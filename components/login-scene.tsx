'use client'

import { Component } from 'react'
import Spline from '@splinetool/react-spline'

// Denver (MST). The window fits within the browser's 24.8-day timer limit.
const startsAt = Date.parse('2026-12-13T00:00:00-07:00')
const restoreAt = Date.parse('2026-12-30T00:00:00-07:00')

// This decoration must never take down authentication when WebGL or its
// remote scene is unavailable. The surrounding muted panel is the fallback.
export class LoginScene extends Component {
  state = { enabled: false, holiday: false }
  private timer?: number

  componentDidMount() {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    const now = Date.now()
    const holiday = now >= startsAt && now < restoreAt
    this.setState({ enabled: true, holiday })
    if (holiday) {
      this.timer = window.setTimeout(
        () => this.setState({ holiday: false }),
        restoreAt - now,
      )
    }
  }

  componentWillUnmount() {
    window.clearTimeout(this.timer)
  }

  static getDerivedStateFromError() {
    return { enabled: false }
  }

  render() {
    if (!this.state.enabled) return null

    if (this.state.holiday) {
      return (
        <>
          <iframe
            title="Snowball by @auroregmbt"
            src="https://app.spline.design/file/40bf5dc4-4f1b-4c1f-8be7-fd672c3bf83f?view=preview"
            className="absolute inset-0 size-full"
            loading="lazy"
            sandbox="allow-scripts allow-same-origin"
            referrerPolicy="no-referrer"
            allowFullScreen
          />
          <div className="absolute bottom-4 right-4 flex gap-2 rounded-full bg-black/75 px-3 py-1 text-xs leading-6 text-white">
            <a href="https://community.spline.design/file/2cf2f3cf-8614-4806-b81a-c2a264d158fc">
              Snowball by @auroregmbt
            </a>
            <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
            <a href="https://spline.design/">Made with Spline</a>
          </div>
        </>
      )
    }

    return (
      <Spline scene="https://prod.spline.design/1eapv4LnOygEqB66/scene.splinecode" />
    )
  }
}
