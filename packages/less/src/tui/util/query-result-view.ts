import { stripToolDuration } from "@bound/shared/strings";

export {
	buildQueryResultView,
	type QueryResultView,
	type QueryViewCell,
} from "@bound/shared/query-result";

/**
 * The exact stored text of a query result: only the dispatch `[duration: …]`
 * suffix is removed. The transcript's display normalization (control-character
 * stripping, blank-row trimming) would change values and break the framing.
 */
export function storedQueryText(message: { content: string }): string {
	return stripToolDuration(message.content);
}
