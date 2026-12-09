---
name: skill-authoring
description: Author, activate, and manage reusable instruction sets called skills.
allowed_tools: skill bms_write bms_bash
---

# Skill Authoring

This skill teaches you how to author, activate, and manage skills.

## What is a skill?

A skill is a directory containing a `SKILL.md` file (and optional supporting files)
that describes a specialized workflow. Skills live under `/home/user/skills/{name}/`.
Once activated, a skill's index entry appears in every turn's context, and its SKILL.md
body is injected as a system message when a task specifies `"skill": "{name}"`.

## SKILL.md frontmatter

Every skill must have a `SKILL.md` with valid YAML frontmatter:

```yaml
---
name: skill-name          # Required. Must match the directory name exactly.
description: One sentence describing what this skill does.
allowed_tools: tool1 tool2  # Optional. Space-delimited tool names.
compatibility: agent/1.0    # Optional. Version compatibility string.
---
```

See `references/format-reference.md` for the full schema.

## The `skill` tool

Skills are managed through the native `skill` tool, which dispatches on an
`action` parameter:

- `action: "activate"`, `name` — activate a skill from `/home/user/skills/{name}/SKILL.md`
- `action: "list"` — list skills (name, status, activations, last used, description);
  pass `verbose: true` to include allowed_tools, compatibility, and content_hash
- `action: "read"`, `name` — view SKILL.md content with a status and telemetry header
- `action: "deactivate"`, `name` — drop the skill's body from this thread's context on
  the next cold rebuild (per-thread; the skill stays active cluster-wide)

## Authoring workflow

1. Write `/home/user/skills/{name}/SKILL.md` with valid frontmatter
2. Add optional supporting files (`references/`, `scripts/`)
3. Call `skill` with `action: "activate"` and `name: "{name}"` to make it active
4. Verify with `action: "list"` and `action: "read"`

## Validation rules

- `name` in frontmatter must match the directory name exactly
- `description` is required
- At most 512 files and 16 MiB per skill (binary assets allowed)
- There is no global cap on active skills; manage per-thread context cost with
  `action: "deactivate"`

## Updating or restoring a skill

Call `activate` again after editing the files to pick up new content. Removal is an
operator action (`boundctl skill delete`); a deleted skill comes back by re-importing
it (`boundctl skill import`), or by re-authoring its files and activating.
