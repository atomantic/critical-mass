export const CAMERA_AZIMUTH_STEP = Math.PI / 12
export const CAMERA_POLAR_STEP = Math.PI / 12
export const CAMERA_ZOOM_IN_FACTOR = 0.85
export const CAMERA_ZOOM_OUT_FACTOR = 1 / CAMERA_ZOOM_IN_FACTOR

const POLAR_EPSILON = 0.01

function toSphericalOffset(position, target) {
  const dx = position.x - target.x
  const dy = position.y - target.y
  const dz = position.z - target.z
  const radius = Math.hypot(dx, dy, dz)
  const theta = radius === 0 ? 0 : Math.atan2(dx, dz)
  const phi = radius === 0 ? 0 : Math.acos(Math.min(1, Math.max(-1, dy / radius)))
  return { radius, theta, phi }
}

function setPositionFromSpherical(position, target, radius, theta, phi) {
  const sinPhiRadius = Math.sin(phi) * radius
  const x = target.x + sinPhiRadius * Math.sin(theta)
  const y = target.y + Math.cos(phi) * radius
  const z = target.z + sinPhiRadius * Math.cos(theta)
  if (typeof position.set === 'function') position.set(x, y, z)
  else {
    position.x = x
    position.y = y
    position.z = z
  }
}

/**
 * Steps an OrbitControls camera around its target by azimuth/polar deltas,
 * clamped to the controls' polar limits so steps never invert the camera.
 */
export function stepOrbitCamera(controls, deltaAzimuth = 0, deltaPolar = 0) {
  if (!controls || controls.enableRotate === false) return false
  const camera = controls.object
  const target = controls.target
  if (!camera?.position || !target) return false

  const { radius, theta, phi } = toSphericalOffset(camera.position, target)
  const nextTheta = theta + deltaAzimuth
  const minPolar = Math.max(POLAR_EPSILON, controls.minPolarAngle ?? 0)
  const maxPolar = Math.min(Math.PI - POLAR_EPSILON, controls.maxPolarAngle ?? Math.PI)
  const clampedMin = Math.min(minPolar, maxPolar)
  const clampedMax = Math.max(minPolar, maxPolar)
  const nextPhi = Math.min(clampedMax, Math.max(clampedMin, phi + deltaPolar))

  setPositionFromSpherical(camera.position, target, radius, nextTheta, nextPhi)
  controls.update?.()
  return true
}

/**
 * Scales the camera distance from its target, clamped to `minDistance` and `maxDistance`.
 */
export function stepZoomCamera(controls, factor) {
  if (!controls || controls.enableZoom === false) return false
  if (!(factor > 0) || !Number.isFinite(factor)) return false
  const camera = controls.object
  const target = controls.target
  if (!camera?.position || !target) return false

  const { radius, theta, phi } = toSphericalOffset(camera.position, target)
  const minDist = Math.max(POLAR_EPSILON, controls.minDistance ?? POLAR_EPSILON)
  const maxDist = Number.isFinite(controls.maxDistance) ? controls.maxDistance : Infinity
  const clampedMin = Math.min(minDist, maxDist)
  const clampedMax = Math.max(minDist, maxDist)
  const nextRadius = Math.min(clampedMax, Math.max(clampedMin, radius * factor))

  setPositionFromSpherical(camera.position, target, nextRadius, theta, phi)
  controls.update?.()
  return true
}

/**
 * Shared keyboard handler for 3D camera controls:
 * Arrow keys orbit/tilt, `+`/`-` zoom, and `0` resets the view.
 * Ignores modified chords (Ctrl/Meta/Alt) so browser shortcuts stay intact.
 */
export function handleCameraKeyDown(event, controlsRef, { allowZoom = true, onReset } = {}) {
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  const controls = controlsRef?.current

  switch (event.key) {
    case 'ArrowLeft':
      event.preventDefault()
      controls?.orbitBy?.(CAMERA_AZIMUTH_STEP, 0)
      return true
    case 'ArrowRight':
      event.preventDefault()
      controls?.orbitBy?.(-CAMERA_AZIMUTH_STEP, 0)
      return true
    case 'ArrowUp':
      event.preventDefault()
      controls?.orbitBy?.(0, -CAMERA_POLAR_STEP)
      return true
    case 'ArrowDown':
      event.preventDefault()
      controls?.orbitBy?.(0, CAMERA_POLAR_STEP)
      return true
    case '+':
    case '=':
      if (!allowZoom) return false
      event.preventDefault()
      controls?.zoomBy?.(CAMERA_ZOOM_IN_FACTOR)
      return true
    case '-':
    case '_':
      if (!allowZoom) return false
      event.preventDefault()
      controls?.zoomBy?.(CAMERA_ZOOM_OUT_FACTOR)
      return true
    case '0':
      event.preventDefault()
      if (onReset) onReset()
      else controls?.resetView?.()
      return true
    default:
      return false
  }
}
