/** Build the required query string for a fund-scoped API URL. */
export const pairQuery = (pair) => {
  if (typeof pair !== 'string' || !pair.trim()) throw new Error('pair is required')
  return `?pair=${encodeURIComponent(pair)}`
}
