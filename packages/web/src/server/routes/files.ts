import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
	findFileById,
	findFileByIdActive,
	findFileByPathActive,
	findFileIdByPathActive,
	getHostMetaHostName,
	getSiteId,
	insertRow,
	listFilesActiveByCreatedDesc,
} from "@bound/core";
import {
	type AgentFile,
	isInlineSafeMediaType,
	MAX_FILE_STORAGE_BYTES,
	mediaTypeFromPath,
} from "@bound/shared";
import { validateAttachment } from "@bound/shared/attachment-media";
import { Hono } from "hono";
import { traceApiStep } from "../lib/api-tracing";

/** MIME type prefixes and exact types considered text (not binary). */
const TEXT_MIME_PREFIXES = ["text/"];
const TEXT_MIME_EXACT = new Set([
	"application/json",
	"application/xml",
	"application/javascript",
	"application/typescript",
	"application/xhtml+xml",
	"application/x-yaml",
	"application/x-sh",
	"application/graphql",
]);

/** File extension to MIME type mapping. */
const EXTENSION_MIME_MAP: Record<string, string> = {
	".txt": "text/plain",
	".md": "text/markdown",
	".json": "application/json",
	".xml": "application/xml",
	".html": "text/html",
	".htm": "text/html",
	".css": "text/css",
	".js": "application/javascript",
	".ts": "application/typescript",
	".jsx": "application/javascript",
	".tsx": "application/typescript",
	".py": "text/x-python",
	".sh": "application/x-sh",
	".bash": "application/x-sh",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".zip": "application/zip",
	".tar": "application/x-tar",
	".gz": "application/gzip",
	".csv": "text/csv",
	".yaml": "application/x-yaml",
	".yml": "application/x-yaml",
};

function isTextMime(mimeType: string): boolean {
	const base = mimeType.split(";")[0].trim().toLowerCase();
	return TEXT_MIME_PREFIXES.some((p) => base.startsWith(p)) || TEXT_MIME_EXACT.has(base);
}

/**
 * Detect MIME type from file extension.
 * Returns the mapped MIME type or "application/octet-stream" as default.
 */
export function detectMimeType(path: string): string {
	const ext = path.substring(path.lastIndexOf(".")).toLowerCase();
	return EXTENSION_MIME_MAP[ext] || mediaTypeFromPath(path) || "application/octet-stream";
}

/**
 * Parse a single-range `Range: bytes=…` header against a body of `size`
 * bytes. Returns the inclusive byte span, `"unsatisfiable"` for a range
 * outside the body, or null when the header is absent, malformed (including a
 * reversed `bytes=5-3`), or not a single byte range — the caller then serves
 * the whole body (RFC 9110 §14.2).
 */
export function parseByteRange(
	header: string | undefined,
	size: number,
): { start: number; end: number } | "unsatisfiable" | null {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const [, rawStart, rawEnd] = match;
	if (rawStart === "" && rawEnd === "") return null;
	let start: number;
	let end: number;
	if (rawStart === "") {
		// Suffix range: the last N bytes.
		const suffix = Number(rawEnd);
		if (suffix === 0) return "unsatisfiable";
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(rawStart);
		if (rawEnd !== "" && Number(rawEnd) < start) return null;
		end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
	}
	if (start >= size || start > end) return "unsatisfiable";
	return { start, end };
}

/**
 * Get filename from a path.
 */
function getFilename(path: string): string {
	return path.substring(path.lastIndexOf("/") + 1);
}

/**
 * Store an uploaded file in the `files` table via the change-log outbox pattern.
 * Returns the new file ID.
 */
export async function storeFile(
	db: Database,
	siteId: string,
	opts: {
		name: string;
		mimeType: string;
		data: ArrayBuffer;
		createdBy: string;
		hostOrigin: string;
	},
): Promise<string> {
	const now = new Date().toISOString();
	// Sanitize filename: whitelist alphanumeric, dots, hyphens, underscores; strip leading dots/underscores
	const safeName = opts.name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^[._]+/, "") || "unnamed";

	// #159: fold a short content hash into the filename before the extension.
	// Distinct content under the same name no longer collides, and re-uploading
	// identical content resolves to the same path — so it can no-op to the
	// existing row instead of failing (a path match means the bytes are equal).
	const shortHash = (data: Buffer | string) =>
		createHash("sha256").update(data).digest("hex").slice(0, 12);
	const hash = shortHash(Buffer.from(opts.data));
	const dotIdx = safeName.lastIndexOf(".");
	const stem = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
	const ext = dotIdx > 0 ? safeName.slice(dotIdx) : "";
	const uploadPath = (tag: string) => `/home/user/uploads/${stem}.${tag}${ext}`;

	// #865: an upload belongs to one user. When another user holds the plain
	// path, add a hash of this user's id, kept apart from the content hash. Reuse
	// a row only for its own owner, whichever path it is at.
	let filePath = uploadPath(`${hash}-${randomUUID()}`);
	for (const tag of [hash, `${hash}-${shortHash(opts.createdBy)}`]) {
		const existing = findFileIdByPathActive(db, uploadPath(tag));
		if (existing?.created_by === opts.createdBy) return existing.id;
		if (!existing) {
			filePath = uploadPath(tag);
			break;
		}
	}

	const fileId = randomUUID();
	const binary = !isTextMime(opts.mimeType);
	const sizeBytes = opts.data.byteLength;
	const content = binary
		? Buffer.from(opts.data).toString("base64")
		: new TextDecoder().decode(opts.data);

	insertRow(
		db,
		"files",
		{
			id: fileId,
			path: filePath,
			content,
			is_binary: binary ? 1 : 0,
			size_bytes: sizeBytes,
			created_at: now,
			modified_at: now,
			deleted: 0,
			created_by: opts.createdBy,
			host_origin: opts.hostOrigin,
		},
		siteId,
	);

	return fileId;
}

