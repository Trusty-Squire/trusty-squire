import { awaitOperatorPreparation } from "../request-cancellation.js";
import { connectBroker } from "./discovery.js";
import { randomUUID } from "node:crypto";
import type { SessionGuard } from "../../session-guard.js";
import type { BrokerClient, BrokerNotifier } from "./transport.js";
import { BrokerRefusal } from "./refusal.js";
import { ProvenPreDispatchMutationError } from "../mutation-dispatch-evidence.js";
import {
  supportsBrokerClientSdkV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCapabilities,
  type BrokerRpcMethod,
  type BrokerRpcResponse,
  type BrokerWireMethod,
  type CloseRequest,
  type CommandRequest,
  type OpenRequest,
  type SessionCaptureDestination,
} from "./protocol.js";

export interface BrokerRpcCallParams {
  readonly sessionId?: string;
  readonly method: BrokerRpcMethod;
  readonly params: Record<string, unknown>;
}

export interface OpenReplSessionOptions {
  readonly profile?: string;
  readonly ephemeral?: boolean;
  readonly ephemeralIdleTtlMs?: number;
  readonly background?: boolean;
  readonly proxy?: string;
  readonly captureDestination?: SessionCaptureDestination;
  readonly restrictedObserve?: boolean;
}

/** Shared transport contract implemented by `OperatorForwarder` and `InProcessOperatorPrincipal`. */
export interface OperatorRpcTransport {
  invoke(
    name: string,
    originalArgs: Record<string, unknown>,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown>;
  capabilities(signal?: AbortSignal): Promise<BrokerCapabilities>;
  assertRpcV1(signal?: AbortSignal): Promise<void>;
  rpc(
    request: BrokerRpcCallParams,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<BrokerRpcResponse>;
  abortRpc(requestId: string): Promise<void>;
  createRpcClient(signal?: AbortSignal): Promise<Pick<BrokerClient, "call" | "abort">>;
  openReplSession(
    url: string,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
    options?: OpenReplSessionOptions,
  ): Promise<{ sessionId?: string; observation: Record<string, unknown> }>;
  closeReplSession(
    sessionId: string,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown>;
  hasSession(sessionId: string): boolean;
  defaultSessionId(): string | undefined;
  handoffSession?(
    sessionId: string,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; resumeToken: string; handedOff: true }>;
  close?(): Promise<void>;
}

export class ForwardedResultError extends BrokerRefusal {
  constructor(
    message: string,
    readonly detail: Record<string, unknown>,
  ) {
    super("invalid_broker_result", message);
    this.name = "ForwardedResultError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A refused start never minted an owned session. Follow-up operate_* calls
 * on that id must replay the wall, not `stale_lease`. Finish matches the
 * broker-side refused-start receipt (closed, nothing dispatched). */
function refusedStartFinishReceipt(sessionId: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    operation_id: randomUUID(),
    execution: "completed",
    mutation: "not_dispatched",
    cleanup: "closed",
    closed: true,
    url: "",
  };
}

function parseOpenReply(raw: unknown): {
  observation: Record<string, unknown>;
  sessionId?: string;
  owned: boolean;
} {
  if (!isRecord(raw))
    throw new ForwardedResultError("Broker returned a non-object open reply", {
      cleanup: "unknown",
      closed: false,
    });
  const observation = isRecord(raw.observation) ? raw.observation : undefined;
  const returnedSessionId = observation?.session_id;
  const owned = typeof raw.sessionId === "string" && raw.sessionId.length > 0;
  const refusedStart = isRecord(observation?.needs_user);
  const validStartResult =
    typeof returnedSessionId === "string" &&
    returnedSessionId.length > 0 &&
    (owned ? returnedSessionId === raw.sessionId : refusedStart);
  if (!validStartResult || observation === undefined)
    throw new ForwardedResultError("Broker did not return a valid startup result", {
      ...(owned ? { session_id: raw.sessionId } : {}),
      cleanup: owned ? "open" : "unknown",
      closed: false,
    });
  return {
    observation,
    owned,
    ...(owned ? { sessionId: raw.sessionId as string } : {}),
  };
}

/** The MCP process holds only plain session ids. Never reconnect/replay a
 * dispatched request after transport loss: its side effect may have happened.
 * The wire is Contract B: connect / open / command / close. */
export class OperatorForwarder implements OperatorRpcTransport {
  private connection: Promise<BrokerClient> | undefined;
  private client: BrokerClient | undefined;
  private connecting = false;
  private readonly sessions = new Set<string>();
  private readonly refusedStarts = new Map<string, Record<string, unknown>>();
  constructor(
    private readonly path: string,
    private readonly guard: Pick<SessionGuard, "bind">,
    /** The embedded signup kit's own client: see CommandRequest.deliverCredentials. */
    private readonly options: { deliverCredentials?: true } = {},
  ) {}
  private connect(): Promise<BrokerClient> {
    if (this.connection === undefined) {
      this.connecting = true;
      this.connection = (async () => {
        // The account verifies the declared endpoint binding, not admission.
        const session = await this.guard.bind();
        const client = await connectBroker(this.path, {
          ...(session?.account_id === undefined ? {} : { accountId: session.account_id }),
        });
        this.client = client;
        return client;
      })().finally(() => {
        this.connecting = false;
      });
    }
    return this.connection;
  }

  private async ensureClient(signal?: AbortSignal): Promise<BrokerClient> {
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    let reconnecting = false;
    if (this.connection !== undefined) {
      const existing = await awaitOperatorPreparation(
        this.connection.catch(() => undefined),
        signal,
      );
      if (signal?.aborted) {
        throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
      }
      if (existing === undefined || !existing.isConnected()) {
        this.connection = undefined;
        this.client = undefined;
        reconnecting = true;
      }
    }
    const client = await awaitOperatorPreparation(this.connect(), signal);
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    // A fresh connection owns no sessions: its ids belong to the lost socket
    // and the broker refuses them.
    if (reconnecting) this.sessions.clear();
    return client;
  }

  /** Inspect additive broker capabilities negotiated during `connect`. */
  async capabilities(signal?: AbortSignal): Promise<BrokerCapabilities> {
    const client = await this.ensureClient(signal);
    return client.welcome?.capabilities ?? {};
  }

  /** Return the currently cached broker capabilities if connected. */
  brokerCapabilities(): BrokerCapabilities | undefined {
    return this.client?.welcome?.capabilities;
  }

  /** Verify the connected broker advertises `rpcV1` before starting REPL work. */
  async assertRpcV1(signal?: AbortSignal): Promise<void> {
    const client = await this.ensureClient(signal);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
  }

  /** Dispatch one versioned `rpc` request over the broker socket. */
  async rpc(
    request: BrokerRpcCallParams,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<BrokerRpcResponse> {
    const client = await this.ensureClient(signal);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
    if (request.sessionId !== undefined && !this.sessions.has(request.sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.callAccount();
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    const abortDispatched = (): void => {
      void client.abort(requestId);
    };
    signal?.addEventListener("abort", abortDispatched, { once: true });
    try {
      const raw = await client.call(
        "rpc",
        {
          rpcVersion: 1,
          ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
          method: request.method,
          params: request.params,
          ...(account === undefined ? {} : { account }),
        },
        requestId,
      );
      if (!isRecord(raw) || raw.rpcVersion !== 1 || typeof raw.ok !== "boolean" || !isRecord(raw.receipt)) {
        throw new ForwardedResultError("Broker returned an invalid rpc reply", {
          cleanup: "unknown",
          closed: false,
        });
      }
      return raw as unknown as BrokerRpcResponse;
    } finally {
      signal?.removeEventListener("abort", abortDispatched);
    }
  }

  async abortRpc(requestId: string): Promise<void> {
    await this.client?.abort(requestId);
  }

  /** Return a `BrokerClient`-compatible adapter suitable for `createWireReplWorkerHost`. */
  async createRpcClient(signal?: AbortSignal): Promise<Pick<BrokerClient, "call" | "abort">> {
    await this.assertRpcV1(signal);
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
            params: isRecord(params.params) ? params.params : {},
          },
          id,
        );
        // Never expose wire-only caller sink delivery/reconcile envelopes to an unprivileged REPL worker.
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

  /** Open a browser session for REPL use after verifying `rpcV1` capability. */
  async openReplSession(
    url: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
    options?: OpenReplSessionOptions,
  ): Promise<{ sessionId?: string; observation: Record<string, unknown> }> {
    const client = await this.ensureClient(signal);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
    const supportsMultiSession = supportsBrokerMultiSessionV1(client.welcome);
    const supportsClientSdk = supportsBrokerClientSdkV1(client.welcome);
    const requiresMultiSession =
      options?.profile !== undefined ||
      options?.ephemeral === true ||
      options?.ephemeralIdleTtlMs !== undefined;
    if (requiresMultiSession && !supportsMultiSession) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support named profiles or ephemeral sessions; upgrade and restart the broker service",
      );
    }
    if (
      (options?.captureDestination !== undefined || options?.restrictedObserve === true) &&
      !supportsClientSdk
    ) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support clientSdkV1 session-bound capture destinations or restricted observe; upgrade and restart the broker service",
      );
    }
    const account = await this.callAccount();
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    const abortDispatched = (): void => {
      void client.abort(requestId);
    };
    signal?.addEventListener("abort", abortDispatched, { once: true });
    try {
      const opened = parseOpenReply(
        await client.call(
          "open",
          {
            serviceUrl: url,
            initialObservation: "drive",
            ...(supportsMultiSession ? { repl: true } : {}),
            ...(supportsMultiSession && options?.profile !== undefined
              ? { profile: options.profile }
              : {}),
            ...(supportsMultiSession && options?.ephemeral === true ? { ephemeral: true } : {}),
            ...(supportsMultiSession && options?.ephemeralIdleTtlMs !== undefined
              ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
              : {}),
            ...(supportsMultiSession && options?.background !== undefined
              ? { background: options.background }
              : {}),
            ...(options?.proxy !== undefined ? { proxy: options.proxy } : {}),
            ...(supportsClientSdk && options?.captureDestination !== undefined
              ? { captureDestination: options.captureDestination }
              : {}),
            ...(supportsClientSdk && options?.restrictedObserve === true
              ? { restrictedObserve: true }
              : {}),
            ...(this.options.deliverCredentials === true ? { deliverCredentials: true } : {}),
            ...(account === undefined ? {} : { account }),
          },
          requestId,
          notifyUser,
        ),
      );
      if (opened.owned && opened.sessionId !== undefined) {
        this.sessions.add(opened.sessionId);
        return { sessionId: opened.sessionId, observation: opened.observation };
      }
      const refusedStartId = opened.observation.session_id;
      if (typeof refusedStartId === "string") {
        this.refusedStarts.set(refusedStartId, opened.observation);
      }
      return { observation: opened.observation };
    } finally {
      signal?.removeEventListener("abort", abortDispatched);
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
    const client = await this.ensureClient(signal);
    if (!this.sessions.has(sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.callAccount();
    const raw = await client.call(
      "handoff",
      {
        sessionId,
        ...(account === undefined ? {} : { account }),
      },
      requestId,
    );
    if (
      !isRecord(raw) ||
      typeof raw.sessionId !== "string" ||
      typeof raw.resumeToken !== "string" ||
      raw.handedOff !== true
    ) {
      throw new ForwardedResultError("Broker returned an invalid handoff reply", {
        cleanup: "unknown",
        closed: false,
      });
    }
    this.sessions.delete(sessionId);
    return {
      sessionId: raw.sessionId,
      resumeToken: raw.resumeToken,
      handedOff: true,
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  defaultSessionId(): string | undefined {
    return this.sessions.size === 1 ? this.sessions.values().next().value : undefined;
  }

  /**
   * The account the NEXT call acts as, or undefined on a machine that has no
   * enrolled account yet. Re-read per call, never cached on the connection:
   * an enrollment that completes while a session is already live must be
   * picked up by that session's next account-acting call.
   */
  private async callAccount(): Promise<BrokerAccount | undefined> {
    const session = await this.guard.bind();
    const accountId = session?.account_id;
    const agentSessionToken = session?.agent_session_token;
    const apiBaseUrl = session?.api_base_url;
    if (
      accountId === undefined ||
      agentSessionToken === undefined ||
      apiBaseUrl === undefined ||
      apiBaseUrl.length === 0
    )
      return undefined;
    return { accountId, agentSessionToken, apiBaseUrl };
  }
  async invoke(
    name: string,
    originalArgs: Record<string, unknown>,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown> {
    const checkCancelled = (): void => {
      if (signal?.aborted)
        throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    };
    checkCancelled();
    const requestedEarly =
      typeof originalArgs.session_id === "string" ? originalArgs.session_id : undefined;
    if (name !== "operate_start" && requestedEarly !== undefined) {
      const refused = this.refusedStarts.get(requestedEarly);
      if (refused !== undefined) {
        if (name === "operate_finish") {
          this.refusedStarts.delete(requestedEarly);
          return refusedStartFinishReceipt(requestedEarly);
        }
        return refused;
      }
    }
    const client = await this.ensureClient(signal);
    checkCancelled();
    const account = await this.callAccount();
    let args = originalArgs;
    if (
      name !== "operate_start" &&
      args.session_id === undefined &&
      typeof args.url !== "string" &&
      this.sessions.size === 1
    )
      args = { ...args, session_id: this.sessions.values().next().value };
    const requested = typeof args.session_id === "string" ? args.session_id : undefined;
    let sessionId = requested !== undefined && this.sessions.has(requested) ? requested : undefined;
    checkCancelled();

    // Cancellation is per request, keyed on the dispatched frame id: the broker
    // aborts exactly that command. The socket stays up, so this connection keeps
    // its other sessions and every other agent sharing the browser is untouched.
    let dispatchedRequestId: string | undefined;
    const abortDispatched = (): void => {
      if (dispatchedRequestId !== undefined) void client.abort(dispatchedRequestId);
    };
    signal?.addEventListener("abort", abortDispatched, { once: true });
    const dispatch = async (
      method: BrokerWireMethod,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      const id = method === "open" && name === "operate_drive" ? `${requestId}:open` : requestId;
      dispatchedRequestId = id;
      return await client.call(method, params, id, notifyUser);
    };
    try {
      if (name === "operate_start") {
        if (typeof args.service_url !== "string")
          throw new BrokerRefusal("invalid_arguments", "operate_start requires a service_url");
        const openRequest: OpenRequest = {
          serviceUrl: args.service_url,
          ...(this.options.deliverCredentials === true ? { deliverCredentials: true } : {}),
          ...(args.format === "compact" || args.format === "full" ? { format: args.format } : {}),
          ...(typeof args.proxy === "string" ? { proxy: args.proxy } : {}),
          ...(account === undefined ? {} : { account }),
        };
        const raw = await dispatch("open", { ...openRequest });
        if (!isRecord(raw))
          throw new ForwardedResultError("Broker returned a non-object open reply", {
            cleanup: "unknown",
            closed: false,
          });
        const observation = isRecord(raw.observation) ? raw.observation : undefined;
        const returnedSessionId = observation?.session_id;
        const owned = typeof raw.sessionId === "string" && raw.sessionId.length > 0;
        const refusedStart = isRecord(observation?.needs_user);
        const validStartResult =
          typeof returnedSessionId === "string" &&
          returnedSessionId.length > 0 &&
          (owned ? returnedSessionId === raw.sessionId : refusedStart);
        if (!validStartResult || observation === undefined)
          throw new ForwardedResultError("Broker did not return a valid startup result", {
            ...(owned ? { session_id: raw.sessionId } : {}),
            cleanup: owned ? "open" : "unknown",
            closed: false,
          });
        if (owned && typeof raw.sessionId === "string") this.sessions.add(raw.sessionId);
        else if (refusedStart && typeof returnedSessionId === "string")
          this.refusedStarts.set(returnedSessionId, observation);
        return observation;
      }

      if (
        name === "operate_drive" &&
        typeof args.url === "string" &&
        typeof args.session_id !== "string"
      ) {
        const opened = parseOpenReply(
          await dispatch("open", {
            serviceUrl: args.url,
            initialObservation: "drive",
            ...(this.options.deliverCredentials === true ? { deliverCredentials: true } : {}),
            ...(account === undefined ? {} : { account }),
          }),
        );
        if (opened.owned && opened.sessionId !== undefined) this.sessions.add(opened.sessionId);
        if (!opened.owned || opened.sessionId === undefined) {
          const refusedStartId = opened.observation.session_id;
          if (typeof refusedStartId === "string")
            this.refusedStarts.set(refusedStartId, opened.observation);
          const wall =
            isRecord(opened.observation.needs_user) &&
            typeof opened.observation.needs_user.wall === "string"
              ? opened.observation.needs_user.wall
              : "google_session";
          return {
            status: "needs_value",
            field: wall,
            observation: opened.observation,
            trajectory: [],
            done: "nothing yet",
            remaining: typeof args.goal === "string" ? args.goal : "",
            steps: 0,
            seconds: 0,
            jev_calls: 0,
            ...(isRecord(opened.observation.needs_user) &&
            typeof opened.observation.needs_user.message === "string"
              ? { question: opened.observation.needs_user.message, options: {} }
              : {}),
          };
        }
        args = { ...args, session_id: opened.sessionId };
        delete args.url;
        sessionId = opened.sessionId;
      }

      if (name === "operate_finish") {
        if (sessionId === undefined)
          throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
        const closeRequest: CloseRequest = {
          sessionId,
          args,
          ...(account === undefined ? {} : { account }),
        };
        const raw = await dispatch("close", { ...closeRequest });
        if (!isRecord(raw))
          throw new ForwardedResultError("Broker returned a non-object close reply", {
            cleanup: "unknown",
            closed: false,
          });
        const preDispatchFailure = isRecord(raw.preDispatchFailure)
          ? raw.preDispatchFailure
          : undefined;
        if (
          preDispatchFailure?.error === "stale_ref" &&
          preDispatchFailure.dispatch === "not_dispatched"
        )
          throw new ProvenPreDispatchMutationError("stale_ref");
        if (raw.closed === true) this.sessions.delete(sessionId);
        return raw.result;
      }

      if (sessionId === undefined)
        throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
      const commandRequest: CommandRequest = {
        sessionId,
        name,
        args,
        ...(account === undefined ? {} : { account }),
        ...(this.options.deliverCredentials === true ? { deliverCredentials: true } : {}),
      };
      const rawReply = await dispatch("command", { ...commandRequest });
      if (!isRecord(rawReply))
        throw new ForwardedResultError("Broker returned a non-object command reply", {
          cleanup: "unknown",
          closed: false,
        });
      const preDispatchFailure = isRecord(rawReply.preDispatchFailure)
        ? rawReply.preDispatchFailure
        : undefined;
      if (
        preDispatchFailure?.error === "stale_ref" &&
        preDispatchFailure.dispatch === "not_dispatched"
      )
        throw new ProvenPreDispatchMutationError("stale_ref");
      return rawReply.result;
    } finally {
      signal?.removeEventListener("abort", abortDispatched);
    }
  }

  sessionCount(): number {
    return this.sessions.size;
  }
  connected(): boolean {
    return this.client?.isConnected() ?? this.connecting;
  }
  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    const client = this.client ?? (await connection?.catch(() => undefined));
    this.client = undefined;
    await client?.close();
    this.sessions.clear();
    this.refusedStarts.clear();
  }
}
