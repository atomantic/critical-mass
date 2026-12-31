import { Component, Fragment } from 'react'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import Button from './Button'
import Card from './Card'
import { TOUCH_TARGET_RESET } from './touchTarget'

let nextDetailsId = 1

function areResetKeysEqual(prevKeys, nextKeys) {
  if (prevKeys === nextKeys) return true
  if (!Array.isArray(prevKeys) || !Array.isArray(nextKeys)) return Object.is(prevKeys, nextKeys)
  if (prevKeys.length !== nextKeys.length) return false
  for (let i = 0; i < prevKeys.length; i += 1) {
    if (!Object.is(prevKeys[i], nextKeys[i])) return false
  }
  return true
}

export default class PanelErrorBoundary extends Component {
  state = { errorMessage: null, detailsOpen: false, resetKey: 0 }
  detailsId = `panel-error-details-${nextDetailsId++}`
  unmounted = false
  retryEpoch = 0

  static getDerivedStateFromError(error) {
    const rawMessage = error instanceof Error ? (error.message || error.name) : String(error)
    const message = formatOperatorErrorText(rawMessage) || 'An unexpected error occurred.'
    return { errorMessage: message, detailsOpen: false }
  }

  componentDidMount() {
    this.unmounted = false
    if (this.state.errorMessage !== null) {
      this.props.onErrorChange?.(true)
    }
  }

  componentDidCatch(error, errorInfo) {
    console.error(`[PanelErrorBoundary] ${this.props.title || 'Panel'} failed:`, error, errorInfo)
  }

  componentDidUpdate(prevProps, prevState) {
    if (!areResetKeysEqual(prevProps.resetKeys, this.props.resetKeys)) {
      this.retryEpoch += 1
      if (this.state.errorMessage !== null) {
        this.setState((prev) => ({
          errorMessage: null,
          detailsOpen: false,
          resetKey: prev.resetKey + 1,
        }))
      }
    }
    const hadError = prevState.errorMessage !== null
    const hasError = this.state.errorMessage !== null
    if (hadError !== hasError) {
      this.props.onErrorChange?.(hasError)
    }
  }

  componentWillUnmount() {
    this.unmounted = true
    this.retryEpoch += 1
    if (this.state.errorMessage !== null) {
      this.props.onErrorChange?.(false)
    }
  }

  handleRetry = () => {
    const epoch = ++this.retryEpoch
    this.setState((prev) => ({
      errorMessage: null,
      detailsOpen: false,
      resetKey: prev.resetKey + 1,
    }))
    const result = this.props.onRetry?.()
    if (result && typeof result.then === 'function') {
      result.then(() => {
        if (!this.unmounted && this.retryEpoch === epoch && this.state.errorMessage !== null) {
          this.setState((prev) => ({
            errorMessage: null,
            detailsOpen: false,
            resetKey: prev.resetKey + 1,
          }))
        }
      }, () => {})
    }
  }

  toggleDetails = () => {
    this.setState((prev) => ({ detailsOpen: !prev.detailsOpen }))
  }

  render() {
    const { errorMessage, detailsOpen, resetKey } = this.state
    if (errorMessage === null) {
      return <Fragment key={resetKey}>{this.props.children}</Fragment>
    }

    const panelTitle = this.props.title || 'Panel'
    const compact = Boolean(this.props.compact)
    const cardClassName = ['overflow-hidden shadow-xs', this.props.className].filter(Boolean).join(' ')

    return (
      <Card
        role="alert"
        padding="p-0"
        border="border-red-900/60"
        className={cardClassName}
      >
        <div
          className={
            compact
              ? 'bg-red-950/25 px-3 py-2.5 flex items-start justify-between gap-2'
              : 'bg-red-950/25 px-5 py-4 flex items-start justify-between gap-4'
          }
        >
          <div className={`${compact ? 'space-y-0.5' : 'space-y-1'} min-w-0`}>
            <div className="flex items-center gap-2">
              <svg
                aria-hidden="true"
                className="w-4 h-4 text-red-400 shrink-0"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path
                  fillRule="evenodd"
                  clipRule="evenodd"
                  d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z"
                />
              </svg>
              <h3 className={`${compact ? 'text-xs' : 'text-sm'} font-semibold text-white truncate`}>
                {panelTitle} unavailable
              </h3>
            </div>
            <p className={`${compact ? 'text-xs' : 'text-sm'} text-gray-300 pl-6`}>
              This panel hit an unexpected error. Try reloading the panel.
            </p>
          </div>
          <Button
            variant="secondary"
            size="compact-xs"
            className="border border-gray-600/80 shrink-0"
            onClick={this.handleRetry}
          >
            Retry panel
          </Button>
        </div>

        <div className={`border-t border-gray-700/80 ${compact ? 'px-3 py-1.5' : 'px-5 py-2.5'}`}>
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-controls={this.detailsId}
            onClick={this.toggleDetails}
            className={`min-h-11 ${TOUCH_TARGET_RESET} flex items-center gap-1.5 text-xs font-medium text-gray-400 hover:text-gray-200 transition-colors`}
          >
            <span>Technical details</span>
            <svg
              aria-hidden="true"
              className={`w-3.5 h-3.5 transition-transform duration-150 ${detailsOpen ? 'rotate-180' : ''}`}
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
              />
            </svg>
          </button>
          {detailsOpen && (
            <div
              id={this.detailsId}
              className={`mt-2 pt-2 border-t border-gray-700/60 text-xs font-mono text-gray-400 wrap-break-word${compact ? ' max-h-24 overflow-y-auto' : ''}`}
            >
              {errorMessage}
            </div>
          )}
        </div>
      </Card>
    )
  }
}
