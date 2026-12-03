export default function Card({ padding = 'p-4', className = '', children, ...props }) {
  return (
    <div className={`bg-gray-800 rounded-lg ${padding} ${className}`} {...props}>
      {children}
    </div>
  )
}
