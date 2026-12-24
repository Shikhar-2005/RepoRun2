# RepoRun2

Run any GitHub repository on your computer without setting it up yourself. Paste a link, and RepoRun2 works out the tech stack, builds a Docker container, starts the app and gives you a live preview.

It works with built-in rules alone. If you connect an AI service, it can also write Dockerfiles for unusual projects and repair builds that fail.

## What it does

- **Three ways to use it:** a homepage, a dashboard, and a browser extension that adds a "Run this repo" button to GitHub.
- **Detects the stack:** Node.js, Python, Go, Rust, Java, Ruby, PHP and static sites, including repositories with several apps.
- **Uses the project's own setup** when it has a Dockerfile or a Compose file.
- **Starts databases for you:** PostgreSQL, MySQL, Redis, MongoDB and RabbitMQ.
- **Asks only when needed:** missing keys, which app to run, the start command, or GPU projects.
- **Repairs failures (with AI):** up to three attempts, with a history of what was changed and why.
- **Shows everything live:** progress, logs, the running app and a terminal inside the container.

## Quick start

You need [Node.js 20 or later](https://nodejs.org), [Git](https://git-scm.com) and [Docker Desktop](https://www.docker.com/products/docker-desktop/) (running).

```bash
git clone https://github.com/Shikhar-2005/RepoRun2.git
cd RepoRun2
npm run setup
npm start
```

Then open:

- **http://localhost:3333** to analyze and run a repository
- **http://localhost:3333/dashboard** to see running apps, logs and terminals

### Browser extension

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `extension` folder.
3. Open any GitHub repository and click **Run this repo**.

The server must be running. If you changed its port, set the address in the extension's popup.

## Turning on AI (optional)

Copy `server/.env.example` to `server/.env`, fill in these three values and restart the server:

| Setting | Meaning |
|---|---|
| `AI_BASE_URL` | Address of any service with a `/chat/completions` API, usually ending in `/v1` |
| `AI_MODEL` | Name of the model to use |
| `AI_API_KEY` | Your key. Not needed for a model running on your own computer |

**What is sent:** the list of file names, the README, and setup files such as `package.json`, plus the error log when a build fails. Real `.env` files and the values you type in are never sent.

## How it decides

1. **Deploy with AI** was clicked: AI writes the Dockerfile.
2. The project has a Compose file: use it, after safety checks.
3. The project has a Dockerfile: use it.
4. The stack is recognised: use a built-in template.
5. The stack is unclear: ask AI if it is connected, otherwise ask you.

If the build fails or the app crashes on start, AI repairs the Dockerfile and tries again, up to three attempts in total. Without AI, you see the error.

## Safety

Running a repository means running someone else's code. RepoRun2 reduces the risk:

- The server and all apps are reachable only from your computer, and other websites cannot call the API.
- Containers have memory, CPU and process limits, and reduced privileges.
- Compose files that ask for privileged mode, the Docker socket, or folders outside the repository are refused.
- Values you type in stay in memory. They are hidden in logs and never saved.
- Apps stop after 30 minutes without use, and their containers, images and data are removed.

Docker is not a perfect wall. Containers can use the internet and may reach services on your computer or network, so only run repositories you have some reason to trust.

## Settings

All settings are optional and live in `server/.env`. See [`server/.env.example`](server/.env.example) for the full list with defaults.

## API

| Request | Purpose |
|---|---|
| `GET /api/health` | Server, Docker and AI status |
| `POST /api/analyze` | Look at a repository: `{ repoUrl, mode }`. Returns the stack, Dockerfile and variables |
| `POST /api/deploy` | Build and run a Dockerfile, answering when done: `{ repoUrl, dockerfile, envVars }` |
| `POST /api/repo/analyze` | Short analysis used by the extension |
| `POST /api/repo/run` | Start a run and return its `sessionId`: `{ repoUrl, mode, overrides }` |
| `GET /api/repo/status/:id` | Live progress (server-sent events) |
| `GET /api/resolution/:id`, `POST` | Read and answer a run's questions |
| `GET /api/sessions`, `GET /api/session/:id` | List runs, or read one |
| `DELETE /api/session/:id` | Stop a run and remove everything it created |
| `DELETE /api/cache` | Forget saved setups |
| `WS /ws/terminal?sessionId=` | Terminal in the container |

`mode` is `auto` (default) or `ai`. `overrides` may contain `envVars`, `startCommand`, `selectedPackage`, `language`, `gpuChoice` and `dockerfile`.

## Tests

```bash
npm test                # fast checks, no Docker needed
npm run test:docker     # runs real repositories in Docker
```

## Project structure

```
frontend/    homepage
dashboard/   running apps, logs, preview and terminal
extension/   browser extension
server/      Node.js server
  routes/      API
  services/    cloning, detection, planning, Docker, AI and sessions
  utils/       Dockerfile templates, secret scanning and helpers
  tests/       automated checks
backend/     earlier Python version, kept for reference
```

## License

MIT
