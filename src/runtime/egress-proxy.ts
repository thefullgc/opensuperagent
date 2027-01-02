import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIPv4, isIPv6, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { lookup } from "node:dns/promises";
import { randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { EnvironmentNetworkConfig } from "../types.js";
import type { VaultCredential } from "../settings/store.js";

export interface ProxyCredentialBinding {
  id: string;
  vaultId: string;
  envVar: string;
  placeholder: string;
  realValue: string;
  allowDomains: string[];
  headerName?: string;
}

export interface SandboxEgressRegistration {
  sandboxId: string;
  taskId: string;
  token: string;
  network: EnvironmentNetworkConfig;
  credentials: ProxyCredentialBinding[];
}

export interface EgressAuditEvent {
  sandboxId: string;
  taskId: string;
  action: "allowed" | "blocked" | "exfiltration_blocked";
  host: string;
  port: number;
  method: string;
  reason?: string;
}

interface MitmContext {
  reg: SandboxEgressRegistration;
  host: string;
  port: number;
  resolvedIp: string;
}

interface CaMaterial {
  dir: string;
  certPath: string;
  keyPath: string;
  caPem: string;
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
]);

/**
 * Universal HTTP/HTTPS Egress & Credential Proxy for isolated Agent sandboxes.
 *
 * - Enforces per-Environment network policies (`none` | `egress-allowlist` | `intranet` | `full`).
 * - Always blocks cloud metadata (169.254.0.0/16) and host loopback SSRF.
 * - Transparent HTTPS MITM credential substitution (Anthropic Vault pattern):
 *   when a sandbox has `env_proxy` credentials and an ephemeral Root CA is configured,
 *   HTTPS CONNECT tunnels are terminated with an on-the-fly leaf cert signed by the CA.
 *   Opaque placeholders (`osa_vsec_...`) in headers, URLs, or bodies are replaced with
 *   real secrets ONLY when the destination host matches `allowDomains`; sending a
 *   placeholder to any other host is rejected with 403 and audited.
 */
export class EgressProxy {
  private server: Server | null = null;
  private mitmServer: Server | null = null;
  private readonly sandboxes = new Map<string, SandboxEgressRegistration>();
  private readonly byToken = new Map<string, SandboxEgressRegistration>();
  private readonly mitmContexts = new WeakMap<Socket, MitmContext>();
  private readonly activeSockets = new Set<Socket>();
  private readonly leafCache = new Map<
    string,
    { cert: string; key: string; expiresAt: number }
  >();
  private readonly leafInFlight = new Map<
    string,
    Promise<{ cert: string; key: string; expiresAt: number }>
  >();
  private ca: CaMaterial | null = null;
  private readonly allowLoopbackForTests: boolean;
  private readonly upstreamRejectUnauthorized: boolean;

  port = 0;
  host = "127.0.0.1";

  constructor(
    private readonly onAudit?: (event: EgressAuditEvent) => void,
    opts?: {
      /** Strictly for unit tests hitting a local mock upstream. Never set in production. */
      allowLoopbackForTests?: boolean;
      upstreamRejectUnauthorized?: boolean;
    },
  ) {
    this.allowLoopbackForTests = opts?.allowLoopbackForTests === true;
    this.upstreamRejectUnauthorized = opts?.upstreamRejectUnauthorized ?? true;
  }

  get caCertPath(): string | null {
    return this.ca?.certPath ?? null;
  }

  get caPem(): string | null {
    return this.ca?.caPem ?? null;
  }

