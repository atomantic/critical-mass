// Stop residual members of an owned POSIX process group after its direct child
// closes. Closed stdio does not prove that unref'ed descendants have stopped.
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

/** Send a signal to an owned POSIX group, tolerating a concurrent exit. */
function signalProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/**
 * State of one Linux process, or null when it is gone or /proc is unavailable.
 * A zombie has exited and released its files and sockets, but keeps its pid and
 * group until its parent reaps it. A container's PID 1 can do that late or never.
 */
function linuxProcessState(pid) {
  let stat;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  // The command name is parenthesized and may itself contain spaces or ")".
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // A leader whose other threads are still exiting also reads as Z.
  return { group: Number(fields[2]), exited: fields[0] === 'X' || (fields[0] === 'Z' && Number(fields[17]) <= 1) };
}

/** True only when /proc shows the group's members and every one has exited. */
function onlyExitedMembers(group) {
  if (process.platform !== 'linux') return false;
  let pids;
  try { pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)); } catch { return false; }
  const members = pids.map(linuxProcessState).filter((state) => state?.group === group);
  return members.length > 0 && members.every((state) => state.exited);
}

/** Whether a process still runs. An exited process awaiting reaping does not. */
function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
  }
  return !(process.platform === 'linux' && linuxProcessState(pid)?.exited);
}

async function stopProcessGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code === 'ESRCH') return;
    // Darwin can report EPERM while a killed orphan is being reaped. This is
    // not success: probe until the group disappears, or report cleanup failure.
    if (error.code !== 'EPERM') throw error;
  }
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
    }
    if (onlyExitedMembers(pid)) return;
    if (Date.now() >= deadline) throw new Error('owned process group did not stop');
    await delay(10);
  }
}

module.exports = { isProcessRunning, signalProcessGroup, stopProcessGroup };
