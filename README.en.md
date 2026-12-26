# OpenSuperAgent

**A self-hosted platform of 24/7 agents for enterprise teams.**

[English](README.en.md) | [简体中文](README.md)

Teammates mention one shared bot. Router assigns incoming work to internal agents or replies directly. Agents can delegate subtasks, and the platform delivers the result in the original conversation. GitHub, webhooks and schedules can also trigger work. Inspired by the DeepSeek Harness team's [Super-agent Design Exploration](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg).

The project is still in its early stages. Join in to explore and improve it.

## Quick start

Requires **Node.js >= 22.19.0** and access to a model API.

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

Open [http://127.0.0.1:7420](http://127.0.0.1:7420) and follow the first-run wizard to create the owner account and connect a model provider (every step except the account can be skipped). For headless installs set `OPENSUPERAGENT_SETUP_SKIP=1`; reset a forgotten password with `opensuperagent passwd`.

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

## License

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
