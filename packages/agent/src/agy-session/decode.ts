/**
 * Decode an agy session file back into neutral turns. Used to check what the
 * writer produced against what agy expects to read.
 */

import { Database } from "bun:sqlite";
import { bytesFields, intField, parseFields, textField } from "./protobuf";
import { type AgyTurn, STEP_PLANNER, STEP_TOOL_RESULT, STEP_USER } from "./render";

export interface DecodedAgySession {
	sessionId: string;
	workspace: string | undefined;
	turns: AgyTurn[];
}

function fields(b: Uint8Array) {
	const f = parseFields(b);
	if (!f) throw new Error("step is not valid protobuf");
	return f;
}

function decodeCall(b: Uint8Array) {
	const f = fields(b);
	return {
		callId: textField(f, 1) ?? "",
		name: textField(f, 2) ?? "",
		input: JSON.parse(textField(f, 3) ?? "{}") as Record<string, unknown>,
	};
}

export function decodeSession(bytes: Uint8Array): DecodedAgySession {
	const db = Database.deserialize(bytes);
	try {
		// Raw read justification: reads an agy session file, not a bound table.
		const meta = db.query("SELECT cascade_id FROM trajectory_meta").get() as { cascade_id: string };
		// Raw read justification: reads an agy session file, not a bound table.
		const blob = db.query("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get() as {
			data: Uint8Array;
		};
		const workspace = textField(fields(blob.data), 7);
		// Raw read justification: reads an agy session file, not a bound table.
		const rows = db.query("SELECT step_type, step_payload FROM steps ORDER BY idx").all() as {
			step_type: number;
			step_payload: Uint8Array;
		}[];
		const turns: AgyTurn[] = [];
		for (const row of rows) {
			const p = fields(row.step_payload);
			if (Number(intField(p, 1)) !== row.step_type) throw new Error("step type mismatch");
			if (row.step_type === STEP_USER) {
				const body = fields(bytesFields(p, 19)[0] ?? new Uint8Array());
				turns.push({ kind: "user", text: textField(body, 2) ?? "" });
			} else if (row.step_type === STEP_PLANNER) {
				const body = fields(bytesFields(p, 20)[0] ?? new Uint8Array());
				const call = bytesFields(body, 7)[0];
				if (call) turns.push({ kind: "tool_call", ...decodeCall(call) });
				else turns.push({ kind: "assistant", text: textField(body, 1) ?? "" });
			} else if (row.step_type === STEP_TOOL_RESULT) {
				const metaF = fields(bytesFields(p, 5)[0] ?? new Uint8Array());
				const call = decodeCall(bytesFields(metaF, 4)[0] ?? new Uint8Array());
				const body = fields(bytesFields(p, 140)[0] ?? new Uint8Array());
				const result = fields(bytesFields(body, 2)[0] ?? new Uint8Array());
				turns.push({ kind: "tool_result", ...call, text: textField(result, 1) ?? "" });
			} else throw new Error(`unknown step type ${row.step_type}`);
		}
		return { sessionId: meta.cascade_id, workspace, turns };
	} finally {
		db.close();
	}
}
