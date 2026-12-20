import {
  createPolicyClient,
  type OperationRequestPolicyConfig,
  ProtocolError,
} from '@sixthsummit/ship-angular/operations';
import {
  type ClientContract,
  type ClientTypeContract,
  createHttpOperationClient,
} from '@sixthsummit/ship-contract';
import { checkContractCompatibility } from '@sixthsummit/ship-contract/compatibility';
import { describe, expect, it } from 'vitest';
import {
  createShipApiClientExecutor,
  type ShipApiOperationClient,
} from './create-ship-api-client-executor';

const v1Contract = {
  schemaVersion: 1,
  appId: 'angular-mixed-version',
  fingerprint: `sha256:${'a'.repeat(64)}`,
  operations: [
    {
      id: 'accounts.get',
      input: {
        params: {
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: { accountId: { type: 'string' } },
            required: ['accountId'],
          },
        },
      },
      success: [
        {
          status: 200,
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              ownerId: { type: ['string', 'null'] },
            },
            required: ['id', 'ownerId'],
            additionalProperties: false,
          },
        },
      ],
      errors: [
        {
          code: 'ACCOUNT_NOT_FOUND',
          status: 404,
          message: 'Account not found',
          details: {
            vendor: 'zod',
            jsonSchema: {
              type: 'object',
              properties: { accountId: { type: 'string' } },
              required: ['accountId'],
              additionalProperties: false,
            },
          },
        },
      ],
      access: { kind: 'public' },
      transaction: 'read',
      transport: {
        kind: 'http',
        metadata: {
          method: 'GET',
          path: '/accounts/:accountId',
          response: 'json',
          contentType: 'application/json',
        },
      },
    },
    {
      id: 'accounts.create',
      input: {
        body: {
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: { name: { type: 'string', minLength: 1 } },
            required: ['name'],
          },
        },
      },
      success: [
        {
          status: 201,
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, name: { type: 'string' } },
            required: ['id', 'name'],
            additionalProperties: false,
          },
        },
      ],
      errors: [],
      access: { kind: 'public' },
      transport: {
        kind: 'http',
        metadata: {
          method: 'POST',
          path: '/accounts',
          response: 'json',
          contentType: 'application/json',
        },
      },
    },
    {
      id: 'accounts.delete',
      input: {
        params: {
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: { accountId: { type: 'string' } },
            required: ['accountId'],
          },
        },
      },
      success: [{ status: 204, vendor: 'zod', jsonSchema: {} }],
      errors: [],
      access: { kind: 'public' },
      transport: {
        kind: 'http',
        metadata: {
          method: 'DELETE',
          path: '/accounts/:accountId',
          response: 'json',
          contentType: 'application/json',
        },
      },
    },
  ],
} as const satisfies ClientContract;

type V1Contract = ClientTypeContract<typeof v1Contract>;

const v2AdditiveContract: ClientContract = {
  schemaVersion: 1,
  appId: 'angular-mixed-version',
  operations: [
    {
      ...v1Contract.operations[0],
      transaction: undefined,
      input: {
        ...v1Contract.operations[0].input,
        query: {
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: { includeAudit: { type: 'boolean' } },
          },
        },
      },
      success: [
        {
          status: 200,
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              ownerId: { type: ['string', 'null'] },
              tier: { type: 'string' },
              metadata: { type: 'object', properties: { version: { type: 'integer' } } },
            },
            required: ['id', 'ownerId', 'tier'],
            additionalProperties: false,
          },
        },
      ],
      errors: [
        {
          code: 'ACCOUNT_NOT_FOUND',
          status: 404,
          message: 'Account not found',
          details: {
            vendor: 'zod',
            jsonSchema: {
              type: 'object',
              properties: { accountId: { type: 'string' }, supportHint: { type: 'string' } },
              required: ['accountId', 'supportHint'],
              additionalProperties: false,
            },
          },
        },
      ],
    },
    {
      ...v1Contract.operations[1],
      input: {
        body: {
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', minLength: 1 },
              tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['name'],
          },
        },
      },
      success: [
        {
          status: 201,
          vendor: 'zod',
          jsonSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              role: { type: 'string' },
            },
            required: ['id', 'name', 'role'],
            additionalProperties: false,
          },
        },
      ],
    },
    v1Contract.operations[2],
    {
      id: 'audit.ping',
      input: {},
      success: [
        {
          status: 200,
          vendor: 'zod',
          jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        },
      ],
      errors: [],
      access: { kind: 'public' },
      transport: {
        kind: 'http',
        metadata: {
          method: 'GET',
          path: '/audit/ping',
          response: 'json',
          contentType: 'application/json',
        },
      },
    },
  ],
};

