import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import { PrivateNativeGroundSession } from '../bridge/private-native-ground-session.js';
import {
  deletePrimitiveExact,
  getGlobalTransactionManager,
  getPrimitiveSnapshot,
  getScopedPrimitiveSnapshot,
  primitiveExists,
  recreatePrimitiveSnapshot,
  rollbackEasyedaTransaction,
  TransactionError,
  withoutVerifiedTargetEvidence,
} from '../transactions/index.js';
import { stableHash } from '../transactions/stable.js';
import {
  assertFocusedSchematicScope,
  nativeSchematicTarget,
} from '../transactions/schematic-scope.js';
import type { NativeSchematicScope } from '../transactions/model.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import {
  assertSupportedBatchCreate,
  prepareBatchCreateScope,
  executeVerifiedBatchCreate,
} from './schematic-batch-create.js';

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
const operationIdSchema = z.string().min(1).max(120);
const textAlignModeSchema = z.number().int().min(1).max(9);
const deviceItemSchema = z
  .object({ libraryUuid: z.string().min(1), uuid: z.string().min(1) })
  .passthrough();
const commonCreateSchema = { operationId: operationIdSchema, action: z.literal('create') };

const createComponentSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('component'),
  deviceItem: deviceItemSchema,
  x: z.number().finite(),
  y: z.number().finite(),
  rotation: z.number().finite().optional(),
  mirror: z.boolean().optional(),
  addIntoBom: z.boolean().optional(),
  addIntoPcb: z.boolean().optional(),
});
const createWireSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('wire'),
  points: z.array(pointSchema).min(2).max(500),
  netName: z.string().min(1),
  color: z.string().optional(),
  lineWidth: z.number().positive().optional(),
  lineType: z.number().int().nonnegative().optional(),
});
const createTextSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('text'),
  x: z.number().finite(),
  y: z.number().finite(),
  content: z.string().min(1).max(10_000),
  rotation: z.number().finite().optional(),
  color: z.string().optional(),
  fontName: z.string().optional(),
  fontSize: z.number().positive().optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  alignMode: textAlignModeSchema.optional(),
});
const createRectangleSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('rectangle'),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive(),
  height: z.number().positive(),
  cornerRadius: z.number().nonnegative().optional(),
  rotation: z.number().finite().optional(),
  color: z.string().optional(),
  fillColor: z.string().optional(),
  lineWidth: z.number().positive().optional(),
  lineType: z.number().int().nonnegative().optional(),
  fillStyle: z.string().optional(),
});
const createCircleSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('circle'),
  centerX: z.number().finite(),
  centerY: z.number().finite(),
  radius: z.number().positive(),
  color: z.string().optional(),
  fillColor: z.string().optional(),
  lineWidth: z.number().positive().optional(),
  lineType: z.number().int().nonnegative().optional(),
  fillStyle: z.string().optional(),
});
const createPolygonSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('polygon'),
  points: z.array(pointSchema).min(3).max(500),
  color: z.string().optional(),
  fillColor: z.string().optional(),
  lineWidth: z.number().positive().optional(),
  lineType: z.number().int().nonnegative().optional(),
});
const createNetFlagSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('netflag'),
  netName: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  rotation: z.number().finite().optional(),
  identification: z.enum(['Power', 'Ground', 'AnalogGround', 'ProtectGround']),
});
const createNetPortSchema = z.object({
  ...commonCreateSchema,
  primitiveKind: z.literal('netport'),
  netName: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  rotation: z.number().finite().optional(),
  portType: z.enum(['input', 'output', 'bidirectional', 'triState', 'passive']).optional(),
});
const createOperationSchema = z.union([
  createComponentSchema,
  createWireSchema,
  createTextSchema,
  createRectangleSchema,
  createCircleSchema,
  createPolygonSchema,
  createNetFlagSchema,
  createNetPortSchema,
]);
const modifyOperationSchema = z
  .object({
    operationId: operationIdSchema,
    action: z.literal('modify'),
    primitiveId: z.string().min(1),
    property: z.record(z.string(), z.unknown()),
  })
  .superRefine((value, context) => {
    if (
      Object.hasOwn(value.property, 'alignMode') &&
      !textAlignModeSchema.safeParse(value.property.alignMode).success
    ) {
      context.addIssue({
        code: 'custom',
        path: ['property', 'alignMode'],
        message: 'alignMode must be an integer from 1 through 9',
      });
    }
  });
