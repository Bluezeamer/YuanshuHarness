---
name: yuanshu-apps
description: Use when the user wants something you built in the conversation (a personal news page, a dashboard, a small tool) to stay available and be adjustable later, when the user says "make it an app", when you are asked to change an existing internal app, when the user wants to install one from a git repository or pull its upstream changes, or when the user asks about apps. Covers deciding whether to propose an app, the app layout (app.yaml, APP.md, .gitignore, docs/), creating it with app_create or app_register, installing it with app_install, updating it with app_update (conflicts included), building, restarting and checking it, and taking over an existing app.
---

# Internal apps

An internal app is a page or small service that the Yuanshu server keeps for the user: it has its own address, stays available whether or not any session is open, and can be adjusted again and again in later sessions. It is private: it is served on a forward port behind the same login as the Yuanshu interface, and has no public address.

## What an app is

An app is **a source tree tracked by git**. Registering or creating one puts that tree under `~/.ys/apps/<name>/` on the server (you see it as `host="ys"`, `path="/apps/<name>/"`) with its own git history. Dependencies and build output are not part of the tree: they are rebuilt on the server, never carried over from another machine.

The server does three things and nothing else: run the build if there is one, start the command and wait until its port answers, forward the port. It does not care what language or framework the app uses.

- **Two types**, declared in `app.yaml`:
  - `static` - the server serves the files of one directory (`public/` by default) as they are. The page runs in the user's browser and has no program of its own on the server. Data it shows is read from files in `data/` (`/data/<file>` in the page's URL space). Choose this unless the app truly needs a server-side program. The page cannot write to the server: state such as "read" or "starred" can only live in the browser (`localStorage`) and is lost on another device.
  - `dynamic` - the app brings a program; Yuanshu keeps it running and forwards to it. Read `references/dynamic-app.md` before choosing it.
- **One entry port per app.** It is HTTP (WebSocket and SSE upgrades included). There is no port field in any file: the server picks the forward port and gives a dynamic program `$PORT`. If a program seems to need several ports (a frontend dev server plus an API), put them behind one: serve the built frontend from the same program, or proxy inside it.
- **Who produces the data is independent of the type.** A page with fixed content needs nothing. An RSS aggregator is `static` plus a `script` task that writes `data/`. A researched digest is `static` plus a `session` task. Tasks are described in the skill `yuanshu-tasks`.

```text
<app>/
  APP.md       self-description: front matter has only name and description; the body is an index
  app.yaml     manifest, the only file the server parses            (references/app-yaml.md)
  .gitignore   required; you write it and keep private things out of the app
  docs/        details, one file per topic, linked from the index in APP.md
  public/      what a static app serves (or the directory named in static.output)
  data/        runtime data: not in git, not copied, the program's $APP_DATA, logs live here
```

`APP.md` is for people and later sessions: keep it short and put details in `docs/` (see `references/app-md.md`).

## When to propose an app

Propose it yourself when the thing you built is clearly something the user will come back to (not a one-off answer). Say it in the conversation and let the user decide; you cannot register or create an app without their approval. A temporary dev server stays a background job and a browser tab, not an app.

Before building, make clear to the user (and to yourself): what it does, `static` or `dynamic`, and where the data comes from (a task writes it, or the app fetches it).

## Two ways to create one

Both end in the same place: an app under `ys:/apps/<name>/` that you edit from then on.

- **`app_register { host?, path }` - from a directory.** The usual case: you already built a page or tool in the conversation and now the user wants to keep it. The declaration is read from the directory (`app.yaml`, `APP.md`, `.gitignore`); nothing is passed as parameters. The tree minus the excluded things is copied to the server.
- **`app_create { name, description, type }` - from scratch.** The server writes a skeleton (`APP.md`, `app.yaml`, `.gitignore`, and a placeholder page for `static`) under `ys:/apps/<name>/` and you develop in place. A `dynamic` skeleton has no program yet, so it does not start: write the program, declare `build` and `start` in `app.yaml`, then call `app_restart`.

Both show the user a card and need approval.

### Registering a draft

1. **Shape the draft** in a directory on any host:
   - the page goes in the static output directory (`public/index.html` is required for `static` without a build);
   - data the page reads goes in `data/` and is fetched with relative URLs such as `fetch("data/news.json")`; never hard-code absolute paths or host names;
   - everything self-contained: no CDN links, no dependency on what is installed on the draft's host; load fonts and libraries from files in the app (or from a build);
   - keep dependency manifests (`package.json` and its lockfile) in the app and install in `build.command`, see `references/dynamic-app.md`.
2. **Write the three files**: `app.yaml` (`references/app-yaml.md`), `APP.md` (`references/app-md.md`) and `.gitignore` (below).
3. **Look at it yourself**: open the draft page with the agent browser (`browser_open`) and check it renders with realistic data. Put sample files in `data/` for this.
4. **Register.** The card shows the name, description, type, the build and start commands, the draft location, file count and size, and what will not be copied. Registration fails as a whole when something is wrong (the message says what): fix the draft and call again. The result tells you whether the app came up (see "Build, run, check").
5. **After registering, the draft is no longer the app.** Edit the app under `host="ys"`, `path="/apps/<name>/"` from now on; this session already has permission to write there. The user opens the page from the Apps page (new window) or as a tab next to the chat.

If the app has data to refresh, create the task now (`task_create` with `app: "<name>"`, see below) instead of leaving it for later.

### `.gitignore` and private things

`.gitignore` is **required** (an empty one says you checked). It decides, together with a fixed list of the server's own exclusions, what counts as the app: what is copied when you register, what goes into the app's git history, and what counts as a source change.

