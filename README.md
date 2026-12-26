<p align="center">
  <a href="https://opensuperagent.hertzbeat.com/"><img src="./resource/banner.png" width="850" alt="OpenSuperAgent — One bot. A whole team."></a>
</p>

**OpenSuperAgent** is a self-hosted platform for coordinating AI agents through one bot. Mention the bot in Feishu, Discord or Telegram and it replies in the same conversation.

The design draws on the DeepSeek Harness team’s [Super-agent Design Exploration](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg).

[![npm](https://img.shields.io/npm/v/opensuperagent)](https://www.npmjs.com/package/opensuperagent)
[![CI](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml/badge.svg)](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Website](https://opensuperagent.hertzbeat.com/) · [Quick start](#quick-start) · [Operations](resource/operations.md) · [Releases](https://github.com/thefullgc/opensuperagent/releases)

> @bot Can we ship this PR today?

Router can answer directly or delegate the request to a coordinator. With repository access, Review can check the diff while QA checks test coverage. GitHub events, webhooks and schedules can also trigger tasks.

![Router connects incoming requests to internal agents](resource/flow.png)

<details>
<summary>View the Router trace</summary>

![Router can reply directly or route a request to an agent](resource/router.png)

</details>

## Quick start

Choose one method. You’ll need a model API key to run agents.

### Docker

Run the prebuilt image on a server with access to GHCR.

```sh
docker run -d --name opensuperagent --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v osa_data:/data \
  ghcr.io/thefullgc/opensuperagent:latest
```

### npm

Try it locally with Node.js ≥ 22.19.0.

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### Docker Compose

Build from source with Git and Docker Compose.

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

### First run

For a remote server, keep an SSH tunnel open with `ssh -N -L 7420:127.0.0.1:7420 user@server`. Configure an HTTPS reverse proxy before allowing public access.

Open [the console](http://127.0.0.1:7420), create the owner account and connect a model provider and a chat channel. Then mention the bot in chat.

## Develop locally

```sh
npm ci && npm ci --prefix web
npm run dev -- serve   # run npm run dev:web in another terminal
```

## License

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
