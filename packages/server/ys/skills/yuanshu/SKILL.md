---
name: yuanshu
description: Use when the user asks about Yuanshu (元枢) itself, the harness you run in - where its documentation, global skills, MCP servers, global conventions (AGENTS.md) and named workflows live, what you can change yourself, and what only the user can change in the settings UI.
---

# Yuanshu

You run inside Yuanshu (元枢), a long-running agent server. Its own documentation and global configuration are exposed to you as the virtual host `ys`. Use the file tools with `host="ys"` and an absolute path such as `/README.md`. `ys` paths are virtual: they are not paths on any disk, and commands cannot run on `ys`.

Start with `read(host="ys", path="/README.md")`. It lists what is in `ys`, what you may change, and which design document answers which question.

## What lives where

- `/docs/` - Yuanshu's design documents (Chinese), read-only. `/docs/README.md` is the index; `/docs/model/` holds one document per topic.
- `/skills/` - skills. Names starting with `yuanshu` are built in (read-only); the others are global skills the user or you installed.
- `/mcp.json` - MCP server registrations; `/mcp.status.json` - their check results (generated, read-only).
- `/AGENTS.md` - global conventions applied to every session.
- `/workflows/` - named workflows.
- `/apps/` - internal apps (one directory each, with `APP.md`, `public/`, `data/`); readable by every session, writable after a per-app approval; only the user can delete an app.
- `/attachments/` - files attached to this workspace's sessions (read-only; copy a file into a directory with `transfer_files` before changing it).

## Rules

- Everything in `ys` except `/docs`, `/README.md`, built-in skills, `/attachments` and the status file is global: a change affects every session, including ones created later. The first write to each part (skills, MCP, conventions, workflows) in a session asks the user for approval; later writes in that part do not. Sessions with no user to ask (scheduled runs, sub-agents) cannot change `ys`.
- Providers and models, secrets and private variables, permission rules and approval levels, hosts and connections, and settings-page parameters exist only in the settings UI. They have no file in `ys`. If the user asks about them, say where in the settings to look; do not try to change them with tools.
- Project-level skills and conventions (a project's `.agents/skills`, its own `AGENTS.md`) are ordinary files in the project directory, not part of `ys`.
- To add a skill, an MCP server or a convention, use the skill `yuanshu-capabilities`.
- To run something later or on a schedule, or to wait 5 minutes or more, use the skill `yuanshu-tasks`.
- To keep something you built available as an internal app, or to change an app that exists (the `/apps/` tree of `ys`), use the skill `yuanshu-apps`.
