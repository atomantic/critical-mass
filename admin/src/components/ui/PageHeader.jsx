import { createContext, useContext, useEffect } from 'react'
import { Link } from '../../lib/router'
import { RouterContext } from '../../lib/routerContext'

const DEFAULT_DOCUMENT_TITLE = 'Critical Mass Admin'
const FALLBACK_ROUTER_CONTEXT = createContext(null)

function PageHeaderBackLink({ to, label }) {
  const router = useContext(RouterContext ?? FALLBACK_ROUTER_CONTEXT)
  const className = 'inline-flex items-center gap-1 text-sm text-gray-400 hover:text-white transition-colors mb-1'
  const content = (
    <>
      <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
      <span>{label || 'Back'}</span>
    </>
  )
  return router
    ? <Link to={to} className={className}>{content}</Link>
    : <a href={to} className={className}>{content}</a>
}

export default function PageHeader({ title, documentTitle, description, actions, backTo, backLabel, className = '' }) {
  useEffect(() => {
    const pageTitle = typeof documentTitle === 'string' && documentTitle.trim()
      ? documentTitle.trim()
      : typeof title === 'string' && title.trim()
        ? title.trim()
        : null
    document.title = pageTitle ? `${pageTitle} - ${DEFAULT_DOCUMENT_TITLE}` : DEFAULT_DOCUMENT_TITLE
    return () => {
      document.title = DEFAULT_DOCUMENT_TITLE
    }
  }, [documentTitle, title])

  return (
    <header className={`flex flex-wrap items-center justify-between gap-3 ${className}`}>
      <div className="min-w-0">
        {backTo && <PageHeaderBackLink to={backTo} label={backLabel} />}
        <h1 className="text-2xl font-bold text-white">{title}</h1>
        {description && <div className="text-sm text-gray-400">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}
