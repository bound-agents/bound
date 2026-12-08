import type { ElicitationContent, ElicitationFieldSchema } from "@bound/shared";
import { coerceElicitationField, elicitationEnumOptions } from "@bound/shared";
import { Box, Text, useInput } from "ink";
import type React from "react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ElicitationQueue, QueuedElicitation } from "../../mcp/elicitation";
import { tokens } from "../theme";

/**
 * Renders the head of the {@link ElicitationQueue} (#525) and collects the
 * operator's answer. Form mode walks the requested fields one at a time
 * (Enter commits a field; enum fields take an option number, multi-select a
 * comma-separated list of numbers; booleans take y/n). URL mode shows the
 * page: Enter = done (accept), `d` = decline. Esc cancels; Ctrl-D declines.
 */
export function ElicitationPrompt({
	queue,
	isActive = true,
}: {
	queue: ElicitationQueue;
	/** When false the prompt renders but ignores keystrokes. Defaults to true. */
	isActive?: boolean;
}): React.ReactElement | null {
	const current = useElicitationCurrent(queue);
	if (!current) return null;
	return (
		<ElicitationCard key={current.id} queue={queue} elicitation={current} isActive={isActive} />
	);
}

/**
 * The head of the queue, or null when nothing is pending. App uses this to
 * take keyboard focus away from ChatView while a prompt is open.
 */
export function useElicitationCurrent(
	queue: ElicitationQueue | undefined,
): QueuedElicitation | null {
	return useSyncExternalStore(
		(listener) => (queue ? queue.subscribe(listener) : () => {}),
		() => queue?.current() ?? null,
	);
}

/** Map typed option numbers ("2" or "1,3") back to enum values; other text passes through. */
function resolveOptionInput(field: ElicitationFieldSchema, raw: string): string {
	const options = elicitationEnumOptions(field);
	if (options.length === 0) return raw;
	const parts = raw.split(",").map((p) => p.trim());
	const mapped = parts.map((p) => {
		const n = Number(p);
		return Number.isInteger(n) && n >= 1 && n <= options.length ? (options[n - 1]?.value ?? p) : p;
	});
	return mapped.join(",");
}

function ElicitationCard({
	queue,
	elicitation,
	isActive,
}: {
	queue: ElicitationQueue;
	elicitation: QueuedElicitation;
	isActive: boolean;
}): React.ReactElement {
	const fields = Object.entries(elicitation.requestedSchema?.properties ?? {});
	const required = new Set(elicitation.requestedSchema?.required ?? []);
	const [index, setIndex] = useState(0);
	const [buffer, setBuffer] = useState("");
	const [content, setContent] = useState<ElicitationContent>({});
	const [error, setError] = useState<string | null>(null);

	const submit = (final: ElicitationContent) => {
		const result = queue.respond(elicitation.id, "accept", final);
		if (!result.ok) setError(result.error);
	};

	// A form with no fields has nothing to ask: accept it with empty content.
	const emptyForm = elicitation.mode === "form" && fields.length === 0;
	useEffect(() => {
		if (emptyForm) queue.respond(elicitation.id, "accept", {});
	}, [emptyForm, queue, elicitation.id]);

	useInput(
		(input, key) => {
			if (key.escape) {
				queue.respond(elicitation.id, "cancel");
				return;
			}
			if (key.ctrl && input === "d") {
				queue.respond(elicitation.id, "decline");
				return;
			}
			if (elicitation.mode === "url") {
				if (key.return) queue.respond(elicitation.id, "accept");
				else if (input === "d" || input === "D") queue.respond(elicitation.id, "decline");
				return;
			}
			const entry = fields[index];
			if (!entry) return;
			const [name, field] = entry;
			if (key.return) {
				const raw = buffer.trim();
				let next = content;
				if (raw === "" && field.default === undefined) {
					if (required.has(name)) {
						setError(`${field.title ?? name} is required`);
						return;
					}
				} else {
					const coerced = coerceElicitationField(
						field,
						raw === "" ? String(field.default) : resolveOptionInput(field, raw),
					);
					if (!coerced.ok) {
						setError(coerced.error);
						return;
					}
					next = { ...content, [name]: coerced.value };
				}
				setError(null);
				setBuffer("");
				setContent(next);
				if (index + 1 >= fields.length) submit(next);
				else setIndex(index + 1);
				return;
			}
			if (key.backspace || key.delete) {
				setBuffer((b) => b.slice(0, -1));
				return;
			}
			if (input && !key.ctrl && !key.meta) setBuffer((b) => b + input);
		},
		{ isActive },
	);

	const entry = fields[index];
	const options = entry ? elicitationEnumOptions(entry[1]) : [];
	return (
		<Box flexDirection="column" borderStyle="round" borderColor={tokens.modalBorder} paddingX={1}>
			<Text bold>
				{elicitation.mode === "url" ? "Action requested" : "Input requested"} by{" "}
				{elicitation.serverName}
			</Text>
			<Text>{elicitation.message}</Text>
			{elicitation.mode === "url" ? (
				<>
					<Text color={tokens.modalBorder}>{elicitation.url}</Text>
					<Text dimColor>Enter: done · d: decline · Esc: cancel</Text>
				</>
			) : entry ? (
				<>
					<Text>
						[{index + 1}/{fields.length}] {entry[1].title ?? entry[0]}
						{required.has(entry[0]) ? " *" : ""}
						{entry[1].type === "boolean" ? " (y/n)" : ""}
						{entry[1].default !== undefined ? ` [${String(entry[1].default)}]` : ""}
					</Text>
					{entry[1].description ? <Text dimColor>{entry[1].description}</Text> : null}
					{options.map((opt, i) => (
						<Text key={opt.value}>
							{"  "}
							{i + 1}. {opt.label}
						</Text>
					))}
					<Text>&gt; {buffer}</Text>
					<Text dimColor>Enter: next · Ctrl-D: decline · Esc: cancel</Text>
				</>
			) : null}
			{error ? <Text color={tokens.bannerError}>{error}</Text> : null}
		</Box>
	);
}
