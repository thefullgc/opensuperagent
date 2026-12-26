# OpenSuperAgent website

The public site is separate from the admin console in `web/`. English is served at [the root](https://opensuperagent.hertzbeat.com/), Chinese at [/zh/](https://opensuperagent.hertzbeat.com/zh/).

From this directory, run `node build.mjs` and serve `dist/` with a static server such as `python3 -m http.server 8080 --directory dist --bind 127.0.0.1`. No npm install is required.

To publish, run `wrangler deploy` from this directory with Cloudflare access to hertzbeat.com. Wrangler rebuilds both pages and uploads only `dist/` to the `opensuperagent-site` Worker. Redeploy after a release to refresh the version from the root package.json.

The Manrope font is bundled under the [OFL](public/manrope-LICENSE.txt). GitHub, Discord and Telegram icons come from [Simple Icons](https://simpleicons.org/).
