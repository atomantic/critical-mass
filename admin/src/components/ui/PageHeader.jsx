export default function PageHeader({ title, description, actions, className = '' }) {
  return (
    <header className={`flex flex-wrap items-center justify-between gap-3 ${className}`}>
      <div className="min-w-0">
        <h1 className="text-2xl font-bold text-white">{title}</h1>
        {description && <div className="text-sm text-gray-400">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}
