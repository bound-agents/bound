// Web-UI OAuth provider login wiring (#329). Builds the `oauthProviders`
// dependency the web router's `/api/oauth/providers` routes use: the live list
// of declared backends (with token store paths resolved exactly as
// `toRouterConfig` resolves them) and the post-login hook that makes the
// running backend pick the new tokens up.

import type { ModelRouter } from "@bound/llm";
import { resolveTokenStorePath } from "@bound/llm";
import type { ModelBackendsConfig } from "@bound/shared";

export interface OAuthProvidersWiringOptions {
	/** Live getter: SIGHUP reassigns `appContext.config.modelBackends` in place. */
	getModelBackends: () => Pick<ModelBackendsConfig, "backends">;
	modelRouter: Pick<ModelRouter, "listAllBackendIds" | "tryGetBackend">;
	configDir: string;
	/**
	 * Rebuild the router from the current model_backends config. Used when the
	 * signed-in backend has no live instance (it had no tokens at boot, so its
	 * construction failed and it was never registered).
	 */
	reloadModelBackends?: () => Promise<void>;
}

export interface OAuthProvidersWiring {
	listBackends: () => Array<{ id: string; provider: string; tokenStorePath?: string }>;
	onTokensSaved: (backendId: string) => Promise<boolean>;
}

/**
 * Router ids owned by declared backend `id`: the id itself (concrete backend
 * or namespace placeholder) plus namespace expansions `${id}-<model>`, minus
 * any expansion a longer declared id claims (`ns` vs `ns-2`).
 */
export function routerIdsForBackend(
	id: string,
	routerIds: string[],
	declaredIds: string[],
): string[] {
	const longer = declaredIds.filter((d) => d !== id && d.startsWith(`${id}-`));
	return routerIds.filter((rid) => {
		if (rid === id) return true;
		if (!rid.startsWith(`${id}-`)) return false;
		return !longer.some((d) => rid === d || rid.startsWith(`${d}-`));
	});
}

export function createOAuthProvidersWiring(
	opts: OAuthProvidersWiringOptions,
): OAuthProvidersWiring {
	return {
		listBackends: () =>
			opts.getModelBackends().backends.map((b) => ({
				id: b.id,
				provider: b.provider,
				...((b.provider === "chatgpt-oauth" || b.provider === "github-copilot") && {
					tokenStorePath: resolveTokenStorePath(opts.configDir, b.provider, b.token_store_path),
				}),
			})),
		onTokensSaved: async (backendId) => {
			const declared = opts.getModelBackends().backends.map((b) => b.id);
			const ids = routerIdsForBackend(backendId, opts.modelRouter.listAllBackendIds(), declared);
			// Every instance over one store shares one token manager, so one
			// refreshAuth() reaches them all; a second call would rotate again.
			for (const id of ids) {
				const backend = opts.modelRouter.tryGetBackend(id);
				if (backend?.refreshAuth) return backend.refreshAuth();
			}
			if (!opts.reloadModelBackends) return false;
			await opts.reloadModelBackends();
			return true;
		},
	};
}
