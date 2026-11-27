# app.yaml

`app.yaml` is the manifest: the only file the server parses to decide how the app runs. It is re-read whenever it changes, so there is no copy in a database to fall out of step. Write it by hand; a misspelled key, or a key in the wrong place, is an error and is reported (nothing is silently ignored).

```yaml
type: dynamic                 # static | dynamic (required)
build:                        # optional, both types; runs in the app directory through sh -c
  command: npm ci --omit=dev && npm run build
static:                       # only for type: static
  output: ./dist              # default: public; a subdirectory of the app
dynamic:                      # only for type: dynamic, and required there
  start: node server.js       # one string, run through sh -c; listen on 127.0.0.1:$PORT
  cwd: src                    # optional, relative to the app directory; default the app directory
  env:                        # optional
    - { name: NEWS_API_KEY, secret: news-api-key, description: key of the news API }
    - { name: LOG_LEVEL, value: info }
health:                       # only for type: dynamic, optional
  path: /health               # default: only check that $PORT accepts connections
  timeout: 15s                # how long to wait for readiness after start; default 30s; 1s to 10m
```

## Keys

- `type`: `static` or `dynamic`. A `static` app has no program of its own; a `dynamic` one needs `dynamic.start`. Changing the type later is just editing this key (see the skill).
- `build.command`: any shell command, run from the app directory on the server (not on the machine the draft came from). Use it for everything that must be produced on the server: install dependencies, compile, bundle. It runs only when the source changed since the last successful build (a source change = any file of the app except `docs/` and `APP.md`, within the file set that `.gitignore` and the server's exclusions define; `.gitignore` itself counts). It runs with the server's basic environment (PATH, language, proxy and mirror variables) and `APP_DATA`, but **not** with the app's `env` entries or secrets: a build must not need them. One build at a time runs on the server; a build is stopped after 15 minutes. Its output is in `data/.build.log`. A failing build does not stop the version that is already running.
- `static.output`: the directory the server serves, relative to the app (default `public`, a leading `./` is dropped). It must not contain `..`, be absolute, or be `.`, `data` or `.git`. It needs an `index.html` once the build (if any) has run. When there is a `build`, this directory is build output: the server keeps it out of the app's git history and rebuilds it.
- `dynamic.start`: one shell command string. The program must listen on `127.0.0.1:$PORT`; `PORT` is always set by the server. See `dynamic-app.md`.
- `dynamic.cwd`: relative to the app directory, no `..`.
- `dynamic.env`: a list of `{ name, value }` or `{ name, secret }`. `secret` names one of the user's secrets (private variables); the value is never written to files. `value` may be written as a number or boolean in YAML, the program gets it as a string. `description` is for people only (it explains the variable to whoever installs the app later); the server does not use it.
- `health.path`: starts with `/`, no spaces. The server `GET`s it on `127.0.0.1:$PORT`; any status from 200 to 399 is healthy (redirects are not followed). Without `path`, an accepted TCP connection is healthy.
- `health.timeout`: `15s`, `2m` or a bare number of seconds, from 1 second to 10 minutes. If the app is not healthy by then, the start counts as failed and goes through the normal retry with growing delays.

## What the health check does

The server uses it twice: at start, to decide the app is ready (before that the page answers "starting"), and every 30 seconds afterwards, only to show the state in the Apps page and in `.status.json` (`unhealthy`). A failing periodic probe never restarts anything; a program that exits is restarted by the supervisor as usual.

## Errors you may see

Every message starts with `app.yaml`: `app.yaml cannot be parsed: ...` (YAML syntax), `app.yaml has an unknown key "..."`, `dynamic.start is required for type: dynamic`, a key that belongs to the other type, an unsafe path. Fix the file and call `app_register` or `app_restart` again.
