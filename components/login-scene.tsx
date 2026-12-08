'use client'

import { Component } from 'react'
import Spline from '@splinetool/react-spline'

// This decoration must never take down authentication when WebGL or its
// remote scene is unavailable. The surrounding muted panel is the fallback.
export class LoginScene extends Component {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) return null

    return (
      <Spline scene="https://prod.spline.design/1eapv4LnOygEqB66/scene.splinecode" />
    )
  }
}
