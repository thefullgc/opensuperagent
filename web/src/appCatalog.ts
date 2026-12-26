// Connection templates only. Credentials and worker grants belong to each saved connection.
export interface AppTemplate {
  id: string;
  name: string;
  url: string;
  docs: string;
}
export const appCatalog: AppTemplate[] = [
  {
    id: "github",
    name: "GitHub",
    url: "https://api.githubcopilot.com/mcp/",
    docs: "https://github.com/github/github-mcp-server",
  },
  {
    id: "notion",
    name: "Notion",
    url: "https://mcp.notion.com/mcp",
    docs: "https://developers.notion.com/docs/mcp",
  },
  {
    id: "linear",
    name: "Linear",
    url: "https://mcp.linear.app/mcp",
    docs: "https://linear.app/docs/mcp",
  },
  {
    id: "sentry",
    name: "Sentry",
    url: "https://mcp.sentry.dev/mcp",
    docs: "https://mcp.sentry.dev/",
  },
  {
    id: "supabase",
    name: "Supabase",
    url: "https://mcp.supabase.com/mcp",
    docs: "https://supabase.com/docs/guides/ai-tools/mcp",
  },
  {
    id: "gitlab",
    name: "GitLab",
    url: "https://gitlab.com/api/v4/mcp",
    docs: "https://docs.gitlab.com/user/model_context_protocol/mcp_server/",
  },
  {
    id: "vercel",
    name: "Vercel",
    url: "https://mcp.vercel.com",
    docs: "https://vercel.com/docs/agent-resources/vercel-mcp",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    url: "https://mcp.cloudflare.com/mcp",
    docs: "https://github.com/cloudflare/mcp",
  },
  {
    id: "neon",
    name: "Neon",
    url: "https://mcp.neon.tech/mcp",
    docs: "https://neon.com/docs/ai/neon-mcp-server",
  },
  {
    id: "stripe",
    name: "Stripe",
    url: "https://mcp.stripe.com",
    docs: "https://docs.stripe.com/mcp",
  },
];
