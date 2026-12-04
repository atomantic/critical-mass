import { createContext } from 'react'

// Let the grand totals update on a market tick while the fills tables stay memoized.
export const FundReturnsContext = createContext({})
