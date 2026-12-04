import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// RTL only auto-cleans when a global afterEach exists; this config has no globals.
afterEach(cleanup)

// jsdom does not implement <dialog> modality. Install the minimal open/close
// model once and never delete it: ModalDialog closes on unmount, which runs
// after a file's own afterEach hooks. Focus is ModalDialog's own job.
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true }
  HTMLDialogElement.prototype.close = function close() {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
}
