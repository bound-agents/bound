/**
 * MCP argument coercion.
 *
 * The bash `--key value` parser produces strings for every argument value.
 * MCP servers validate arguments against each tool's JSON Schema and reject
 * mistyped values (e.g. "160" where a number is expected, "true" where a
 * boolean is expected). These helpers coerce string values to the JS types
 * declared by a tool's inputSchema before dispatch.
 *
 * Shared by both dispatch paths so behavior is identical regardless of where
 * the MCP server lives:
 *   - local path  → mcp-bridge.ts generateMCPCommands (callTool directly)
 *   - relay path  → relay-processor.ts executeToolCall (forwarded tool_call)
 */
import type { Tool } from "@modelcontextprotocol/server";

/** Attempt to parse a string as JSON; returns undefined on failure. */
function parseJsonValue(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

/** JSON Schema property with the fields we care about for coercion. */
type PropSchema = { type?: string | string[]; enum?: unknown[] };

/**
 * Check whether a JSON Schema property definition declares a given type.
 * Handles both scalar (`type: "string"`) and union (`type: ["string", "null"]`) forms.
 */
function hasType(propSchema: PropSchema, typeName: string): boolean {
	const { type } = propSchema;
	if (!type) return false;
	return Array.isArray(type) ? type.includes(typeName) : type === typeName;
}

/**
 * Coerce one flag value to the JS type declared by a JSON Schema property.
 *
 * Handles array, object, number/integer, boolean and enum. A string-typed
 * property gets the value verbatim, whatever its JSON shape.
 */
function coerceStringValue(value: string, propSchema: PropSchema): unknown {
	// Array: parse JSON array string, or wrap a lone value in a single-element array.
	if (hasType(propSchema, "array")) {
		const parsed = parseJsonValue(value);
		if (Array.isArray(parsed)) return parsed;
		return [value];
	}

	if (hasType(propSchema, "object")) {
		const parsed = parseJsonValue(value);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : value;
	}

	// Number / integer
	if (hasType(propSchema, "number") || hasType(propSchema, "integer")) {
		const n = Number(value);
		if (value.trim() !== "" && Number.isFinite(n)) return n;
		return value;
	}

	// Boolean
	if (hasType(propSchema, "boolean")) {
		if (value === "true") return true;
		if (value === "false") return false;
		return value;
	}

	// Enum: case-insensitive match
	if (propSchema.enum && propSchema.enum.length > 0) {
		const match = propSchema.enum.find(
			(e): e is string => typeof e === "string" && e.toLowerCase() === value.toLowerCase(),
		);
		if (match !== undefined) return match;
	}

	return value;
}

/** A repeated flag collects for an array property and is last-wins otherwise. */
function coerceRepeatedValues(values: string[], propSchema: PropSchema): unknown {
	if (hasType(propSchema, "array")) return values;
	return coerceStringValue(values[values.length - 1], propSchema);
}

function isFlagValueList(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

/**
 * Build MCP tool arguments from a command's flag values. `args` holds each
 * flag's last value; `repeatedFlags` (from `ctx.repeatedFlags`) holds every
 * value of a flag passed more than once, which replaces the single value as a
 * real array. `subcommand` names the tool and is never repeated.
 */
export function mergeRepeatedFlags(
	args: Record<string, string>,
	repeatedFlags: Record<string, readonly string[]> | undefined,
): Record<string, unknown> {
	const merged = new Map<string, unknown>(Object.entries(args));
	if (repeatedFlags) {
		for (const [key, values] of Object.entries(repeatedFlags)) {
			if (key !== "subcommand") merged.set(key, [...values]);
		}
	}
	return Object.fromEntries(merged);
}

/**
 * Coerce string argument values to the types declared in an MCP tool's input schema.
 * The bash --key value parser produces strings for all values; MCP servers validate
 * against their JSON Schema and reject e.g. "10" when number is expected. This function
 * uses the schema's property types and enum values to convert a copy of args.
 *
 * A repeated flag arrives as a real array of strings (see mergeRepeatedFlags): an
 * array-typed param keeps every value, any other param takes the last one. A string
 * is always a single flag value, so a JSON-shaped value on a string param reaches the
 * tool verbatim.
 */
export function coerceArgsFromSchema(
	args: Record<string, unknown>,
	inputSchema: Tool["inputSchema"] | undefined,
): Record<string, unknown> {
	if (!inputSchema || typeof inputSchema !== "object") return args;
	const schema = inputSchema as { properties?: Record<string, PropSchema> };
	const props = schema.properties;
	if (!props) return args;

	const coerced: Record<string, unknown> = { ...args };
	for (const [key, value] of Object.entries(coerced)) {
		if (typeof value !== "string" && !isFlagValueList(value)) continue;
		if (!Object.hasOwn(props, key)) continue;
		const propSchema = props[key];
		if (!propSchema) continue;
		coerced[key] =
			typeof value === "string"
				? coerceStringValue(value, propSchema)
				: coerceRepeatedValues(value, propSchema);
	}
	return coerced;
}
