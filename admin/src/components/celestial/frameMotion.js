// Longest frame gap that still advances motion; a stall (tab switch, GC, a
// long task) shouldn't make bodies jump.
const MAX_FRAME_DELTA = 0.05
// Per-frame rotation constants were tuned at 60 Hz.
const REFERENCE_FPS = 60

/**
 * How many 60 Hz frames' worth of rotation a `useFrame` callback should apply:
 * `rotation += SPEED * motionStep(state, delta)`. Scaling by the frame delta
 * keeps spin speed identical on 60, 120 and 144 Hz displays. A canvas in
 * `frameloop="demand"` (paused, reduced motion, or off screen) only renders
 * when something invalidates it, such as a camera drag, so it returns 0 there
 * and paused bodies never creep.
 */
export function motionStep(state, delta) {
  if (state.frameloop !== 'always') return 0
  return Math.min(Math.max(delta, 0), MAX_FRAME_DELTA) * REFERENCE_FPS
}