- The server always excludes `/data/`, `node_modules/`, `.venv/`, `__pycache__/`, `.env` and `.env.*` (but not `.env.example`). Do not rely on that for anything else.
- **List everything that is not source**: build outputs (`dist/`), caches, local config, downloaded data, and **anything private**. Everything that is not excluded is copied to the server, committed to the app's history, and may be shared with others later.
- Only the `.gitignore` in the app root is read; nested ones are ignored.
- Credentials never go in files: use a secret of the user's (a `secret` entry in `env` for `dynamic`), and read it from the environment.
- `data/` is not copied when you register. If the app needs some of its runtime data to start with, copy that subset after registering with `transfer_files` to `host="ys"`, `path="/apps/<name>/data/"`.

## Build, run, check

- `app_restart { name }` builds (only if the source changed since the last successful build), restarts the program, waits until it is ready and returns the verdict: the entry on success; the failed stage with the tail of the log on failure; "still in progress" if it takes longer than the wait. Call it after every change that should take effect, in a step after the writes have finished (not in the same batch of parallel tool calls as the writes: it would read the old files). It needs the session to have permission to write that app (the first write under `/apps/<name>/` asks the user once).
- Changes are never applied silently: files you edit do not rebuild or restart anything by themselves. The Apps page shows an app whose source changed as having a pending change, and the user can also restart it there.
- Editing `docs/` and `APP.md` is not a source change.
- A failed first build or start does not remove the app: it stays registered. Read the verdict, fix, call `app_restart` again.
- **State:** `read host="ys" path="/apps/<name>/.status.json"` (generated, read-only) tells you the phase, the build result, the health probe, the entry and whether a change is pending. **Logs:** `data/.build.log` (the last build) and `data/.run.log` (the program's output, dynamic only).
- A dynamic app's entry is `http://127.0.0.1:<port>`; the agent browser can open it as `host="server"` with that port (the verdict gives it).

## Taking over an existing app

The apps registered on this server are listed in the `<apps>` section of your prompt, one line each. To change one:

1. Read its `APP.md` (`read host="ys" path="/apps/<name>/APP.md"`): the index leads to the `docs/` files with the structure, the data contract and the decisions already made. Do not ask the user again what is already written there.
2. Read and edit files under `/apps/<name>/` with the normal file tools. Reading needs no permission; the first write in a session asks the user to allow changing that app (it is remembered for the session). The sessions that the user starts with "adjust with a session" from the Apps page, and the runs of tasks attached to the app, already have it. The permission includes changing `build` and `start` in `app.yaml`, which run on the server as the server's user.
3. Call `app_restart` and check the result in the browser. When only a static page changed without a build, a user who has the app open in a tab sees it refresh by itself.
4. Update `APP.md` or the matching `docs/` file when something you changed or decided matters for the next session (especially the decisions).

Every change is committed to the app's own git history (the subject names the session that made it) and the user can roll back to any version in the Apps page, so editing is safe; you do not run git yourself, and `.git` is not visible to you.

**Changing the type**: set `type` in `app.yaml` (with the sections the new type needs: `dynamic.start` for `dynamic`; a page for `static`). The server follows it after your write: a `static` app becomes a `dynamic` one and `app_restart` starts the program (leaving `dynamic` stops it), on the same address. If it cannot switch (no page for `static`, or this server does not run dynamic apps), the app stays as it was and the Apps page shows why. There is no need to delete the app and create a new one for this.

**Deleting**: `app_delete { name }` removes the app with its `data/` and its whole history; the user approves and it cannot be undone. If tasks belong to the app, pass `tasks: "delete"` (delete them too) or `tasks: "detach"` (keep them, paused and detached); when unsure which the user wants, ask first. Delete only what the user asked to remove; to change a type or content, edit the app instead.

## Installing from a repository, and updating

Both need the user's approval and produce an ordinary app: the repository is cloned into `ys:/apps/<name>/`, so you edit it there like any other app.

- **`app_install { source, ref? }`** installs an app from a git repository (`https://host/owner/repo`, `owner/repo`, or `host/owner/repo@branch-or-tag`; no credentials, no subdirectory). The user sees a preview of exactly what will run (the name, the type, the build and start commands, the environment variable names, the size) before approving; the commit in the preview is the one installed. Variables the user's secret store does not have must be added by the user. Omit `ref` to follow the default branch; a tag pins the app and it has no updates.
- **`app_update { name, action? }`** pulls newer upstream commits (`git fetch` + `git merge`, not an overwrite). With no action it checks, shows the user what is coming and asks; the build and start commands in the card are what will run after the merge. The user's and your changes on this machine are merged with upstream, so do not restructure upstream files for no reason.
- **Conflicts:** the merge stops, and the app keeps running as it was. Edit the listed files under `ys:/apps/<name>/`, keep what both sides meant and remove every `<<<<<<<`, `=======` and `>>>>>>>` marker; then, in a step after the writes, call `app_update` with `action: "finish"`. Conflict markers stop automated commits and `app_restart` until the merge is finished. To give up instead, call it with `action: "abort"`: files and history go back to before the merge.

## Tasks attached to an app

A `script` or `session` task can belong to an app (`task_create` / `task_update` with `app`). Each run of such a task may write the app's files; a script task runs by default in the app directory with `APP_DATA` set to its `data/` directory, so `curl ... > "$APP_DATA/news.json"` works. A task attached to an app runs on the host `server`. Deleting the app deletes the attached tasks or detaches and pauses them; the user chooses. Use `task_list` to see which task keeps which data fresh before changing a data format.

Keep the data contract (in `docs/`, linked from the `APP.md` index) up to date: it is how a later session learns what each file in `data/` is, who writes it and how often.
