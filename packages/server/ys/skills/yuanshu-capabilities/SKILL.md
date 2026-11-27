---
name: yuanshu-capabilities
description: Use when the user wants to add or configure a capability in Yuanshu - install a skill from a link, repository or npm package, add an MCP server from its README, write a skill of your own, or change the global conventions. Covers skill_install, ys:/mcp.json and ys:/mcp.status.json, $YS_SKILLS, and global versus project scope.
---

# Adding capabilities

Global configuration lives on the virtual host `ys` (use `host="ys"` with the file tools; see the skill `yuanshu`). Changing it affects every session, so the user is asked to approve the first write of each kind in a session.

## Install a skill from a link

Call `skill_install` with the source exactly as the user gave it: a repository URL (a `/tree/<branch>/<dir>` link is fine), `owner/repo`, an npm package name, or a path on the Yuanshu server machine. The user sees an approval card that says where it comes from, which version, how many files, and whether it contains executable content. The skill is installed as a global skill.

If the repository holds several skills, the tool lists them: ask the user which one, then call `skill_install` again with that `subdir`.

After installing, read the skill's `SKILL.md` (`read` with `host="ys"` and path `/skills/<name>/SKILL.md`) and follow it.

## Run a skill's scripts

Every `bash` command has `$YS_SKILLS` set to the skills folder of the machine it runs on. A path in a skill's instructions that is relative to the skill (`scripts/run.sh`) is `"$YS_SKILLS/<name>/scripts/run.sh"`. Run scripts through an interpreter (`bash`, `python3`, `node`): files you write through `ys` are not executable. Never use the real location of the folder on disk. Missing runtimes (python, node, ...) are the target machine's business: read the error and install them there as you would for any command.

## Add an MCP server

1. Read the server's README and take its `mcpServers` snippet (`command`/`args`/`env`, or `url`/`headers` for an HTTP server).
2. Merge it into `/mcp.json` (`{"mcpServers": {"<name>": {...}}}`) with `edit`, or create the file with `write`. A write that is not valid (bad JSON, a command containing spaces, a duplicate name, an unknown secret) fails as a whole and tells you why; nothing is changed.
3. Never write a real secret into the file. For a token, use `${secret:<name>}` in `env` or `headers` values (a prefix is fine: `Bearer ${secret:github}`), where `<name>` is a secret the user created in Settings. If it does not exist yet, ask the user to create it; you cannot.
4. A few seconds later read `/mcp.status.json`: each server has a `state` (`ok`, `error`, `checking`, `unchecked`, `disabled`), the `error` text (for a failed start it ends with the last lines of stderr) and its `tools`. Fix the entry and write again until it is `ok`.
5. A new server is not global: approval level, exposure and "all sessions" are options kept in the settings (Tools and capabilities - MCP), not in the file. Tell the user to switch on "all sessions" there, or to tick it in the workspace settings, then run `/reload` in the session.

Do not delete `/mcp.json`; to remove every server write `{"mcpServers": {}}`.

## Write a skill of your own

Create a folder `/skills/<name>/` on `ys` whose `SKILL.md` starts with front matter: `name` (equal to the folder name; lowercase letters, digits and single hyphens) and a `description` that says when to use the skill. Extra files go in the same folder. Writing a valid `SKILL.md` registers the skill (see Global or project below); an invalid one is rejected on the spot. Names starting with `yuanshu` are reserved. Deleting the whole folder uninstalls the skill.

## Change the global conventions

Edit `/AGENTS.md`. It is read when a session is created or rebuilt, so the change reaches the current session after `/reload` and new sessions immediately. If the user later activates a saved version in the settings, the file is replaced after asking them.

## Global or project

A global skill is available in every session and is read through `ys`. A project skill is only used by the workspaces that enable it (it is copied into that workspace's directories). `skill_install` installs a global skill. A skill you write to `ys` starts as a project skill: if the user wants it in every session, ask them to switch on "all sessions" for it in the settings (Tools and capabilities - Skills). Installing a project-level skill from a source is also done in the settings.
