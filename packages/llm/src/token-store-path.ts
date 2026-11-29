import { isAbsolute, resolve } from "node:path";

/** OAuth providers whose credentials live in a bound-owned token store file. */
export type OAuthTokenStoreProvider = "chatgpt-oauth" | "github-copilot";

/** Default token store file name per provider, a sibling of the other config files. */
const DEFAULT_TOKEN_STORE_FILE: Record<OAuthTokenStoreProvider, string> = {
	"chatgpt-oauth": "chatgpt-auth.json",
	"github-copilot": "copilot-auth.json",
};

/**
 * Resolves an OAuth token store path. `bound login` (writer) and `bound start`
 * (reader) both call this so they agree on the file for any `--config-dir`:
 * an absolute `explicit` path is used as-is, a relative one resolves against
 * `configDir` (not the process cwd), and an omitted one falls back to
 * `<configDir>/chatgpt-auth.json` or `<configDir>/copilot-auth.json`.
 */
export function resolveTokenStorePath(
	configDir: string,
	provider: OAuthTokenStoreProvider,
	explicit?: string,
): string {
	if (explicit) return isAbsolute(explicit) ? explicit : resolve(configDir, explicit);
	return resolve(configDir, DEFAULT_TOKEN_STORE_FILE[provider]);
}
