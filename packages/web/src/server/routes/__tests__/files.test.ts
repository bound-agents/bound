import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { createFilesRoutes, detectMimeType, parseByteRange, storeFile } from "../files";

function buf(s: string): ArrayBuffer {
	return new TextEncoder().encode(s).buffer as ArrayBuffer;
}

describe("storeFile — content-hash dedup (#159)", () => {
	let db: Database;
	const siteId = "test-site";
	const base = {
		mimeType: "application/pdf",
		createdBy: "u",
		hostOrigin: "h",
	};

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	it("no-ops to the existing row when identical content is re-uploaded under the same name", async () => {
		const id1 = await storeFile(db, siteId, { ...base, name: "report.pdf", data: buf("hello") });
		const id2 = await storeFile(db, siteId, { ...base, name: "report.pdf", data: buf("hello") });
		expect(id2).toBe(id1);
		const rows = db.query("SELECT id FROM files WHERE deleted = 0").all();
		expect(rows.length).toBe(1);
	});

	it("creates distinct rows for the same name with different content", async () => {
		const id1 = await storeFile(db, siteId, { ...base, name: "report.pdf", data: buf("v1") });
		const id2 = await storeFile(db, siteId, { ...base, name: "report.pdf", data: buf("v2") });
		expect(id2).not.toBe(id1);
		const paths = (
			db.query("SELECT path FROM files WHERE deleted = 0").all() as { path: string }[]
		).map((r) => r.path);
		expect(new Set(paths).size).toBe(2);
	});

	it("inserts the content hash before the extension", async () => {
		const id = await storeFile(db, siteId, { ...base, name: "report.pdf", data: buf("hello") });
		const row = db.query("SELECT path FROM files WHERE id = ?").get(id) as { path: string };
		expect(row.path).toMatch(/\/home\/user\/uploads\/report\.[0-9a-f]+\.pdf$/);
	});

	it("handles extensionless names by appending the hash", async () => {
		const id = await storeFile(db, siteId, { ...base, name: "LICENSE", data: buf("x") });
		const row = db.query("SELECT path FROM files WHERE id = ?").get(id) as { path: string };
		expect(row.path).toMatch(/\/home\/user\/uploads\/LICENSE\.[0-9a-f]+$/);
	});

	it("gives each user their own row for identical uploads (#865)", async () => {
		const upload = (createdBy: string) =>
			storeFile(db, siteId, { ...base, createdBy, name: "report.pdf", data: buf("hello") });
		const alice = await upload("alice");
		const bob = await upload("bob");
		expect(bob).not.toBe(alice);
		expect(await upload("alice")).toBe(alice);
		expect(await upload("bob")).toBe(bob);
		const owner = db.query("SELECT created_by FROM files WHERE id = ?");
		expect(owner.get(alice)).toEqual({ created_by: "alice" });
		expect(owner.get(bob)).toEqual({ created_by: "bob" });
	});

	it("keeps bytes and user id apart, so no other pair shares an upload path (#865)", async () => {
		const upload = (createdBy: string, data: string) =>
			storeFile(db, siteId, { ...base, createdBy, name: "report.pdf", data: buf(data) });
		// Alice holds both plain paths, so the next two uploads also hash the user id.
		await upload("alice", "hello");
		await upload("alice", "hellox");
		const first = await upload("xbob", "hello");
		const second = await upload("bob", "hellox");
		expect(second).not.toBe(first);
		expect(db.query("SELECT content, created_by FROM files WHERE id = ?").get(second)).toEqual({
			content: Buffer.from("hellox").toString("base64"),
			created_by: "bob",
		});
	});

	it("never returns another user's row from the user-specific path (#865)", async () => {
		const upload = (createdBy: string) =>
			storeFile(db, siteId, { ...base, createdBy, name: "report.pdf", data: buf("hello") });
		await upload("alice");
		const taken = await upload("bob");
		db.run("UPDATE files SET created_by = 'carol' WHERE id = ?", [taken]);
		const bob = await upload("bob");
		expect(bob).not.toBe(taken);
		const owner = db.query("SELECT created_by FROM files WHERE id = ?");
		expect(owner.get(bob)).toEqual({ created_by: "bob" });
		expect(owner.get(taken)).toEqual({ created_by: "carol" });
	});
});

