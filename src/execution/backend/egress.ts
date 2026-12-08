/**
 * Host-side model egress. The API key stays in this process.
 * `session.prompt` carries a baseUrl that points here, never the key.
 *
 * The server listens on loopback HTTPS. A sandboxed Worker has its own
 * network namespace, so each task splices a mode-0600 unix socket onto this
 * listener. The child then dials 127.0.0.1 inside the namespace.
 */

import { spawnSync } from "node:child_process";
import { createServer as createHttpsServer } from "node:https";
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { GUEST_PROXY_PORT } from "./protocol.js";

export interface ProxyProvider {
  id: string;
  protocol: "openai-compatible" | "anthropic";
  /** Real upstream base URL. The child never receives this key. */
  baseUrl: string;
  apiKey: string;
}

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "authorization",
  "x-api-key",
  "api-key",
]);

export class ModelProxy {
  private readonly providers = new Map<string, ProxyProvider>();
  port = 0;
  private constructor(
    private readonly server: ReturnType<typeof createHttpsServer>,
    readonly caPem: string,
    private readonly directory: string,
  ) {}

  static async start(directory: string): Promise<ModelProxy> {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const certPath = join(directory, "cert.pem");
    const keyPath = join(directory, "key.pem");
    const generated = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "1",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { encoding: "utf8" },
    );
    if (generated.status !== 0) {
      throw new Error(
        `ModelProxy could not mint a loopback certificate: ${generated.stderr || generated.error?.message || "openssl failed"}`,
      );
    }
    chmodSync(keyPath, 0o600);
    chmodSync(certPath, 0o644);
    const cert = readFileSync(certPath);
    const key = readFileSync(keyPath);
    const proxy = new ModelProxy(
      createHttpsServer({ cert, key }),
      cert.toString("utf8"),
      directory,
    );
    proxy.server.on("request", (req, res) => {
      void proxy.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = proxy.server.address();
    if (!address || typeof address === "string") {
      throw new Error("ModelProxy did not bind a loopback port");
    }
    proxy.port = address.port;
    return proxy;
  }

  register(provider: ProxyProvider): void {
    let url: URL;
    try {
      url = new URL(provider.baseUrl);
    } catch {
      throw new Error(`provider ${provider.id} baseUrl is not a URL`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`provider ${provider.id} baseUrl must be http or https`);
    }
    if (!provider.id || provider.id.includes("/")) {
      throw new Error("provider id must be a single path segment");
    }
    this.providers.set(provider.id, { ...provider, baseUrl: url.toString() });
  }

  /** URL the sandboxed Worker puts on `session.prompt`. No key. */
  guestBaseUrl(providerId: string): string {
    return this.baseUrl(providerId, GUEST_PROXY_PORT);
  }

  /** Direct loopback URL for the host process (tests and local checks). */
  localBaseUrl(providerId: string): string {
    return this.baseUrl(providerId, this.port);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    rmSync(this.directory, { recursive: true, force: true });
  }

  private baseUrl(providerId: string, port: number): string {
    const provider = this.require(providerId);
    const upstream = new URL(provider.baseUrl);
    const suffix = upstream.pathname === "/" ? "" : upstream.pathname.replace(/\/$/, "");
    return `https://127.0.0.1:${port}/egress/${encodeURIComponent(providerId)}${suffix}`;
  }

  private require(providerId: string): ProxyProvider {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`provider ${providerId} is not registered`);
    return provider;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "https://127.0.0.1");
      const match = /^\/egress\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (!match) {
        fail(res, 404, "not found");
        return;
      }
      const provider = this.providers.get(decodeURIComponent(match[1] ?? ""));
      if (!provider) {
        fail(res, 403, "provider is not allowed");
        return;
      }
      const upstream = new URL(provider.baseUrl);
      const prefix = upstream.pathname === "/" ? "" : upstream.pathname.replace(/\/$/, "");
      const rest = match[2] ?? "/";
      if (prefix && rest !== prefix && !rest.startsWith(`${prefix}/`)) {
        fail(res, 403, "path is outside the provider base URL");
        return;
      }
      const target = new URL(upstream.origin);
      target.pathname = rest;
      target.search = url.search;
      if (target.host !== upstream.host) {
        fail(res, 403, "upstream host is not the configured provider");
        return;
      }
      await this.forward(req, res, provider, target);
    } catch {
      if (!res.headersSent) fail(res, 502, "egress failed");
      else res.end();
    }
  }

  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    provider: ProxyProvider,
    target: URL,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (HOP_HEADERS.has(name.toLowerCase()) || value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    if (provider.protocol === "anthropic") {
      headers["x-api-key"] = provider.apiKey;
      headers["anthropic-version"] ??= "2023-06-01";
    } else {
      headers.authorization = `Bearer ${provider.apiKey}`;
    }
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const options: RequestOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
    };
    return new Promise((resolve) => {
      const upstream = transport(options, (up) => {
        const responseHeaders: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(up.headers)) {
          if (value === undefined || HOP_HEADERS.has(name.toLowerCase())) continue;
          responseHeaders[name] = value;
        }
        res.writeHead(up.statusCode ?? 502, responseHeaders);
        up.pipe(res);
        up.on("end", () => resolve());
        up.on("error", () => resolve());
      });
      upstream.on("error", () => {
        if (!res.headersSent) fail(res, 502, "upstream connection failed");
        else res.end();
        resolve();
      });
      req.pipe(upstream);
    });
  }
}

function fail(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(message);
}
