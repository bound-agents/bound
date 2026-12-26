# Refusal request captures

`models.refusal_capture` is startup-scoped and off by default. The fetch tap holds
only the serialized body of the current physical request within an attempt-local
AsyncLocalStorage scope. It never reads headers. The backend wrapper captures only
provider refusals, including thrown refusal outcomes, and preserves the original
chunk or exception. Unsupported bodies and failed clones clear the held body;
capture and logging failures cannot replace the provider outcome. Raw exception
messages from storage are not logged because they can contain request bytes.

The LLM recorder receives a storage interface; it has no filesystem or database
dependency. The CLI store atomically inserts a body and a separate metadata row
through the files outbox under `/home/user/.refusal-captures/<site-id>/`. Text is
stored verbatim when UTF-8 round-trips; other bytes use the existing binary-files
base64 encoding. Ordinary VFS hydration restores the exact bytes. Because the live
filesystem is shared, another loop can hydrate captures after a loop's baseline.
`diffWorkspace` excludes creates and modifications under the capture root before
reading their payloads or applying persistence limits. This prevents batch overflow
and tombstone resurrection independently of hydration timing. Deletes remain in the
diff and are stored at end of run. The producer alone persists capture upserts.
New captures have one durable home, the replicated files store, with no host-local
mirror. Capture creation never writes a transcript message or adds a context pointer.
Explicit reads and the operator's unscoped `bms_search` can expose contents in tool transcripts.

The capture root is delete-only in the live filesystem. `createClusterFs` reserves it
in the `/home/user` `InMemoryFs`, which checks the symlink-resolved path in every
mutator and throws `EROFS` for a create, write, attribute change, link, copy in, or
move in, within or out, and for anything that would replace the root. Moves out are
refused because copy then `rm` does the same job without a rename. Hard links to a
capture are refused because they would share its bytes. `MountableFs` makes the same
check before a cross-mount copy or move starts. The sandbox file API uses this
filesystem directly; agent file tools use it through a per-caller view (see Ownership).

A guest works on an in-memory copy that is written back later, so refusing only at
write-back would report success to the program and could drop a moved file's source.
`unkernel/capture-mount.ts` therefore gives the guest kernel a guarded view of that
copy, for both `bms_bash` and web terminals.

Hydration writes captures through a host-only seed that is not on the filesystem's
public interface. It loads only `<root>/<host>/<file>` rows; any other row under the
root is skipped, so it cannot block startup hydration.

The filesystem records each capture removed from it. `diffWorkspaceAsync` reports that
removal even when the run's baseline predates the capture, and hydration does not
reload the capture while its row is still active. No content is compared, so identical
captures are independent. Exported copies have ordinary retention, not capture retention.

The removal record is in memory. If the daemon restarts before the run ends, the row is
still active, so startup hydration brings the capture back and it must be deleted again.
`DELETE /api/sandbox/file` changes only the live filesystem and reports success before
the deletion is stored; the next agent run to save its files on that host stores it.

The recorder accepts at most 1 MiB (1,048,576 bytes) per raw body and 64 KiB per
serialized metadata document. Larger captures are skipped whole, with a warning
containing only the size/limit, never body or metadata content. Nothing is
truncated. A 1 MiB text body expands at most 6x through frame JSON escaping.
Non-UTF-8 bytes instead incur 4/3 base64 expansion in the files row. The encrypted
binary frame adds 41 bytes. Both leave ample headroom below Bun's 16 MiB
WebSocket receive limit, including row/envelope overhead. This
prevents one capture entry from blocking the changelog stream. Attempt and site
IDs are bounded to 128 characters; metadata has its own limit so it cannot evade
the body bound.

Retention runs at startup, after writes, and every minute, independently of the
capture toggle. The originating host applies its age and count limits to its own
partition. Removing the configuration block restores the default retention policy
and disables new captures. Future-dated capture names are removed before applying
the count limit, so they cannot evict current captures. Cleanup clears current
file payloads and writes replicated tombstones. It also scrubs payloads from
already-tombstoned captures of every origin, including ordinary VFS deletions;
the scrub version is strictly later than the deletion so it wins LWW on peers.
The live filesystem drops known tombstoned capture paths, including peer-origin
deletions. Shutdown cancels the timer and drains cleanup before the DB closes.

`change_log` retains historical row images, including bodies from creation and
ordinary soft deletion. Capture retention does not rewrite these records. In
multi-host mode, normal pruning removes entries through the minimum confirmed
peer watermark; disconnected peers and recovery obligations can hold it back.
In single-host mode it keeps the newest 100,000 entries. Pruning runs in bounded
1,000-entry batches. There is no time-based guarantee: either case can retain a
body indefinitely. SQLite pages, WAL and backups have independent lifetimes;
clearing current payloads is not secure erasure.

Legacy private captures remain in their original host directory and are never
republished automatically. A cleanup-only adapter applies retention there even
when capture is disabled. It restricts POSIX modes and, on Windows, replaces the
complete DACL with a protected current-user-only grant and verifies the descriptor
on both the directory and each capture file. One PowerShell process per sweep
handles all paths, supplied as JSON on stdin, and continues after individual failures.
It refuses a linked directory, skips linked entries, and does not read request bodies.
A permission-change failure reports a content-free warning and does not prevent
retention or permission checks on the remaining files. Inference remains independent.
No new legacy files are written.

## Ownership

Captures are stored with `created_by = null`, and their directory is listed in
`USER_OWNED_FILE_PREFIXES` (#865). A scoped `query`, the `bms_*` file tools, and `show`
therefore hide them from every user, including the one whose request was refused; the
operator and system-owned work can read them. The executing host, model identity, and service account are not the
request's owner, so none is recorded as one. Showing a capture to the user who made
the request would require carrying that user's identity across the inference relay.

Any permitted user who can direct an agent can still reach every capture through
`bms_bash`, `bms` MCP servers, the document viewer, `boundless_copy`, web terminals, `/api/files`, and
`/api/sandbox/file`. For those paths the directory is not a permission boundary.
