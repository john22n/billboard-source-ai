'use client'

import dynamic from 'next/dynamic'
import { Component } from 'react'

const Spline = dynamic(() => import('@splinetool/react-spline'), { ssr: false })

// This decoration must never take down authentication when WebGL or its
// remote scene is unavailable. The surrounding muted panel is the fallback.
export class LoginScene extends Component {
  state = { enabled: false }

  componentDidMount() {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    this.setState({ enabled: true })
  }

  static getDerivedStateFromError() {
    return { enabled: false }
  }

  render() {
    if (!this.state.enabled) return null

    return (
      <Spline scene="https://prod.spline.design/1eapv4LnOygEqB66/scene.splinecode" />
    )
  }
}
