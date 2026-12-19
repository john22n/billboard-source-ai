'use client'

import { Component } from 'react'
import Spline from '@splinetool/react-spline'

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