const setPinNoConnectOperationSchema = z.object({
  operationId: operationIdSchema,
  action: z.literal('setPinNoConnect'),
  primitiveId: z.string().min(1),
  pinNumber: z.string().min(1),
  noConnected: z.boolean().default(true),
});
const deleteOperationSchema = z.object({
  operationId: operationIdSchema,
  action: z.literal('delete'),
  primitiveId: z.string().min(1),
});
const batchOperationSchema = z.union([
  createOperationSchema,
  modifyOperationSchema,
  setPinNoConnectOperationSchema,
  deleteOperationSchema,
]);
type BatchOperation = z.infer<typeof batchOperationSchema>;

const batchInputSchema = z
  .object({
    projectId: z.string().min(1),
    transactionId: z.string().min(1).optional(),
    expectedSchematicPageUuid: z.string().trim().min(1).optional(),
    expectedPcbUuid: z.string().trim().min(1).optional(),
    operations: z.array(batchOperationSchema).min(1).max(200),
    atomic: z.literal(true).default(true),
    dryRun: z.boolean().default(false),
    confirmWrite: z.literal(true),
  })
  .superRefine((value, context) => {
    const operationIds = new Set<string>();
    const targetIds = new Set<string>();
    for (const [index, operation] of value.operations.entries()) {
      if (operationIds.has(operation.operationId)) {
        context.addIssue({
          code: 'custom',
          path: ['operations', index, 'operationId'],
          message: `Duplicate operationId: ${operation.operationId}`,
        });
      }
      operationIds.add(operation.operationId);
      if (operation.action !== 'create') {
        const targetId =
          operation.action === 'setPinNoConnect'
            ? `${operation.primitiveId}#pin:${operation.pinNumber}`
            : operation.primitiveId;
        if (targetIds.has(targetId)) {
          context.addIssue({
            code: 'custom',
            path: ['operations', index, 'primitiveId'],
            message:
              operation.action === 'setPinNoConnect'
                ? `Pin ${operation.primitiveId}:${operation.pinNumber} can be changed only once per atomic batch`
                : `Primitive ${operation.primitiveId} can be modified or deleted only once per atomic batch`,
          });
        }
        targetIds.add(targetId);
      }
    }
  });
type BatchInput = z.infer<typeof batchInputSchema>;

const batchItemResultSchema = z.object({
  operation_id: z.string(),
  action: z.enum(['create', 'modify', 'setPinNoConnect', 'delete']),
  status: z.enum(['planned', 'applied', 'failed', 'rolled-back']),
  primitive_id: z.string().optional(),
  pin_primitive_id: z.string().optional(),
  pin_number: z.string().optional(),
  restored_primitive_id: z.string().optional(),
  transaction_operation_id: z.string().optional(),
  error_code: z.string().optional(),
  error: z.string().optional(),
});
const transactionStateSchema = z.enum([
  'active',
  'validating',
  'validated',
  'committed',
  'rolling-back',
  'rolled-back',
  'failed',
  'expired',
]);
const batchOutputSchema = z.object({
  success: z.boolean(),
  atomic: z.literal(true),
  dry_run: z.boolean(),
  internally_managed_transaction: z.boolean(),
  transaction_id: z.string().optional(),
  transaction_state: transactionStateSchema.optional(),
  committed: z.boolean(),
  rolled_back: z.boolean(),
  results: z.array(batchItemResultSchema),
  error_code: z.string().optional(),
  error: z.string().optional(),
  rollback_error: z.string().optional(),
  prior_operations_rolled_back: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Caller-owned transactions are rolled back in full on failure: operations recorded before this batch that were rolled back too.',
    ),
});
type BatchItemResult = z.infer<typeof batchItemResultSchema>;

const RECREATABLE_DELETE_KINDS = new Set(['wire', 'text', 'rectangle', 'circle', 'polygon']);

interface DeletePreflightWitness {
  snapshot: Record<string, unknown>;
  nativeScope?: NativeSchematicScope;
}

/** The verified page every live batch operation (and its rollback) is bound to. */
function requireBatchScope(scope: NativeSchematicScope | undefined): NativeSchematicScope {
  if (!scope) {
    throw new TransactionError(
      'TRANSACTION_INVALID_STATE',
      'Batch operation has no verified native schematic page',
    );
  }
  return scope;
}