  async start(bindHost = "127.0.0.1", bindPort = 0, caDir?: string): Promise<void> {
    if (this.server) return;
    if (caDir) {
      this.ca = ensureEphemeralCa(caDir);
    }

    // Internal HTTP server used strictly to parse decrypted HTTP/1.1 inside MITM TLSSockets
    this.mitmServer = createServer((req, res) => {
      void this.handleMitmHttp(req, res);
    });

    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as Socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPort, bindHost, () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("EgressProxy failed to bind TCP port");
    }
    this.server = server;
    this.host = addr.address;
    this.port = addr.port;
  }

  async close(): Promise<void> {
    const server = this.server;
    const mitm = this.mitmServer;
    this.server = null;
    this.mitmServer = null;
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    this.activeSockets.clear();
    this.sandboxes.clear();
    this.byToken.clear();
    this.leafCache.clear();
    mitm?.closeAllConnections();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  registerSandbox(input: {
    sandboxId: string;
    taskId: string;
    network: EnvironmentNetworkConfig;
    proxyCredentials: (VaultCredential & { vaultId: string })[];
    fixedToken?: string;
  }): {
    token: string;
    proxyUrlForHost: string;
    placeholderEnv: Record<string, string>;
    bindings: ProxyCredentialBinding[];
  } {
    const token = input.fixedToken ?? randomBytes(20).toString("hex");
    const placeholderEnv: Record<string, string> = {};
    const bindings: ProxyCredentialBinding[] = [];
    for (const cred of input.proxyCredentials) {
      if (cred.kind !== "env_proxy" || !cred.envVar || !cred.value) continue;
      const placeholder = `osa_vsec_${randomBytes(16).toString("hex")}`;
      placeholderEnv[cred.envVar] = placeholder;
      bindings.push({
        id: cred.id,
        vaultId: cred.vaultId,
        envVar: cred.envVar,
        placeholder,
        realValue: cred.value,
        allowDomains: cred.allowDomains.map((d) => d.toLowerCase()),
        headerName: cred.headerName,
      });
    }
    const reg: SandboxEgressRegistration = {
      sandboxId: input.sandboxId,
      taskId: input.taskId,
      token,
      network: input.network,
      credentials: bindings,
    };
    this.unregisterSandbox(input.sandboxId);
    this.sandboxes.set(input.sandboxId, reg);
    this.byToken.set(token, reg);

    const auth = `${encodeURIComponent(input.sandboxId)}:${token}`;
    return {
      token,
      proxyUrlForHost: `http://${auth}@127.0.0.1:${this.port}`,
      placeholderEnv,
      bindings,
    };
  }

  unregisterSandbox(sandboxId: string): void {
    const existing = this.sandboxes.get(sandboxId);
    if (!existing) return;
    this.sandboxes.delete(sandboxId);
    this.byToken.delete(existing.token);
  }

  private authenticateProxy(req: IncomingMessage): SandboxEgressRegistration | null {
    const header = req.headers["proxy-authorization"];
    if (!header || !header.startsWith("Basic ")) return null;
    try {
      const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep <= 0) return null;
      const sandboxId = decodeURIComponent(decoded.slice(0, sep));
      const token = decoded.slice(sep + 1);
      const reg = this.sandboxes.get(sandboxId);
      if (!reg || !safeTokenEqual(reg.token, token)) return null;
      return reg;
    } catch {
      return null;
    }
  }

  private async handleConnect(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): Promise<void> {
    const reg = this.authenticateProxy(req);
    if (!reg) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="osa"\r\n\r\n',
      );
      clientSocket.destroy();
      return;
    }
    const parsedAuthority = parseConnectAuthority(req.url ?? "");
    if (!parsedAuthority || !isValidDestinationHost(parsedAuthority.host)) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const { host, port } = parsedAuthority;

    const decision = await checkDestinationPolicy(host, reg.network, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    if (!decision.allowed) {
      this.onAudit?.({
        sandboxId: reg.sandboxId,
        taskId: reg.taskId,
        action: "blocked",
        host,
        port,
        method: "CONNECT",
        reason: decision.reason,
      });
      clientSocket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by OpenSuperAgent egress policy: ${decision.reason}\n`,
      );
      clientSocket.destroy();
      return;
    }

    const targetAddress = decision.resolvedIp ?? host;

    // When the sandbox holds `env_proxy` credentials and our CA is active,
    // transparently terminate TLS to substitute placeholders on allowlisted hosts
    // and catch exfiltration attempts on any other host.
    if (this.ca && this.mitmServer && reg.credentials.length > 0) {
      try {
        const leaf = await this.getOrMintLeafCert(host);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) clientSocket.unshift(head);
        const tlsSocket = new TLSSocket(clientSocket, {
          isServer: true,
          key: leaf.key,
          cert: leaf.cert,
        });
        this.activeSockets.add(tlsSocket);
        this.activeSockets.add(clientSocket);
        tlsSocket.once("close", () => {
          this.activeSockets.delete(tlsSocket);
          this.activeSockets.delete(clientSocket);
        });
        this.mitmContexts.set(tlsSocket, {
          reg,
          host,
          port,
          resolvedIp: targetAddress,
        });
        tlsSocket.on("error", () => {
          if (!tlsSocket.destroyed) tlsSocket.destroy();
        });
        this.mitmServer.emit("connection", tlsSocket);
        return;
      } catch {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          clientSocket.destroy();
        }
        return;
      }
    }

    // Standard raw TCP CONNECT tunnel when no env_proxy credentials are mounted
    this.activeSockets.add(clientSocket);
    const upstream = netConnect(port, targetAddress, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    this.activeSockets.add(upstream);
    const cleanup = () => {
      this.activeSockets.delete(clientSocket);
      this.activeSockets.delete(upstream);
    };
    upstream.once("close", cleanup);
    clientSocket.once("close", cleanup);
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        clientSocket.destroy();
      }
    });
    clientSocket.on("error", () => upstream.destroy());
  }

  /** Handle decrypted HTTP/1.1 requests inside a MITM CONNECT tunnel. */
  private async handleMitmHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ctx = this.mitmContexts.get(req.socket);
    if (!ctx) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Missing MITM context");
      return;
    }
    const { reg, host, port, resolvedIp } = ctx;
    const rawPath = req.url ?? "/";
    const target = new URL(`https://${host}:${port}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`);

    await this.rewriteAndForward(req, res, {
      reg,
      target,
      resolvedHost: resolvedIp,
      port,
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";

    if (rawUrl.startsWith("/vault-egress/")) {
      await this.handleVaultReverseEgress(req, res, rawUrl);
      return;
    }

    const reg = this.authenticateProxy(req);
    if (!reg) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="osa"' });
      res.end("Proxy authentication required");
      return;
    }

    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Absolute proxy URL required");
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Only HTTP(S) protocols are supported");
      return;
    }

    const host = target.hostname.toLowerCase();
    const port = Number(target.port || (target.protocol === "https:" ? "443" : "80"));
    const decision = await checkDestinationPolicy(host, reg.network, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    if (!decision.allowed) {
      this.onAudit?.({
        sandboxId: reg.sandboxId,
        taskId: reg.taskId,
        action: "blocked",
        host,
        port,
        method: req.method ?? "GET",
        reason: decision.reason,
      });
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(`Blocked by OpenSuperAgent egress policy: ${decision.reason}`);
      return;
    }

    await this.rewriteAndForward(req, res, {
      reg,
      target,
      resolvedHost: decision.resolvedIp ?? host,
      port,
    });
  }

  private async rewriteAndForward(
    req: IncomingMessage,
    res: ServerResponse,
    opts: {
      reg: SandboxEgressRegistration;
      target: URL;
      resolvedHost: string;
      port: number;
    },
  ): Promise<void> {
    const { reg, target, resolvedHost, port } = opts;
    const host = target.hostname.toLowerCase();
    const headers: Record<string, string> = {};
    let pathAndQuery = `${target.pathname}${target.search}`;

    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_HEADERS.has(lower) || lower === "content-length" || v === undefined) continue;
      const val = Array.isArray(v) ? v.join(", ") : v;
      const rewritten = rewritePlaceholders(val, host, reg.credentials);
      if (rewritten.exfiltrationBlocked) {
        this.onAudit?.({
          sandboxId: reg.sandboxId,
          taskId: reg.taskId,
          action: "exfiltration_blocked",
          host,
          port,
          method: req.method ?? "GET",
          reason: rewritten.reason,
        });
        res.writeHead(403, { "content-type": "text/plain" });
        res.end(`Blocked credential exfiltration attempt: ${rewritten.reason}`);
        return;
      }
      headers[k] = rewritten.value;
    }

    const urlRewritten = rewritePlaceholders(pathAndQuery, host, reg.credentials);
    if (urlRewritten.exfiltrationBlocked) {
      this.onAudit?.({
        sandboxId: reg.sandboxId,
        taskId: reg.taskId,
        action: "exfiltration_blocked",
        host,
        port,
        method: req.method ?? "GET",
        reason: urlRewritten.reason,
      });
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(`Blocked credential exfiltration attempt: ${urlRewritten.reason}`);
      return;
    }
    pathAndQuery = urlRewritten.value;

    // Buffer request bodies when credentials are present so body-embedded
    // placeholders are also substituted or blocked from exfiltration.
    // Fail closed with 413 if body exceeds the inspection cap (never hang or leak unchecked bytes).
    let bodyBuf: Buffer | undefined;
    if (
      reg.credentials.length > 0 &&
      req.method &&
      !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())
    ) {
      const readRes = await readBufferedBody(req, 2 * 1024 * 1024);
      if (readRes.overflow) {
        res.writeHead(413, { "content-type": "text/plain" });
        res.end("Request body exceeds 2 MB egress credential inspection limit");
        return;
      }
      const rawBody = readRes.body;
      if (rawBody.includes(Buffer.from("osa_vsec_"))) {
        const asText = rawBody.toString("utf8");
        const bodyRewritten = rewritePlaceholders(asText, host, reg.credentials);
        if (bodyRewritten.exfiltrationBlocked) {
          this.onAudit?.({
            sandboxId: reg.sandboxId,
            taskId: reg.taskId,
            action: "exfiltration_blocked",
            host,
            port,
            method: req.method,
            reason: bodyRewritten.reason,
          });
          res.writeHead(403, { "content-type": "text/plain" });
          res.end(`Blocked credential exfiltration attempt: ${bodyRewritten.reason}`);
          return;
        }
        bodyBuf = Buffer.from(bodyRewritten.value, "utf8");
      } else {
        bodyBuf = rawBody;
      }
      headers["content-length"] = String(bodyBuf.length);
    }

    await this.pipeUpstream(
      req,
      res,
      target,
      resolvedHost,
      port,
      pathAndQuery,
      headers,
      bodyBuf,
    );
  }

  private async handleVaultReverseEgress(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
  ): Promise<void> {
    const parsedPath = new URL(rawUrl, "http://127.0.0.1");
    const match = /^\/vault-egress\/([^/]+)\/([^/]+)\/(https|http)\/([^/]+)(\/.*)?$/.exec(
      parsedPath.pathname,
    );
    if (!match) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Invalid vault-egress path");
      return;
    }
    const [, token, credId, scheme, rawHost, restPath] = match;
    if (scheme === "http" && !this.allowLoopbackForTests) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Vault reverse egress requires https");
      return;
    }
    const reg = this.byToken.get(token!);
    if (!reg || !safeTokenEqual(reg.token, token!)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Invalid sandbox egress token");
      return;
    }
    const cred = reg.credentials.find((c) => c.id === decodeURIComponent(credId!));
    if (!cred) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Credential not granted to this sandbox");
      return;
    }
    let host: string;
    try {
      host = decodeURIComponent(rawHost!).toLowerCase();
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Invalid host");
      return;
    }
    if (!isValidDestinationHost(host)) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Invalid destination host");
      return;
    }
    if (!domainMatchesAny(host, cred.allowDomains)) {
      this.onAudit?.({
        sandboxId: reg.sandboxId,
        taskId: reg.taskId,
        action: "exfiltration_blocked",
        host,
        port: scheme === "https" ? 443 : 80,
        method: req.method ?? "GET",
        reason: `Host ${host} is not in credential ${cred.id} allowDomains`,
      });
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(`Host ${host} is not allowed for credential ${cred.id}`);
      return;
    }
    const decision = await checkDestinationPolicy(host, reg.network, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    if (!decision.allowed) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(`Blocked by egress policy: ${decision.reason}`);
      return;
    }
    const target = new URL(`${scheme}://${host}${restPath ?? "/"}${parsedPath.search}`);
    const port = Number(target.port || (scheme === "https" ? "443" : "80"));
    const credHeaderLower = cred.headerName?.toLowerCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        HOP_HEADERS.has(lower) ||
        lower === "host" ||
        lower === "authorization" ||
        (credHeaderLower && lower === credHeaderLower) ||
        v === undefined
      )
        continue;
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    headers.host = target.host;
    if (cred.headerName) {
      headers[cred.headerName] = cred.realValue;
    } else {
      headers.authorization = `Bearer ${cred.realValue}`;
    }
    await this.pipeUpstream(
      req,
      res,
      target,
      decision.resolvedIp ?? target.hostname,
      port,
      `${target.pathname}${target.search}`,
      headers,
    );
  }

  private pipeUpstream(
    req: IncomingMessage,
    res: ServerResponse,
    target: URL,
    resolvedHost: string,
    port: number,
    path: string,
    headers: Record<string, string>,
    bufferedBody?: Buffer,
  ): Promise<void> {
    const isHttps = target.protocol === "https:";
    const transport = isHttps ? httpsRequest : httpRequest;
    return new Promise((resolve) => {
      const upstream = transport(
        {
          protocol: target.protocol,
          hostname: resolvedHost,
          servername: isHttps && !isIPv4(target.hostname) && !isIPv6(target.hostname)
            ? target.hostname
            : undefined,
          rejectUnauthorized: isHttps ? this.upstreamRejectUnauthorized : undefined,
          port,
          path,
          method: req.method,
          headers: { ...headers, host: target.host },
        },
        (up) => {
          const outHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(up.headers)) {
            if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
            outHeaders[k] = v;
          }
          res.writeHead(up.statusCode ?? 502, outHeaders);
          up.pipe(res);
          up.on("end", () => resolve());
          up.on("error", () => resolve());
        },
      );
      res.once("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("Upstream connection failed");
        } else {
          res.end();
        }
        resolve();
      });
      if (bufferedBody !== undefined) {
        upstream.end(bufferedBody);
      } else {
        req.pipe(upstream);
      }
    });
  }

  private async getOrMintLeafCert(host: string): Promise<{ cert: string; key: string }> {
    if (!isValidDestinationHost(host)) {
      throw new Error(`Invalid TLS host for leaf certificate: ${host}`);
    }
    const now = Date.now();
    const cached = this.leafCache.get(host);
    if (cached && cached.expiresAt > now) {
      // LRU bump
      this.leafCache.delete(host);
      this.leafCache.set(host, cached);
      return cached;
    }
    if (cached) this.leafCache.delete(host);
    const pending = this.leafInFlight.get(host);
    if (pending) return pending;

    const ca = this.ca;
    if (!ca) throw new Error("Egress CA is not initialized");

    const job = (async () => {
      const safeHost = host.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
      const tmpPrefix = join(ca.dir, `leaf-${safeHost}-${randomBytes(4).toString("hex")}`);
      const keyPath = `${tmpPrefix}.key`;
      const csrPath = `${tmpPrefix}.csr`;
      const certPath = `${tmpPrefix}.crt`;
      const extPath = `${tmpPrefix}.ext`;
      const san = isIPv4(host) || isIPv6(host) ? `IP:${host}` : `DNS:${host}`;
      try {
        writeFileSync(
          extPath,
          `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`,
          { mode: 0o600 },
        );
        await execFileAsync(
          "openssl",
          [
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            csrPath,
            "-subj",
            `/CN=${host.slice(0, 60)}`,
          ],
          { encoding: "utf8", timeout: 15_000 },
        );
        await execFileAsync(
          "openssl",
          [
            "x509",
            "-req",
            "-in",
            csrPath,
            "-CA",
            ca.certPath,
            "-CAkey",
            ca.keyPath,
            "-CAcreateserial",
            "-out",
            certPath,
            "-days",
            "2",
            "-sha256",
            "-extfile",
            extPath,
          ],
          { encoding: "utf8", timeout: 15_000 },
        );
        const pair = {
          cert: readFileSync(certPath, "utf8"),
          key: readFileSync(keyPath, "utf8"),
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        };
        if (this.leafCache.size >= 200) {
          const oldest = this.leafCache.keys().next().value;
          if (oldest) this.leafCache.delete(oldest);
        }
        this.leafCache.set(host, pair);
        return pair;
      } finally {
        for (const f of [keyPath, csrPath, certPath, extPath]) {
          try {
            rmSync(f, { force: true });
          } catch {
            /* ignore */
          }
        }
      }
    })();

    this.leafInFlight.set(host, job);
    try {
      return await job;
    } finally {
      this.leafInFlight.delete(host);
    }
  }
}