/**
 * The web API has no per-user sign-in: every request acts as this host's
 * operator, who may read any user's files and unowned ones (#865).
 */
export function createFilesRoutes(db: Database, operatorUserId = "default_web_user") {
	const app = new Hono()

		.get("/", (c) => {
			try {
				const files = traceApiStep("web.api.files.list", () => listFilesActiveByCreatedDesc(db));

				// Strip content field from each file in response
				const filesWithoutContent = files.map((file) => {
					const { content: _, ...fileWithoutContent } = file;
					return fileWithoutContent;
				});

				return c.json(filesWithoutContent);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to list files",
						details: message,
					},
					500,
				);
			}
		})

		.get("/download", (c) => {
			try {
				const filePath = c.req.query("path");
				const fileId = c.req.query("id");

				if (!filePath && !fileId) {
					return c.json({ error: "Missing required query parameter: path or id" }, 400);
				}

				let file: AgentFile | null;
				if (fileId) {
					file = findFileByIdActive(db, fileId);
				} else {
					file = findFileByPathActive(db, filePath as string);
				}

				if (!file) {
					return c.json(
						{
							error: "File not found",
						},
						404,
					);
				}

				if (file.content === null) {
					return c.json(
						{
							error: "File content not available",
						},
						404,
					);
				}

				const mimeType = detectMimeType(file.path);
				const filename = getFilename(file.path);

				const bytes =
					file.is_binary === 1
						? Buffer.from(file.content, "base64")
						: Buffer.from(file.content, "utf8");

				// Sanitize filename for Content-Disposition header to prevent injection
				const safeFilename = filename.replace(/["\\\r\n]/g, "_");
				// Images (not SVG), audio, and video render in place (#458); every
				// other type, SVG and HTML included, downloads, so a stored file can
				// never run script on this origin.
				const disposition = isInlineSafeMediaType(mimeType) ? "inline" : "attachment";
				const headers: Record<string, string> = {
					"Content-Type": mimeType,
					"Content-Disposition": `${disposition}; filename="${safeFilename}"`,
					"X-Content-Type-Options": "nosniff",
					"Accept-Ranges": "bytes",
				};

				// Media elements seek (and Safari plays video at all) through
				// byte-range requests.
				const range = parseByteRange(c.req.header("range"), bytes.byteLength);
				if (range === "unsatisfiable") {
					return new Response(null, {
						status: 416,
						headers: { ...headers, "Content-Range": `bytes */${bytes.byteLength}` },
					});
				}
				if (range) {
					const slice = bytes.subarray(range.start, range.end + 1);
					return new Response(new Blob([slice]), {
						status: 206,
						headers: {
							...headers,
							"Content-Range": `bytes ${range.start}-${range.end}/${bytes.byteLength}`,
							"Content-Length": String(slice.byteLength),
						},
					});
				}

				return new Response(new Blob([bytes]), { headers });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to download file",
						details: message,
					},
					500,
				);
			}
		})

		.get("/*", (c) => {
			// Hono's routing path is already partially decoded. Decode the raw
			// path once so a literal %41 remains %41 and encoded #/? stay in the name.
			const target = c.req.url.split(/[?#]/, 1)[0].replace(/^[^:]+:\/\/[^/]*/, "");
			let path: string;
			try {
				path = decodeURIComponent(target).replace(/^\/api\/files\/?/, "") || "/";
			} catch {
				return c.json({ error: "Invalid request path" }, 400);
			}
			try {
				const file = findFileByPathActive(db, path);

				if (!file) {
					return c.json(
						{
							error: "File not found",
						},
						404,
					);
				}

				return c.json(file);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get file",
						details: message,
					},
					500,
				);
			}
		})

		.post("/upload", async (c) => {
			try {
				const formData = await c.req.formData();
				const file = formData.get("file");

				if (!file || !(file instanceof File)) {
					return c.json(
						{
							error: "Invalid request body",
							details: "file field is required",
						},
						400,
					);
				}

				if (file.size > MAX_FILE_STORAGE_BYTES) {
					return c.json(
						{
							error: "File too large",
							details: `Maximum file size is ${MAX_FILE_STORAGE_BYTES / (1024 * 1024)}MB`,
						},
						413,
					);
				}

				// #486: video uploads must use a container the web UI can play and
				// stay under the video cap; other files only face the storage cap.
				const attachment = validateAttachment({
					name: file.name,
					type: file.type,
					size: file.size,
				});
				if (!attachment.ok) {
					const tooLarge = attachment.reason.includes("larger than");
					return c.json(
						{
							error: tooLarge ? "File too large" : "Unsupported media type",
							details: attachment.reason,
						},
						tooLarge ? 413 : 415,
					);
				}

				const siteId = getSiteId(db);
				const fileId = await storeFile(db, siteId, {
					name: file.name,
					mimeType:
						attachment.kind === "video"
							? attachment.mediaType
							: file.type || "application/octet-stream",
					data: await file.arrayBuffer(),
					createdBy: operatorUserId,
					hostOrigin: getHostMetaHostName(db) ?? siteId,
				});

				const result = findFileById(db, fileId) as AgentFile;

				return c.json(result, 201);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to upload file",
						details: message,
					},
					500,
				);
			}
		});

	return app;
}
