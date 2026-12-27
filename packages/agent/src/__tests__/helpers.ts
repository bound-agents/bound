/**
 * Polls `condition` every `intervalMs` (default 10ms) until it returns `true`
 * or `timeoutMs` (default 3000ms) is exceeded.
 *
 * Use this instead of fixed `setTimeout` sleeps in tests so they resolve as
 * soon as the observable side-effect appears rather than waiting a worst-case
 * wall-clock budget.
 *
 * @throws if the deadline passes without the condition being met.
 */
export async function waitFor(
	condition: () => boolean,
	opts?: { timeoutMs?: number; intervalMs?: number; message?: string },
): Promise<void> {
	const { timeoutMs = 3000, intervalMs = 10, message = "condition not met" } = opts ?? {};
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) {
			throw new Error(`waitFor timed out after ${timeoutMs}ms: ${message}`);
		}
		await new Promise<void>((r) => setTimeout(r, intervalMs));
	}
}

/** Resolves after `ms` milliseconds. Use only for inherently time-dependent tests. */
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Fixture shim for scheduler-mechanics suites written before
 * `tasks.owner_user_id` existed. Their raw `INSERT INTO tasks` rows omit the
 * owner, which the scheduler now parks fail-closed. A connection-scoped TEMP
 * trigger stamps such rows as system-owned — the identity those fixtures
 * always ran under (host operator execution threads). Ownership itself is
 * covered by task-ownership.integration.test.ts, which does not use this.
 */
export function ownFixtureTasksAsSystem(db: import("bun:sqlite").Database): void {
	db.run(`CREATE TEMP TRIGGER IF NOT EXISTS fixture_task_owner AFTER INSERT ON tasks
		WHEN NEW.owner_user_id IS NULL
		BEGIN UPDATE tasks SET owner_user_id = 'system' WHERE id = NEW.id; END`);
}

/**
 * Make stored tool results name the newest client call with their ID, as the WebSocket handler
 * does (#1016), for tests that write the result row themselves.
 */
export function nameClientResults(db: import("bun:sqlite").Database): void {
	const link = (callId: string) =>
		`json_object('call_row', (SELECT id FROM durable_work
			WHERE json_extract(payload, '$.event_type') = 'client_tool_call'
			  AND json_extract(json_extract(payload, '$.event_payload'), '$.call_id') = ${callId}
			ORDER BY rowid DESC LIMIT 1))`;
	db.run(
		`UPDATE messages SET metadata = ${link("tool_name")} WHERE role = 'tool_result' AND json_extract(metadata, '$.call_row') IS NULL`,
	);
	db.run(`CREATE TRIGGER IF NOT EXISTS name_client_results AFTER INSERT ON messages
		WHEN NEW.role = 'tool_result' AND NEW.metadata IS NULL
		BEGIN UPDATE messages SET metadata = ${link("NEW.tool_name")} WHERE id = NEW.id; END`);
}
