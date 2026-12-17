import type { Env } from 'hono';
import { type ZodObject, type ZodRawShape, z } from 'zod';
import { getManagedInputExclusions } from '../core/managed-fields';
import type { HookMode, InferModelRow, MetaInput, OpenAPIRouteSchema } from '../core/types';
import { CrudEndpoint } from './base';
import { batchResultResponses, errorResponseSchema, mergeRouteSchema } from './responses';
import { getSchemaFields, type ModelObject } from './types';

/**
 * Item format for batch updates.
 */
export interface BatchUpdateItem<T = unknown> {
  /** The ID (or lookup value) of the record to update */
  id: string;
  /** The fields to update */
  data: Partial<T>;
}

/**
 * Result of a batch update operation.
 */
export interface BatchUpdateResult<T = unknown> {
  /** Successfully updated records */
  updated: T[];
  /** Count of updated records */
  count: number;
  /** Records that were not found */
  notFound?: string[];
  /** Errors encountered during update */
  errors?: Array<{ id: string; error: string }>;
}

/**
 * Base endpoint for batch updating resources.
 * Extend this class and implement the `batchUpdate` method for your ORM.
 *
 * Accepts an array of {id, data} objects and updates them all.
 */
export abstract class BatchUpdateEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends CrudEndpoint<E, M> {
  /** Maximum number of records that can be updated in a single request */
  protected maxBatchSize = 100;

  /** Whether to stop on first error or continue with remaining items */
  protected stopOnError = false;

  /** The field used to identify records */
  protected lookupField = 'id';

  /** Fields that can be updated (whitelist) */
  protected allowedUpdateFields?: string[];

  /** Fields that cannot be updated (blacklist) */
  protected blockedUpdateFields?: string[];

  /** Hook execution mode */
  protected beforeHookMode: HookMode = 'sequential';
  protected afterHookMode: HookMode = 'sequential';

  // Audit logging

  /**
   * Get the audit logger for this endpoint.
   */

  /**
   * Get the audit configuration for this model.
   */

  /**
   * Check if audit logging is enabled for this model.
   */

  /**
   * Get the user ID for audit logging.
   */

  /**
   * Gets the record ID from a record.
   */

  /**
   * Get the soft delete configuration for this model.
   */

  /**
   * Returns the request body schema for batch updates.
   */
  protected getBodySchema(): ZodObject<ZodRawShape> {
    // The per-item `data` payload excludes the engine-managed /
    // server-owned write fields — primary keys and any configured
    // `Model.timestamps` (`updatedAt` is always stamped on update,
    // `createdAt` is server-owned). `filterUpdateData` already strips
    // primary keys from the runtime payload; the schema is made
    // consistent. A consumer-supplied body schema still wins.
    const dataSchema = this._meta.fields
      ? this._meta.fields
      : getSchemaFields(this.getModelSchema(), getManagedInputExclusions(this._meta.model));
    return z.object({
      items: z
        .array(
          z.object({
            id: z.string(),
            data: dataSchema.partial(),
          }),
        )
        .min(1)
        .max(this.maxBatchSize),
    }) as unknown as ZodObject<ZodRawShape>;
  }

  /**
   * Generates OpenAPI schema from meta configuration.
   */
  getSchema(): OpenAPIRouteSchema {
    return mergeRouteSchema(
      {
        request: {
          body: {
            content: {
              'application/json': {
                schema: this.getBodySchema(),
              },
            },
          },
        },
        responses: {
          ...batchResultResponses(
            'updated',
            this.getModelSchema(),
            'Resources updated successfully',
          ),
          400: errorResponseSchema('Validation error'),
        },
      },
      this.schema,
    );
  }

  /**
   * Gets the array of update items from the request body.
   */
  protected async getItems(): Promise<BatchUpdateItem<ModelObject<M['model']>>[]> {
    const { body } = await this.getValidatedData<{
      items: BatchUpdateItem<ModelObject<M['model']>>[];
    }>();
    return body?.items || [];
  }

  /**
   * Filters update data to only allowed fields.
   */
  protected filterUpdateData(
    data: Partial<ModelObject<M['model']>>,
  ): Partial<ModelObject<M['model']>> {
    let filtered = { ...data } as Record<string, unknown>;

    // Apply whitelist
    if (this.allowedUpdateFields) {
      const allowed = new Set(this.allowedUpdateFields);
      filtered = Object.fromEntries(Object.entries(filtered).filter(([key]) => allowed.has(key)));
    }

    // Apply blacklist
    if (this.blockedUpdateFields) {
      for (const field of this.blockedUpdateFields) {
        delete filtered[field];
      }
    }

    // Never allow updating primary keys
    for (const pk of this._meta.model.primaryKeys) {
      delete filtered[pk];
    }

    return filtered as Partial<ModelObject<M['model']>>;
  }

  /**
   * Lifecycle hook: called before each item is updated.
   * Override to transform data before update.
   */
  async before(
    _id: string,
    data: Partial<ModelObject<M['model']>>,
    _tx?: unknown,
  ): Promise<Partial<ModelObject<M['model']>>> {
    return data;
  }

  /**
   * Lifecycle hook: called after each item is updated.
   * Override to transform result before returning.
   */
  async after(data: InferModelRow<M['model']>, _tx?: unknown): Promise<InferModelRow<M['model']>> {
    return data;
  }

  /**
   * Updates multiple resources in the database.
   * Must be implemented by ORM-specific subclasses.
   *
   * @param items - Array of {id, data} to update
   * @param tx - Optional transaction context
   * @returns Object with updated items and not found IDs
   */
  abstract batchUpdate(
    items: BatchUpdateItem<ModelObject<M['model']>>[],
    tx?: unknown,
  ): Promise<{ updated: InferModelRow<M['model']>[]; notFound: string[] }>;

  /**
   * Main handler for the batch update operation.
   */
  async handle(): Promise<Response> {
    // Enforce tenant presence; the adapter's `batchUpdate` AND-s the tenant
    // filter into each item's WHERE so cross-tenant rows are never updated.
    this.validateTenantId();
    const items = await this.getItems();
    const errors: Array<{ id: string; error: string }> = [];

    // Apply field filtering and before hooks
    const processedItems: BatchUpdateItem<ModelObject<M['model']>>[] = [];
    for (const item of items) {
      try {
        const filteredData = this.filterUpdateData(item.data);
        const processed = await this.before(item.id, filteredData);
        // Encrypt configured fields per item before the batch update — same
        // lifecycle position as update (after before-hook, before persist).
        const encrypted = (await this.encryptOnWrite(
          processed as Record<string, unknown>,
        )) as Partial<ModelObject<M['model']>>;
        processedItems.push({ id: item.id, data: encrypted });
      } catch (err) {
        if (this.stopOnError) {
          throw err;
        }
        errors.push({ id: item.id, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // Update all items
    const { updated, notFound } = await this.batchUpdate(processedItems);

    // Decrypt each persisted record before the after-hooks / response (mirrors list).
    const decrypted = (await Promise.all(
      updated.map((record) => this.decryptOnRead(record as Record<string, unknown>)),
    )) as InferModelRow<M['model']>[];

    // Apply after hooks
    const results = await this.applyBatchAfterHooks(decrypted, errors, {
      after: (item) => this.after(item),
      afterHookMode: this.afterHookMode,
      stopOnError: this.stopOnError,
    });

    // Audit logging
    this.logBatchAudit(results, 'batch_update');

    // Emit one `batch_updated` event per updated record (mirrors the audit fan-out).
    this.emitBatchEvents('batch_updated', results);

    return this.finalizeBatchResponse('updated', results, notFound, errors);
  }
}
