import { cleanup, configure } from '@testing-library/react'
import { afterEach } from 'vitest'

// RTL only auto-cleans when a global afterEach exists; this config has no globals.
afterEach(() => {
  cleanup()
  if (typeof window !== 'undefined' && window.location.href !== 'http://localhost:3000/' && window.history?.replaceState) {
    window.history.replaceState(null, '', '/')
  }
})

// findBy*/waitFor give up after 1s by default, which a lazy route mount can
// exceed on a loaded host. Stay below testTimeout (vitest.config.js) so a real
// miss still reports the query that failed.
configure({ asyncUtilTimeout: 10000 })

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

// jsdom does not implement window.scrollTo; install a no-op so route scroll
// resets stay quiet across tests while allowing vi.spyOn(window, 'scrollTo').
if (typeof window !== 'undefined') {
  window.scrollTo = () => {}
}
