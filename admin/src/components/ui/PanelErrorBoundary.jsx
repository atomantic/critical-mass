import { Component } from 'react'
import Card from './Card'

export default class PanelErrorBoundary extends Component {
  state = { errorMessage: null }

  static getDerivedStateFromError(error) {
    return { errorMessage: error instanceof Error ? error.message : String(error) }
  }

  render() {
    const { errorMessage } = this.state
    if (errorMessage === null) return this.props.children

    return (
      <Card role="alert" className="space-y-2 text-sm text-red-300">
        <h3 className="font-medium">{this.props.title} unavailable</h3>
        <p className="break-words">{errorMessage}</p>
      </Card>
    )
  }
}
