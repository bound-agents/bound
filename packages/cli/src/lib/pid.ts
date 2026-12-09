/**
 * Test whether a process with the given PID currently exists.
 *
 * Uses `kill(pid, 0)`: a clean return means the process exists and is
 * signalable by this user; `EPERM` means the process exists under another
 * account (e.g. a Windows SCM service running as `NT SERVICE\Bound` inspected
 * from a normal user shell); `ESRCH` or any other error means it is not alive.
 */
export function isPidAlive(
	pid: number,
	kill: (pid: number, signal: 0) => void = process.kill.bind(process),
): boolean {
	try {
		kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException | null | undefined)?.code === "EPERM";
	}
}
