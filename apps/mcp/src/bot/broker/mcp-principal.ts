import { randomUUID } from "node:crypto";
import { currentCallSession, withServingAccountId, type SessionGuard } from "../../session-guard.js";
import { BrokerRefusal } from "./refusal.js";
import type { OperatorBroker } from "./operator.js";
import { withBrokerNotifier, type BrokerClient, type BrokerNotifier } from "./transport.js";
import {
  BROKER_CAPABILITIES,
  type BrokerAccount,
  type BrokerCapabilities,
  type BrokerRpcMethod,
  type BrokerRpcResponse,
} from "./protocol.js";
import type { BrokerPrincipal } from "./authority.js";
import type {
  BrokerRpcCallParams,
  OpenReplSessionOptions,
  OperatorRpcTransport,
} from "./forwarder.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One MCP socket owns one principal. No broker wire or browser handle crosses it. */
export class InProcessOperatorPrincipal implements OperatorRpcTransport {
  private readonly sessions = new Set<string>();
  private closed = false;

  constructor(
    readonly principal: BrokerPrincipal,
    private readonly operator: OperatorBroker,
    private readonly guard: SessionGuard,
    /** Named profile opened when a REPL session asks for neither a profile nor ephemeral. */
    private readonly defaultProfile?: string,
  ) {}

  private async account(): Promise<BrokerAccount | undefined> {
    const scopedSession = currentCallSession();
    const session = scopedSession === undefined ? await this.guard.bind() : scopedSession;
    return session?.account_id && session.agent_session_token && session.api_base_url
      ? {
          accountId: session.account_id,
          agentSessionToken: session.agent_session_token,
          apiBaseUrl: session.api_base_url,
          ...(session.machine_token !== undefined && session.machine_token.length > 0
            ? { machineToken: session.machine_token }
            : {}),
        }
      : undefined;
  }

  async capabilities(): Promise<BrokerCapabilities> {
    return BROKER_CAPABILITIES;
  }

