import { createHash, randomUUID } from 'node:crypto';
import type {
  CommandExecutionRequest,
  ExecutionCancelRequest,
  ProviderHealth,
  RemoteArtifactChunk,
  RemoteArtifactDownloadRequest,
  RemoteArtifactUploadRequest,
  RemoteExecutionReconciliationRequest,
  RemoteOutputStreamRequest,
  SandboxCleanupRequest,
  SandboxCreateRequest,
  SandboxProvider,
  SandboxProviderFactory,
  SandboxRecord,
  SandboxStartRequest,
  SandboxStatusRequest,
  SandboxTerminateRequest,
} from '@codesoul-co/hypha-core';
import {
  RemoteSandboxProviderAdapter,
  RemoteSandboxTransportError,
  type RemoteSandboxTransport,
} from './remote-sandbox-provider-adapter';

export const FLOO_SANDBOX_PROVIDER_ID = 'provider.floo-sandbox';
export const FLOO_SANDBOX_DEFAULT_BASE_URL = 'https://api.getfloo.com';

/**
 * Minimal fetch shape so tests (and non-Node hosts) can inject a transport
 * without this module depending on a concrete HTTP client. The default is the
 * global `fetch` available in Node >= 22.
 */
export interface FlooSandboxFetchResponse {
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FlooSandboxFetch = (
  url: string,
  request: {
    method: 'POST';
    headers: Readonly<Record<string, string>>;
    body: Uint8Array;
    signal: AbortSignal;
  }
) => Promise<FlooSandboxFetchResponse>;

export interface FlooSandboxProviderOptions {
  /** Explicit provider identity; defaults to `provider.floo-sandbox`. */
  providerId?: string;
  /** Floo API base URL. Defaults to `https://api.getfloo.com`. */
  baseUrl?: string;
  /**
   * Late-bound API key lookup, so rotation does not require rebuilding the
   * registry. Defaults to `FLOO_KEY`, then `FLOO_API_KEY` (the name the
   * floo-sandbox Python SDK reads), from the process environment.
   */
  apiKeyProvider?: () => Promise<string | undefined>;
  /** Org the calls act in (`X-Floo-Org-Id`); defaults to `FLOO_ORG_ID`. */
  orgId?: string;
  /** Floo app sandboxes are created under. Defaults to `hypha`. */
  appName?: string;
  /** Image reference used when the environment spec names none. */
  defaultImageReference?: string;
  /** Per-request timeout. Image builds poll in bounded calls instead. */
  requestTimeoutMs?: number;
  /** Upper bound on waiting for a first-time image build. */
  maxImageBuildMs?: number;
  fetch?: FlooSandboxFetch;
  now?: () => number;
}

interface FlooAnswer {
  fields: Record<string, unknown>;
  data: Uint8Array;
}

interface SandboxState {
  record: SandboxRecord;
  flooSandboxId: string;
  terminated: boolean;
}

interface ExecutionState {
  executionId: string;
  sandboxId: string;
  flooSandboxId: string;
  processId: string;
  startedAtMs: number;
  chunks: Array<{ stream: 'stdout' | 'stderr'; bytes: Uint8Array }>;
  taken: number;
  ended: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  result?: Record<string, unknown>;
}

const WIRE_VERSION = '1';
const OUTPUT_WAIT_SECONDS = 20;
const ARTIFACT_CHUNK_BYTES = 64 * 1024;

/**
 * Floo as a concrete `remote_sandbox` provider.
 *
 * Floo runs each sandbox in an isolated micro-VM: files live in a workspace
 * that needs no machine, and a machine attaches while a command runs. This
 * transport speaks the same wire protocol as the published `floo-sandbox`
 * Python SDK (one POST per call to `/v1/sandbox/<call>`, a JSON line followed
 * by any payload bytes, `Authorization: Bearer <key>`, and the
 * `Floo-Sandbox-Wire` version header) and maps it onto Hypha's
 * `RemoteSandboxTransport` port, so every response still passes through
 * `RemoteSandboxProviderAdapter` validation.
 *
 * Capability claims are conservative and fail-closed, per the execution
 * provider capability matrix: process, filesystem, and network isolation,
 * CPU and memory limits, cancellation, process-tree kill, and remote
 * execution are reported; disk limits, PID limits, snapshots, and
 * image-digest pinning are not, and create/execute requests that require an
 * unenforceable guarantee are rejected before any dispatch. Nothing is
 * registered by default; composition stays explicit through
 * `FlooSandboxProviderFactory`.
 */
export class FlooSandboxTransport implements RemoteSandboxTransport {
  private readonly providerId: string;
  private readonly baseUrl: string;
  private readonly apiKeyProvider: () => Promise<string | undefined>;
  private readonly orgId?: string;
  private readonly appName: string;
  private readonly defaultImageReference: string;
  private readonly requestTimeoutMs: number;
  private readonly maxImageBuildMs: number;
  private readonly fetchFn: FlooSandboxFetch;
  private readonly now: () => number;
  private readonly sandboxes = new Map<string, SandboxState>();
  private readonly executions = new Map<string, ExecutionState>();
  private readonly createsByIdempotencyKey = new Map<string, SandboxRecord>();
  private appId?: string;
  private closed = false;