/** Page-bound snapshot that must name exactly the requested primitive. */
async function exactBatchSnapshot(
  context: ToolContext,
  primitiveId: string,
  scope: NativeSchematicScope,
): Promise<Record<string, unknown>> {
  const snapshot = await getScopedPrimitiveSnapshot(context.bridge, primitiveId, scope);
  if (snapshot.primitiveId !== primitiveId) {
    throw new TransactionError(
      'TRANSACTION_INVALID_STATE',
      'Native snapshot identifies a different primitive than the requested target',
      { primitiveId },
    );
  }
  return snapshot;
}

async function preflightDeleteOperations(
  context: ToolContext,
  operations: BatchOperation[],
  projectId: string,
  batchScope: NativeSchematicScope | undefined,
): Promise<Map<string, DeletePreflightWitness>> {
  // Private file workers are host-constructed, never enabled by request data
  // or the ordinary live/relay bridge. Keep this first increment single-target.
  if (context.bridge instanceof PrivateNativeGroundSession) {
    const operation = operations[0];
    if (operations.length !== 1 || operation?.action !== 'delete') {
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        'The isolated Ground worker accepts one verified delete per batch',
      );
    }
    const snapshot = await context.bridge.preflight(projectId, operation.primitiveId);
    return new Map([[operation.primitiveId, { snapshot: structuredClone(snapshot) }]]);
  }
  const snapshots = new Map<string, DeletePreflightWitness>();
  for (const operation of operations) {
    if (operation.action !== 'delete') continue;
    // The primitive class alone does not prove the owning native project and focused
    // schematic page: read it bound to the batch page and keep that page for the native
    // write and rollback.
    const scope = requireBatchScope(batchScope);
    const snapshot = structuredClone(
      await exactBatchSnapshot(context, operation.primitiveId, scope),
    );
    const primitiveKind = snapshot.primitiveKind;
    if (typeof primitiveKind !== 'string' || !RECREATABLE_DELETE_KINDS.has(primitiveKind)) {
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        `Atomic delete rollback is not supported for ${String(primitiveKind)} primitive ${operation.primitiveId}`,
        {
          primitiveId: operation.primitiveId,
          primitiveKind,
          supportedKinds: Array.from(RECREATABLE_DELETE_KINDS),
        },
      );
    }
    await assertFocusedSchematicScope(context.bridge, projectId, scope.documentId);
    snapshots.set(operation.primitiveId, { snapshot, nativeScope: scope });
  }
  return snapshots;
}

/** Transactional modify bound to the batch page: snapshots, the write and any later restore
 * carry that page, so the extension guard refuses them on another focused page. */
async function executeModify(
  context: ToolContext,
  transactionId: string,
  operation: z.infer<typeof modifyOperationSchema>,
  batchScope: NativeSchematicScope | undefined,
) {
  const scope = requireBatchScope(batchScope);
  const target = nativeSchematicTarget(scope);
  return getGlobalTransactionManager().runModify(transactionId, operation.primitiveId, {
    nativeSchematicScope: scope,
    getSnapshot: async () => exactBatchSnapshot(context, operation.primitiveId, scope),
    apply: async () =>
      context.bridge.call('schematic.modifyPrimitive', {
        primitiveId: operation.primitiveId,
        property: operation.property,
        ...target,
      }),
    restore: async (snapshot) =>
      context.bridge.call('schematic.restorePrimitiveSnapshot', { snapshot, ...target }),
  });
}

type PinNoConnectSnapshot = {
  schemaVersion: 'schematic-pin-no-connect-snapshot/v1';
  projectId: string;
  componentPrimitiveId: string;
  pinPrimitiveId: string;
  pinNumber: string;
  noConnected: boolean;
};

type PinNoConnectBridgeState = {
  componentPrimitiveId?: string;
  pinPrimitiveId?: string;
  pinNumber?: string;
  noConnected?: boolean;
};

