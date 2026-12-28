import SaveBar from './SaveBar'

// Shared in-flow sticky bottom SaveBar that renders only when edits are dirty
// or a save is in flight. Respects --alert-banner-height so it never overlaps
// global alert banners on desktop or mobile viewports.
export default function StickySaveBar({
  dirty,
  saving,
  showDiscard = true,
  className = '',
  actionsClassName = '',
  containerClassName = '',
  ...saveBarProps
}) {
  if (!dirty && !saving) return null

  return (
    <div
      data-settings-save-bar=""
      className={`sticky bottom-4 z-10 bg-gray-800/95 backdrop-blur-xs border border-gray-700 rounded-lg px-4 py-3 shadow-lg ${containerClassName}`.trim()}
      style={{ bottom: 'calc(1rem + var(--alert-banner-height, 0px))' }}
    >
      <SaveBar
        {...saveBarProps}
        dirty={dirty}
        saving={saving}
        showDiscard={showDiscard}
        className={`w-full ${className}`.trim()}
        actionsClassName={`ml-auto ${actionsClassName}`.trim()}
      />
    </div>
  )
}