  constructor(options: FlooSandboxProviderOptions = {}) {
    this.providerId = options.providerId ?? FLOO_SANDBOX_PROVIDER_ID;
    this.baseUrl = (options.baseUrl ?? FLOO_SANDBOX_DEFAULT_BASE_URL).replace(/\/+$/u, '');
    const url = new URL(this.baseUrl);
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      throw new TypeError('Floo Sandbox baseUrl must use HTTPS (or HTTP on loopback).');
    }
    this.apiKeyProvider =
      options.apiKeyProvider ??
      (async () => process.env.FLOO_KEY ?? process.env.FLOO_API_KEY);
    this.orgId = options.orgId ?? process.env.FLOO_ORG_ID;
    this.appName = options.appName ?? 'hypha';
    this.defaultImageReference = options.defaultImageReference ?? 'debian:bookworm-slim';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.maxImageBuildMs = options.maxImageBuildMs ?? 10 * 60_000;
    this.fetchFn = options.fetch ?? defaultFlooFetch;
    this.now = options.now ?? Date.now;
  }

  async capabilities(): Promise<unknown> {
    return {
      processIsolation: true,
      filesystemIsolation: true,
      networkIsolation: true,
      cpuLimits: true,
      memoryLimits: true,
      diskLimits: false,
      pidsLimit: false,
      cancellation: true,
      processTreeKill: true,
      snapshots: false,
      imageDigestPinning: false,
      remoteExecution: true,
    };
  }

  async create(request: SandboxCreateRequest): Promise<unknown> {
    this.assertOpen();
    if (request.idempotencyKey) {
      const existing = this.createsByIdempotencyKey.get(request.idempotencyKey);
      if (existing) return existing;
    }
    const environment = request.environment;
    assertEnforceableEnvironment(request);

    const image = environment.image;
    const reference = image?.reference ?? this.defaultImageReference;
    const dockerfile = `FROM ${image?.digest ? `${reference}@${image.digest}` : reference}\n`;
    await this.ensureImageBuilt(dockerfile);

    const args: Record<string, unknown> = {
      app_id: await this.ensureApp(),
      dockerfile,
      timeout: Math.max(
        1,
        Math.ceil(
          environment.lifecycle.maxLifetimeSeconds ?? environment.defaultTimeoutMs / 1000
        )
      ),
    };
    const network = networkFields(request);
    if (network) args.network = network;
    const { cpuCores, memoryMb } = environment.resources;
    if (cpuCores !== undefined) args.cpu = [cpuCores, Math.max(1, Math.ceil(cpuCores))];
    if (memoryMb !== undefined) args.memory = [memoryMb, memoryMb];

    const answer = await this.call('create', args, undefined, true);
    const flooSandboxId = stringField(answer, 'sandbox_id');
    const createdAt = this.isoNow();
    const record: SandboxRecord = {
      id: flooSandboxId,
      revision: 1,
      providerId: this.providerId,
      environmentRef: { id: environment.id, version: environment.version },
      environmentRevision: request.environmentRevision,
      ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
      userId: request.userId,
      workspaceId: request.workspaceId,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      runId: request.runId,
      ...(request.agentId !== undefined ? { agentId: request.agentId } : {}),
      status: 'ready',
      providerSandboxRef: `floo:${flooSandboxId}`,
      activeExecutionIds: [],
      resourceLimits: environment.resources,
      networkPolicyHash: hashJson(environment.network),
      mountPolicyHash: hashJson(environment.filesystem),
      createdAt,
      readyAt: createdAt,
    };
    this.sandboxes.set(record.id, { record, flooSandboxId, terminated: false });
    if (request.idempotencyKey) {
      this.createsByIdempotencyKey.set(request.idempotencyKey, record);
    }
    return record;
  }

