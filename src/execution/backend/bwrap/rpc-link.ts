import type { Socket } from "node:net";
import {
  NdjsonBuffer,
  ProtocolError,
  RpcCode,
  asRequest,
  encodeMessage,
  errorResponse,
  isResponse,
  successResponse,
  type RpcId,
} from "../protocol.js";

export interface RpcLinkHandlers {
  onRequest(method: string, params: unknown, id: RpcId): Promise<unknown>;
  onNotification?(method: string, params: unknown): void;
  /** Bad JSON, a missing method, or a handler failure that should kill the scope. */
  onProtocolError(error: { code: number; message: string }): void;
  onClose?(): void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/**
 * One socket, separate read and write paths. A response waiter never stops
 * the read loop, so a peer can send a request while this side is waiting.
 */
export class RpcLink {
  private readonly buffer = new NdjsonBuffer();
  private readonly pending = new Map<RpcId, Pending>();
  private writeChain: Promise<void> = Promise.resolve();
  private nextId = 1;
  private closed = false;
  private failed = false;

  constructor(
    private readonly socket: Socket,
    private readonly handlers: RpcLinkHandlers,
    private readonly idPrefix: string,
  ) {}

  start(): void {
    this.socket.on("data", (chunk: Buffer) => {
      let lines;
      try {
        lines = this.buffer.push(chunk);
      } catch (error) {
        this.fail(RpcCode.parseError, error instanceof Error ? error.message : "invalid json");
        return;
      }
      for (const line of lines) {
        if (!line.ok) {
          this.fail(line.code ?? RpcCode.parseError, line.message ?? "invalid json");
          return;
        }
        if (line.value !== undefined) this.dispatch(line.value);
      }
    });
    this.socket.on("error", () => {
      this.rejectAll(new Error("sandbox rpc socket closed"));
    });
    this.socket.on("close", () => {
      this.closed = true;
      this.rejectAll(new Error("sandbox rpc socket closed"));
      this.handlers.onClose?.();
    });
  }

  get connected(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("sandbox rpc socket closed"));
    const id = `${this.idPrefix}${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError(RpcCode.timeout, `${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void this.send({ jsonrpc: "2.0", id, method, params }).catch((error: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    void this.send({ jsonrpc: "2.0", method, params });
  }

  close(): void {
    this.closed = true;
    this.rejectAll(new Error("sandbox rpc socket closed"));
    if (!this.socket.destroyed) this.socket.destroy();
  }

  private dispatch(value: unknown): void {
    if (isResponse(value)) {
      const waiter = this.pending.get(value.id as RpcId);
      if (!waiter) return;
      this.pending.delete(value.id as RpcId);
      if (waiter.timer) clearTimeout(waiter.timer);
      if ("error" in value && value.error) {
        const error = new ProtocolError(value.error.code, value.error.message);
        waiter.reject(error);
        return;
      }
      waiter.resolve("result" in value ? value.result : undefined);
      return;
    }
    let request;
    try {
      request = asRequest(value);
    } catch (error) {
      const protocol = error instanceof ProtocolError
        ? error
        : new ProtocolError(RpcCode.invalidRequest, "invalid json-rpc request");
      const id = value && typeof value === "object" && "id" in value
        ? (value as { id?: RpcId }).id ?? null
        : null;
      void this.send(errorResponse(id, protocol.rpcCode, protocol.message));
      this.fail(protocol.rpcCode, protocol.message);
      return;
    }
    if (request.id === undefined) {
      try {
        this.handlers.onNotification?.(request.method, request.params);
      } catch (error) {
        this.fail(RpcCode.internal, error instanceof Error ? error.message : "notification failed");
      }
      return;
    }
    void this.answer(request.method, request.params, request.id);
  }

  private async answer(method: string, params: unknown, id: RpcId): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params, id);
      await this.send(successResponse(id, result));
    } catch (error) {
      const protocol = error instanceof ProtocolError
        ? error
        : new ProtocolError(
            RpcCode.internal,
            error instanceof Error ? error.message : "internal error",
          );
      await this.send(errorResponse(id, protocol.rpcCode, protocol.message.slice(0, 500)));
      if (
        protocol.rpcCode === RpcCode.internal ||
        protocol.rpcCode === RpcCode.parseError ||
        protocol.rpcCode === RpcCode.protocolMismatch
      ) {
        this.fail(protocol.rpcCode, protocol.message);
      }
    }
  }

  private fail(code: number, message: string): void {
    if (this.failed) return;
    this.failed = true;
    this.handlers.onProtocolError({ code, message });
    this.close();
  }

  private rejectAll(error: Error): void {
    for (const [id, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  private send(value: unknown): Promise<void> {
    const line = encodeMessage(value);
    const write = this.writeChain.then(() => this.writeLine(line));
    this.writeChain = write.catch(() => undefined);
    return write;
  }

  private writeLine(line: string): Promise<void> {
    if (this.socket.destroyed) return Promise.reject(new Error("sandbox rpc socket closed"));
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.socket.off("drain", onDrain);
        reject(error);
      };
      const onDrain = () => {
        this.socket.off("error", onError);
        resolve();
      };
      let queued = true;
      try {
        queued = this.socket.write(line);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (queued) {
        resolve();
        return;
      }
      this.socket.once("drain", onDrain);
      this.socket.once("error", onError);
    });
  }
}
