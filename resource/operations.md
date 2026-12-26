# Operations guide

[← OpenSuperAgent](../README.md)

## Docker configuration

Both Docker methods persist data at `/data` in **different volumes** by default. Compose reads `OPENSUPERAGENT_HOST_IP` and `OPENSUPERAGENT_HOST_PORT` from the repository’s `.env`. If you mount `/app/config.yaml`, keep `console.listen: 0.0.0.0:7420` inside the container.

## Setup and password recovery

Check service health on the host with `curl -fsS http://127.0.0.1:7420/health`.

For headless installs, set `OPENSUPERAGENT_SETUP_SKIP=1` to skip the wizard. Reset a forgotten password with `opensuperagent passwd` (npm) or `docker exec -it opensuperagent node dist/cli.js passwd` (Docker).

## Operate a shared bot

- In System settings, change the language under Interface preferences. This setting applies to the current browser.
- Use the overview to inspect routing relationships and active or failed tasks. Create agents from templates, manage permissions, and restore inactive agents. Debug requests go through Router and may execute tools.
- The Channels page includes optional Feishu task receipts and per-repository GitHub webhook review requests. Automatic review requests apply to allowlisted senders opening a non-draft same-repository PR or marking it ready for review. Check actual repository and tool permissions before enabling. Both features default to off.
- Search recorded inputs in Message trace. In Delivery issues, verify uncertain deliveries before resending confirmed failures. Resending does not rerun a task.

## Agent settings and upgrades

The `agent` section of `config.yaml` controls the engine, model call budget per run and tool output length. Set `OPENSUPERAGENT_LLM_AGENT_MODEL` or `agentModel` in `secrets/llm.json` to initialize the default model. Use Providers to edit existing routes.

Stop the previous service and back up its data directory before upgrading. On first start the catalog migrates automatically, preserving task snapshots. Existing configuration files still load, with new keys taking precedence. Custom clients should use `routing.agent`, `agentIds`, `health.queues.agents` and `health.routing.agent`.
