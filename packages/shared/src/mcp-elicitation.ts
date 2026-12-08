/**
 * Shared shapes and validation for MCP elicitation (`elicitation/create`, #525).
 *
 * Used by the Bound server broker, the web UI card, `BoundClient`, and the
 * boundless TUI so every surface coerces and validates form-mode answers the
 * same way. Form-mode `requestedSchema` is a flat object of primitive fields
 * (string, number, integer, boolean, single- and multi-select enums) per the
 * MCP spec; anything richer is rejected by the server-side SDK before it
 * reaches here.
 */

export type ElicitationAction = "accept" | "decline" | "cancel";

export type ElicitationFieldValue = string | number | boolean | string[];

export type ElicitationContent = Record<string, ElicitationFieldValue>;

/** The operator's answer to one elicitation. `content` is present only on `accept` of a form. */
export interface ElicitationResponse {
	action: ElicitationAction;
	content?: ElicitationContent;
}

/** One `{ const, title }` option of a titled enum. */
interface ElicitationEnumOption {
	const: string;
	title?: string;
}

/** One primitive field of a form-mode `requestedSchema`. */
export interface ElicitationFieldSchema {
	type: "string" | "number" | "integer" | "boolean" | "array";
	title?: string;
	description?: string;
	default?: ElicitationFieldValue;
	enum?: string[];
	enumNames?: string[];
	oneOf?: ElicitationEnumOption[];
	items?: { type?: "string"; enum?: string[]; anyOf?: ElicitationEnumOption[] };
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	minItems?: number;
	maxItems?: number;
	format?: string;
}

/** The form-mode `requestedSchema`: a flat object of primitive fields. */
export interface ElicitationRequestedSchema {
	type: "object";
	properties: Record<string, ElicitationFieldSchema>;
	required?: string[];
}

/** A pending elicitation as surfaced to operator UIs (web card, `BoundClient`). */
export interface PendingMcpElicitation {
	id: string;
	serverName: string;
	/** Thread whose tool call triggered the request, when known. */
	threadId: string | null;
	mode: "form" | "url";
	message: string;
	/** Form mode only. */
	requestedSchema?: ElicitationRequestedSchema;
	/** URL mode only: the page the operator should open. */
	url?: string;
	/** URL mode only: the server's correlation id. */
	elicitationId?: string;
	createdAt: string;
	expiresAt: string;
}

/** Selectable `{ value, label }` options for an enum field (single- or multi-select), else `[]`. */
export function elicitationEnumOptions(
	field: ElicitationFieldSchema,
): Array<{ value: string; label: string }> {
	if (field.oneOf) return field.oneOf.map((o) => ({ value: o.const, label: o.title ?? o.const }));
	if (field.enum) {
		return field.enum.map((value, i) => ({ value, label: field.enumNames?.[i] ?? value }));
	}
	if (field.type === "array") {
		if (field.items?.anyOf) {
			return field.items.anyOf.map((o) => ({ value: o.const, label: o.title ?? o.const }));
		}
		return (field.items?.enum ?? []).map((value) => ({ value, label: value }));
	}
	return [];
}

type FieldResult = { ok: true; value: ElicitationFieldValue } | { ok: false; error: string };

/**
 * Coerce one raw text answer into the field's type. Booleans accept
 * y/yes/true/1 and n/no/false/0; multi-select accepts a comma-separated list.
 * The coerced value is then checked by {@link validateElicitationField}.
 */
export function coerceElicitationField(field: ElicitationFieldSchema, raw: string): FieldResult {
	const text = raw.trim();
	switch (field.type) {
		case "boolean": {
			const lower = text.toLowerCase();
			if (["y", "yes", "true", "1"].includes(lower)) return { ok: true, value: true };
			if (["n", "no", "false", "0"].includes(lower)) return { ok: true, value: false };
			return { ok: false, error: "expected yes or no" };
		}
		case "number":
		case "integer": {
			const n = Number(text);
			if (text === "" || !Number.isFinite(n)) return { ok: false, error: "expected a number" };
			return validateElicitationField(field, n);
		}
		case "array": {
			const values = text === "" ? [] : text.split(",").map((v) => v.trim());
			return validateElicitationField(field, values);
		}
		default:
			return validateElicitationField(field, raw);
	}
}

/** Check one already-typed value against its field schema. */
function validateElicitationField(field: ElicitationFieldSchema, value: unknown): FieldResult {
	const options = elicitationEnumOptions(field).map((o) => o.value);
	switch (field.type) {
		case "boolean":
			return typeof value === "boolean"
				? { ok: true, value }
				: { ok: false, error: "expected a boolean" };
		case "number":
		case "integer": {
			if (typeof value !== "number" || !Number.isFinite(value)) {
				return { ok: false, error: "expected a number" };
			}
			if (field.type === "integer" && !Number.isInteger(value)) {
				return { ok: false, error: "expected an integer" };
			}
			if (field.minimum !== undefined && value < field.minimum) {
				return { ok: false, error: `must be >= ${field.minimum}` };
			}
			if (field.maximum !== undefined && value > field.maximum) {
				return { ok: false, error: `must be <= ${field.maximum}` };
			}
			return { ok: true, value };
		}
		case "array": {
			if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
				return { ok: false, error: "expected a list of strings" };
			}
			const bad = value.find((v) => !options.includes(v));
			if (bad !== undefined) return { ok: false, error: `"${bad}" is not an allowed option` };
			if (field.minItems !== undefined && value.length < field.minItems) {
				return { ok: false, error: `choose at least ${field.minItems}` };
			}
			if (field.maxItems !== undefined && value.length > field.maxItems) {
				return { ok: false, error: `choose at most ${field.maxItems}` };
			}
			return { ok: true, value };
		}
		default: {
			if (typeof value !== "string") return { ok: false, error: "expected text" };
			if (options.length > 0 && !options.includes(value)) {
				return { ok: false, error: `"${value}" is not an allowed option` };
			}
			if (field.minLength !== undefined && value.length < field.minLength) {
				return { ok: false, error: `must be at least ${field.minLength} characters` };
			}
			if (field.maxLength !== undefined && value.length > field.maxLength) {
				return { ok: false, error: `must be at most ${field.maxLength} characters` };
			}
			return { ok: true, value };
		}
	}
}

/**
 * Validate accepted form content against the requested schema: every
 * required field present, every present field known and well-typed. Returns
 * the content stripped of unknown keys, or the first error.
 */
export function validateElicitationContent(
	schema: ElicitationRequestedSchema,
	content: unknown,
): { ok: true; value: ElicitationContent } | { ok: false; error: string } {
	if (typeof content !== "object" || content === null || Array.isArray(content)) {
		return { ok: false, error: "content must be an object" };
	}
	const input = content as Record<string, unknown>;
	const out: ElicitationContent = {};
	for (const name of schema.required ?? []) {
		if (input[name] === undefined) return { ok: false, error: `${name}: required` };
	}
	for (const [name, field] of Object.entries(schema.properties)) {
		if (input[name] === undefined) continue;
		const result = validateElicitationField(field, input[name]);
		if (!result.ok) return { ok: false, error: `${name}: ${result.error}` };
		out[name] = result.value;
	}
	return { ok: true, value: out };
}
