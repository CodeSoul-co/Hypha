import { createHash } from 'node:crypto';
import {
  SandboxProviderRegistry,
  commandExecutionRequestExample,
  sandboxCreateRequestExample,
} from '@codesoul-co/hypha-core';
import { describe, expect, it } from 'vitest';
import {
  FLOO_SANDBOX_PROVIDER_ID,
  FlooSandboxProviderFactory,
  type FlooSandboxFetch,
} from './floo-sandbox-provider';

interface RecordedCall {
  name: string;
  args: Record<string, unknown>;
  payload: Uint8Array;
  headers: Readonly<Record<string, string>>;
}

function fakeFloo() {
  const calls: RecordedCall[] = [];
  const files = new Map<string, Uint8Array>();
  let outputPolls = 0;
  const answer = (fields: Record<string, unknown>, payload = new Uint8Array()) => {
    const head = new TextEncoder().encode(`${JSON.stringify(fields)}\n`);
    const body = Buffer.concat([head, payload]);
    return {
      status: 200,
      arrayBuffer: async () =>
        body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    };
  };
  const fetchFn: FlooSandboxFetch = async (url, request) => {
    const name = url.split('/v1/sandbox/')[1];
    const newline = request.body.indexOf(0x0a);
    const args = JSON.parse(
      new TextDecoder().decode(request.body.subarray(0, newline))
    ) as Record<string, unknown>;
    const payload = request.body.subarray(newline + 1);
    calls.push({ name, args, payload, headers: request.headers });
    switch (name) {
      case 'image':
        return answer({ built: true });
      case 'app':
        return answer({ app_id: 'app-test' });
      case 'create':
        return answer({ sandbox_id: 'sb-test-1' });
      case 'run':
        return answer(
          { process_id: 'proc-1', chunks: [[1, 6]], ended: false },
          new TextEncoder().encode('hello\n')
        );
      case 'output': {
        outputPolls += 1;
        return answer(
          { process_id: 'proc-1', chunks: [[2, 4]], ended: true, exit_code: 0 },
          new TextEncoder().encode('warn')
        );
      }
      case 'wait':
        return answer({ exit_code: null });
      case 'list':
        return answer({ sandboxes: ['sb-test-1'] });
      case 'write':
        files.set(String(args.path), payload);
        return answer({});
      case 'read':
        return answer({}, files.get(String(args.path)) ?? new Uint8Array());
      default:
        return answer({});
    }
  };
  return { calls, fetchFn, polls: () => outputPolls };
}

function createRequest() {
  const { pidsLimit: _pidsLimit, ...resources } =
    sandboxCreateRequestExample.environment.resources;
  return {
    ...sandboxCreateRequestExample,
    environment: {
      ...sandboxCreateRequestExample.environment,
      provider: 'remote_sandbox' as const,
      providerRef: FLOO_SANDBOX_PROVIDER_ID,
      resources,
      image: { reference: 'node:22-slim' },
    },
  };
}

function providerWith(fake: ReturnType<typeof fakeFloo>) {
  const registry = new SandboxProviderRegistry();
  registry.register(
    new FlooSandboxProviderFactory({
      apiKeyProvider: async () => 'test-key',
      fetch: fake.fetchFn,
    })
  );
  return registry;
}

