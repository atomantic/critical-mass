function readMessage(text) {
  return typeof text === 'string' ? text.trim() : ''
}

export function readActionFailureReason(body) {
  const error = readMessage(body?.error)
  if (error) return error
  const validation = Array.isArray(body?.errors) ? body.errors.map(readMessage).filter(Boolean).join('; ') : ''
  return validation || readMessage(body?.message)
}

export function describeActionFailure(status, body) {
  const reason = readActionFailureReason(body)
  if (reason) return reason
  if (!status) return 'The server sent an unreadable response. Check the engine logs.'
  // A 2xx reply can still carry { success: false } or a body that is not JSON.
  const outcome = status < 400 ? 'reported a failure' : 'rejected the request'
  return `The server ${outcome} (HTTP ${status}) without giving a reason. Check the engine logs.`
}
