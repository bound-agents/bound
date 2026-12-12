import { posix } from "node:path";
import type { MountableFs } from "@bound/sandbox";
import { Hono } from "hono";

/**
 * Routes for direct read/write access to the sandbox cluster filesystem at
 * arbitrary paths. Used by `boundless_copy` to bridge the host filesystem
 * (where the boundless TUI runs) and the bound runtime sandbox without
 * round-tripping bytes through the LLM context window.
 *
 * The cluster FS is the sandbox's virtual `MountableFs`, distinct from
 * the synced `files` table that `/api/files` exposes — those are an
 * end-of-loop snapshot of selected paths, while these endpoints hit the
 * live sandbox. Bytes are passed as raw octet-stream bodies and stored in
 * the VFS as the exact same bytes (no string re-encoding in either direction).
 *
 * Security: relies on the same Host-header DNS-rebinding protection as
 * the rest of `/api/*`. No additional auth — the boundless TUI is the
 * intended caller.
 */
export function createSandboxRoutes(clusterFs: MountableFs | null) {
	function validateSandboxPath(path: string): { ok: true } | { ok: false; error: string } {
		if (!path.startsWith("/")) {
			return { ok: false, error: "Path must be absolute" };
		}
		if (path.includes("\0")) {
			return { ok: false, error: "Path contains an invalid byte" };
		}
		if (posix.normalize(path) !== path) {
			return { ok: false, error: "Path must be normalized" };
		}
		return { ok: true };
	}
	const app = new Hono()

		.get("/file", async (c) => {
			if (!clusterFs) {
				return c.json({ error: "Sandbox filesystem not available" }, 503);
			}
			const path = c.req.query("path");
			if (!path) {
				return c.json({ error: "Missing required query parameter: path" }, 400);
			}
			const pathValidation = validateSandboxPath(path);
			if (!pathValidation.ok) {
				return c.json({ error: pathValidation.error }, 400);
			}

			try {
				// Raw stored bytes: a text decode would mangle binary content.
				const buf = Buffer.from(await clusterFs.readFileBuffer(path));
				return new Response(buf, {
					status: 200,
					headers: {
						"Content-Type": "application/octet-stream",
						"Content-Length": String(buf.byteLength),
					},
				});
			} catch (err) {
				const e = err as Error & { code?: string };
				const msg = e.message || String(err);
				if (e.code === "ENOENT" || msg.startsWith("ENOENT:")) {
					return c.json({ error: `File not found: ${path}` }, 404);
				}
				if (e.code === "EISDIR" || msg.startsWith("EISDIR:")) {
					return c.json({ error: `Path is a directory: ${path}` }, 400);
				}
				return c.json({ error: "Failed to read sandbox file", details: msg }, 500);
			}
		})

		.put("/file", async (c) => {
			if (!clusterFs) {
				return c.json({ error: "Sandbox filesystem not available" }, 503);
			}
			const path = c.req.query("path");
			if (!path) {
				return c.json({ error: "Missing required query parameter: path" }, 400);
			}
			const pathValidation = validateSandboxPath(path);
			if (!pathValidation.ok) {
				return c.json({ error: pathValidation.error }, 400);
			}

			try {
				const arrayBuffer = await c.req.arrayBuffer();
				await clusterFs.writeFile(path, new Uint8Array(arrayBuffer));
				return c.json({ bytes: arrayBuffer.byteLength });
			} catch (err) {
				const e = err as Error & { code?: string };
				const msg = e.message || String(err);
				if (e.code === "EISDIR" || msg.startsWith("EISDIR:")) {
					return c.json({ error: `Path is a directory: ${path}` }, 400);
				}
				return c.json({ error: "Failed to write sandbox file", details: msg }, 500);
			}
		})

		// Removes a satellite → satellite copy's staging file (#547) once the
		// target satellite holds the bytes. Regular files only.
		.delete("/file", async (c) => {
			if (!clusterFs) {
				return c.json({ error: "Sandbox filesystem not available" }, 503);
			}
			const path = c.req.query("path");
			if (!path) {
				return c.json({ error: "Missing required query parameter: path" }, 400);
			}
			const pathValidation = validateSandboxPath(path);
			if (!pathValidation.ok) {
				return c.json({ error: pathValidation.error }, 400);
			}
			try {
				await clusterFs.rm(path);
				return c.json({ deleted: path });
			} catch (err) {
				const e = err as Error & { code?: string };
				const msg = e.message || String(err);
				if (e.code === "ENOENT" || msg.startsWith("ENOENT:")) {
					return c.json({ error: `File not found: ${path}` }, 404);
				}
				if (e.code === "EISDIR" || msg.startsWith("EISDIR:")) {
					return c.json({ error: `Path is a directory: ${path}` }, 400);
				}
				return c.json({ error: "Failed to delete sandbox file", details: msg }, 500);
			}
		});

	return app;
}
