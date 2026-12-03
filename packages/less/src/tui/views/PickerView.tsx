import type { BoundClient, ClusterModelInfo, ModelRoutingInfo } from "@bound/client";
import { Box, Text } from "ink";
import type React from "react";
import { useEffect, useState } from "react";
import { ActionBar, ModalOverlay, SelectList, Spinner } from "../components";
import { MODAL_LIST_RESERVED_ROWS } from "../components/SelectList";
import { useTerminalSize } from "../hooks/useTerminalSize";
import { tokens } from "../theme";
import {
	availabilityLabel,
	buildLogicalModelIndex,
	formatFallbackPolicy,
	type ModelAvailability,
	modelAvailability,
	toLogicalModel,
} from "../util/model-provenance";
import { formatThreadPickerLabel, truncateLabel } from "./picker-label";

export type PickerMode = "thread" | "model";

export interface PickerViewProps {
	mode: PickerMode;
	client: BoundClient | null;
	onSelect: (value: string) => void;
	onCancel: () => void;
	/** The currently-active value (model id or thread id). When provided and
	 *  mode === "model", the matching list item is annotated with "(active)"
	 *  so the user can see which model is currently in use at a glance. */
	currentValue?: string;
	/**
	 * Fullscreen mode (#399): bound the modal to the terminal height and let the
	 * mouse wheel move the selection.
	 */
	fullscreen?: boolean;
}

const ACTIVE_SUFFIX = " (active)";

export interface PickerItem {
	id: string;
	/** Model display name; for threads, the raw title (labels are computed at render). */
	label: string;
	/** Thread title (thread mode). Kept raw so a resize re-truncates without re-fetching. */
	title?: string | null;
	/** Model mode: routing availability. */
	availability?: ModelAvailability;
	/** Model mode: compact fallback-policy indicator, null at the `auto` default. */
	fallback?: string | null;
}

/**
 * Model-mode rows: one per logical model, alphabetical by display name, with
 * availability and fallback policy from the routing catalog when present.
 */
export function buildModelPickerItems(
	models: readonly ClusterModelInfo[],
	routing: readonly ModelRoutingInfo[] = [],
): PickerItem[] {
	const seen = new Set<string>();
	const items: PickerItem[] = [];
	for (const m of models) {
		const id = m.logical_model ?? m.id;
		if (seen.has(id)) continue;
		seen.add(id);
		const info = routing.find((r) => r.logical_model === id);
		items.push({
			id,
			label: m.display_name ?? info?.display_name ?? m.id,
			availability: modelAvailability(id, models, routing),
			fallback: formatFallbackPolicy(info?.fallback_policy),
		});
	}
	// Alphabetical by display name, case-insensitive; never trust server order.
	items.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
	return items;
}

/**
 * The logical model the `(active)` marker belongs on. The session's model may
 * be a concrete backend id (inherited from a turn's `model_id`); normalize it
 * so the marker is never lost (#390).
 */
export function resolveActivePickerId(
	currentValue: string | undefined,
	models: readonly ClusterModelInfo[],
	routing: readonly ModelRoutingInfo[] = [],
): string | undefined {
	if (!currentValue) return undefined;
	return toLogicalModel(currentValue, buildLogicalModelIndex(models, routing));
}

/**
 * PickerView: Reusable modal for selecting threads or models.
 *
 */