async function getPinNoConnectSnapshot(
  context: ToolContext,
  projectId: string,
  primitiveId: string,
  pinNumber: string,
  scope: NativeSchematicScope,
): Promise<PinNoConnectSnapshot> {
  const response = (await context.bridge.call('schematic.getPinNoConnect', {
    projectId,
    primitiveId,
    pinNumber,
    ...nativeSchematicTarget(scope),
  })) as Record<string, unknown>;
  const state = withoutVerifiedTargetEvidence(response, scope) as PinNoConnectBridgeState;
  if (!state.pinPrimitiveId || typeof state.noConnected !== 'boolean') {
    throw new Error('Pin no-connect readback did not return an addressable pin and boolean state');
  }
  if (
    (state.componentPrimitiveId !== undefined && state.componentPrimitiveId !== primitiveId) ||
    (state.pinNumber !== undefined && state.pinNumber !== pinNumber)
  ) {
    throw new Error('Pin no-connect readback names a different component or pin');
  }
  return {
    schemaVersion: 'schematic-pin-no-connect-snapshot/v1',
    projectId,
    componentPrimitiveId: state.componentPrimitiveId ?? primitiveId,
    pinPrimitiveId: state.pinPrimitiveId,
    pinNumber: state.pinNumber ?? pinNumber,
    noConnected: state.noConnected,
  };
}

async function executeSetPinNoConnect(
  context: ToolContext,
  transactionId: string,
  projectId: string,
  operation: z.infer<typeof setPinNoConnectOperationSchema>,
  batchScope: NativeSchematicScope | undefined,
) {
  const scope = requireBatchScope(batchScope);
  const target = nativeSchematicTarget(scope);
  const read = () =>
    getPinNoConnectSnapshot(context, projectId, operation.primitiveId, operation.pinNumber, scope);
  const initial = await read();
  return getGlobalTransactionManager().runModify(transactionId, initial.pinPrimitiveId, {
    nativeSchematicScope: scope,
    getSnapshot: read,
    apply: async () =>
      context.bridge.call('schematic.setPinNoConnect', {
        projectId,
        primitiveId: operation.primitiveId,
        pinNumber: operation.pinNumber,
        noConnected: operation.noConnected,
        ...target,
      }),
    restore: async (snapshot) => {
      const previous = snapshot as PinNoConnectSnapshot;
      await context.bridge.call('schematic.setPinNoConnect', {
        projectId: previous.projectId,
        primitiveId: previous.componentPrimitiveId,
        pinNumber: previous.pinNumber,
        noConnected: previous.noConnected,
        ...target,
      });
    },
  });
}

async function executeDelete(
  context: ToolContext,
  transactionId: string,
  operation: z.infer<typeof deleteOperationSchema>,
  preflightSnapshots: ReadonlyMap<string, DeletePreflightWitness>,
) {
  const witness = preflightSnapshots.get(operation.primitiveId);
  if (!witness) {
    throw new TransactionError(
      'TRANSACTION_INVALID_STATE',
      'Delete lacks a verified initial primitive snapshot',
    );
  }
  const scope = witness.nativeScope;
  return getGlobalTransactionManager().runDelete(transactionId, operation.primitiveId, {
    ...(scope ? { nativeSchematicScope: scope } : {}),
    getSnapshot: async () => {
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      const current = scope
        ? await exactBatchSnapshot(context, operation.primitiveId, scope)
        : await getPrimitiveSnapshot(context.bridge, operation.primitiveId);
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      // A batch may contain operations before this delete. Never delete a
      // primitive whose kind, net, properties, or identity changed since the
      // initial all-target preflight, even if the original kind was permitted.
      if (
        current.primitiveId !== operation.primitiveId ||
        stableHash(current) !== stableHash(witness.snapshot)
      ) {
        throw new TransactionError(
          'TRANSACTION_INVALID_STATE',
          'Primitive changed after batch delete preflight',
          { primitiveId: operation.primitiveId },
        );
      }
      return current;
    },
    apply: async () => {
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      return deletePrimitiveExact(context.bridge, operation.primitiveId, scope, witness.snapshot);
    },
    exists: async () => {
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      const exists = await primitiveExists(context.bridge, operation.primitiveId, undefined, scope);
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      return exists;
    },
    recreate: async (snapshot) => {
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      const recreated = await recreatePrimitiveSnapshot(context.bridge, snapshot, scope);
      if (scope) {
        await assertFocusedSchematicScope(context.bridge, scope.projectId, scope.documentId);
      }
      return { targetId: recreated.primitiveId, snapshot: recreated.snapshot };
    },
  });
}