function ensureEphemeralCa(dir: string): CaMaterial {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const certPath = join(dir, "egress-ca.pem");
  const keyPath = join(dir, "egress-ca-key.pem");
  let needsMint = !existsSync(certPath) || !existsSync(keyPath);
  if (!needsMint) {
    try {
      const cert = new X509Certificate(readFileSync(certPath));
      const validToMs = Date.parse(cert.validTo);
      // Regenerate if expired or within 24 hours of expiration
      if (!Number.isFinite(validToMs) || validToMs - Date.now() < 24 * 60 * 60 * 1000) {
        needsMint = true;
      }
    } catch {
      needsMint = true;
    }
  }
  if (needsMint) {
    const res = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "30",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=OpenSuperAgent Egress CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(
        `EgressProxy failed to generate CA certificate: ${res.stderr || res.error?.message || "openssl error"}`,
      );
    }
    chmodSync(keyPath, 0o600);
    chmodSync(certPath, 0o644);
  }
  return {
    dir,
    certPath,
    keyPath,
    caPem: readFileSync(certPath, "utf8"),
  };
}

function readBufferedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ body: Buffer; overflow: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (res: { body: Buffer; overflow: boolean }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        done({ body: Buffer.alloc(0), overflow: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => done({ body: Buffer.concat(chunks), overflow: false }));
    req.on("error", () => done({ body: Buffer.alloc(0), overflow: true }));
  });
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseConnectAuthority(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  const ipv6Match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed);
  if (ipv6Match) {
    const host = ipv6Match[1]!.toLowerCase();
    const port = Number(ipv6Match[2]);
    if (!isIPv6(host) || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const hostPortMatch = /^([^:\[\]\s]+):(\d{1,5})$/.exec(trimmed);
  if (!hostPortMatch) return null;
  const host = hostPortMatch[1]!.toLowerCase();
  const port = Number(hostPortMatch[2]);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function isValidDestinationHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host.length > 253) return false;
  if (isIPv4(host) || isIPv6(host)) return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
    host,
  );
}