  async assertRpcV1(): Promise<void> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
  }

  async rpc(
    request: BrokerRpcCallParams,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<BrokerRpcResponse> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
    if (signal?.aborted) throw signal.reason;
    if (request.sessionId !== undefined && !this.sessions.has(request.sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.account();
    const onAbort = () => this.operator.cancel(this.principal, requestId);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal?.aborted) throw signal.reason;
      const reply = await withServingAccountId(
        account?.accountId ?? null,
        async () =>
          await this.operator.withRegisteredRequest(
            this.principal,
            requestId,
            async (registeredSignal) => {
              if (signal?.aborted) onAbort();
              return await this.operator.call(
                this.principal,
                "rpc",
                {
                  rpcVersion: 1,
                  ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
                  method: request.method,
                  params: request.params,
                  ...(account ? { account } : {}),
                },
                requestId,
                registeredSignal,
              );
            },
          ),
      );
      if (!record(reply) || reply.rpcVersion !== 1 || typeof reply.ok !== "boolean") {
        throw new BrokerRefusal("invalid_broker_result", "Broker returned an invalid rpc reply");
      }
      return reply as unknown as BrokerRpcResponse;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async abortRpc(requestId: string): Promise<void> {
    this.operator.cancel(this.principal, requestId);
  }

  async createRpcClient(): Promise<Pick<BrokerClient, "call" | "abort">> {
    await this.assertRpcV1();
    return {
      call: async (method, params, id) => {
        if (method !== "rpc") {
          throw new BrokerRefusal("invalid_request", `Unsupported REPL wire method: ${method}`);
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : undefined;
        const rawResp = await this.rpc(
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            method: params.method as BrokerRpcMethod,
            params: record(params.params) ? params.params : {},
          },
          id,
        );
        if (rawResp.callerSinkDelivery !== undefined || rawResp.callerSinkReconcile !== undefined) {
          const safeReply = { ...rawResp };
          delete safeReply.callerSinkDelivery;
          delete safeReply.callerSinkReconcile;
          return safeReply;
        }
        return rawResp;
      },
      abort: async (requestId) => {
        await this.abortRpc(requestId);
      },
    };
  }

  async openReplSession(
    url: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
    options?: OpenReplSessionOptions,
  ): Promise<{ sessionId?: string; observation: Record<string, unknown> }> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
    if (signal?.aborted) throw signal.reason;
    const account = await this.account();
    const profile =
      options?.profile ?? (options?.ephemeral === true ? undefined : this.defaultProfile);
    const onAbort = () => this.operator.cancel(this.principal, requestId);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = await withServingAccountId(
        account?.accountId ?? null,
        async () =>
          await withBrokerNotifier(
            notifyUser,
            async () =>
              await this.operator.withRegisteredRequest(
                this.principal,
                requestId,
                async (registeredSignal) => {
                  if (signal?.aborted) onAbort();
                  return await this.operator.call(
                    this.principal,
                    "open",
                    {
                      serviceUrl: url,
                      repl: true,
                      ...(profile !== undefined ? { profile } : {}),
                      ...(options?.ephemeral === true ? { ephemeral: true } : {}),
                      ...(options?.ephemeralIdleTtlMs !== undefined
                        ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
                        : {}),
                      ...(options?.background !== undefined
                        ? { background: options.background }
                        : {}),
                      ...(options?.proxy !== undefined ? { proxy: options.proxy } : {}),
                      ...(options?.captureDestination !== undefined
                        ? { captureDestination: options.captureDestination }
                        : {}),
                      ...(options?.restrictedObserve === true ? { restrictedObserve: true } : {}),
                      ...(options?.allowedCookieOrigins !== undefined
                        ? { allowedCookieOrigins: [...options.allowedCookieOrigins] }
                        : {}),
                      ...(account ? { account } : {}),
                    },
                    requestId,
                    registeredSignal,
                  );
                },
              ),
          ),
      );
      if (!record(reply) || !record(reply.observation)) {
        throw new BrokerRefusal("invalid_broker_result", "Broker returned an invalid open reply");
      }
      if (typeof reply.sessionId === "string") {
        this.sessions.add(reply.sessionId);
        return { sessionId: reply.sessionId, observation: reply.observation };
      }
      return { observation: reply.observation };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async closeReplSession(
    sessionId: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
    if (signal?.aborted) throw signal.reason;
    if (!this.sessions.has(sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.account();
    const reply = await withServingAccountId(
      account?.accountId ?? null,
      async () =>
        await withBrokerNotifier(
          notifyUser,
          async () =>
            await this.operator.call(
              this.principal,
              "close",
              { sessionId, ...(account ? { account } : {}) },
              requestId,
            ),
        ),
    );
    if (!record(reply)) throw new BrokerRefusal("invalid_broker_result", "Invalid close reply");
    if (reply.closed === true) this.sessions.delete(sessionId);
    return reply.result ?? { closed: reply.closed === true };
  }

  async handoffSession(
    sessionId: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; resumeToken: string; handedOff: true }> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
    if (signal?.aborted) throw signal.reason;
    if (!this.sessions.has(sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.account();
    const reply = await this.operator.call(
      this.principal,
      "handoff",
      { sessionId, ...(account ? { account } : {}) },
      requestId,
      signal,
    );
    if (
      !record(reply) ||
      typeof reply.sessionId !== "string" ||
      typeof reply.resumeToken !== "string" ||
      reply.handedOff !== true
    ) {
      throw new BrokerRefusal("invalid_broker_result", "Broker returned an invalid handoff reply");
    }
    this.sessions.delete(sessionId);
    return {
      sessionId: reply.sessionId,
      resumeToken: reply.resumeToken,
      handedOff: true,
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  defaultSessionId(): string | undefined {
    return this.sessions.size === 1 ? this.sessions.values().next().value : undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sessions.clear();
    await this.operator.disconnect(this.principal, true);
  }

  async disconnect(): Promise<void> {
    await this.close();
  }
}
