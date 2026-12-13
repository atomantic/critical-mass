// Longest frame gap that still advances motion; a stall (tab switch, GC, a
// long task) shouldn't make bodies jump.
const MAX_FRAME_DELTA = 0.05
// Per-frame rotation constants were tuned at 60 Hz.
const REFERENCE_FPS = 60

// A canvas in `frameloop="demand"` (paused, reduced motion, or off screen)
// renders only when something invalidates it, such as a camera drag. Those
// redraws must not move anything.
const isRunning = (state) => state.frameloop === 'always'

/**
 * How many 60 Hz frames' worth of rotation a `useFrame` callback should apply:
 * `rotation += SPEED * motionStep(state, delta)`. Scaling by the frame delta
 * keeps spin speed identical on 60, 120 and 144 Hz displays; it is 0 while the
 * canvas is demand-rendered, so paused bodies never creep.
 */
export function motionStep(state, delta) {
  if (!isRunning(state)) return 0
  return Math.min(Math.max(delta, 0), MAX_FRAME_DELTA) * REFERENCE_FPS
}

// One animation clock per canvas, keyed by its render clock.
const sceneClocks = new WeakMap()

/**
 * Seconds of scene animation for time-driven motion (orbits, pulses, shader
 * time): use it in place of `state.clock.elapsedTime`. It advances only on
 * frames rendered while the canvas is running, so a paused scene redrawn by a
 * camera drag stays exactly where it stopped, and picks up from there when
 * motion resumes. Every callback in the same frame reads the same value.
 * Under `frameloop="never"` the caller drives the clock itself through
 * `advance(timestamp)`, so that timeline is used as is.
 */
export function motionTime(state) {
  const { clock } = state
  const elapsed = clock.elapsedTime
  if (state.frameloop === 'never') return elapsed
  let scene = sceneClocks.get(clock)
  if (!scene) {
    scene = { lastElapsed: elapsed, time: 0 }
    sceneClocks.set(clock, scene)
    return scene.time
  }
  if (elapsed !== scene.lastElapsed) {
    if (isRunning(state)) scene.time += Math.min(Math.max(elapsed - scene.lastElapsed, 0), MAX_FRAME_DELTA)
    scene.lastElapsed = elapsed
  }
  return scene.time
}

/**
 * Jumps a canvas's animation clock to `seconds`, so a paused scene can be
 * posed at any point of its motion (the browser smoke checks that orbits stay
 * framed over time this way). The next rendered frame reads the new time.
 */
export function seekMotionTime(state, seconds) {
  sceneClocks.set(state.clock, { lastElapsed: state.clock.elapsedTime, time: seconds })
}
