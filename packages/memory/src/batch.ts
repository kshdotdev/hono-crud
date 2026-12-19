import type { Env } from 'hono';
import type { InferModelRow, MetaInput, ModelObject } from 'hono-crud/internal';
import {
  BatchCreateEndpoint,
  BatchDeleteEndpoint,
  BatchRestoreEndpoint,
  BatchUpdateEndpoint,
  type BatchUpdateItem,
  BatchUpsertEndpoint,
} from 'hono-crud/internal';
import { findByUpsertKeys, getStore } from './helpers';
import { isVisible } from './visibility';

/**
 * Memory-based Batch Create endpoint for testing.
 */
export abstract class MemoryBatchCreateEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BatchCreateEndpoint<E, M> {
  /**
   * Generates a unique ID for new records.
   */
  protected generateId(): string {
    return crypto.randomUUID();
  }

  async batchCreate(
    items: Partial<ModelObject<M['model']>>[],
  ): Promise<InferModelRow<M['model']>[]> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const primaryKey = this._meta.model.primaryKeys[0];
    const created: InferModelRow<M['model']>[] = [];
    // The batch is one write: the clock is read once and every row carries the
    // same instant, as on the SQL adapters.
    const now = Date.now();

    for (const item of items) {
      // Resolve managed write-time fields (Model.id strategy + timestamps).
      const record = this.applyManagedInsertFields(
        item as Record<string, unknown>,
        'memory',
        () => this.generateId(),
        now,
      ) as InferModelRow<M['model']>;

      const id = String((record as Record<string, unknown>)[primaryKey]);
      store.set(id, record);
      created.push(record);
    }

    return created;
  }
}

/**
 * Memory-based Batch Update endpoint for testing.
 * Supports soft delete filtering (cannot update deleted records).
 */
export abstract class MemoryBatchUpdateEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BatchUpdateEndpoint<E, M> {
  async batchUpdate(
    items: BatchUpdateItem<ModelObject<M['model']>>[],
  ): Promise<{ updated: InferModelRow<M['model']>[]; notFound: string[] }> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const softDeleteConfig = this.getSoftDeleteConfig();
    const updated: InferModelRow<M['model']>[] = [];
    const notFound: string[] = [];
    const tenant = this.getTenantScopeFilter();

    for (const item of items) {
      const existing = store.get(item.id);

      if (!existing) {
        notFound.push(item.id);
        continue;
      }

      // Owner-scope: another tenant's row is not the caller's to update.
      if (tenant && (existing as Record<string, unknown>)[tenant.field] !== tenant.value) {
        notFound.push(item.id);
        continue;
      }

      if (!isVisible(existing, softDeleteConfig)) {
        notFound.push(item.id); // Treat soft-deleted as not found
        continue;
      }

      const updatedRecord = {
        ...existing,
        ...this.applyManagedUpdateFields(item.data as Record<string, unknown>),
      } as InferModelRow<M['model']>;
      store.set(item.id, updatedRecord);
      updated.push(updatedRecord);
    }

    return { updated, notFound };
  }
}

/**
 * Memory-based Batch Delete endpoint for testing.
 * Supports soft delete (sets deletedAt instead of removing).
 */
export abstract class MemoryBatchDeleteEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BatchDeleteEndpoint<E, M> {
  async batchDelete(
    ids: string[],
  ): Promise<{ deleted: InferModelRow<M['model']>[]; notFound: string[] }> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const softDeleteConfig = this.getSoftDeleteConfig();
    const deleted: InferModelRow<M['model']>[] = [];
    const notFound: string[] = [];
    const tenant = this.getTenantScopeFilter();

    for (const id of ids) {
      const existing = store.get(id);

      if (!existing) {
        notFound.push(id);
        continue;
      }

      // Owner-scope: another tenant's row is not the caller's to delete.
      if (tenant && (existing as Record<string, unknown>)[tenant.field] !== tenant.value) {
        notFound.push(id);
        continue;
      }

      if (!isVisible(existing, softDeleteConfig)) {
        notFound.push(id); // Already deleted
        continue;
      }

      if (softDeleteConfig.enabled) {
        // Soft delete: set the deletion timestamp
        const softDeleted = {
          ...existing,
          [softDeleteConfig.field]: new Date(),
        } as InferModelRow<M['model']>;
        store.set(id, softDeleted);
        deleted.push(softDeleted);
      } else {
        // Hard delete: actually remove the record
        store.delete(id);
        deleted.push(existing);
      }
    }

    return { deleted, notFound };
  }
}

/**
 * Memory-based Batch Restore endpoint for testing.
 * Un-deletes multiple soft-deleted records.
 */
export abstract class MemoryBatchRestoreEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BatchRestoreEndpoint<E, M> {
  async batchRestore(
    ids: string[],
  ): Promise<{ restored: InferModelRow<M['model']>[]; notFound: string[] }> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const softDeleteConfig = this.getSoftDeleteConfig();
    const restored: InferModelRow<M['model']>[] = [];
    const notFound: string[] = [];
    const tenant = this.getTenantScopeFilter();

