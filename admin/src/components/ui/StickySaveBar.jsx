import { useStickyHeight } from '../../hooks/useStickyHeight'
import SaveBar from './SaveBar'

// Shared in-flow SaveBar that renders only when edits are dirty or a save is
// in flight (sticky when the viewport is at least 480px tall). Publishes its
// height to --sticky-bottom-height so focused fields stay clear of the bar,
// and respects --alert-banner-height so it never overlaps global alert banners.
export default function StickySaveBar({
  dirty,
  saving,
  showDiscard = true,
  className = '',
  actionsClassName = '',
  containerClassName = '',
  ...saveBarProps
}) {
  const saveBarRef = useStickyHeight('--sticky-bottom-height')

  if (!dirty && !saving) return null

  return (
    <div
      ref={saveBarRef}
      data-settings-save-bar=""
      className={`[@media(min-height:480px)]:sticky bottom-4 z-10 bg-gray-800/95 backdrop-blur-xs border border-gray-700 rounded-lg px-4 py-3 shadow-lg ${containerClassName}`.trim()}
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
