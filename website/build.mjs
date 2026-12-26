import {
  cpSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const repo = "https://github.com/thefullgc/opensuperagent";
const url = "https://opensuperagent.hertzbeat.com/";
const version = JSON.parse(readFileSync("../package.json")).version;
rmSync("dist", { recursive: true, force: true });
cpSync("public", "dist", { recursive: true });
cpSync("../resource/router.png", "dist/router.png");
cpSync("../resource/banner.png", "dist/banner.png");
mkdirSync("dist/zh");
const commands = [
  [
    "Docker",
    String.raw`docker run -d --name opensuperagent --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v osa_data:/data \
  ghcr.io/thefullgc/opensuperagent:latest`,
  ],
  [
    "npm",
    `npm install -g opensuperagent
opensuperagent init
opensuperagent serve`,
  ],
  [
    "Docker Compose",
    `git clone ${repo}.git
cd opensuperagent
docker compose up -d --build`,
  ],
];
for (const zh of [false, true]) {
  const t = (en, cn) => (zh ? cn : en);
  const lang = t("en", "zh-CN");
  const title = t(
    "One bot. One team of AI agents.",
    "一个机器人，一支 AI 团队。",
  );
  const desc = t(
    "Mention one bot in your team chat. OpenSuperAgent routes the work to specialized AI agents and brings the answer back to the same thread.",
    "在群里 @ 一个机器人，OpenSuperAgent 就会把工作分给擅长各项任务的智能体，再把结果带回原会话。",
  );
  const hints = [
    t(
      "Recommended for servers. Docker runs the prebuilt image and keeps your data in the osa_data volume.",
      "推荐用于服务器。Docker 直接运行预构建镜像，数据保存在 osa_data 卷中。",
    ),
    t(
      "For a local trial with Node.js 22.19.0 or later. Keep the terminal open.",
      "本机已有 Node.js 22.19.0 或更高版本时，推荐用 npm 体验。请保持终端运行。",
    ),
    t(
      "Building your own changes? Install Git and Docker with Compose, then build from source.",
      "想修改源码？安装 Git 和带 Compose 的 Docker，再从源码构建。",
    ),
  ];
  const faq = [
    [
      t("Do I need a model API key?", "需要模型 API 密钥吗？"),
      t(
        "Yes. Add a provider in the setup wizard or later in Providers. Model usage is billed by your provider.",
        "需要。在引导页或稍后的模型服务商设置中配置密钥，模型调用费用由服务商收取。",
      ),
    ],
    [
      t("Where does my data go?", "数据保存在哪里？"),
      t(
        "Task history and configuration live on your host. Model providers and connected tools receive the data needed to process each request.",
        "任务记录和配置保存在你自己的主机上。模型服务商和已连接的工具会收到处理请求所需的数据。",
      ),
    ],
    [
      t("Can I add my own agents?", "可以添加自己的智能体吗？"),
      t(
        "Start from a template in the console. Choose a model, grant tool permissions and attach reusable skills for the role.",
        "在控制台从模板创建智能体，为它选择模型、授予工具权限并添加可复用的技能。",
      ),
    ],
    [
      t(
        "Can work start without a chat message?",
        "除了聊天，还能怎样触发任务？",
      ),
      t(
        "Connect a GitHub repository, send a webhook or set a schedule for recurring work like a weekly report.",
        "可以接入 GitHub 仓库、发送 Webhook，或设置定时任务来生成周报等。",
      ),
    ],
  ];
  const github = '<img width="21" height="21" src="/github.svg" alt="">';
  const brand =
    '<a class="brand" href="#top"><img width="40" height="40" src="/mark.svg" alt="">OpenSuperAgent</a>';
  const arrow =
    '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>';
  const start = t("Get started", "快速开始");
  const how = t("How it works", "工作原理");
  const path = t("", "zh/");
  writeFileSync(
    "dist/" + path + "index.html",
    `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenSuperAgent — ${title}</title><meta name="description" content="${desc}">
<meta property="og:title" content="OpenSuperAgent — ${title}"><meta property="og:description" content="${desc}"><meta property="og:image" content="${url}banner.png"><meta property="og:url" content="${url + path}">
<link rel="canonical" href="${url + path}"><link rel="alternate" hreflang="en" href="${url}"><link rel="alternate" hreflang="zh-CN" href="${url}zh/">
<link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/site.css"><script defer src="/site.js"></script></head>
<body id="top"><header>${brand}
<nav><a href="#how">${how}</a><a href="#install">${t("Installation", "安装部署")}</a><a href="#faq">${t("FAQ", "常见问题")}</a><a href="https://pizza.hertzbeat.com/" target="_blank" rel="noopener noreferrer">Pizza Agent ↗</a></nav>
<div class="actions"><a href="${t("/zh/", "/")}" lang="${t("zh-CN", "en")}"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="4.5" ry="10"/><path d="M2 12h20"/></svg>${t("中文", "EN")}</a><a class="git" href="${repo}" aria-label="GitHub">${github}<span>GitHub ↗</span></a></div></header>
<main>
<section class="hero"><div>
<a class="release" href="${repo}/releases"><i></i>v${version} &nbsp; / &nbsp; ${t("Open source · Self-hosted", "开源 · 自部署")}</a>
<h1>${t("One bot.", "一个机器人，")}<br><em>${t("A whole team.", "一支 AI 团队。")}</em></h1>
<p>${desc}</p>
<div class="actions"><a class="primary" href="#install">${start} ${arrow}</a><a class="secondary" href="#how"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h9a3 3 0 0 1 0 6H6a3 3 0 0 0 0 6h9"/></svg>${t("See an example", "查看示例")}</a></div></div>
<img class="team" src="/team.svg" width="640" height="490" alt=""></section>
<div class="channels"><small>${t("Works with", "支持接入")}</small>
<span>${github}GitHub</span><span><img src="/discord.svg" alt="">Discord</span><span><img src="/telegram.svg" alt="">Telegram</span>
<span><svg viewBox="0 0 32 32" fill="currentColor"><path d="M2 4q1 24 15 23 6-1 13-17L16 20ZM8 5l9 11L31 2 17 9Z"/></svg>${t("Feishu", "飞书")}</span>
<span><svg viewBox="0 0 32 32" stroke="currentColor" stroke-width="2.7" fill="none"><path d="M16 8 7 24m7 0h11M19 13l6 11"/><circle cx="16" cy="8" r="6"/><circle cx="7" cy="24" r="6"/><circle cx="25" cy="24" r="6"/></svg>Webhooks</span></div>
<section id="how"><div><small>${how}</small><h2>${t("Follow a request", "一次请求如何流转")}</h2>
<p>${t("Here’s how a team might review a pull request.", "以群里的一条消息为例。")}</p>
<blockquote>${t("@bot Can we ship this PR today?", "@机器人 这个 PR 今天能上线吗？")}</blockquote>
<ol>${[t("Router sends the request to the coordinator.", "Router 把请求交给协调智能体。"), t("The coordinator asks Review to inspect the diff and QA to check test coverage.", "协调智能体请 Review 审查代码变更，让 QA 检查测试覆盖。"), t("The bot replies in the thread with blockers and a release recommendation.", "机器人在原会话中回复阻塞项和上线建议。")].map((x) => "<li>" + x + "</li>").join("")}</ol></div>
<a href="/router.png"><img loading="lazy" width="2860" height="1280" src="/router.png" alt="${t("Router can reply directly or route a request to an agent", "Router 可以直接回复或将请求交给智能体")}"></a></section>
<section id="install"><small>${start}</small><h2>${t("Run OpenSuperAgent", "部署 OpenSuperAgent")}</h2>
<div class="choices">${commands.map(([name], i) => `<button aria-pressed="${i === 0}" aria-controls="cmd${i}">${name}</button>`).join("")}</div>
${commands.map(([, cmd], i) => `<div id="cmd${i}" ${i ? "hidden" : ""}><p>${hints[i]}</p><div class="terminal"><pre><code>${cmd}</code></pre><button aria-live="polite">${t("Copy", "复制")}</button></div></div>`).join("")}
<p>${t("Open", "打开")} <a href="http://127.0.0.1:7420">127.0.0.1:7420</a>${t(", create the owner account and connect a model and a channel. On a remote server, use an SSH tunnel for setup. Configure HTTPS before public access.", "，创建管理员账户，接入模型和消息渠道。远程部署请通过 SSH 隧道完成初始化，对外开放前配置 HTTPS。")}</p></section>
<section id="faq"><h2>${t("Common questions", "常见问题")}</h2>${faq.map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join("")}</section>
</main><footer>${brand}<a href="${repo}">GitHub</a><a href="${repo}/issues">${t("Issues", "问题反馈")}</a><a href="${repo}/blob/HEAD/LICENSE">Apache 2.0</a></footer></body></html>`,
  );
}