describe("files routes act as the host operator (#865)", () => {
	it("reads every user's files and unowned ones, and owns what it uploads", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES ('site_id', 's')").run();
		for (const owner of ["alice", "bob", null]) {
			db.run(
				"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, created_by) VALUES (?, ?, 'x', 1, 'n', 'n', ?)",
				[`f-${owner}`, `/home/user/.tool-results/${owner}.txt`, owner],
			);
		}
		const app = createFilesRoutes(db, "alice");
		expect(await (await app.request("/")).json()).toHaveLength(3);
		for (const id of ["f-alice", "f-bob", "f-null"]) {
			expect((await app.request(`/download?id=${id}`)).status).toBe(200);
		}
		const form = new FormData();
		form.append("file", new File(["hi"], "a.txt", { type: "text/plain" }));
		const res = await app.request("/upload", { method: "POST", body: form });
		expect(((await res.json()) as { created_by: string }).created_by).toBe("alice");
		db.close();
	});
});

describe("files routes", () => {
	let db: Database;
	const siteId = "test-site";
	let app: ReturnType<typeof createFilesRoutes>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
		app = createFilesRoutes(db);
	});

	describe("GET /", () => {
		it("lists files without their content field", async () => {
			await storeFile(db, siteId, {
				name: "a.txt",
				mimeType: "text/plain",
				data: new TextEncoder().encode("hi").buffer as ArrayBuffer,
				createdBy: "u",
				hostOrigin: "h",
			});
			const res = await app.request("/");
			expect(res.status).toBe(200);
			const body = (await res.json()) as Array<Record<string, unknown>>;
			expect(body).toHaveLength(1);
			expect(body[0]).not.toHaveProperty("content");
			expect(body[0].path).toContain("a.");
		});

		it("500s when the list query throws", async () => {
			db.close();
			const res = await app.request("/");
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to list files");
		});
	});

	describe("GET /download", () => {
		it("400s when neither path nor id is given", async () => {
			const res = await app.request("/download");
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("path or id");
		});

		it("downloads a text file by id with a sanitized filename", async () => {
			const id = await storeFile(db, siteId, {
				name: "notes.txt",
				mimeType: "text/plain",
				data: new TextEncoder().encode("body text").buffer as ArrayBuffer,
				createdBy: "u",
				hostOrigin: "h",
			});
			const res = await app.request(`/download?id=${id}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Disposition")).toContain("attachment");
			expect(await res.text()).toBe("body text");
		});

		it("downloads a binary file by path decoded from base64", async () => {
			const bytes = new Uint8Array([0, 255, 65]);
			const id = await storeFile(db, siteId, {
				name: "blob.bin",
				mimeType: "application/octet-stream",
				data: bytes.buffer as ArrayBuffer,
				createdBy: "u",
				hostOrigin: "h",
			});
			const row = db.query("SELECT path FROM files WHERE id = ?").get(id) as { path: string };
			const res = await app.request(`/download?path=${encodeURIComponent(row.path)}`);
			expect(res.status).toBe(200);
			const out = new Uint8Array(await res.arrayBuffer());
			expect([...out]).toEqual([0, 255, 65]);
		});

		async function storeMedia(name: string, mimeType: string, bytes: Uint8Array): Promise<string> {
			return storeFile(db, siteId, {
				name,
				mimeType,
				data: bytes.buffer as ArrayBuffer,
				createdBy: "u",
				hostOrigin: "h",
			});
		}

		it.each([
			["clip.mp4", "video/mp4"],
			["song.mp3", "audio/mpeg"],
			["photo.webp", "image/webp"],
			["chart.png", "image/png"],
		])("serves %s inline as %s with nosniff (#458)", async (name, type) => {
			const id = await storeMedia(name, "application/octet-stream", new Uint8Array([1, 2, 3]));
			const res = await app.request(`/download?id=${id}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(type);
			expect(res.headers.get("Content-Disposition")).toStartWith("inline;");
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		});

		it.each([["vector.svg"], ["page.html"]])(
			"keeps %s an attachment so it cannot run script on this origin",
			async (name) => {
				const id = await storeMedia(name, "text/plain", new TextEncoder().encode("<x/>"));
				const res = await app.request(`/download?id=${id}`);
				expect(res.headers.get("Content-Disposition")).toStartWith("attachment;");
				expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			},
		);

		it("answers a byte range with 206 and the requested slice", async () => {
			const id = await storeMedia(
				"clip.mp4",
				"video/mp4",
				new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
			);
			const res = await app.request(`/download?id=${id}`, { headers: { Range: "bytes=2-4" } });
			expect(res.status).toBe(206);
			expect(res.headers.get("Content-Range")).toBe("bytes 2-4/8");
			expect(res.headers.get("Content-Length")).toBe("3");
			expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([2, 3, 4]);
		});

		it("answers an open-ended and a suffix range", async () => {
			const id = await storeMedia("song.mp3", "audio/mpeg", new Uint8Array([0, 1, 2, 3, 4, 5]));
			const open = await app.request(`/download?id=${id}`, { headers: { Range: "bytes=4-" } });
			expect([...new Uint8Array(await open.arrayBuffer())]).toEqual([4, 5]);
			const suffix = await app.request(`/download?id=${id}`, { headers: { Range: "bytes=-2" } });
			expect(suffix.headers.get("Content-Range")).toBe("bytes 4-5/6");
		});

		it("416s an unsatisfiable range", async () => {
			const id = await storeMedia("song.mp3", "audio/mpeg", new Uint8Array([0, 1, 2]));
			const res = await app.request(`/download?id=${id}`, { headers: { Range: "bytes=10-20" } });
			expect(res.status).toBe(416);
			expect(res.headers.get("Content-Range")).toBe("bytes */3");
		});

		it("404s an unknown file", async () => {
			const res = await app.request("/download?id=nope");
			expect(res.status).toBe(404);
			expect((await res.json()).error).toBe("File not found");
		});
	});

	describe("GET /* (by path)", () => {
		it("returns the full file row including content", async () => {
			const id = await storeFile(db, siteId, {
				name: "doc.md",
				mimeType: "text/markdown",
				data: new TextEncoder().encode("# hi").buffer as ArrayBuffer,
				createdBy: "u",
				hostOrigin: "h",
			});
			const row = db.query("SELECT path FROM files WHERE id = ?").get(id) as { path: string };
			const res = await app.request(row.path);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { content: string };
			expect(body.content).toBe("# hi");
		});

		it("404s an unknown path", async () => {
			const res = await app.request("/home/user/nope.txt");
			expect(res.status).toBe(404);
			expect((await res.json()).error).toBe("File not found");
		});
	});

	describe("POST /upload", () => {
		it("stores an uploaded file and returns 201", async () => {
			const form = new FormData();
			form.set("file", new File(["uploaded"], "up.txt", { type: "text/plain" }));
			const res = await app.request("/upload", { method: "POST", body: form });
			expect(res.status).toBe(201);
			const body = (await res.json()) as { id: string; path: string };
			expect(body.id).toBeDefined();
			expect(body.path).toContain("up.");
		});

		it("accepts a supported video upload and stores it as binary (#486)", async () => {
			const form = new FormData();
			const mp4 = new Uint8Array([0, 0, 0, 0x20, ...new TextEncoder().encode("ftypisom"), 0, 0]);
			form.set("file", new File([mp4], "clip.mp4", { type: "video/mp4" }));
			const res = await app.request("/upload", { method: "POST", body: form });
			expect(res.status).toBe(201);
			const body = (await res.json()) as { id: string; path: string; is_binary: number };
			expect(body.path).toMatch(/clip\.[0-9a-f]+\.mp4$/);
			expect(body.is_binary).toBe(1);
			const dl = await app.request(`/download?id=${body.id}`);
			expect(dl.headers.get("Content-Type")).toBe("video/mp4");
			expect(dl.headers.get("Content-Disposition")).toStartWith("inline");
		});

		it("415s an unsupported video type (#486)", async () => {
			const form = new FormData();
			form.set("file", new File(["x"], "clip.mkv", { type: "video/x-matroska" }));
			const res = await app.request("/upload", { method: "POST", body: form });
			expect(res.status).toBe(415);
			const body = (await res.json()) as { error: string; details: string };
			expect(body.error).toBe("Unsupported media type");
			expect(body.details).toContain("unsupported video type");
			expect(db.query("SELECT id FROM files").all()).toHaveLength(0);
		});

		it("accepts a .ts source file upload (#486 regression)", async () => {
			// Bun re-infers a multipart part's type from its filename (`foo.ts` →
			// text/javascript), so the video/mp2t browser label is covered in the
			// shared validateAttachment tests rather than here.
			for (const type of ["", "text/typescript", "video/mp2t"]) {
				const form = new FormData();
				form.set("file", new File(["export const x = 1;\n"], "foo.ts", { type }));
				const res = await app.request("/upload", { method: "POST", body: form });
				expect(res.status).toBe(201);
				const body = (await res.json()) as { path: string };
				expect(body.path).toMatch(/foo\.[0-9a-f]+\.ts$/);
			}
		});

		it("400s a request with no file field", async () => {
			const res = await app.request("/upload", { method: "POST", body: new FormData() });
			expect(res.status).toBe(400);
			expect((await res.json()).error).toBe("Invalid request body");
		});

		describe("error and edge paths", () => {
			it("download 404s when a file row has null content", async () => {
				// Seed a file row directly with content = null (a tombstoned/offloaded row).
				const now = "2026-07-04T00:00:00.000Z";
				db.prepare(
					`INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, created_by, host_origin, deleted)
				 VALUES (?, ?, NULL, 0, 0, ?, ?, ?, ?, 0)`,
				).run("f-null", "/home/user/uploads/empty.txt", now, now, "u", "h");
				const res = await app.request("/download?id=f-null");
				expect(res.status).toBe(404);
				expect((await res.json()).error).toBe("File content not available");
			});

			// NOTE: the file-too-large 413 branch (files.ts upload size gate) is not
			// covered here — Hono's c.req.formData() reconstructs the multipart body, so a
			// stubbed oversized File.size does not survive to the handler, and allocating
			// a real >50MB body is wasteful. The branch is a simple `if (size > cap)`
			// guard; function coverage already clears 90% without it.

			it("download 500s when the lookup throws", async () => {
				db.close();
				const res = await app.request("/download?id=any");
				expect(res.status).toBe(500);
				expect((await res.json()).error).toBe("Failed to download file");
			});

			it("GET /* 500s when the lookup throws", async () => {
				db.close();
				const res = await app.request("/home/user/anything.txt");
				expect(res.status).toBe(500);
				expect((await res.json()).error).toBe("Failed to get file");
			});

			it("upload 500s when storage throws", async () => {
				db.close();
				const form = new FormData();
				form.set("file", new File(["x"], "x.txt", { type: "text/plain" }));
				const res = await app.request("/upload", { method: "POST", body: form });
				expect(res.status).toBe(500);
				expect((await res.json()).error).toBe("Failed to upload file");
			});
		});
	});
});

