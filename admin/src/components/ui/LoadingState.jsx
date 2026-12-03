export default function LoadingState({ as: Element = 'div', message = 'Loading...', className = '', ...props }) {
  return <Element role="status" className={`text-gray-400 ${className}`} {...props}>{message}</Element>
}