    for (const id of ids) {
      const existing = store.get(id);

      if (!existing) {
        notFound.push(id);
        continue;
      }

      // Owner-scope: another tenant's row is not the caller's to restore.
      if (tenant && (existing as Record<string, unknown>)[tenant.field] !== tenant.value) {
        notFound.push(id);
        continue;
      }

      // Check if actually deleted
      const deletedAt = (existing as Record<string, unknown>)[softDeleteConfig.field];
      if (deletedAt === null || deletedAt === undefined) {
        notFound.push(id); // Not deleted, nothing to restore
        continue;
      }

      // Restore: set deletedAt to null
      const restoredRecord = {
        ...existing,
        [softDeleteConfig.field]: null,
      } as InferModelRow<M['model']>;
      store.set(id, restoredRecord);
      restored.push(restoredRecord);
    }

    return { restored, notFound };
  }
}

/**
 * Memory-based Batch Upsert endpoint for testing.
 * Creates or updates multiple records based on upsert keys.
 */
export abstract class MemoryBatchUpsertEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BatchUpsertEndpoint<E, M> {
  /**
   * Generates a unique ID for new records.
   */
  protected generateId(): string {
    return crypto.randomUUID();
  }

  /**
   * Finds an existing record by upsert keys.
   */
  async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    return findByUpsertKeys(store, data as Record<string, unknown>, this.getUpsertKeys());
  }

  /**
   * Creates a new record.
   */
  async create(data: Partial<ModelObject<M['model']>>): Promise<InferModelRow<M['model']>> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const primaryKey = this._meta.model.primaryKeys[0];

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'memory', () =>
      this.generateId(),
    ) as InferModelRow<M['model']>;

    store.set(String((record as Record<string, unknown>)[primaryKey]), record);
    return record;
  }

  /**
   * Updates an existing record.
   */
  async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const primaryKey = this._meta.model.primaryKeys[0];
    const id = String((existing as Record<string, unknown>)[primaryKey]);

    // Merge existing with new data (+ managed updatedAt bump).
    const updated = {
      ...existing,
      ...this.applyManagedUpdateFields(data as Record<string, unknown>),
    } as InferModelRow<M['model']>;

    store.set(id, updated);
    return updated;
  }

  /**
   * Performs a native batch upsert operation.
   * For in-memory storage, this processes all items atomically.
   */
  protected async nativeBatchUpsert(
    items: Partial<ModelObject<M['model']>>[],
    _tx?: unknown,
  ): Promise<{
    items: Array<{ data: InferModelRow<M['model']>; created: boolean; index: number }>;
    createdCount: number;
    updatedCount: number;
    totalCount: number;
    errors?: Array<{ index: number; error: string }>;
  }> {
    const store = getStore<InferModelRow<M['model']>>(this._meta.model.tableName);
    const upsertKeys = this.getUpsertKeys();
    const primaryKey = this._meta.model.primaryKeys[0];

    const results: Array<{ data: InferModelRow<M['model']>; created: boolean; index: number }> = [];
    let createdCount = 0;
    let updatedCount = 0;

    for (let i = 0; i < items.length; i++) {
      const data = items[i];

      // Search for matching record
      let existingRecord: InferModelRow<M['model']> | null = null;
      for (const existing of store.values()) {
        let allMatch = true;
        for (const key of upsertKeys) {
          const dataValue = (data as Record<string, unknown>)[key];
          const existingValue = (existing as Record<string, unknown>)[key];
          if (dataValue !== existingValue) {
            allMatch = false;
            break;
          }
        }

        if (allMatch) {
          existingRecord = existing;
          break;
        }
      }

      if (existingRecord) {
        // Update existing record - filter out create-only fields
        const updateData = { ...data };
        if (this.createOnlyFields) {
          for (const field of this.createOnlyFields) {
            delete updateData[field as keyof typeof updateData];
          }
        }

        const id = String((existingRecord as Record<string, unknown>)[primaryKey]);
        const updated = {
          ...existingRecord,
          ...this.applyManagedUpdateFields(updateData as Record<string, unknown>),
        } as InferModelRow<M['model']>;

        store.set(id, updated);
        results.push({ data: updated, created: false, index: i });
        updatedCount++;
      } else {
        // Create new record - filter out update-only fields
        const createData = { ...data };
        if (this.updateOnlyFields) {
          for (const field of this.updateOnlyFields) {
            delete createData[field as keyof typeof createData];
          }
        }

        // Resolve managed write-time fields (Model.id strategy + timestamps).
        const record = this.applyManagedInsertFields(
          createData as Record<string, unknown>,
          'memory',
          () => this.generateId(),
        ) as InferModelRow<M['model']>;

        const id = String((record as Record<string, unknown>)[primaryKey]);
        store.set(id, record);
        results.push({ data: record, created: true, index: i });
        createdCount++;
      }
    }

    return {
      items: results,
      createdCount,
      updatedCount,
      totalCount: results.length,
    };
  }
}
