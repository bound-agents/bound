import type { Database } from "bun:sqlite";

/**
 * Thread-driven crash-recovery scan (#441). For each live main-agent thread,
 * walk `idx_messages_live_thread_created` backwards and stop at the newest
 * "relevant" message: a tool_call/tool_result written by this site, an
 * assistant reply, or an interrupt/cancel notice. The thread is interrupted iff
 * that message is the local tool message. Messages from other sites' tool turns
 * and plain user messages are skipped, exactly as the old whole-table GROUP BY
 * ignored them. On a typical thread the newest message is an assistant reply,
 * so the walk inspects one row instead of the thread's whole history.
 *
 * Ties: the old form required `last_assistant_at < last_local_tool_at` (and the
 * same for interrupts), so an assistant or interrupt notice at the SAME
 * created_at as the local tool message disqualifies the thread. The secondary
 * sort key puts non-tool rows first within a timestamp to preserve that.
 */
export const INTERRUPTED_TOOL_USE_SCAN_SQL = `SELECT t.id AS thread_id FROM threads t
WHERE t.deleted = 0
  AND t.agent_id IS NULL
  AND (
	SELECT CASE WHEN m.role IN ('tool_call', 'tool_result') THEN 1 ELSE 0 END
	FROM messages m
	WHERE m.thread_id = t.id
	  AND m.deleted = 0
	  AND (
		(m.role IN ('tool_call', 'tool_result') AND m.host_origin = ?1)
		OR m.role = 'assistant'
		OR (m.role IN ('system', 'developer')
		    AND (m.content LIKE '%interrupted%' OR m.content LIKE '%cancelled%'))
	  )
	ORDER BY m.created_at DESC,
		CASE WHEN m.role IN ('tool_call', 'tool_result') THEN 1 ELSE 0 END
	LIMIT 1
  ) = 1
  AND NOT EXISTS (
	SELECT 1 FROM durable_work dw
	WHERE dw.target_site_id = 'local'
	  AND dw.kind = 'dispatch_message'
	  AND json_extract(dw.payload, '$.event_type') = 'client_tool_call'
	  AND json_extract(dw.payload, '$.thread_id') = t.id
	  AND dw.claim_state IN ('pending', 'processing')
  )
ORDER BY t.id`;

/**
 * Stays raw: the SQL text is exported and pinned by the CLI startup-wiring tests
 * and `bootstrap.ts`, so a compiled builder query would change a public string.
 */
export function listInterruptedToolUseThreadIds(
	db: Database,
	siteId: string,
): Array<{ thread_id: string }> {
	return db.query<{ thread_id: string }, [string]>(INTERRUPTED_TOOL_USE_SCAN_SQL).all(siteId);
}