async function validateAndCommitInternalTransaction(
  transactionId: string,
  expectedOperationCount: number,
) {
  const manager = getGlobalTransactionManager();
  await manager.validate(transactionId, [
    {
      name: 'batch-operation-count',
      run: (transaction) => ({
        gate: '',
        passed: transaction.operations.length === expectedOperationCount,
        message: `Expected ${expectedOperationCount} operation(s); found ${transaction.operations.length}.`,
      }),
    },
    {
      name: 'batch-operation-state',
      run: (transaction) => {
        const incomplete = transaction.operations.filter((item) => item.state !== 'applied');
        return {
          gate: '',
          passed: incomplete.length === 0,
          message:
            incomplete.length === 0
              ? 'All batch operations are applied.'
              : `${incomplete.length} operation(s) are not applied.`,
        };
      },
    },
  ]);
  return manager.commit(transactionId);
}

type BatchOutput = z.infer<typeof batchOutputSchema>;
type BatchTransactionState = z.infer<typeof transactionStateSchema>;

interface BatchSession {
  transactionId?: string;
  internallyManaged: boolean;
  transactionEngaged: boolean;
  initialOperationCount: number;
}

interface BatchRollbackOutcome {
  rolledBack: boolean;
  rollbackError?: string;
  transactionState?: BatchTransactionState;
}

function dryRunBatchResponse(parsed: BatchInput): BatchOutput {
  return {
    success: true,
    atomic: true,
    dry_run: true,
    internally_managed_transaction: false,
    committed: false,
    rolled_back: false,
    results: parsed.operations.map((operation) => ({
      operation_id: operation.operationId,
      action: operation.action,
      status: 'planned',
      primitive_id: operation.action === 'create' ? undefined : operation.primitiveId,
      pin_number: operation.action === 'setPinNoConnect' ? operation.pinNumber : undefined,
    })),
  };
}

function openBatchSession(parsed: BatchInput): BatchSession {
  const manager = getGlobalTransactionManager();
  if (parsed.transactionId) {
    const transaction = manager.get(parsed.transactionId);
    if (transaction.documentId !== parsed.projectId) {
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        `Transaction ${parsed.transactionId} belongs to ${transaction.documentId}, not ${parsed.projectId}`,
      );
    }
    return {
      transactionId: parsed.transactionId,
      internallyManaged: false,
      transactionEngaged: true,
      initialOperationCount: transaction.operations.length,
    };
  }

  const transaction = manager.begin({
    documentId: parsed.projectId,
    label: 'atomic schematic batch',
    maxOperations: parsed.operations.length,
  });
  return {
    transactionId: transaction.id,
    internallyManaged: true,
    transactionEngaged: true,
    initialOperationCount: transaction.operations.length,
  };
}

async function executeBatchOperation(
  context: ToolContext,
  transactionId: string,
  projectId: string,
  operation: BatchOperation,
  preflightSnapshots: ReadonlyMap<string, DeletePreflightWitness>,
  scopes: { batch?: NativeSchematicScope; create?: NativeSchematicScope },
): Promise<BatchItemResult> {
  const createScope = scopes.create;
  if (operation.action === 'create') {
    if (!createScope)
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        'Batch create has no verified native scope',
      );
    const executed = await executeVerifiedBatchCreate(
      context,
      transactionId,
      createScope,
      operation,
    );
    return {
      operation_id: operation.operationId,
      action: 'create',
      status: 'applied',
      primitive_id: executed.targetId,
      transaction_operation_id: executed.operation.id,
    };
  }
  if (operation.action === 'modify') {
    const executed = await executeModify(context, transactionId, operation, scopes.batch);
    return {
      operation_id: operation.operationId,
      action: 'modify',
      status: 'applied',
      primitive_id: operation.primitiveId,
      transaction_operation_id: executed.operation.id,
    };
  }
  if (operation.action === 'setPinNoConnect') {
    const executed = await executeSetPinNoConnect(
      context,
      transactionId,
      projectId,
      operation,
      scopes.batch,
    );
    return {
      operation_id: operation.operationId,
      action: 'setPinNoConnect',
      status: 'applied',
      primitive_id: operation.primitiveId,
      pin_primitive_id: executed.operation.target.id,
      pin_number: operation.pinNumber,
      transaction_operation_id: executed.operation.id,
    };
  }
  const executed = await executeDelete(context, transactionId, operation, preflightSnapshots);
  return {
    operation_id: operation.operationId,
    action: 'delete',
    status: 'applied',
    primitive_id: operation.primitiveId,
    transaction_operation_id: executed.operation.id,
  };
}

