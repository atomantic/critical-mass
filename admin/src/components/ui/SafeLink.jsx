import { useContext } from 'react'
import { Link } from '../../lib/router'
import { RouterContext } from '../../lib/routerContext'

/**
 * Renders a router <Link> when inside <BrowserRouter>, or a plain <a> fallback
 * when rendered in isolated unit tests without a router wrapper.
 */
export default function SafeLink({ to, children, ...rest }) {
  const router = useContext(RouterContext)
  if (router) return <Link to={to} {...rest}>{children}</Link>
  return <a href={to} {...rest}>{children}</a>
}