describe("detectMimeType (#458)", () => {
	it("keeps the explicit map and falls back to the shared media map", () => {
		expect(detectMimeType("a/b.json")).toBe("application/json");
		expect(detectMimeType("shown-media/x/clip.webm")).toBe("video/webm");
		expect(detectMimeType("shown-media/x/voice.flac")).toBe("audio/flac");
		expect(detectMimeType("mcp-resource/abc")).toBe("application/octet-stream");
	});
});

describe("parseByteRange", () => {
	it("parses single ranges and clamps the end", () => {
		expect(parseByteRange("bytes=0-0", 10)).toEqual({ start: 0, end: 0 });
		expect(parseByteRange("bytes=5-99", 10)).toEqual({ start: 5, end: 9 });
		expect(parseByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
		expect(parseByteRange("bytes=-30", 10)).toEqual({ start: 0, end: 9 });
	});

	it("ignores absent, multi-range, and non-byte headers", () => {
		expect(parseByteRange(undefined, 10)).toBeNull();
		expect(parseByteRange("bytes=0-1,4-5", 10)).toBeNull();
		expect(parseByteRange("items=0-1", 10)).toBeNull();
		expect(parseByteRange("bytes=-", 10)).toBeNull();
	});

	it("ignores reversed ranges so the caller serves 200 (RFC 9110)", () => {
		expect(parseByteRange("bytes=5-3", 10)).toBeNull();
		expect(parseByteRange("bytes=5-2", 10)).toBeNull();
	});

	it("flags ranges outside the body", () => {
		expect(parseByteRange("bytes=10-", 10)).toBe("unsatisfiable");
		expect(parseByteRange("bytes=-0", 10)).toBe("unsatisfiable");
	});
});
