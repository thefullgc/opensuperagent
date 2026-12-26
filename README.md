<p align="center">
  <a href="https://opensuperagent.hertzbeat.com/"><img src="./resource/banner.png" width="850" alt="OpenSuperAgent — One bot. A whole team."></a>
</p>

**OpenSuperAgent** is a self-hosted platform for teams that want to work with multiple AI agents through one bot. Mention the bot in Feishu, Discord or Telegram. It assigns the work and replies in the original conversation.

[![npm](https://img.shields.io/npm/v/opensuperagent)](https://www.npmjs.com/package/opensuperagent)
[![CI](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml/badge.svg)](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Website](https://opensuperagent.hertzbeat.com/) · [Quick start](#quick-start) · [Releases](https://github.com/thefullgc/opensuperagent/releases)

## How it works

> @bot Can we ship this PR today?

- **Route the request.** Router can answer directly or pick an agent. For a release decision, it might choose the coordinator.
- **Delegate the checks.** With repository access, the coordinator can ask Review to inspect the diff and QA to check test coverage. [See a delegation example](resource/delegation.png).
- **Follow the result.** The team gets a reply in the same thread. The console shows assignments, task status and delivery failures.

GitHub events, webhooks and schedules can also start tasks. For example, schedule a weekly report or request a review when a pull request is ready.

<details>
<summary>View the routing console (Chinese interface)</summary>

![Router connects incoming requests to internal agents](resource/flow.png)

</details>

## Quick start

Choose **one** method. All three serve the console at [127.0.0.1:7420](http://127.0.0.1:7420). You’ll need a model API key to run agents.

| Use case | Recommended method | Requirements |
| --- | --- | --- |
| Always-on server | [Docker](#docker) | Docker with access to GHCR |
| Local trial | [npm](#npm) | Node.js ≥ 22.19.0 |
| Build your own changes | [Docker Compose](#docker-compose) | Git and Docker with Compose |

### Docker

Run the prebuilt image. Docker restarts the service after a reboot unless you stopped it manually.

```sh
docker run -d --name opensuperagent --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v osa_data:/data \
  ghcr.io/thefullgc/opensuperagent:latest
```

### npm

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### Docker Compose

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

Both Docker methods persist data at `/data` in **different volumes** by default. Compose reads `OPENSUPERAGENT_HOST_IP` and `OPENSUPERAGENT_HOST_PORT` from the repository’s `.env`. If you mount `/app/config.yaml`, keep `console.listen: 0.0.0.0:7420` inside the container.

### First run

1. On the host, run `curl -fsS http://127.0.0.1:7420/health`. For a remote server, run `ssh -N -L 7420:127.0.0.1:7420 user@server` on your laptop and leave the tunnel open.
2. Open [the console](http://127.0.0.1:7420) and create the owner account. Set up an HTTPS reverse proxy before allowing public access.
3. Connect a model provider and a channel in the wizard, then mention the bot in chat. You can finish these steps later in the console.

For headless installs, set `OPENSUPERAGENT_SETUP_SKIP=1` to skip the wizard. Reset a forgotten password with `opensuperagent passwd` (npm) or `docker exec -it opensuperagent node dist/cli.js passwd` (Docker).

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

## Acknowledgements

The design draws on the DeepSeek Harness team’s [Super-agent Design Exploration](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg).

## License

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
