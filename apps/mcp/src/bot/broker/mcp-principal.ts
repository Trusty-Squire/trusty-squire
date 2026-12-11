import { randomUUID } from "node:crypto";
import { withServingAccountId, type SessionGuard } from "../../session-guard.js";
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
  private readonly refusedStarts = new Map<string, Record<string, unknown>>();
  private closed = false;

  constructor(
    readonly principal: BrokerPrincipal,
    private readonly operator: OperatorBroker,
    private readonly guard: SessionGuard,
  ) {}

  private async account(): Promise<BrokerAccount | undefined> {
    const session = await this.guard.bind();
    return session?.account_id && session.agent_session_token && session.api_base_url
      ? {
          accountId: session.account_id,
          agentSessionToken: session.agent_session_token,
          apiBaseUrl: session.api_base_url,
        }
      : undefined;
  }

  async invoke(
    name: string,
    originalArgs: Record<string, unknown>,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown> {
    if (this.closed) throw new BrokerRefusal("broker_lost", "MCP connection is closed");
    if (signal?.aborted) throw signal.reason;
    const refusedId = originalArgs.session_id;
    if (typeof refusedId === "string" && this.refusedStarts.has(refusedId)) {
      const refusal = this.refusedStarts.get(refusedId)!;
      if (name !== "operate_finish") return refusal;
      this.refusedStarts.delete(refusedId);
      return {
        session_id: refusedId,
        operation_id: randomUUID(),
        execution: "completed",
        mutation: "not_dispatched",
        cleanup: "closed",
        closed: true,
        url: "",
      };
    }
    const account = await this.account();
    let args = originalArgs;
    if (
      name !== "operate_start" &&
      args.session_id === undefined &&
      typeof args.url !== "string" &&
      this.sessions.size === 1
    )
      args = { ...args, session_id: this.sessions.values().next().value };
    const dispatch = async (
      method: "open" | "command" | "close",
      params: Record<string, unknown>,
      id = requestId,
    ) => {
      const onAbort = () => this.operator.cancel(this.principal, id);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (signal?.aborted) throw signal.reason;
        return await withServingAccountId(
          account?.accountId ?? null,
          async () =>
            await withBrokerNotifier(notifyUser, async () =>
              method === "close"
                ? await this.operator.call(this.principal, method, params, id)
                : await this.operator.withRegisteredRequest(
                    this.principal,
                    id,
                    async (registeredSignal) => {
                      if (signal?.aborted) onAbort();
                      return await this.operator.call(
                        this.principal,
                        method,
                        params,
                        id,
                        registeredSignal,
                      );
                    },
                  ),
            ),
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };
    const open = async (params: Record<string, unknown>, id = requestId) => {
      const reply = await dispatch("open", { ...params, ...(account ? { account } : {}) }, id);
      if (!record(reply) || !record(reply.observation))
        throw new BrokerRefusal("invalid_broker_result", "Broker returned an invalid open reply");
      if (typeof reply.sessionId === "string") this.sessions.add(reply.sessionId);
      else if (
        typeof reply.observation.session_id === "string" &&
        record(reply.observation.needs_user)
      )
        this.refusedStarts.set(reply.observation.session_id, reply.observation);
      return reply;
    };
    if (name === "operate_start") {
      if (typeof args.service_url !== "string")
        throw new BrokerRefusal("invalid_arguments", "operate_start requires service_url");
      const reply = await open({
        serviceUrl: args.service_url,
        ...(args.format === "full" || args.format === "compact" ? { format: args.format } : {}),
        ...(typeof args.proxy === "string" ? { proxy: args.proxy } : {}),
      });
      return reply.observation;
    }
    if (
      name === "operate_drive" &&
      typeof args.url === "string" &&
      typeof args.session_id !== "string"
    ) {
      const reply = await open(
        { serviceUrl: args.url, initialObservation: "drive" },
        `${requestId}:open`,
      );
      if (typeof reply.sessionId !== "string") {
        const observation = reply.observation as Record<string, unknown>;
        const needs = record(observation.needs_user) ? observation.needs_user : {};
        return {
          status: "needs_value",
          field: typeof needs.wall === "string" ? needs.wall : "google_session",
          observation,
          trajectory: [],
          done: "nothing yet",
          remaining: args.goal ?? "",
          steps: 0,
          seconds: 0,
          jev_calls: 0,
          ...(typeof needs.message === "string" ? { question: needs.message, options: {} } : {}),
        };
      }
      args = { ...args, session_id: reply.sessionId };
      delete args.url;
    }
    const sessionId = args.session_id;
    if (typeof sessionId !== "string" || !this.sessions.has(sessionId))
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    if (name === "operate_finish") {
      const reply = await dispatch("close", { sessionId, args, ...(account ? { account } : {}) });
      if (!record(reply)) throw new BrokerRefusal("invalid_broker_result", "Invalid close reply");
      if (reply.closed === true) this.sessions.delete(sessionId);
      return reply.result;
    }
    const params = { sessionId, name, args, ...(account ? { account } : {}) };
    const busy = this.operator.busyReadResult(this.principal, params);
    const reply = busy ?? (await dispatch("command", params));
    if (!record(reply)) throw new BrokerRefusal("invalid_broker_result", "Invalid command reply");
    if (record(reply.preDispatchFailure) && reply.preDispatchFailure.error === "stale_ref")
      throw new BrokerRefusal("stale_ref", "Mutation was not dispatched");
    return reply.result;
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
        if (
          rawResp.callerSinkDelivery !== undefined ||
          rawResp.callerSinkReconcile !== undefined
        ) {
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
    const onAbort = () => this.operator.cancel(this.principal, requestId);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = await withServingAccountId(
        account?.accountId ?? null,
        async () =>
          await withBrokerNotifier(notifyUser, async () =>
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
                    initialObservation: "drive",
                    repl: true,
                    ...(options?.profile !== undefined ? { profile: options.profile } : {}),
                    ...(options?.ephemeral === true ? { ephemeral: true } : {}),
                    ...(options?.ephemeralIdleTtlMs !== undefined
                      ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
                      : {}),
                    ...(options?.background !== undefined ? { background: options.background } : {}),
                    ...(options?.proxy !== undefined ? { proxy: options.proxy } : {}),
                    ...(options?.captureDestination !== undefined
                      ? { captureDestination: options.captureDestination }
                      : {}),
                    ...(options?.restrictedObserve === true ? { restrictedObserve: true } : {}),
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
      if (
        typeof reply.observation.session_id === "string" &&
        record(reply.observation.needs_user)
      ) {
        this.refusedStarts.set(reply.observation.session_id, reply.observation);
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
    return await this.invoke(
      "operate_finish",
      { session_id: sessionId, outcome: "none" },
      requestId,
      signal,
      notifyUser,
    );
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

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.operator.disconnect(this.principal, true);
  }
}
