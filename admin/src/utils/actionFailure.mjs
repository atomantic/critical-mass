import { formatHttpStatusError, scrubOperatorErrorText } from './formatOperatorError.mjs'

function readMessage(text) {
  return scrubOperatorErrorText(text)
}

export function readActionFailureReason(body) {
  const error = readMessage(body?.error)
  if (error) return error
  const validation = Array.isArray(body?.errors) ? body.errors.map(readMessage).filter(Boolean).join('; ') : ''
  return validation || readMessage(body?.message)
}

export function describeActionFailure(status, body, { mutation = false } = {}) {
  const reason = readActionFailureReason(body)
  if (reason) return reason
  if (!status) {
    return mutation
      ? 'The server sent an unreadable response. The request may have been applied; refresh status and check the engine logs before retrying.'
      : 'The server sent an unreadable response. Check the engine logs.'
  }
  // A 2xx reply can still carry { success: false } or a body that is not JSON.
  return formatHttpStatusError(status, { mutation })
}
