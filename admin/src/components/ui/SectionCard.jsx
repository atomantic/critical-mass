const HEADING_TAGS = new Set(['h2', 'h3', 'h4'])

// Reusable section card for the 2-column regime grid
export function SectionCard({ title, children, className = '', as = 'h2' }) {
  const Heading = HEADING_TAGS.has(as) ? as : 'h2'
  return (
    <div className={`bg-gray-900/40 rounded-lg p-4 ${className}`}>
      <Heading className="text-sm font-medium text-purple-400 mb-3">{title}</Heading>
      {children}
    </div>
  )
}