  async start(request: SandboxStartRequest): Promise<unknown> {
    const state = this.requireSandbox(request.sandboxId);
    // A Floo sandbox needs no separate start: its machine attaches on the
    // first command. Starting an already-ready sandbox is a no-op receipt.
    if (!state.terminated) {
      state.record = {
        ...state.record,
        revision: state.record.revision + 1,
        status: 'ready',
        lastUsedAt: this.isoNow(),
      };
    }
    return state.record;
  }

  async execute(request: CommandExecutionRequest): Promise<unknown> {
    this.assertOpen();
    if (!request.sandboxId) {
      throw invalidRequest('Floo execution requires a sandboxId from create().');
    }
    if (request.snapshotBefore || request.snapshotAfter || request.snapshotOnFailure) {
      throw invalidRequest('Floo provider does not report the snapshots capability.');
    }
    if (request.secretRefs && request.secretRefs.length > 0) {
      throw invalidRequest('Floo provider does not inject secret references.');
    }
    const state = this.requireSandbox(request.sandboxId);
    if (state.terminated) {
      throw new RemoteSandboxTransportError('Sandbox is terminated.', {
        kind: 'invalid_request',
        sideEffectState: 'not_started',
      });
    }
    const executionId = request.executionId ?? `execution.floo.${randomUUID()}`;
    const argv = request.shell
      ? ['/bin/sh', '-c', [request.executable, ...(request.args ?? [])].join(' ')]
      : [request.executable, ...(request.args ?? [])];
    const startedAtMs = this.now();
    const answer = await this.call(
      'run',
      {
        sandbox_id: state.flooSandboxId,
        args: argv,
        workdir: request.cwd ?? null,
        env: request.env ?? {},
        timeout:
          request.timeoutMs !== undefined ? request.timeoutMs / 1000 : null,
      },
      undefined,
      true
    );
    const execution: ExecutionState = {
      executionId,
      sandboxId: request.sandboxId,
      flooSandboxId: state.flooSandboxId,
      processId: stringField(answer, 'process_id'),
      startedAtMs,
      chunks: [],
      taken: 0,
      ended: false,
      exitCode: null,
      timedOut: false,
      cancelled: false,
    };
    this.executions.set(executionId, execution);
    state.record = {
      ...state.record,
      status: 'busy',
      activeExecutionIds: [...state.record.activeExecutionIds, executionId],
      lastUsedAt: this.isoNow(),
    };
    try {
      if (request.stdin !== undefined) {
        const bytes =
          typeof request.stdin === 'string'
            ? new TextEncoder().encode(request.stdin)
            : request.stdin;
        await this.call(
          'stdin',
          { sandbox_id: state.flooSandboxId, process_id: execution.processId, end: true },
          bytes,
          true
        );
      }
      this.absorbOutput(execution, answer);
      while (!execution.ended) {
        const next = await this.call(
          'output',
          {
            sandbox_id: state.flooSandboxId,
            process_id: execution.processId,
            after: execution.taken,
            seconds: OUTPUT_WAIT_SECONDS,
          },
          undefined,
          false
        );
        this.absorbOutput(execution, next);
      }
    } finally {
      state.record = {
        ...state.record,
        status: state.terminated ? 'terminated' : 'ready',
        activeExecutionIds: state.record.activeExecutionIds.filter((id) => id !== executionId),
        lastUsedAt: this.isoNow(),
      };
      // Best effort: let Floo drop the finished process record.
      void this.call(
        'forget',
        { sandbox_id: state.flooSandboxId, process_id: execution.processId },
        undefined,
        false
      ).catch(() => undefined);
    }
    const stdout = bounded(execution.chunks, 'stdout', request.maxStdoutBytes);
    const stderr = bounded(execution.chunks, 'stderr', request.maxStderrBytes);
    const completedAtMs = this.now();
    const result: Record<string, unknown> = {
      executionId,
      revision: 1,
      sandboxId: request.sandboxId,
      status: execution.cancelled
        ? 'cancelled'
        : execution.timedOut
          ? 'timed_out'
          : execution.exitCode === 0
            ? 'completed'
            : 'failed',
      exitCode: execution.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutContentHash: hashBytes(new TextEncoder().encode(stdout.text)),
      stderrContentHash: hashBytes(new TextEncoder().encode(stderr.text)),
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      changedFiles: [],
      generatedArtifactRefs: [],
      externalReceipt: {
        id: `receipt.floo.${execution.processId}`,
        providerId: this.providerId,
        executionId,
        providerExecutionRef: `floo:${state.flooSandboxId}:${execution.processId}`,
        status: 'completed',
        issuedAt: new Date(completedAtMs).toISOString(),
        receiptHash: hashJson({
          sandboxId: state.flooSandboxId,
          processId: execution.processId,
          exitCode: execution.exitCode,
        }),
      },
      startedAt: new Date(startedAtMs).toISOString(),
      completedAt: new Date(completedAtMs).toISOString(),
      latencyMs: Math.max(0, completedAtMs - startedAtMs),
    };
    execution.result = result;
    return result;
  }

