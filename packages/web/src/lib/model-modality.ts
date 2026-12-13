type Modality = "chat" | "decision";

export function routeMatchesModality(route: { modality?: Modality }, modality: Modality): boolean {
	return (route.modality ?? "chat") === modality;
}

export const BUILT_IN_MODEL_ROLE_MODALITIES = {
	default: "chat",
	heavy: "chat",
	fast: "chat",
	decision: "decision",
} as const;

export function modelRoleModality(name: string): Modality | undefined {
	return Object.hasOwn(BUILT_IN_MODEL_ROLE_MODALITIES, name)
		? BUILT_IN_MODEL_ROLE_MODALITIES[name as keyof typeof BUILT_IN_MODEL_ROLE_MODALITIES]
		: undefined;
}
