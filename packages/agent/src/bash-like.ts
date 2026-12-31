import type { ContentBlock } from "@bound/llm";
import type { HeldDeletions } from "./held-deletions";

/** The sandbox surface a loop and its tool dispatcher use. */
export interface BashLike {
	exec?: (
		cmd: string,
		options?: Record<string, unknown>,
	) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	writeFile?: (path: string, content: string) => Promise<void>;
	persistFs?: () => Promise<{
		changes: number;
		changedPaths?: string[];
		conflictPaths?: string[];
		/** Edits that could not be stored and that this thread has not been told about. */
		unsaved?: Array<{ path: string; detail: string }>;
		/** This thread's postponed deletions that it has not been told about. */
		heldDeletions?: HeldDeletions;
		/** Postponed deletions this thread was told about that gave way to a newer version. */
		abandonedDeletions?: string[];
		/** Edits this thread was told are unsaved and that have been stored since. */
		savedLater?: string[];
		markUnsavedReported?: (paths: string[]) => void;
	}>;
	checkMemoryThreshold?: () => {
		overThreshold: boolean;
		usageBytes: number;
		thresholdBytes: number;
	};
	rehydrateFs?: () => Promise<void>;
	capturePreSnapshot?: () => Promise<void>;
	builtInTools?: Map<
		string,
		{
			toolDefinition: {
				type: "function";
				function: { name: string; description: string; parameters: Record<string, unknown> };
			};
			execute: (input: Record<string, unknown>) => Promise<string | ContentBlock[]>;
		}
	>;
}