describe('FlooSandboxProviderFactory', () => {
  it('registers as a remote_sandbox provider and reports conservative capabilities', async () => {
    const fake = fakeFloo();
    const registry = providerWith(fake);
    expect(registry.list()).toEqual([
      { providerId: FLOO_SANDBOX_PROVIDER_ID, providerType: 'remote_sandbox' },
    ]);
    const provider = await registry.create({ provider: 'remote_sandbox' });
    await expect(provider.capabilities()).resolves.toEqual({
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
    });
    await expect(provider.health()).resolves.toMatchObject({ status: 'healthy' });
  });

  it('creates, executes, streams, transfers artifacts, and cleans up over the Floo wire', async () => {
    const fake = fakeFloo();
    const provider = await providerWith(fake).create({ provider: 'remote_sandbox' });
    const request = createRequest();
    const record = await provider.create(request);
    expect(record).toMatchObject({
      id: 'sb-test-1',
      providerId: FLOO_SANDBOX_PROVIDER_ID,
      status: 'ready',
      providerSandboxRef: 'floo:sb-test-1',
    });

    const create = fake.calls.find((call) => call.name === 'create');
    expect(create?.args).toMatchObject({
      app_id: 'app-test',
      dockerfile: 'FROM node:22-slim\n',
      network: { blocked: true },
      memory: [256, 256],
    });
    expect(create?.headers.Authorization).toBe('Bearer test-key');
    expect(create?.headers['Floo-Sandbox-Wire']).toBe('1');

    const result = await provider.execute({
      ...commandExecutionRequestExample,
      executionId: 'execution.floo.test',
      sandboxId: record.id,
      executable: 'node',
      args: ['-e', 'console.log("hello")'],
      snapshotBefore: false,
      snapshotAfter: false,
      snapshotOnFailure: false,
    });
    expect(result).toMatchObject({
      executionId: 'execution.floo.test',
      sandboxId: record.id,
      status: 'completed',
      exitCode: 0,
      stdout: 'hello\n',
      stderr: 'warn',
    });
    expect(fake.polls()).toBe(1);

    const remote = provider as typeof provider & {
      streamOutput(request: unknown): AsyncIterable<{ sequence: number; stream: string }>;
      uploadArtifact(request: unknown, chunks: AsyncIterable<unknown>): Promise<unknown>;
      downloadArtifact(request: unknown): AsyncIterable<{ content: string; final: boolean }>;
    };
    const streamed = [];
    for await (const chunk of remote.streamOutput({
      operationId: 'operation.stream.test',
      executionId: 'execution.floo.test',
      principal: request.principal,
    })) {
      streamed.push(chunk);
    }
    expect(streamed.map((chunk) => [chunk.sequence, chunk.stream])).toEqual([
      [0, 'stdout'],
      [1, 'stderr'],
    ]);

    const content = new TextEncoder().encode('abc');
    const contentHash = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    async function* uploadChunks() {
      yield {
        transferId: 'transfer.test',
        artifactRef: 'out/result.txt',
        sequence: 0,
        offsetBytes: 0,
        encoding: 'base64' as const,
        content: Buffer.from(content).toString('base64'),
        byteLength: content.byteLength,
        contentHash,
        final: true,
      };
    }
    await expect(
      remote.uploadArtifact(
        {
          operationId: 'operation.upload.test',
          sandboxId: record.id,
          principal: request.principal,
          expectedSandboxRevision: record.revision,
          artifactRef: 'out/result.txt',
          sizeBytes: content.byteLength,
          contentHash,
          idempotencyKey: 'upload:test',
        },
        uploadChunks()
      )
    ).resolves.toMatchObject({ status: 'completed', direction: 'upload' });
    const write = fake.calls.find((call) => call.name === 'write');
    expect(write?.args.path).toBe('/workspace/out/result.txt');

    const downloaded = [];
    for await (const chunk of remote.downloadArtifact({
      operationId: 'operation.download.test',
      sandboxId: record.id,
      principal: request.principal,
      artifactRef: 'out/result.txt',
      maxBytes: 1024,
      expectedContentHash: contentHash,
    })) {
      downloaded.push(chunk);
    }
    expect(downloaded).toHaveLength(1);
    expect(Buffer.from(downloaded[0].content, 'base64').toString()).toBe('abc');

    await provider.cleanup({
      operationId: 'operation.cleanup.test',
      sandboxId: record.id,
      principal: request.principal,
      expectedRevision: record.revision,
    });
    expect(fake.calls.some((call) => call.name === 'terminate')).toBe(true);
    await expect(
      provider.status({ sandboxId: record.id, principal: request.principal })
    ).resolves.toMatchObject({ status: 'cleaned' });
  });

  it('fails closed before dispatch on capabilities it does not report', async () => {
    const fake = fakeFloo();
    const provider = await providerWith(fake).create({ provider: 'remote_sandbox' });
    const request = createRequest();
    await expect(
      provider.create({
        ...request,
        environment: {
          ...request.environment,
          resources: { ...request.environment.resources, pidsLimit: 32 },
        },
      })
    ).rejects.toMatchObject({
      normalizedError: { code: 'EXECUTION_INVALID_REQUEST', retryable: false },
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('requires an API key without dispatching', async () => {
    const fake = fakeFloo();
    const registry = new SandboxProviderRegistry();
    registry.register(
      new FlooSandboxProviderFactory({
        apiKeyProvider: async () => undefined,
        fetch: fake.fetchFn,
      })
    );
    const provider = await registry.create({ provider: 'remote_sandbox' });
    await expect(provider.create(createRequest())).rejects.toMatchObject({
      normalizedError: { code: 'EXECUTION_PERMISSION_DENIED' },
    });
    expect(fake.calls).toHaveLength(0);
  });
});