async function successfulBatchResponse(
  session: BatchSession,
  operationCount: number,
  results: BatchItemResult[],
): Promise<BatchOutput> {
  const transactionId = session.transactionId;
  if (!transactionId) throw new Error('Batch transaction was not initialized');
  if (session.internallyManaged) {
    const committed = await validateAndCommitInternalTransaction(
      transactionId,
      session.initialOperationCount + operationCount,
    );
    return {
      success: true,
      atomic: true,
      dry_run: false,
      internally_managed_transaction: true,
      transaction_id: transactionId,
      transaction_state: committed.state,
      committed: true,
      rolled_back: false,
      results,
    };
  }

  const transaction = getGlobalTransactionManager().get(transactionId);
  // The native operation may have completed after the transaction TTL.
  // Never report success for a failed/expired caller-owned transaction: let
  // the batch failure path attempt a verified rollback instead.
  if (!['active', 'validated'].includes(transaction.state)) {
    throw new TransactionError(
      'TRANSACTION_INVALID_STATE',
      `Batch operation completed after transaction ${transactionId} entered ${transaction.state}`,
    );
  }
  return {
    success: true,
    atomic: true,
    dry_run: false,
    internally_managed_transaction: false,
    transaction_id: transactionId,
    transaction_state: transaction.state,
    committed: false,
    rolled_back: false,
    results,
  };
}

function failedBatchOperation(
  parsed: BatchInput,
  results: BatchItemResult[],
  error: unknown,
): BatchOperation | undefined {
  const primitiveId =
    error instanceof TransactionError && typeof error.details?.primitiveId === 'string'
      ? error.details.primitiveId
      : undefined;
  if (primitiveId) {
    const matched = parsed.operations.find(
      (operation) => operation.action !== 'create' && operation.primitiveId === primitiveId,
    );
    if (matched) return matched;
  }
  return parsed.operations[results.length];
}

function appendFailedBatchResult(
  parsed: BatchInput,
  results: BatchItemResult[],
  error: unknown,
): void {
  const operation = failedBatchOperation(parsed, results, error);
  if (!operation) return;
  results.push({
    operation_id: operation.operationId,
    action: operation.action,
    status: 'failed',
    primitive_id: operation.action === 'create' ? undefined : operation.primitiveId,
    pin_number: operation.action === 'setPinNoConnect' ? operation.pinNumber : undefined,
    error_code: error instanceof TransactionError ? error.code : undefined,
    error: error instanceof Error ? error.message : String(error),
  });
}

function markAppliedResultsRolledBack(results: BatchItemResult[]): void {
  for (const result of results) {
    if (result.status === 'applied') result.status = 'rolled-back';
  }
}

function readTransactionState(transactionId: string): BatchTransactionState | undefined {
  try {
    return getGlobalTransactionManager().get(transactionId).state;
  } catch {
    return undefined;
  }
}

async function rollbackBatchSession(
  context: ToolContext,
  session: BatchSession,
  results: BatchItemResult[],
): Promise<BatchRollbackOutcome> {
  if (!session.transactionId || !session.transactionEngaged) return { rolledBack: false };
  try {
    const rollback = await rollbackEasyedaTransaction(
      getGlobalTransactionManager(),
      session.transactionId,
      context.bridge,
    );
    const rolledBack = rollback.transaction.rollbackComplete === true;
    if (rolledBack) markAppliedResultsRolledBack(results);
    return { rolledBack, transactionState: rollback.transaction.state };
  } catch (error) {
    return {
      rolledBack: false,
      rollbackError: error instanceof Error ? error.message : String(error),
      transactionState: readTransactionState(session.transactionId),
    };
  }
}

/** A failed caller-owned transaction is rolled back in full; count what preceded this batch. */
function priorOperationsRolledBack(session: BatchSession): number | undefined {
  if (session.internallyManaged || !session.transactionEngaged || !session.transactionId) {
    return undefined;
  }
  try {
    return getGlobalTransactionManager()
      .get(session.transactionId)
      .operations.slice(0, session.initialOperationCount)
      .filter((operation) => operation.state === 'rolled-back').length;
  } catch {
    return undefined;
  }
}

async function failedBatchResponse(
  context: ToolContext,
  parsed: BatchInput,
  session: BatchSession,
  results: BatchItemResult[],
  error: unknown,
): Promise<BatchOutput> {
  appendFailedBatchResult(parsed, results, error);
  const rollback = await rollbackBatchSession(context, session, results);
  return {
    success: false,
    atomic: true,
    dry_run: parsed.dryRun,
    internally_managed_transaction: session.internallyManaged,
    transaction_id: session.transactionId,
    transaction_state: rollback.transactionState,
    committed: false,
    rolled_back: rollback.rolledBack,
    results,
    error_code: error instanceof TransactionError ? error.code : 'BATCH_WRITE_FAILED',
    error: error instanceof Error ? error.message : String(error),
    rollback_error: rollback.rollbackError,
    prior_operations_rolled_back: priorOperationsRolledBack(session),
  };
}

