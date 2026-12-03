export default function LoadingState({ message = 'Loading...', className = '' }) {
  return <div role="status" className={`text-gray-400 ${className}`}>{message}</div>
}
