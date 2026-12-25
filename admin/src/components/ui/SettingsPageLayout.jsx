import { isValidElement } from 'react'
import PageHeader from './PageHeader'
import SaveBar from './SaveBar'
import StatusAlert from './StatusAlert'

// Lightweight layout shell for full-width settings pages. Composes PageHeader
// with a divider, an optional top-level StatusAlert banner slot, full-width
// content, and a docked sticky SaveBar footer when edits are dirty or saving.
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
    <div className={`w-full space-y-6 ${showStickySaveBar ? 'pb-20' : ''} ${className}`.trim()}>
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
          data-settings-save-bar=""
          className="fixed bottom-0 left-0 right-0 z-40 bg-gray-900/95 backdrop-blur-xs border-t border-gray-700 px-4 2xl:px-6 py-3"
        >
          <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto">
            <SaveBar
              {...saveBar}
              className={`justify-between ${saveBar.className || ''}`.trim()}
            />
          </div>
        </div>
      )}
    </div>
  )
}
