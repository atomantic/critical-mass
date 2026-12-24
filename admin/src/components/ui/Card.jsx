export default function Card({ as: Component = 'div', padding = 'p-4', border = 'border-gray-700', className = '', children, ...props }) {
  return (
    <Component className={`bg-gray-800 ${border ? `border ${border}` : ''} rounded-lg ${padding} ${className}`} {...props}>
      {children}
    </Component>
  )
}