const policies: OperationRequestPolicyConfig<V1Contract>['policies'] = {
  'accounts.get': {
    authentication: 'anonymous',
    safety: 'safe',
    idempotency: 'unsupported',
    replayable: true,
    transport: 'http',
  },
  'accounts.create': {
    authentication: 'anonymous',
    safety: 'unsafe',
    idempotency: 'unsupported',
    replayable: false,
    transport: 'http',
  },
  'accounts.delete': {
    authentication: 'anonymous',
    safety: 'unsafe',
    idempotency: 'unsupported',
    replayable: false,
    transport: 'http',
  },
};

function createAngularClient(fetchImpl: typeof globalThis.fetch) {
  return createPolicyClient(
    createShipApiClientExecutor<V1Contract>(v1Contract, ({ credentials }) =>
      createHttpOperationClient<V1Contract>(v1Contract, {
        baseUrl: 'https://api.example.test',
        credentials,
        fetch: fetchImpl,
      })
    ),
    { policies, credentials: { kind: 'anonymous' } }
  );
}

describe('ShipAngular mixed-version staggered-deployment compatibility', () => {
  it('runs a frozen v1 Angular client cleanly against additive v2 server responses', async () => {
    const compat = checkContractCompatibility(v1Contract, v2AdditiveContract);
    expect(compat.compatible).toBe(true);
    expect(compat.breaking).toEqual([]);
    expect(compat.summary.operationsAdded).toBe(1);

    const client = createAngularClient(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === 'GET' && url.pathname === '/accounts/missing') {
        return new Response(
          JSON.stringify({
            success: false,
            traceId: 'v2-envelope-field',
            error: {
              code: 'ACCOUNT_NOT_FOUND',
              message: 'Account not found',
              details: { accountId: 'missing', supportHint: 'verify-id' },
              category: 'lookup',
            },
          }),
          {
            status: 404,
            headers: { 'content-type': 'application/json', 'x-request-id': 'v2-404' },
          }
        );
      }
      if (init?.method === 'GET' && url.pathname === '/accounts/acct-1') {
        return new Response(
          JSON.stringify({
            id: 'acct-1',
            ownerId: null,
            tier: 'standard',
            metadata: { version: 2 },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-request-id': 'v2-200' },
          }
        );
      }
      if (init?.method === 'POST' && url.pathname === '/accounts') {
        const body = JSON.parse(String(init.body)) as { name: string };
        return new Response(JSON.stringify({ id: 'acct-2', name: body.name, role: 'member' }), {
          status: 201,
          headers: { 'content-type': 'application/json', 'x-request-id': 'v2-201' },
        });
      }
      if (init?.method === 'DELETE' && url.pathname === '/accounts/acct-2') {
        return new Response(null, { status: 204, headers: { 'x-request-id': 'v2-204' } });
      }
      return new Response('not found', { status: 404, headers: { 'x-request-id': 'v2-other' } });
    });

    const read = await client.call('accounts.get', { params: { accountId: 'acct-1' } });
    expect(read.ok).toBe(true);
    if (read.ok && !read.notModified) {
      expect(read.data.id).toBe('acct-1');
      expect(read.data.ownerId).toBeNull();
      expect(read.headers.requestId).toBe('v2-200');
    }

    const missing = await client.call('accounts.get', { params: { accountId: 'missing' } });
    expect(missing).toMatchObject({
      ok: false,
      status: 404,
      error: {
        declared: true,
        code: 'ACCOUNT_NOT_FOUND',
        details: { accountId: 'missing', supportHint: 'verify-id' },
        extensions: { category: 'lookup' },
      },
    });

    const created = await client.call('accounts.create', { body: { name: 'Ada' } });
    expect(created).toMatchObject({ ok: true, status: 201, data: { id: 'acct-2', name: 'Ada' } });

    const deleted = await client.call('accounts.delete', { params: { accountId: 'acct-2' } });
    expect(deleted).toMatchObject({ ok: true, status: 204, data: undefined });
  });

  it('fails loudly on breaking v2 changes and classifies future structural error codes as undeclared', async () => {
    const breakingContract: ClientContract = {
      ...v1Contract,
      operations: [
        {
          ...v1Contract.operations[0],
          success: [
            {
              status: 200,
              vendor: 'zod',
              jsonSchema: {
                type: 'object',
                properties: { id: { type: 'number' } },
                required: ['id'],
              },
            },
          ],
        },
        {
          ...v1Contract.operations[1],
          input: {
            body: {
              vendor: 'zod',
              jsonSchema: {
                type: 'object',
                properties: { name: { type: 'string' }, tenantId: { type: 'string' } },
                required: ['name', 'tenantId'],
              },
            },
          },
        },
      ],
    };
    const compat = checkContractCompatibility(v1Contract, breakingContract);
    expect(compat.compatible).toBe(false);
    const codes = new Set(compat.breaking.map(change => change.code));
    expect(codes).toContain('SHIP_COMPAT_OUTPUT_FIELD_REMOVED');
    expect(codes).toContain('SHIP_COMPAT_OUTPUT_SCHEMA_INCOMPATIBLE');
    expect(codes).toContain('SHIP_COMPAT_INPUT_REQUIRED_FIELD_ADDED');
    expect(codes).toContain('SHIP_COMPAT_OPERATION_REMOVED');

    const changedStatus = createAngularClient(
      async () =>
        new Response(JSON.stringify({ id: 'acct-1', ownerId: null }), {
          status: 201,
          headers: { 'content-type': 'application/json', 'x-request-id': 'bad-status' },
        })
    );
    await expect(
      changedStatus.call('accounts.get', { params: { accountId: 'acct-1' } })
    ).rejects.toMatchObject({ code: 'SHIP_CLIENT_RESPONSE_INVALID' });

    const undeclaredError = createAngularClient(
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            error: { code: 'ACCOUNT_LOCKED', message: 'Locked' },
          }),
          {
            status: 409,
            headers: { 'content-type': 'application/json', 'x-request-id': 'bad-err' },
          }
        )
    );
    await expect(
      undeclaredError.call('accounts.get', { params: { accountId: 'acct-1' } })
    ).rejects.toMatchObject({ code: 'SHIP_CLIENT_RESPONSE_INVALID' });

    const missingRequiredInput = createAngularClient(
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Request validation failed',
              details: { issues: [{ path: ['body', 'tenantId'], message: 'Required' }] },
            },
          }),
          {
            status: 400,
            headers: { 'content-type': 'application/json', 'x-request-id': 'bad-input' },
          }
        )
    );
    await expect(
      missingRequiredInput.call('accounts.create', { body: { name: 'Ada' } })
    ).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: { declared: true, code: 'VALIDATION_ERROR' },
    });

    const missingStatusFromStructural = createPolicyClient(
      createShipApiClientExecutor<V1Contract>(
        v1Contract,
        () =>
          ({
            call: async () => ({
              ok: false,
              status: 409,
              requestId: 'skew-1',
              metadata: { headers: { 'x-request-id': 'skew-1' } },
              error: { code: 'FUTURE_CONFLICT', message: 'Conflict', futureField: true },
            }),
          }) as unknown as ShipApiOperationClient<V1Contract>
      ),
      { policies, credentials: { kind: 'anonymous' } }
    );
    await expect(
      missingStatusFromStructural.call('accounts.get', { params: { accountId: 'acct-1' } })
    ).resolves.toMatchObject({
      ok: false,
      status: 409,
      error: {
        declared: false,
        code: 'FUTURE_CONFLICT',
        extensions: { futureField: true },
      },
    });

    const unexpectedSuccess = createPolicyClient(
      createShipApiClientExecutor<V1Contract>(
        v1Contract,
        () =>
          ({
            call: async () => ({
              ok: true,
              status: 202,
              data: { id: 'acct-1', ownerId: null },
              requestId: 'skew-2',
              metadata: { headers: { 'x-request-id': 'skew-2' } },
            }),
          }) as unknown as ShipApiOperationClient<V1Contract>
      ),
      { policies, credentials: { kind: 'anonymous' } }
    );
    await expect(
      unexpectedSuccess.call('accounts.get', { params: { accountId: 'acct-1' } })
    ).rejects.toBeInstanceOf(ProtocolError);
  });
});
