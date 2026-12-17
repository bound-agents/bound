---
title: Manage skills
description: Import, inspect, activate, deactivate, delete, and restore reusable agent instructions.
---

Skills are reusable instruction sets with optional supporting files. This guide shows how to
structure a skill, import it into the catalog, inspect it, activate and deactivate it for one
thread, delete it, and restore it. Activation is per-thread and opt-in; importing a skill only
stages the artifact in the catalog.

## Prerequisites

This guide requires:

- A running Bound instance.
- A valid skill directory containing a `SKILL.md` file.
- `boundctl` on your `PATH` for the command-line steps.

## Skill layout and bundled skills

Each skill directory has one `SKILL.md` entry point containing YAML frontmatter and a Markdown
instruction body:

```markdown
---
name: commit-style
description: Conventional commit message conventions for this repository
---

Use conventional commits: `feat(scope):`, `fix(scope):`, `docs:`, `chore:`, and so on.
Use present tense and imperative mood. Keep the subject line under 72 characters.
```

The `name` identifies the skill, the `description` tells the agent when it may be useful, and
the body supplies the instructions used after activation. Supporting files can provide
additional material without adding all of it to the thread's instructions. See the
[HTTP API reference](/bound/reference/http-api/#skills) for name, description, and body size
limits.

Bound ships bundled skills such as `bound-reference` and `skill-authoring`. Activate
`bound-memory` when deciding what to keep in memory or how to revisit older entries. Skill
bodies load on activation. A bundled skill that an operator deletes stays deleted.

## Import a skill

Importing validates and copies the skill into Bound's replicated files, following
[State, consistency, and multi-host operation](/bound/concepts/sync/), and records it in the
catalog without adding its instructions to existing threads. Skills must be explicitly
imported; files in a connected workspace stay local to that client.

### Import in the web UI

1. Open **Depot > Skills**.
2. Select **Create Skill** and switch to **Upload**.
3. Choose a `.md` file (`SKILL.md` with YAML frontmatter) or a `.zip` archive containing `SKILL.md` and any supporting files.
4. Complete the import.

To author a skill inline instead of uploading a file, stay on the **Form** tab in the **Create Skill** modal.

### Import with the CLI

Run the import command against the skill directory:

```bash
boundctl skill import <path>
```

For additional command-line guidance, see [CLI operations](/bound/operations/cli/).

## Inspect a skill

1. List the skills in the catalog:

   ```bash
   boundctl skill list
   ```

2. View a specific skill:

   ```bash
   boundctl skill view <name>
   ```

Use the displayed name in subsequent activation, deletion, and restore steps.

## Activate a skill for a thread

1. Open the target thread.
2. Ask the agent:

```text
Activate the <name> skill for this thread.
```

The agent can also activate a skill on its own when the skill's description matches the work.
Activation is per-thread: after activation, the agent receives the skill's instructions on
subsequent turns in that thread only. There is no global cap on active skills, though each
active body consumes context.

For related agent capabilities, see [Agent tools](/bound/reference/agent-tools/).

## Deactivate a skill for a thread

1. Stay in the thread where the skill is active.
2. Ask the agent:

```text
Deactivate the <name> skill for this thread.
```

Deactivation stops providing the skill's instructions to that thread while leaving the imported
skill available for other or later threads. Removing a skill from the catalog for all future
activation requires deleting it.

## Control skill visibility and MCP Skills

Bound indexes both local skills and **MCP Skills** served by connected MCP servers (shown under a
server-qualified `<server>/<name>` key). To keep a local or MCP skill installed without offering it
to the agent, open **Depot > Skills**, expand the skill (or find it in the **MCP Skills** section),
and select **Hide from agent**. Select **Show to agent** to return it to the agent's skill index.

## Delete a skill

### Delete in the web UI

1. Open **Depot > Skills**.
2. Select the skill to remove.
3. Choose **Delete** and confirm the action.

Remove bundled (built-in) skills with the CLI below or the
[HTTP API](/bound/reference/http-api/#skills).

### Delete with the CLI

Run the delete command:

```bash
boundctl skill delete <name>
```

Deleting removes the stored skill from future activation across all threads. Deleted skills can
be restored by re-importing them with the same name.

## Restore a skill

1. Re-import the skill directory using the same skill name.
2. Activate it again in any thread that needs it.

## Verify the workflow

1. Confirm that the restored or imported skill appears in the catalog:

   ```bash
   boundctl skill list
   ```

2. Inspect it to confirm its details:

   ```bash
   boundctl skill view <name>
   ```

3. In a thread, ask the agent to use the skill and confirm that it follows the skill's instructions.