/**
 * The verified focused page (and project) the whole batch is bound to: every modify,
 * pin no-connect and delete records it, so a later rollback never runs on another page. The
 * isolated Ground worker binds its own file.
 */
async function resolveBatchScope(
  context: ToolContext,
  parsed: BatchInput,
): Promise<NativeSchematicScope | undefined> {
  if (context.bridge instanceof PrivateNativeGroundSession) return undefined;
  return assertFocusedSchematicScope(
    context.bridge,
    parsed.projectId,
    parsed.expectedSchematicPageUuid,
  );
}

/** The verified page of the batch's creates; every delete target must be on that page. */
async function verifiedCreateScope(
  context: ToolContext,
  parsed: BatchInput,
  preflightSnapshots: ReadonlyMap<string, DeletePreflightWitness>,
): Promise<NativeSchematicScope> {
  const createScope = await prepareBatchCreateScope(
    context,
    parsed.projectId,
    parsed.expectedSchematicPageUuid,
  );
  for (const witness of preflightSnapshots.values()) {
    if (
      witness.nativeScope?.documentId !== createScope.documentId ||
      witness.nativeScope.projectId !== createScope.projectId
    ) {
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        'Batch create and delete targets must share the same verified native schematic page.',
      );
    }
  }
  return createScope;
}

async function handleSchematicBatchWrite(
  context: ToolContext,
  input: unknown,
): Promise<BatchOutput> {
  const parsed = batchInputSchema.parse(input);
  const results: BatchItemResult[] = [];
  let session: BatchSession = {
    transactionId: parsed.transactionId,
    internallyManaged: false,
    transactionEngaged: false,
    initialOperationCount: 0,
  };

  try {
    const creates = parsed.operations.filter((operation) => operation.action === 'create');
    for (const operation of creates) assertSupportedBatchCreate(operation);
    if (creates.length && parsed.expectedPcbUuid !== undefined) {
      throw new TransactionError(
        'TRANSACTION_INVALID_STATE',
        'Schematic drawing creates cannot target a PCB.',
      );
    }
    const deletes = parsed.operations.some((operation) => operation.action === 'delete');
    let batchScope = deletes ? await resolveBatchScope(context, parsed) : undefined;
    const preflightSnapshots = await preflightDeleteOperations(
      context,
      parsed.operations,
      parsed.projectId,
      batchScope,
    );
    if (parsed.dryRun) return dryRunBatchResponse(parsed);
    const createScope =
      creates.length > 0
        ? await verifiedCreateScope(context, parsed, preflightSnapshots)
        : undefined;
    session = openBatchSession(parsed);
    const transactionId = session.transactionId;
    if (!transactionId) throw new Error('Batch transaction was not initialized');
    batchScope ??= createScope ?? (await resolveBatchScope(context, parsed));
    for (const operation of parsed.operations) {
      results.push(
        await executeBatchOperation(
          context,
          transactionId,
          parsed.projectId,
          operation,
          preflightSnapshots,
          { batch: batchScope, create: createScope },
        ),
      );
    }
    return await successfulBatchResponse(session, parsed.operations.length, results);
  } catch (error) {
    return failedBatchResponse(context, parsed, session, results, error);
  }
}

export function registerSchematicBatchTools(
  registry: { register: (definition: ToolDefinition) => void },
  _config: EnvConfig,
): void {
  registry.register({
    name: 'easyeda_schematic_batch_write',
    title: 'Atomic schematic batch write',
    description:
      'Apply up to 200 schematic drawing creates/deletes, modifies or pin no-connect operations in a transaction. Creates require verified native scope, inventory and returned ID. Rollback only removes verified owned creates; inspect unresolved writes. Component and marker creates/deletes are not supported.',
    profile: 'core',
    evidence: ['runtime-probe', 'inferred'],
    risk: 'high',
    confirmWrite: true,
    group: 'schematic',
    version: '1.1.0',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: batchInputSchema,
    outputSchema: batchOutputSchema,
    handler: handleSchematicBatchWrite,
  });
}
