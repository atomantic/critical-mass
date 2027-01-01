import { Component, Fragment } from 'react'
import { isChunkLoadError, reloadPage, resetFailedLazyChunks } from '../../lib/lazyRetry'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import Button from './Button'
import Card from './Card'
import TechnicalDetails from './TechnicalDetails'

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
  state = { errorMessage: null, isChunkError: false, resetKey: 0 }
  unmounted = false
  retryEpoch = 0

  static getDerivedStateFromError(error) {
    const rawMessage = error instanceof Error ? (error.message || error.name) : String(error)
    const message = formatOperatorErrorText(rawMessage) || 'An unexpected error occurred.'
    return { errorMessage: message, isChunkError: isChunkLoadError(error) }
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
        if (this.state.isChunkError) resetFailedLazyChunks()
        this.setState((prev) => ({
          errorMessage: null,
          isChunkError: false,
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
      if (this.state.isChunkError) resetFailedLazyChunks()
      this.props.onErrorChange?.(false)
    }
  }

  handleRetry = () => {
    const epoch = ++this.retryEpoch
    resetFailedLazyChunks()
    this.setState((prev) => ({
      errorMessage: null,
      isChunkError: false,
      resetKey: prev.resetKey + 1,
    }))
    const result = this.props.onRetry?.()
    if (result && typeof result.then === 'function') {
      result.then(() => {
        if (!this.unmounted && this.retryEpoch === epoch && this.state.errorMessage !== null) {
          resetFailedLazyChunks()
          this.setState((prev) => ({
            errorMessage: null,
            isChunkError: false,
            resetKey: prev.resetKey + 1,
          }))
        }
      }, () => {})
    }
  }

  render() {
    const { errorMessage, isChunkError, resetKey } = this.state
    if (errorMessage === null) {
      return <Fragment key={resetKey}>{this.props.children}</Fragment>
    }

    const panelTitle = this.props.title || 'Panel'
    const compact = Boolean(this.props.compact)
    const cardClassName = ['overflow-hidden shadow-xs', this.props.className].filter(Boolean).join(' ')
    const guidance = isChunkError
      ? 'A network drop or recent app update prevented this panel from loading. Try loading it again or reload the page.'
      : 'This panel hit an unexpected error. Try reloading the panel.'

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
              ? 'bg-red-950/25 px-3 py-2.5 flex flex-wrap items-start justify-between gap-2'
              : 'bg-red-950/25 px-5 py-4 flex flex-wrap items-start justify-between gap-4'
          }
        >
          <div className={`${compact ? 'space-y-0.5' : 'space-y-1'} min-w-[12rem] flex-1`}>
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
              {guidance}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              variant="secondary"
              size="compact-xs"
              className="border border-gray-600/80 shrink-0"
              onClick={this.handleRetry}
            >
              Retry panel
            </Button>
            <Button
              variant={isChunkError ? 'primary' : 'secondary'}
              size="compact-xs"
              className={isChunkError ? 'shrink-0' : 'border border-gray-600/80 shrink-0'}
              onClick={() => reloadPage()}
            >
              Reload page
            </Button>
          </div>
        </div>

        <TechnicalDetails
          detail={errorMessage}
          tone="neutral"
          compact={compact}
          className={compact ? '' : 'px-5 py-2.5'}
          resetKey={`${resetKey}\0${errorMessage}`}
        />
      </Card>
    )
  }
}