  async reconcileExecution(
    request: RemoteExecutionReconciliationRequest
  ): Promise<unknown> {
    const execution = this.executions.get(request.executionId);
    const observedAt = this.isoNow();
    if (!execution || execution.sandboxId !== request.sandboxId) {
      return {
        executionId: request.executionId,
        sandboxId: request.sandboxId,
        state: 'unknown',
        observedAt,
      };
    }
    const providerExecutionRef = `floo:${execution.flooSandboxId}:${execution.processId}`;
    return {
      executionId: request.executionId,
      sandboxId: request.sandboxId,
      state: execution.cancelled
        ? 'cancelled'
        : !execution.ended
          ? 'running'
          : execution.exitCode === 0
            ? 'completed'
            : 'failed',
      providerExecutionRef,
      observedAt,
      ...(execution.result ? { result: execution.result } : {}),
      receipt: {
        id: `receipt.floo.${execution.processId}`,
        providerId: this.providerId,
        executionId: request.executionId,
        providerExecutionRef,
        status: execution.ended ? 'completed' : 'accepted',
        issuedAt: observedAt,
        receiptHash: hashJson({
          sandboxId: execution.flooSandboxId,
          processId: execution.processId,
          exitCode: execution.exitCode,
        }),
      },
    };
  }

  async cancel(request: ExecutionCancelRequest): Promise<void> {
    const execution = this.executions.get(request.executionId);
    if (!execution || execution.ended) return;
    execution.cancelled = true;
    // Floo's kill ends the command and every process it started.
    await this.call(
      'kill',
      { sandbox_id: execution.flooSandboxId, process_id: execution.processId },
      undefined,
      true
    );
  }

  async terminate(request: SandboxTerminateRequest): Promise<void> {
    const state = this.sandboxes.get(request.sandboxId);
    if (!state || state.terminated) return;
    await this.call('terminate', { sandbox_id: state.flooSandboxId }, undefined, true);
    state.terminated = true;
    state.record = {
      ...state.record,
      revision: state.record.revision + 1,
      status: 'terminated',
      activeExecutionIds: [],
      terminatedAt: this.isoNow(),
    };
  }

  async status(request: SandboxStatusRequest): Promise<unknown> {
    const state = this.sandboxes.get(request.sandboxId);
    if (!state) return null;
    if (!state.terminated) {
      const answer = await this.call(
        'wait',
        { sandbox_id: state.flooSandboxId, seconds: 0 },
        undefined,
        false
      );
      if (answer.fields.exit_code !== null && answer.fields.exit_code !== undefined) {
        state.terminated = true;
        state.record = {
          ...state.record,
          revision: state.record.revision + 1,
          status: 'terminated',
          activeExecutionIds: [],
          terminatedAt: this.isoNow(),
        };
      }
    }
    return state.record;
  }