export function rewritePlaceholders(
  input: string,
  targetHost: string,
  credentials: readonly ProxyCredentialBinding[],
): { value: string; exfiltrationBlocked: boolean; reason?: string } {
  let out = input;
  for (const cred of credentials) {
    if (!out.includes(cred.placeholder)) continue;
    if (!domainMatchesAny(targetHost, cred.allowDomains)) {
      return {
        value: input,
        exfiltrationBlocked: true,
        reason: `Credential ${cred.envVar} (${cred.id}) is not permitted for host ${targetHost}`,
      };
    }
    out = out.split(cred.placeholder).join(cred.realValue);
  }
  return { value: out, exfiltrationBlocked: false };
}

export function domainMatchesAny(host: string, patterns: readonly string[]): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern || pattern === "*") continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (!suffix || suffix === "*") continue;
      if (normalized === suffix || normalized.endsWith(`.${suffix}`)) return true;
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

export async function checkDestinationPolicy(
  host: string,
  network: EnvironmentNetworkConfig,
  opts?: { allowLoopbackForTests?: boolean },
): Promise<{ allowed: boolean; reason?: string; resolvedIp?: string }> {
  if (network.policy === "none") {
    return { allowed: false, reason: "network policy is none" };
  }
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !opts?.allowLoopbackForTests &&
    (normalized === "localhost" || normalized.endsWith(".localhost"))
  ) {
    return { allowed: false, reason: "loopback host is forbidden" };
  }

  if (network.policy === "egress-allowlist") {
    if (!domainMatchesAny(normalized, network.allowDomains ?? [])) {
      return {
        allowed: false,
        reason: `host ${normalized} is not in allowDomains`,
      };
    }
  }

  let ip = normalized;
  if (!isIPv4(normalized) && !isIPv6(normalized)) {
    try {
      const records = await lookup(normalized, { all: true });
      if (records.length === 0) {
        return { allowed: false, reason: `DNS lookup returned no addresses for ${normalized}` };
      }
      // Reject if ANY resolved address is forbidden (prevents dual-stack metadata bypass).
      for (const rec of records) {
        if (
          isLoopbackOrMetadataIp(rec.address) &&
          !(opts?.allowLoopbackForTests && (rec.address === "127.0.0.1" || rec.address === "::1"))
        ) {
          return {
            allowed: false,
            reason: `destination IP ${rec.address} is loopback or link-local metadata`,
          };
        }
      }
      const ipv4 = records.find((r) => r.family === 4);
      ip = ipv4?.address ?? records[0]!.address;
    } catch {
      return { allowed: false, reason: `DNS lookup failed for ${normalized}` };
    }
  }

  if (isLoopbackOrMetadataIp(ip)) {
    if (opts?.allowLoopbackForTests && (ip === "127.0.0.1" || ip === "::1")) {
      return { allowed: true, resolvedIp: ip };
    }
    return {
      allowed: false,
      reason: `destination IP ${ip} is loopback or link-local metadata`,
    };
  }

  if (network.policy === "intranet") {
    const domainOk = domainMatchesAny(normalized, network.allowDomains ?? []);
    const cidrOk = (network.allowCidrs ?? []).some((cidr) => ipInCidr(ip, cidr));
    if (!domainOk && !cidrOk) {
      return {
        allowed: false,
        reason: `host ${normalized} (${ip}) is not in allowDomains or allowCidrs`,
      };
    }
    return { allowed: true, resolvedIp: ip };
  }

  if (isPrivateIp(ip)) {
    return {
      allowed: false,
      reason: `private IP ${ip} is blocked under policy ${network.policy}`,
    };
  }

  return { allowed: true, resolvedIp: ip };
}

