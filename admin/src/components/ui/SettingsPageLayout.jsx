import { isValidElement } from 'react'
import { useStickyHeight } from '../../hooks/useStickyHeight'
import PageHeader from './PageHeader'
import SaveBar from './SaveBar'
import StatusAlert from './StatusAlert'

// Lightweight layout shell for full-width settings pages. Composes PageHeader
// with a divider, an optional top-level StatusAlert banner slot, full-width
// content, and an in-flow SaveBar footer when edits are dirty or saving (sticky
// when the viewport is at least 480px tall).
export default function SettingsPageLayout({
  title,
  documentTitle,
  description,
  actions,
  alert,
  saveBar,
  className = '',
  children,
}) {
  const showStickySaveBar = Boolean(saveBar && (saveBar.dirty || saveBar.saving))

  const saveBarRef = useStickyHeight('--sticky-bottom-height')

  let alertNode = null
  if (alert) {
    if (isValidElement(alert)) {
      alertNode = alert
    } else if (typeof alert === 'object' && alert.message) {
      const { message, ...alertProps } = alert
      alertNode = <StatusAlert {...alertProps}>{message}</StatusAlert>
    }
  }

  return (
    <div className={`w-full space-y-6 ${className}`.trim()}>
      <PageHeader
        title={title}
        documentTitle={documentTitle}
        description={description}
        actions={actions}
        className="pb-4 border-b border-gray-800"
      />

      {alertNode}

      {children}

      {showStickySaveBar && (
        <div
          ref={saveBarRef}
          data-settings-save-bar=""
          className="[@media(min-height:480px)]:sticky bottom-4 z-10 bg-gray-800/95 backdrop-blur-xs border border-gray-700 rounded-lg px-4 py-3 shadow-lg"
          style={{ bottom: 'calc(1rem + var(--alert-banner-height, 0px))' }}
        >
          <SaveBar
            {...saveBar}
            className={`w-full ${saveBar.className || ''}`.trim()}
            actionsClassName={`ml-auto ${saveBar.actionsClassName || ''}`.trim()}
          />
        </div>
      )}
    </div>
  )
}
