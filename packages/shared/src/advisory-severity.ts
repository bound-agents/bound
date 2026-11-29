/**
 * Operator-facing severity of an advisory, derived from its `type` (#343).
 * `red` needs the operator; `yellow` is a friction entry the agent triages.
 * No column stores it: one shared mapping serves the count route, the
 * TopBar badges, and the AdvisoryView card accents.
 */
export type AdvisorySeverity = "red" | "yellow";

/** Map an advisory type to its severity. Unknown types default to `red`. */
export function advisorySeverity(type: string): AdvisorySeverity {
	return type === "friction" ? "yellow" : "red";
}
