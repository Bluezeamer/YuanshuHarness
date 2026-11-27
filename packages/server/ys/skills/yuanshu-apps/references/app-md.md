# APP.md and docs/

`APP.md` is the self-description of an app, written like a skill: a short front matter and an index. It is not configuration: how the app runs is in `app.yaml`. The server reads only the front matter (re-read whenever the file changes); the body is for people and later sessions.

## Front matter

```yaml
---
name: tech-digest            # must equal the app's name (the directory name under /apps/)
description: Personal tech news page; a daily task writes data/news.json and the page renders it
---
```

- `name`: lowercase letters, digits and single hyphens, at most 64 characters, not starting or ending with a hyphen (same rule as skill names). A name that is already taken is refused.
- `description`: one sentence, at most 500 characters: what the app is for. It is shown in the Apps page and listed to every session, so write it so that a session can tell whether this is the app to open.
- Other keys are ignored. There is no `type` here: it lives in `app.yaml`.

## Body: an index, not the whole story

Keep `APP.md` short enough to read at a glance: what the app does and for whom, a one-line summary of how it is built, and an **index** that links each topic to a file under `docs/`. Progressive disclosure: a later session reads the index, then opens only the files it needs. A suggested split, one file per topic:

| File | What it holds |
|---|---|
| `docs/structure.md` | which file does what (page, scripts, program), the build, how to run it locally |
| `docs/data.md` | the **data contract**: every file in `data/`, its format (an example record), who writes it (which task and how often, or the app's own program), and what the page does when it is missing or empty. This is what a later session needs most. The tasks themselves (schedule, prompt) are stored by the server and are not described here; write only their intent and the format they produce |
| `docs/decisions.md` | why it is built this way and which trade-offs the user already settled (language, layout, sources, what not to add). Apps are shaped through conversation; this keeps the next session from asking again. Add to it each time a session settles something new |
| `docs/verify.md` | how to check a change, for example "open the page and check the list renders with data/sample.json" |

Also state the origin (which session made it, for what need) in `APP.md` or `docs/decisions.md`.

`docs/` is not parsed by the server and a change in `docs/` or `APP.md` does not count as a source change: it triggers no rebuild.
