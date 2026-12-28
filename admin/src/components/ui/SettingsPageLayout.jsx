import { isValidElement } from 'react'
import PageHeader from './PageHeader'
import StickySaveBar from './StickySaveBar'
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

      {saveBar && <StickySaveBar {...saveBar} />}
    </div>
  )
}
