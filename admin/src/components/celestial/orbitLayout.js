/**
 * Pure orbit-layout helpers shared by HierarchicalOrbit (rendering) and the
 * camera framing in cameraFit.js, so the framing can never drift from the
 * radii and grouping the scene actually uses.
 */
import { TIER_RANK, getDynamicOrbitRadius, getBodyVisualExtent, getOrderNotional, getTargetMarkerReach } from './celestialConstants.js'

/**
 * Largest-first order: tier rank ascending (higher tier = closer to center),
 * then costBasis descending.
 */
export const sortCelestialBodies = (bodies) =>
  [...bodies].sort((a, b) => {
    const rankDiff = (TIER_RANK[a.tier] ?? 99) - (TIER_RANK[b.tier] ?? 99)
    if (rankDiff !== 0) return rankDiff
    return b.costBasis - a.costBasis
  })

/**
 * Split a sorted chain into its head, the same-tier siblings that orbit it
 * (the first sibling's tier), and the deeper descendants those siblings pass on.
 */
export const splitOrbitChain = (bodies) => {
  const [current, ...rest] = bodies
  const siblings = []
  const descendants = []
  if (rest.length > 0) {
    const siblingTier = rest[0].tier
    for (const body of rest) {
      if (body.tier === siblingTier) siblings.push(body)
      else descendants.push(body)
    }
  }
  return { current, siblings, descendants }
}

/** Shared orbit radius for a body's siblings (the max, so none overlap). */
export const getSiblingOrbitRadius = (depth, current, siblings, maxUsdcDeployed) =>
  siblings.length > 0
    ? Math.max(...siblings.map(s => getDynamicOrbitRadius(depth + 1, current, s, maxUsdcDeployed)))
    : 0

/**
 * Worst-case distance from a chain head's center to the edge of anything
 * rendered under it. Nested groups orbit at any phase, so each level adds its
 * full orbit radius plus the child's own reach: this is the envelope the
 * system can occupy at any moment of its motion.
 */
const chainReach = (bodies, depth, maxUsdcDeployed) => {
  if (bodies.length === 0) return 0
  const { current, siblings, descendants } = splitOrbitChain(bodies)
  // A recovery ring reaches a little past the body itself.
  const ownExtent = getTargetMarkerReach(current, maxUsdcDeployed).radius
  if (siblings.length === 0) return ownExtent
  const childOrbitRadius = getSiblingOrbitRadius(depth, current, siblings, maxUsdcDeployed)
  const deepest = Math.max(...siblings.map((child, i) =>
    chainReach(i === 0 ? [child, ...descendants] : [child], depth + 1, maxUsdcDeployed)))
  return Math.max(ownExtent, childOrbitRadius + deepest)
}

/** Gap between the outermost body and the ring of incoming buy orders. */
const INCOMING_ORBIT_GAP = 1.2

/** Orbit radius of the incoming buy orders, just outside the bodies' bounds. */
export const getIncomingOrbitRadius = (bounds) => bounds.radius + INCOMING_ORBIT_GAP

/** Visual reach of an incoming order's marker: a satellite of the order's notional. */
export const getIncomingOrderExtent = (order, maxUsdcDeployed) =>
  getBodyVisualExtent({ tier: 'satellite', costBasis: getOrderNotional(order) }, maxUsdcDeployed)

/**
 * Bounding envelope of the whole system around the scene origin: `radius` is
 * the in-plane (XZ) reach, `height` the largest vertical half-extent. With
 * incoming orders, `incomingRadius` is their ring, set out by the largest
 * marker's extent so no marker can touch a body, and `radius` reaches past it
 * by that extent again, so the camera frames them too.
 */
export const getSystemBounds = (bodies, maxUsdcDeployed, { incomingCount = 0, incomingExtent = 0 } = {}) => {
  const sorted = sortCelestialBodies(bodies || [])
  const bodyRadius = chainReach(sorted, 0, maxUsdcDeployed)
  const bodyHeight = sorted.reduce((max, b) => Math.max(max, getTargetMarkerReach(b, maxUsdcDeployed).height), 0)
  if (incomingCount === 0) return { radius: bodyRadius, height: bodyHeight }
  // The largest marker clears the outermost body by the gap, and the frame clears the marker.
  const incomingRadius = getIncomingOrbitRadius({ radius: bodyRadius + incomingExtent })
  return {
    radius: incomingRadius + incomingExtent,
    height: Math.max(bodyHeight, incomingExtent),
    incomingRadius,
  }
}
