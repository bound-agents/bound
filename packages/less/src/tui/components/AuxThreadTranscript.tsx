import type { Message } from "@bound/shared";
import {
	buildToolResultMetaMap,
	buildTranscriptMargins,
	buildTurnActivityMap,
} from "../util/transcript";
import type { TranscriptLineSource } from "../util/transcript-lines";
import { MessageBlock } from "./MessageBlock";

export interface AuxThreadTranscriptOptions {
	/** Render width for each message (the floating pane's body width). */
	columns: number;
	cwd: string;
	/** This client's host name, for the tool-name locality style. */
	localHostName?: string | null;
	userDisplayName?: string;
	/** Display name for the aux agent's own assistant turns. */
	agentName?: string;
}

/**
 * Transcript line sources for an aux thread's messages (#417). They go
 * through the same `<MessageBlock>` pipeline as the outer fullscreen
 * transcript (Markdown, highlighted fences, `ToolCallCard`s, role stripes,
 * tool_call/result pairing and margins), so a nested aux thread reads like
 * the main one instead of a plain-text dump. Feed the result to
 * `buildTranscriptLines`, outside any Ink render or commit.
 */
export function buildAuxThreadSources(
	messages: readonly Message[],
	options: AuxThreadTranscriptOptions,
): TranscriptLineSource[] {
	const list = [...messages];
	const meta = buildToolResultMetaMap(list);
	const activity = buildTurnActivityMap(list);
	const { margins } = buildTranscriptMargins(list, meta);
	return list.map((msg) => {
		const m = margins.get(msg.id) ?? { top: 0, bottom: 1 };
		const resultMeta = meta.get(msg.id);
		return {
			key: msg.id,
			cacheRef: msg,
			signature: JSON.stringify([options.agentName, options.userDisplayName]),
			marginTop: m.top,
			marginBottom: m.bottom,
			render: () => (
				<MessageBlock
					message={msg}
					filePath={resultMeta?.filePath}
					toolName={resultMeta?.toolName}
					toolInput={resultMeta?.input}
					showRequest={resultMeta?.total != null && resultMeta.total > 1}
					callCreatedAt={resultMeta?.callCreatedAt}
					activitySummary={activity.get(msg.id)}
					terminalColumns={options.columns}
					cwd={options.cwd}
					localHostName={options.localHostName}
					userDisplayName={options.userDisplayName}
					agentName={options.agentName}
				/>
			),
		};
	});
}