export function PickerView({
	mode,
	client,
	onSelect,
	onCancel,
	currentValue,
	fullscreen = false,
}: PickerViewProps): React.ReactElement {
	const [items, setItems] = useState<PickerItem[]>([]);
	const [activeId, setActiveId] = useState<string | undefined>(currentValue);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const { columns: termColumns, rows: termRows } = useTerminalSize();
	// Leave room for the "› " cursor prefix (2 cols) and the modal's padding
	// + border (paddingX=1 + 2 border cols on each side = 4 cols).
	const labelColumns = Math.max(20, termColumns - 6);

	useEffect(() => {
		if (!client) {
			setError("Client not connected");
			setLoading(false);
			return;
		}

		const loadItems = async () => {
			try {
				if (mode === "thread") {
					const threads = await client.listThreads();
					setItems(
						// Collapse any newlines in the title and truncate so
						// the row stays a single line. The full thread id is
						// kept whenever possible so users can still copy it
						// for `--attach`.
						threads.map((t) => ({ id: t.id, label: t.title ?? t.id, title: t.title })),
					);
				} else if (mode === "model") {
					const [response, routing] = await Promise.all([
						client.listModels(),
						// Best-effort: an older server leaves availability unknown.
						Promise.resolve()
							.then(() => client.getRoutingModels())
							.catch(() => ({ models: [] as ModelRoutingInfo[] })),
					]);
					const routingModels = routing?.models ?? [];
					setItems(buildModelPickerItems(response.models, routingModels));
					setActiveId(resolveActivePickerId(currentValue, response.models, routingModels));
				}
			} catch (err) {
				setError(
					err instanceof Error
						? err.message
						: mode === "thread"
							? "Failed to load threads"
							: "Failed to load models",
				);
			} finally {
				setLoading(false);
			}
		};

		loadItems();
	}, [client, mode, currentValue]);

	const title = mode === "thread" ? "Select Thread" : "Select Model";

	const body = (
		<ModalOverlay onDismiss={onCancel}>
			<Box flexDirection="column">
				<Text bold wrap="truncate-end">
					{title}
				</Text>
				{loading && (
					<Box marginTop={1}>
						<Spinner />
						<Text> Loading...</Text>
					</Box>
				)}
				{error && <Text color={tokens.bannerError}>Error: {error}</Text>}
				{!loading && !error && items.length === 0 && (
					<Text color={tokens.warningNotice}>
						{mode === "thread" ? "No threads available" : "No models available"}
					</Text>
				)}
				{!loading && !error && items.length > 0 && (
					<Box marginTop={1}>
						<SelectList
							items={items}
							onSelect={(item) => onSelect(item.id)}
							onCancel={onCancel}
							handleCancelKeys={false}
							reservedRows={MODAL_LIST_RESERVED_ROWS}
							wheel={fullscreen}
							renderItem={(item, selected) => {
								const active = mode === "model" && item.id === activeId;
								const status = item.availability ? availabilityLabel(item.availability) : null;
								const statusText = status ? ` [${status}]` : "";
								const fallbackText = item.fallback ? ` · ${item.fallback}` : "";
								const budget = Math.max(
									8,
									labelColumns -
										(active ? ACTIVE_SUFFIX.length : 0) -
										statusText.length -
										fallbackText.length,
								);
								return (
									<Text wrap="truncate-end">
										<Text color={tokens.selectionCaret}>{selected ? "› " : "  "}</Text>
										{mode === "model"
											? truncateLabel(item.label, budget)
											: formatThreadPickerLabel(item.title ?? null, item.id, labelColumns)}
										{active && (
											<Text color={tokens.successIndicator} dimColor>
												{ACTIVE_SUFFIX}
											</Text>
										)}
										{statusText && <Text color={tokens.warningNotice}>{statusText}</Text>}
										{fallbackText && <Text dimColor>{fallbackText}</Text>}
									</Text>
								);
							}}
						/>
					</Box>
				)}
				<Box marginTop={1}>
					<ActionBar
						actions={[
							{ keys: "Return", label: "select" },
							{ keys: "Esc", label: "cancel" },
						]}
					/>
				</Box>
			</Box>
		</ModalOverlay>
	);

	if (!fullscreen) return body;
	// Fullscreen owns the whole screen: clip the modal to the terminal height so
	// it never pushes the frame past stdout.rows.
	return (
		<Box flexDirection="column" height={Math.max(1, termRows - 1)} overflow="hidden">
			{body}
		</Box>
	);
}
