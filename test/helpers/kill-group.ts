/**
 * Signal a process and its process group (it leads one when spawned detached), or the process alone if
 * its group is gone. A process already gone is fine: teardown calls this without checking first.
 */
export function killGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}
