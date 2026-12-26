# OpenSuperAgent

**A self-hosted platform of 24/7 agents for enterprise teams.**

[English](README.en.md) | [简体中文](README.md)

Teammates mention one shared bot. Router assigns incoming work to internal agents or replies directly. Agents can delegate subtasks, and the platform delivers the result in the original conversation. GitHub, webhooks and schedules can also trigger work. Inspired by the DeepSeek Harness team's [Super-agent Design Exploration](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg).

The project is still in its early stages. Join in to explore and improve it.

## Quick start

Start the service with Docker or npm. Agents need access to a model API.

### Docker deployment

Docker includes the Node.js runtime. Choose one of the following methods.

**Build from source** (requires Docker Compose)

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

**Run the prebuilt image** (once published to GHCR)

```sh
docker run -d --name opensuperagent -p 127.0.0.1:7420:7420 \
  -v osa_data:/data ghcr.io/thefullgc/opensuperagent:latest
```

Once the service starts, check it with `curl -fsS http://127.0.0.1:7420/health`. Both methods mount a volume at `/data` and use separate volumes by default. If mounting a custom config at `/app/config.yaml`, keep `console.listen: 0.0.0.0:7420`.

### Install with npm

Requires **Node.js >= 22.19.0**.

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### First-run setup

Open [http://127.0.0.1:7420](http://127.0.0.1:7420) and create the owner account locally before exposing the service. Follow the wizard to connect a model provider and messaging channels. Every step after account creation is optional.

For headless installs, set `OPENSUPERAGENT_SETUP_SKIP=1` to skip the wizard. To reset a forgotten password, run `opensuperagent passwd` for npm or `docker exec -it opensuperagent node dist/cli.js passwd` for Docker.

## Operate a shared bot

- In System settings, change the language under Interface preferences. This setting applies to the current browser.
- Use the overview to inspect routing relationships and active or failed tasks. Create agents from templates, manage permissions, and restore inactive agents. Debug requests go through Router and may execute tools.
- Channels includes optional Feishu task receipts and per-repository GitHub webhook review requests. Automatic review requests apply to allowlisted senders opening a non-draft same-repository PR or marking it ready for review. Check actual repository and tool permissions before enabling. Both features default to off.
- Search recorded inputs in Message trace. In Delivery issues, verify uncertain deliveries before resending confirmed failures. Resending does not rerun a task.

## Extend it

Seed agents and Skills cover development, testing, review, documentation, and data analysis. Define your own roles and working methods:

| Extension | Start here |
| --- | --- |
| Agent: role, tools, and model | [`seed/definitions`](seed/definitions) |
| Skill: reusable instructions and resources | [`seed/skills`](seed/skills) |
| Instance configuration | [`config.example.yaml`](config.example.yaml) |

```sh
opensuperagent def import ./my-agent.json
opensuperagent skill import ./my-skill
```

### Agent settings and upgrades

The `agent` section of `config.yaml` controls the engine, model call budget per run and tool output length. Set `OPENSUPERAGENT_LLM_AGENT_MODEL` or `agentModel` in `secrets/llm.json` to initialize the default model. Use Providers to edit existing routes.

Stop the previous service and back up its data directory before upgrading. On first start the catalog migrates automatically, preserving task snapshots. Existing configuration files still load, with new keys taking precedence. Custom clients should use `routing.agent`, `agentIds`, `health.queues.agents` and `health.routing.agent`.

## Develop locally

```sh
npm ci && npm ci --prefix web
npm run dev -- serve   # run npm run dev:web in another terminal
```

### Releases

Push a stable tag matching the version in `package.json` (for example, `v0.1.3`). After CI and both container smoke tests pass, Actions publishes Linux AMD64 and ARM64 images to GHCR under the version number and `latest`, creates a GitHub Release, then calls the npm publishing workflow. GHCR uses the repository's `GITHUB_TOKEN` and npm uses `NPM_TOKEN`. For anonymous pulls, make the GHCR package public after its first release.

## License

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
