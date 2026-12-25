import { useContext, useEffect } from 'react'
import { RouterContext } from '../../lib/routerContext'

const DEFAULT_DOCUMENT_TITLE = 'Critical Mass Admin'

export default function PageHeader({
  title,
  documentTitle,
  description,
  actions,
  className = '',
  announce = true,
}) {
  const router = useContext(RouterContext)
  const announceRoute = router?.announceRoute
  const pathname = router?.location.pathname

  useEffect(() => {
    const pageTitle = typeof documentTitle === 'string' && documentTitle.trim()
      ? documentTitle.trim()
      : typeof title === 'string' && title.trim()
        ? title.trim()
        : null
    document.title = pageTitle ? `${pageTitle} - ${DEFAULT_DOCUMENT_TITLE}` : DEFAULT_DOCUMENT_TITLE
    if (announce && pageTitle) {
      announceRoute?.(pageTitle)
    }
    return () => {
      document.title = DEFAULT_DOCUMENT_TITLE
    }
  }, [announce, announceRoute, documentTitle, pathname, title])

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
