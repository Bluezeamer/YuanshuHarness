# dynamic apps

A `dynamic` app brings its own server-side program. Yuanshu does not know its language: it runs the build if there is one, starts one command, waits until the entry port answers, keeps the program alive and forwards the app's address to it. Use it only when a `static` page is not enough (the page must write data to the server, or must call something that cannot run in a browser).

## Declare it in app.yaml

```yaml
type: dynamic
build:
  command: npm ci --omit=dev --no-audit --no-fund
dynamic:
  start: node server.js
  env:
    - { name: NEWS_API_KEY, secret: news-api-key }
health:
  path: /health
```

Everything about the keys is in `app-yaml.md`. `start` is one shell string, so pipes, `&&` and `exec` work.

## What the program gets

- `PORT`: the port to listen on. Listen on `127.0.0.1:$PORT` only; Yuanshu forwards the app's address to it, so do not pick your own port, do not listen on other interfaces, and do not open a second public entry. One app has exactly one entry port; serve the page and the API from the same program.
- `APP_DATA`: the app's data directory. The program writes its state there (the directory is not in git and not copied).
- A basic environment (PATH, language, timezone, proxy and mirror variables) plus the `env` entries of `app.yaml`. It does not get the server's own environment, tokens or provider keys.
- Standard output and error go to `data/.run.log`, which keeps the tail; the Apps page shows it.

## Dependencies belong in the build

Do not copy `node_modules`, `.venv` and the like, and do not install in `start`. Keep `package.json` and the lockfile (or `requirements.txt`) in the app, and let `build.command` install what the program needs, on the server: `npm ci --omit=dev`, `pip install -r requirements.txt`. The build reruns only when the source changed, so a restart without changes is quick. Downloads can be slow or blocked: the mirror variables of the environment (for example `npm_config_registry`) reach the build; when the build fails, read `data/.build.log` to see which address failed.

## Starting, health and restarts

- The server applies the app when it is registered, on `app_restart`, when the user starts or restarts it in the Apps page, and after every server restart (if the app is enabled): build if the source changed, start, wait for readiness (`health`). Until it is ready the page answers "starting".
- A program that is not ready within `health.timeout`, or that exits, is restarted with growing delays; after five failures in a row the server stops trying and tells the user.
- The `app_restart` result says which stage failed (`build` or `start`) and shows the tail of the log. A failed first start does not remove the app.
- A dynamic skeleton made with `app_create` is not started until you have written a program, declared `start` and called `app_restart`.

## Limits

- The only runtime the standard image has is Node. Do not assume Python, Go or a database is installed; if the program needs one, tell the user instead of installing it on the server.
- The build and the program run on the server machine under the server's user, unattended, with the same trust as a `bash` command on the `server` host. The user approves the registration or creation with that in the card; write only what the app needs.
- A dynamic app that sets `X-Frame-Options` or a CSP that blocks framing cannot be shown in a tab next to the chat; the user opens it in a new window. Do not set them unless required.
- Data collection from other hosts is not the app's job: let a `session` task (it has the host tools and approvals) fetch and write files into `data/`, and let the app read them.
