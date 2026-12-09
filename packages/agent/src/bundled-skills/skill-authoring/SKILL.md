---
name: skill-authoring
description: Author, activate, and manage reusable instruction sets called skills.
allowed_tools: skill bms_write bms_bash
---

# Skill Authoring

## What is a skill?

A skill is a directory with a `SKILL.md` file (plus optional supporting files) describing a specialized workflow. You author skills in the VFS under `/home/user/skills/{name}/`. Every activated skill's name and description appear in `<available_skills>`; activating a skill in a thread also pins its `SKILL.md` body into that thread's context.

## SKILL.md frontmatter

```yaml
---
name: skill-name            # Required. Must match the directory name exactly.
description: One sentence describing what this skill does.
allowed_tools: tool1 tool2  # Optional. Space-delimited, informational only.
compatibility: agent/1.0    # Optional. Version compatibility string.
---
```

See `references/format-reference.md` for the full rules.

## Authoring workflow

1. Write `/home/user/skills/{name}/SKILL.md` with valid frontmatter.
2. Add optional supporting files (`references/`, `scripts/`).
3. Call `skill` with `action: "activate"` and `name: "{name}"`. Activation snapshots the files into the database and pins the body into the current thread.
4. Check the result with `action: "read"`, or `action: "list"` for every skill.

`action: "deactivate"` drops a skill's body from the current thread on the next cold rebuild; it stays active for other threads. There is no cap on active skills, so manage per-thread context cost with `deactivate`.

## Validation rules

- `name` matches the directory name (lowercase alphanumeric and hyphens).
- `description` is required.
- At most 512 files and 16 MiB per skill; binary assets are allowed.

## Updating or removing a skill

Edit the files and call `activate` again to pick up the new content. Removal is an operator action: `boundctl skill delete <name>`. A deleted skill comes back through `boundctl skill import <path>` or by re-authoring its files and activating it.
