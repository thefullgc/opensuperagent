<p align="center">
  <a href="https://opensuperagent.hertzbeat.com/zh/"><img src="./resource/banner.png" width="850" alt="OpenSuperAgent — 一个机器人，一支 AI 团队。"></a>
</p>

**OpenSuperAgent** 是面向团队的智能体自部署平台。在飞书、Discord 或 Telegram 里 @ 同一个机器人，就能让多个智能体协作，结果会发回原会话。

设计受 DeepSeek Harness 团队[《Super-agent 设计探索》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)启发。

[![npm](https://img.shields.io/npm/v/opensuperagent)](https://www.npmjs.com/package/opensuperagent)
[![CI](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml/badge.svg)](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

[English](README.md) · **简体中文** · [官网](https://opensuperagent.hertzbeat.com/zh/) · [快速开始](#快速开始) · [运维指南](resource/operations.zh-CN.md) · [版本发布](https://github.com/thefullgc/opensuperagent/releases)

> @机器人 这个 PR 今天能上线吗？

Router 可以直接回答，也可以把请求交给协调智能体。有仓库权限时，协调智能体可以分派任务，让 Review 审查代码变更，让 QA 检查测试覆盖。GitHub 事件、Webhook 和定时计划也能触发任务。

![Router 将渠道请求分配给内部智能体](resource/flow.png)

<details>
<summary>查看 Router 路由详情</summary>

![Router 可以直接回复或将请求交给智能体](resource/router.png)

</details>

## 快速开始

任选一种方式启动，运行智能体需要模型 API 密钥。

### Docker

服务器部署，需能访问 GHCR。

```sh
docker run -d --name opensuperagent --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v osa_data:/data \
  ghcr.io/thefullgc/opensuperagent:latest
```

### npm

本机体验，需 Node.js ≥ 22.19.0。

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### Docker Compose

从源码构建，需 Git 和 Docker Compose。

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

### 首次设置

远程部署时，在本机运行 `ssh -N -L 7420:127.0.0.1:7420 user@server` 并保持连接。对外开放前请配置 HTTPS 反向代理。

打开[控制台](http://127.0.0.1:7420)，创建管理员账户，按引导接入模型和消息渠道，然后在群里 @ 机器人。

## 本地开发

```sh
npm ci && npm ci --prefix web
npm run dev -- serve   # 另一个终端跑 npm run dev:web
```

## 许可证

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
