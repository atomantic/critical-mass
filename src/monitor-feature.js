// @ts-check

const { isMaintenanceActive } = require('./restore-maintenance');

/**
 * Both poll monitors persist state on shutdown. A maintenance pause preserves
 * alerts, and restoration rechecks the enabled flag from the restored config.
 * @param {string} label
 * @param {Pick<ReturnType<typeof import('./poll-monitor').createPollMonitor>, 'start' | 'stop' | 'getStatus' | 'reloadState'>} service
 * @param {() => boolean} [maintenanceActive]
 */
const monitorLifecycle = (label, service, maintenanceActive = isMaintenanceActive) => ({
  start: () => service.start(),
  stop() {
    // Restore owns a paused writer until its state can safely resume.
    if (!maintenanceActive() || service.getStatus().running) service.stop();
  },
  writers() {
    let wasRunning = false;
    return [{
      name: label,
      pause() {
        wasRunning = service.getStatus().running;
        return service.stop({ preserveAlerts: true });
      },
      /** @param {{ reload: boolean }} options */
      resume({ reload }) {
        if (reload) service.reloadState();
        if (wasRunning || reload) return service.start();
      },
    }];
  },
});

module.exports = { monitorLifecycle };