  async cleanup(request: SandboxCleanupRequest): Promise<void> {
    const state = this.sandboxes.get(request.sandboxId);
    if (!state) return;
    if (!state.terminated) {
      await this.terminate({
        operationId: request.operationId,
        sandboxId: request.sandboxId,
        principal: request.principal,
        expectedRevision: request.expectedRevision,
      });
    }
    state.record = {
      ...state.record,
      revision: state.record.revision + 1,
      status: 'cleaned',
      cleanedAt: this.isoNow(),
    };
  }

  async health(): Promise<ProviderHealth> {
    const started = this.now();
    try {
      await this.call('list', { tags: {} }, undefined, false);
      return {
        status: 'healthy',
        checkedAt: this.isoNow(),
        latencyMs: Math.max(0, this.now() - started),
      };
    } catch {
      return {
        status: 'unhealthy',
        checkedAt: this.isoNow(),
        latencyMs: Math.max(0, this.now() - started),
        message: 'Floo Sandbox API did not answer a list call.',
      };
    }
  }

  async *streamOutput(request: RemoteOutputStreamRequest): AsyncIterable<unknown> {
    const execution = this.executions.get(request.executionId);
    if (!execution) {
      throw new RemoteSandboxTransportError(
        'Floo output streaming serves executions started through execute() on this provider instance.',
        { kind: 'invalid_request', sideEffectState: 'not_started' }
      );
    }
    let sequence = request.fromSequence ?? 0;
    let emitted = 0;
    for (;;) {
      while (sequence < execution.chunks.length) {
        if (request.maxChunks !== undefined && emitted >= request.maxChunks) return;
        const chunk = execution.chunks[sequence];
        sequence += 1;
        emitted += 1;
        yield {
          executionId: request.executionId,
          sequence: sequence - 1,
          stream: chunk.stream,
          encoding: 'base64',
          content: Buffer.from(chunk.bytes).toString('base64'),
          byteLength: chunk.bytes.byteLength,
          contentHash: hashBytes(chunk.bytes),
          emittedAt: this.isoNow(),
        };
      }
      if (execution.ended || request.follow === false) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async uploadArtifact(
    request: RemoteArtifactUploadRequest,
    chunks: AsyncIterable<RemoteArtifactChunk>
  ): Promise<unknown> {
    const state = this.requireSandbox(request.sandboxId);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunks) {
      const bytes = Buffer.from(chunk.content, 'base64');
      parts.push(bytes);
      size += bytes.byteLength;
    }
    const data = Buffer.concat(parts);
    if (size !== request.sizeBytes || !hashMatches(data, request.contentHash)) {
      throw invalidRequest('Artifact upload bytes do not match the declared size and hash.');
    }
    await this.call(
      'write',
      { sandbox_id: state.flooSandboxId, path: artifactPath(request.artifactRef), mode: null },
      data,
      true
    );
    return {
      id: `receipt.floo.transfer.${randomUUID()}`,
      providerId: this.providerId,
      sandboxId: request.sandboxId,
      artifactRef: request.artifactRef,
      direction: 'upload',
      status: 'completed',
      sizeBytes: request.sizeBytes,
      contentHash: request.contentHash,
      providerTransferRef: `floo:${state.flooSandboxId}:${artifactPath(request.artifactRef)}`,
      issuedAt: this.isoNow(),
      receiptHash: hashJson({ artifactRef: request.artifactRef, contentHash: request.contentHash }),
    };
  }

  async *downloadArtifact(request: RemoteArtifactDownloadRequest): AsyncIterable<unknown> {
    const state = this.requireSandbox(request.sandboxId);
    const answer = await this.call(
      'read',
      { sandbox_id: state.flooSandboxId, path: artifactPath(request.artifactRef) },
      undefined,
      false
    );
    const data = answer.data;
    if (data.byteLength > request.maxBytes) {
      throw invalidRequest('Artifact exceeds the download maxBytes bound.');
    }
    if (
      request.expectedContentHash !== undefined &&
      !hashMatches(data, request.expectedContentHash)
    ) {
      throw invalidRequest('Artifact bytes do not match the expected content hash.');
    }
    const transferId = `transfer.floo.${randomUUID()}`;
    const total = Math.max(1, Math.ceil(data.byteLength / ARTIFACT_CHUNK_BYTES));
    for (let sequence = 0; sequence < total; sequence += 1) {
      const slice = data.subarray(
        sequence * ARTIFACT_CHUNK_BYTES,
        (sequence + 1) * ARTIFACT_CHUNK_BYTES
      );
      yield {
        transferId,
        artifactRef: request.artifactRef,
        sequence,
        offsetBytes: sequence * ARTIFACT_CHUNK_BYTES,
        encoding: 'base64',
        content: Buffer.from(slice).toString('base64'),
        byteLength: slice.byteLength,
        contentHash: hashBytes(slice),
        final: sequence === total - 1,
      };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RemoteSandboxTransportError('Floo Sandbox transport is closed.', {
        kind: 'unavailable',
        sideEffectState: 'not_started',
      });
    }
  }

  private requireSandbox(sandboxId: string): SandboxState {
    const state = this.sandboxes.get(sandboxId);
    if (!state) {
      throw new RemoteSandboxTransportError(
        'Sandbox was not created by this provider instance.',
        { kind: 'invalid_request', sideEffectState: 'not_started' }
      );
    }
    return state;
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private async ensureApp(): Promise<string> {
    if (this.appId) return this.appId;
    const answer = await this.call(
      'app',
      { name: this.appName, create_if_missing: true },
      undefined,
      true
    );
    this.appId = stringField(answer, 'app_id');
    return this.appId;
  }

  private async ensureImageBuilt(dockerfile: string): Promise<void> {
    const deadline = this.now() + this.maxImageBuildMs;
    for (;;) {
      const answer = await this.call(
        'image',
        { dockerfile, seconds: OUTPUT_WAIT_SECONDS },
        undefined,
        false
      );
      if (answer.fields.built === true) return;
      if (this.now() >= deadline) {
        throw new RemoteSandboxTransportError('Floo image build did not finish in time.', {
          kind: 'timeout',
          sideEffectState: 'not_started',
        });
      }
    }
  }

  private absorbOutput(execution: ExecutionState, answer: FlooAnswer): void {
    const chunks = answer.fields.chunks;
    if (!Array.isArray(chunks)) {
      throw new RemoteSandboxTransportError('Floo output answer carried no chunks.', {
        kind: 'unknown',
        sideEffectState: 'unknown',
      });
    }
    let offset = 0;
    for (const chunk of chunks) {
      if (
        !Array.isArray(chunk) ||
        (chunk[0] !== 1 && chunk[0] !== 2) ||
        typeof chunk[1] !== 'number' ||
        chunk[1] < 0
      ) {
        throw new RemoteSandboxTransportError('Floo output chunk was malformed.', {
          kind: 'unknown',
          sideEffectState: 'unknown',
        });
      }
      execution.chunks.push({
        stream: chunk[0] === 1 ? 'stdout' : 'stderr',
        bytes: answer.data.subarray(offset, offset + chunk[1]),
      });
      offset += chunk[1];
    }
    if (offset !== answer.data.byteLength) {
      throw new RemoteSandboxTransportError('Floo output sizes did not match its payload.', {
        kind: 'unknown',
        sideEffectState: 'unknown',
      });
    }
    execution.taken =
      typeof answer.fields.after === 'number'
        ? answer.fields.after + chunks.length
        : execution.taken + chunks.length;
    if (answer.fields.ended === true) {
      execution.ended = true;
      execution.exitCode =
        typeof answer.fields.exit_code === 'number' ? answer.fields.exit_code : null;
      execution.timedOut = answer.fields.timed_out === true;
    }
  }

  /**
   * One wire call: POST `/v1/sandbox/<call>` with a JSON line plus payload
   * bytes. `sideEffectRisk` records whether a lost answer may still have
   * been dispatched, so the adapter never blindly replays it.
   */
  private async call(
    name: string,
    args: Record<string, unknown>,
    payload: Uint8Array | undefined,
    sideEffectRisk: boolean
  ): Promise<FlooAnswer> {
    this.assertOpen();
    const apiKey = await this.apiKeyProvider();
    if (!apiKey) {
      throw new RemoteSandboxTransportError(
        'No Floo API key: set FLOO_KEY (or FLOO_API_KEY), or pass apiKeyProvider.',
        { kind: 'permission_denied', sideEffectState: 'not_started' }
      );
    }
    const head = new TextEncoder().encode(`${JSON.stringify(args)}\n`);
    const body = payload ? Buffer.concat([head, payload]) : head;
    let response: FlooSandboxFetchResponse;
    try {
      response = await this.fetchFn(`${this.baseUrl}/v1/sandbox/${name}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/octet-stream',
          'User-Agent': 'hypha-floo-sandbox',
          'Floo-Sandbox-Wire': WIRE_VERSION,
          ...(this.orgId ? { 'X-Floo-Org-Id': this.orgId } : {}),
        },
        body,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      throw new RemoteSandboxTransportError('Floo Sandbox API could not be reached.', {
        kind: 'unavailable',
        sideEffectState: sideEffectRisk ? 'unknown' : 'not_started',
        cause: error,
      });
    }
    const raw = new Uint8Array(await response.arrayBuffer());
    if (response.status === 401 || response.status === 403) {
      throw new RemoteSandboxTransportError('Floo rejected the API key or org.', {
        kind: 'permission_denied',
        sideEffectState: 'not_started',
        providerCode: response.status,
      });
    }
    if (response.status !== 200) {
      throw new RemoteSandboxTransportError(`Floo answered ${response.status}.`, {
        kind: response.status >= 500 ? 'unavailable' : 'unknown',
        sideEffectState:
          response.status >= 502 && response.status <= 504
            ? 'not_started'
            : sideEffectRisk
              ? 'unknown'
              : 'not_started',
        providerCode: response.status,
      });
    }
    const newline = raw.indexOf(0x0a);
    if (newline < 0) {
      throw new RemoteSandboxTransportError('Floo answer carried no JSON line.', {
        kind: 'unknown',
        sideEffectState: sideEffectRisk ? 'unknown' : 'not_started',
      });
    }
    let fields: unknown;
    try {
      fields = JSON.parse(new TextDecoder().decode(raw.subarray(0, newline)));
    } catch (error) {
      throw new RemoteSandboxTransportError('Floo answer was not valid JSON.', {
        kind: 'unknown',
        sideEffectState: sideEffectRisk ? 'unknown' : 'not_started',
        cause: error,
      });
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new RemoteSandboxTransportError('Floo answer was not a JSON object.', {
        kind: 'unknown',
        sideEffectState: sideEffectRisk ? 'unknown' : 'not_started',
      });
    }
    const record = fields as Record<string, unknown>;
    if (record.error && typeof record.error === 'object') {
      const raised = record.error as Record<string, unknown>;
      const raisedName = typeof raised.raised === 'string' ? raised.raised : 'Error';
      throw new RemoteSandboxTransportError(
        typeof raised.message === 'string' ? raised.message : `Floo raised ${raisedName}.`,
        {
          kind:
            raisedName === 'InvalidError'
              ? 'invalid_request'
              : raisedName === 'NotFoundError'
                ? 'invalid_request'
                : raisedName === 'ResourceExhaustedError'
                  ? 'quota_exceeded'
                  : raisedName === 'ConflictError' || raisedName === 'AlreadyExistsError'
                    ? 'revision_conflict'
                    : 'unknown',
          // A raised answer proves the call was received and refused, so it
          // did not take effect.
          sideEffectState: 'not_started',
          providerCode: raisedName,
        }
      );
    }
    return { fields: record, data: raw.subarray(newline + 1) };
  }
}

/**
 * Explicit composition boundary, mirroring `RemoteSandboxProviderFactory`:
 * exporting or constructing this Factory registers nothing by itself.
 */
export class FlooSandboxProviderFactory implements SandboxProviderFactory {
  readonly providerType = 'remote_sandbox' as const;
  readonly providerId: string;

  constructor(private readonly options: FlooSandboxProviderOptions = {}) {
    this.providerId = options.providerId ?? FLOO_SANDBOX_PROVIDER_ID;
  }

  create(): SandboxProvider {
    return new RemoteSandboxProviderAdapter({
      id: this.providerId,
      transport: new FlooSandboxTransport(this.options),
    });
  }
}

function invalidRequest(message: string): RemoteSandboxTransportError {
  return new RemoteSandboxTransportError(message, {
    kind: 'invalid_request',
    sideEffectState: 'not_started',
  });
}

function stringField(answer: FlooAnswer, field: string): string {
  const value = answer.fields[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new RemoteSandboxTransportError(`Floo answer carried no ${field}.`, {
      kind: 'unknown',
      sideEffectState: 'unknown',
    });
  }
  return value;
}

function hashBytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function hashJson(value: unknown): string {
  return hashBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function hashMatches(bytes: Uint8Array, declared: string): boolean {
  const digest = createHash('sha256').update(bytes).digest('hex');
  return declared.replace(/^sha256:/u, '').toLowerCase() === digest;
}

function artifactPath(artifactRef: string): string {
  return artifactRef.startsWith('/') ? artifactRef : `/workspace/${artifactRef}`;
}

function bounded(
  chunks: ExecutionState['chunks'],
  stream: 'stdout' | 'stderr',
  maxBytes: number | undefined
): { text: string; truncated: boolean } {
  const parts = chunks.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.bytes);
  const data = Buffer.concat(parts);
  if (maxBytes !== undefined && data.byteLength > maxBytes) {
    return { text: data.subarray(0, maxBytes).toString('utf8'), truncated: true };
  }
  return { text: data.toString('utf8'), truncated: false };
}

function networkFields(request: SandboxCreateRequest): Record<string, unknown> | undefined {
  const network = request.environment.network;
  if (network.deniedDomains?.length || network.deniedCidrs?.length) {
    throw invalidRequest('Floo network policy is allowlist-only; denied lists are unenforceable.');
  }
  if (network.allowedPorts?.length || network.allowedProtocols?.length) {
    throw invalidRequest('Floo network policy does not enforce port or protocol lists.');
  }
  switch (network.mode) {
    case 'disabled':
      return { blocked: true };
    case 'restricted':
      return {
        cidrs: network.allowedCidrs ?? [],
        domains: network.allowedDomains ?? [],
      };
    case 'enabled':
    case 'task_authorized':
      return undefined;
  }
}

/**
 * Fail closed before dispatch on guarantees this provider does not report,
 * so capability negotiation and create agree.
 */
function assertEnforceableEnvironment(request: SandboxCreateRequest): void {
  const environment = request.environment;
  const resources = environment.resources;
  if (resources.pidsLimit !== undefined) {
    throw invalidRequest('Floo provider does not report the pidsLimit capability.');
  }
  if (
    resources.diskBytes !== undefined ||
    resources.tempBytes !== undefined ||
    resources.maxWriteBytes !== undefined
  ) {
    throw invalidRequest('Floo provider does not report the diskLimits capability.');
  }
  if (resources.cpuCores !== undefined && resources.cpuCores > 4) {
    throw invalidRequest('The largest Floo sandbox has 4 vCPUs.');
  }
  if (resources.memoryMb !== undefined && resources.memoryMb > 4096) {
    throw invalidRequest('The largest Floo sandbox has 4096 MiB of memory.');
  }
  if (
    environment.lifecycle.snapshotOnFailure ||
    environment.image?.requireDigestPin
  ) {
    throw invalidRequest(
      'Floo provider does not report snapshots or imageDigestPinning capabilities.'
    );
  }
  if (environment.security.privileged || environment.security.addCapabilities?.length) {
    throw invalidRequest('Floo sandboxes are unprivileged micro-VMs; added capabilities are refused.');
  }
  if (environment.secrets.injectionMode !== 'none') {
    throw invalidRequest('Floo provider does not inject secrets into sandboxes.');
  }
  const filesystem = environment.filesystem;
  if (filesystem.maskPaths?.length || filesystem.readonlyPaths?.length) {
    throw invalidRequest('Floo provider does not enforce masked or read-only path lists.');
  }
  for (const mount of filesystem.mounts) {
    if (mount.type !== 'workspace') {
      throw invalidRequest(
        `Floo provider cannot mount a ${mount.type} source; only the sandbox workspace is available.`
      );
    }
  }
}

const defaultFlooFetch: FlooSandboxFetch = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    body: request.body as unknown as RequestInit['body'],
    signal: request.signal,
  });
  return { status: response.status, arrayBuffer: () => response.arrayBuffer() };
};
