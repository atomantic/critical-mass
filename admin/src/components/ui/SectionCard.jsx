import StatusBadge from './StatusBadge'

const HEADING_TAGS = new Set(['h2', 'h3', 'h4'])

// Reusable section card for the 2-column regime grid
export function SectionCard({ title, children, className = '', as = 'h2', dirty = false }) {
  const Heading = HEADING_TAGS.has(as) ? as : 'h2'
  return (
    <div className={`bg-gray-900/40 border ${dirty ? 'border-amber-500/60' : 'border-transparent'} rounded-lg p-4 ${className}`}>
      {dirty ? (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <Heading className="text-sm font-medium text-purple-400">{title}</Heading>
          <StatusBadge tone="warning" appearance="soft" size="pill">
            Modified
          </StatusBadge>
        </div>
      ) : (
        <Heading className="text-sm font-medium text-purple-400 mb-3">{title}</Heading>
      )}
      {children}
    </div>
  )
}
