import { describe, expect, it } from "bun:test";
import type { MountableFs } from "@bound/sandbox";
import { createSandboxRoutes } from "../sandbox";

// createSandboxRoutes bridges raw octet-stream bodies to a sandbox
// MountableFs, storing and returning exact bytes. These tests drive
// every branch — the null-fs 503, path validation, the binary round-trip, and
// the ENOENT/EISDIR/generic error mapping — with a minimal fake FS.

type FsError = Error & { code?: string };

/** A MountableFs stub whose readFileBuffer/writeFile are caller-controlled. */
function fakeFs(
	impl: Partial<{
		readFileBuffer: (path: string) => Promise<Uint8Array>;
		writeFile: (path: string, content: Uint8Array) => Promise<void>;
		rm: (path: string) => Promise<void>;
	}> = {},
): MountableFs {
	return {
		readFileBuffer: impl.readFileBuffer ?? (async () => new Uint8Array()),
		writeFile: impl.writeFile ?? (async () => {}),
		rm: impl.rm ?? (async () => {}),
	} as unknown as MountableFs;
}

describe("sandbox routes — DELETE /file (#547 staging cleanup)", () => {
	const del = (app: ReturnType<typeof createSandboxRoutes>, path: string) =>
		app.request(`/file?path=${encodeURIComponent(path)}`, { method: "DELETE" });

	it("returns 503 without a cluster filesystem and 400 for a bad path", async () => {
		expect((await del(createSandboxRoutes(null), "/tmp/x")).status).toBe(503);
		expect((await del(createSandboxRoutes(fakeFs()), "tmp/x")).status).toBe(400);
		expect(
			(await createSandboxRoutes(fakeFs()).request("/file", { method: "DELETE" })).status,
		).toBe(400);
	});

	it("removes the file and maps ENOENT/EISDIR/other errors", async () => {
		const removed: string[] = [];
		const ok = await del(
			createSandboxRoutes(fakeFs({ rm: async (p) => void removed.push(p) })),
			"/tmp/.boundless-transfer/a",
		);
		expect(ok.status).toBe(200);
		expect(removed).toEqual(["/tmp/.boundless-transfer/a"]);
		const failing = (err: FsError) =>
			createSandboxRoutes(
				fakeFs({
					rm: async () => {
						throw err;
					},
				}),
			);
		expect(
			(await del(failing(Object.assign(new Error("gone"), { code: "ENOENT" })), "/a")).status,
		).toBe(404);
		expect((await del(failing(new Error("EISDIR: dir")), "/a")).status).toBe(400);
		expect((await del(failing(new Error("boom")), "/a")).status).toBe(500);
	});
});

describe("sandbox routes — GET /file", () => {
	it("returns 503 when no cluster filesystem is wired", async () => {
		const app = createSandboxRoutes(null);
		const res = await app.request("/file?path=/a.txt");
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "Sandbox filesystem not available" });
	});

	it("rejects a missing path query with 400", async () => {
		const app = createSandboxRoutes(fakeFs());
		const res = await app.request("/file");
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("Missing required query parameter");
	});

	it("rejects a relative path", async () => {
		const app = createSandboxRoutes(fakeFs());
		const res = await app.request("/file?path=relative/path");
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe("Path must be absolute");
	});

	it("rejects an unnormalized path with a traversal segment", async () => {
		const app = createSandboxRoutes(fakeFs());
		const res = await app.request(`/file?path=${encodeURIComponent("/a/../b")}`);
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe("Path must be normalized");
	});

	it("returns the file bytes as octet-stream on success", async () => {
		// High bytes must reach the wire unchanged, not as UTF-8 sequences.
		const stored = new Uint8Array([0x00, 0xff, 0x41]);
		const app = createSandboxRoutes(fakeFs({ readFileBuffer: async () => stored }));
		const res = await app.request("/file?path=/bin.dat");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(res.headers.get("Content-Length")).toBe("3");
		const bytes = new Uint8Array(await res.arrayBuffer());
		expect([...bytes]).toEqual([0x00, 0xff, 0x41]);
	});

	it("maps an ENOENT read to 404", async () => {
		const err: FsError = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
		const app = createSandboxRoutes(
			fakeFs({
				readFileBuffer: async () => {
					throw err;
				},
			}),
		);
		const res = await app.request("/file?path=/missing.txt");
		expect(res.status).toBe(404);
		expect((await res.json()).error).toContain("File not found: /missing.txt");
	});

	it("maps an EISDIR read (via message prefix) to 400", async () => {
		const app = createSandboxRoutes(
			fakeFs({
				readFileBuffer: async () => {
					throw new Error("EISDIR: illegal operation on a directory");
				},
			}),
		);
		const res = await app.request("/file?path=/adir");
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("Path is a directory: /adir");
	});

	it("maps an unexpected read error to 500 with details", async () => {
		const app = createSandboxRoutes(
			fakeFs({
				readFileBuffer: async () => {
					throw new Error("disk melted");
				},
			}),
		);
		const res = await app.request("/file?path=/x.txt");
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.error).toBe("Failed to read sandbox file");
		expect(body.details).toBe("disk melted");
	});
});

describe("sandbox routes — PUT /file", () => {
	it("returns 503 when no cluster filesystem is wired", async () => {
		const app = createSandboxRoutes(null);
		const res = await app.request("/file?path=/a.txt", {
			method: "PUT",
			body: new Uint8Array([1, 2, 3]),
		});
		expect(res.status).toBe(503);
	});

	it("rejects a missing path query with 400", async () => {
		const app = createSandboxRoutes(fakeFs());
		const res = await app.request("/file", { method: "PUT", body: new Uint8Array([1]) });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("Missing required query parameter");
	});

	it("rejects an invalid (unnormalized) path", async () => {
		const app = createSandboxRoutes(fakeFs());
		const res = await app.request(`/file?path=${encodeURIComponent("/a/./b")}`, {
			method: "PUT",
			body: new Uint8Array([1]),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe("Path must be normalized");
	});

	it("writes the raw octets unchanged and reports the byte count", async () => {
		let writtenPath = "";
		let written = new Uint8Array();
		const app = createSandboxRoutes(
			fakeFs({
				writeFile: async (path, content) => {
					writtenPath = path;
					written = content;
				},
			}),
		);
		const payload = new Uint8Array([0x00, 0xff, 0x7f]);
		const res = await app.request("/file?path=/out.dat", { method: "PUT", body: payload });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ bytes: 3 });
		expect(writtenPath).toBe("/out.dat");
		expect([...written]).toEqual([0x00, 0xff, 0x7f]);
	});

	it("maps an EISDIR write to 400", async () => {
		const err: FsError = Object.assign(new Error("is a dir"), { code: "EISDIR" });
		const app = createSandboxRoutes(
			fakeFs({
				writeFile: async () => {
					throw err;
				},
			}),
		);
		const res = await app.request("/file?path=/adir", {
			method: "PUT",
			body: new Uint8Array([1]),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("Path is a directory: /adir");
	});

	it("maps an unexpected write error to 500 with details", async () => {
		const app = createSandboxRoutes(
			fakeFs({
				writeFile: async () => {
					throw new Error("quota exceeded");
				},
			}),
		);
		const res = await app.request("/file?path=/x.txt", {
			method: "PUT",
			body: new Uint8Array([1]),
		});
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.error).toBe("Failed to write sandbox file");
		expect(body.details).toBe("quota exceeded");
	});
});