function parseIpv6Words(raw: string): number[] | null {
  const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!clean || !clean.includes(":")) return null;
  let working = clean;
  // Convert embedded dotted-quad IPv4 suffix (e.g. ::ffff:169.254.169.254) into two hex words
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!isIPv4(tail)) return null;
    const oct = tail.split(".").map(Number);
    const w1 = ((oct[0]! << 8) | oct[1]!).toString(16);
    const w2 = ((oct[2]! << 8) | oct[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${w1}:${w2}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

function extractEmbeddedIpv4(words: number[]): string | null {
  const isMapped =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    (words[5] === 0xffff || words[5] === 0);
  const isNat64 =
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0;
  if (!isMapped && !isNat64) return null;
  // Exclude :: and ::1 (handled as IPv6 unspecified/loopback)
  if (words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) return null;
  const a = (words[6]! >> 8) & 0xff;
  const b = words[6]! & 0xff;
  const c = (words[7]! >> 8) & 0xff;
  const d = words[7]! & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

export function isLoopbackOrMetadataIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isIPv4(clean)) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  const words = parseIpv6Words(clean);
  if (!words) return false;
  const embedded = extractEmbeddedIpv4(words);
  if (embedded) return isLoopbackOrMetadataIp(embedded);
  // ::/128 (unspecified) and ::1/128 (loopback)
  const first7Zero = words.slice(0, 7).every((w) => w === 0);
  if (first7Zero && (words[7] === 0 || words[7] === 1)) return true;
  // fe80::/10 (link-local)
  if ((words[0]! & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((words[0]! & 0xff00) === 0xff00) return true;
  // AWS EC2 IPv6 IMDS fd00:ec2::254
  if (
    words[0] === 0xfd00 &&
    words[1] === 0x0ec2 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 0x0254
  ) {
    return true;
  }
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isIPv4(clean)) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 10) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    return false;
  }
  const words = parseIpv6Words(clean);
  if (!words) return false;
  const embedded = extractEmbeddedIpv4(words);
  if (embedded) return isPrivateIp(embedded);
  // fc00::/7 (Unique Local Addresses)
  if ((words[0]! & 0xfe00) === 0xfc00) return true;
  return false;
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  let cleanIp = clean;
  if (!isIPv4(cleanIp)) {
    const words = parseIpv6Words(clean);
    const embedded = words ? extractEmbeddedIpv4(words) : null;
    if (!embedded) return false;
    cleanIp = embedded;
  }
  const [net, prefixStr] = cidr.trim().split("/");
  if (!net || !isIPv4(net)) return false;
  const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return false;
  const toInt = (addr: string) =>
    addr
      .split(".")
      .reduce((acc, oct) => ((acc << 8) | Number(oct)) >>> 0, 0);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (toInt(cleanIp) & mask) === (toInt(net) & mask);
}
