import type { Env } from 'hono';
import { type ZodObject, type ZodRawShape, z } from 'zod';
import { ConfigurationException, InputValidationException } from '../core/exceptions';
import { getManagedInputExclusions, mapUniqueViolation } from '../core/managed-fields';
import { applyUpsertRestore } from '../core/soft-delete';
import type { InferModelRow, MetaInput, OpenAPIRouteSchema } from '../core/types';
import { type CsvParseOptions, parseCsv, validateCsvHeaders } from '../utils/csv';
import { CrudEndpoint } from './base';
import { errorResponseSchema, mergeRouteSchema } from './responses';
import { getSchemaFields, type ModelObject } from './types';

// ============================================================================
// Import Types
// ============================================================================

/**
 * Import modes. Single source of truth for both the `ImportMode` union and
 * the query-schema validator.
 */
export const IMPORT_MODES = ['create', 'upsert'] as const;

/**
 * Import mode: create only or upsert (create or update).
 */
export type ImportMode = (typeof IMPORT_MODES)[number];

/**
 * Per-row import statuses. Single source of truth for both the
 * `ImportRowStatus` union and the response-schema validators.
 */
export const IMPORT_ROW_STATUSES = ['created', 'updated', 'skipped', 'failed'] as const;

/**
 * Status of a single row import.
 */
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

/**
 * Result for a single imported row.
 */
export interface ImportRowResult<T = Record<string, unknown>> {
  /** 1-indexed row number from the import file. */
  rowNumber: number;
  /** Status of the import operation. */
  status: ImportRowStatus;
  /** The imported/updated record (if successful). */
  data?: T;
  /** Error message (if failed). */
  error?: string;
  /**
   * Structured error code when the per-row failure maps to a known
   * engine error shape. Mirrors the global error-envelope codes (e.g.
   * `'CONFLICT'` for a driver-level UNIQUE-constraint violation) so a
   * client can distinguish a duplicate-key failure from a generic
   * adapter error without parsing `error`. Absent when the failure does
   * not map to a known shape — `error` then carries the raw message.
   */
  code?: string;
  /** Validation errors (if failed due to validation). */
  validationErrors?: Array<{
    path: string;
    message: string;
  }>;
}

/**
 * Summary of the import operation.
 */
export interface ImportSummary {
  /** Total number of rows processed. */
  total: number;
  /** Number of records created. */
  created: number;
  /** Number of records updated (upsert mode). */
  updated: number;
  /** Number of rows skipped. */
  skipped: number;
  /** Number of rows that failed. */
  failed: number;
}

/**
 * Result of the import operation.
 */
export interface ImportResult<T = Record<string, unknown>> {
  /** Summary statistics. */
  summary: ImportSummary;
  /** Detailed results per row. */
  results: ImportRowResult<T>[];
}

/**
 * Options for the import operation.
 */
export interface ImportOptions {
  /** Import mode: create only or upsert. */
  mode: ImportMode;
  /** Whether to skip rows that fail validation. */
  skipInvalidRows: boolean;
  /** Whether to stop on first error. */
  stopOnError: boolean;
}

// ============================================================================
// ImportEndpoint Base Class
// ============================================================================

/**
 * Base endpoint for importing resources from CSV or JSON.
 * Supports bulk create and upsert operations with detailed error reporting.
 *
 * Features:
 * - JSON, CSV, and multipart/form-data content types
 * - Create mode (fails on duplicates) and Upsert mode
 * - Per-row validation with detailed error messages
 * - Partial success support (207 Multi-Status)
 * - Configurable upsert keys and immutable fields
 * - Edge runtime compatible (Web APIs only)
 *
 * @example
 * ```ts
 * class UserImport extends MemoryImportEndpoint<Env, typeof userMeta> {
 *   _meta = userMeta;
 *   schema = { tags: ['Users'], summary: 'Import users' };
 *
 *   protected maxBatchSize = 1000;
 *   protected upsertKeys = ['email'];  // Match by email for upsert
 *   protected immutableFields = ['id', 'createdAt'];
 * }
 * ```
 *
 * API Usage:
 * - `POST /users/import` - Import as create (fails on duplicates)
 * - `POST /users/import?mode=upsert` - Create or update by upsertKeys
 * - Content-Type: `application/json`, `text/csv`, or `multipart/form-data`
 */
export abstract class ImportEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends CrudEndpoint<E, M> {
  /** Maximum number of records per import request. */
  protected maxBatchSize = 1000;

  /** Number of rows to process concurrently in each batch. @default 100 */
  protected importBatchSize = 100;

  /** Whether to stop on first error. */
  protected stopOnError = false;

  /** Whether to skip rows that fail validation. */
  protected skipInvalidRows = true;

  /** Default import mode. */
  protected defaultMode: ImportMode = 'create';

  /** Keys used to find existing records for upsert. Defaults to primaryKeys. */
  protected upsertKeys?: string[];

  /** Fields that cannot be modified during upsert (update). */
  protected immutableFields: string[] = [];

  /** CSV parsing options. */
  protected csvOptions: Partial<CsvParseOptions> = {};

  /** Maximum body size in bytes for import requests (default: 10MB). */
  protected maxBodySize: number = 10 * 1024 * 1024;

  /** Fields that are optional during import (won't cause validation errors if missing). */
  protected optionalImportFields: string[] = [];

  // Audit logging

  /**
   * Get the soft delete configuration for this model.
   */

  /**
   * Get the audit logger for this endpoint.
   */

  /**
   * Get the audit configuration for this model.
   */

  /**
   * Check if audit logging is enabled.
   */

  /**
   * Get the user ID for audit logging.
   */

  /**
   * Gets the upsert keys for matching existing records.
   */
  protected getUpsertKeys(): string[] {
    return this.upsertKeys || this._meta.model.primaryKeys;
  }

  /**
   * Gets the record ID from a record.
   */

  /**
   * Returns the schema for import request body.
   *
   * Engine-managed write fields (the `Model.id` strategy's primary key
   * and any configured `Model.timestamps`) are excluded from the
   * model-derived item schema — same rule the single-create and
   * batch-create derivations follow. The engine stamps them at the
   * write site (`applyManagedInsertFields` on create, an `UPDATE`-side
   * stamp on upsert), so an import row must not be forced to supply
   * them. A consumer-supplied per-endpoint body schema
   * (`this._meta.fields`) wins verbatim and is never rewritten.
   */
  protected getImportSchema(): ZodObject<ZodRawShape> {
    const baseSchema = this._meta.fields
      ? this._meta.fields
      : getSchemaFields(this.getModelSchema(), getManagedInputExclusions(this._meta.model));

    // Make all fields optional for partial validation
    // The actual validation will be done per-row with detailed errors
    return z.object({
      items: z.array(baseSchema.partial()).min(1).max(this.maxBatchSize),
    }) as unknown as ZodObject<ZodRawShape>;
  }

  /**
   * Generates OpenAPI schema for the import endpoint.
   * Note: Body validation is handled manually in parseImportData() to support
   * multiple content types (JSON, CSV, multipart/form-data).
   */
  getSchema(): OpenAPIRouteSchema {
    return mergeRouteSchema(
      {
        request: {
          query: z.object({
            mode: z.enum(IMPORT_MODES).optional().meta({ description: 'Import mode' }),
            skipInvalid: z
              .enum(['true', 'false'])
              .optional()
              .meta({ description: 'Skip invalid rows' }),
            stopOnError: z.enum(['true', 'false']).optional().meta({
              description: 'Stop on first error',
            }),
          }),
          // Body validation is done manually to support multiple content types
        },
        responses: {
          200: {
            description: 'Import completed successfully',
            content: {
              'application/json': {
                schema: z.object({
                  success: z.literal(true),
                  result: z.object({
                    summary: z.object({
                      total: z.number(),
                      created: z.number(),
                      updated: z.number(),
                      skipped: z.number(),
                      failed: z.number(),
                    }),
                    results: z.array(
                      z.object({
                        rowNumber: z.number(),
                        status: z.enum(IMPORT_ROW_STATUSES),
                        data: z.unknown().optional(),
                        error: z.string().optional(),
                        code: z.string().optional(),
                        validationErrors: z
                          .array(
                            z.object({
                              path: z.string(),
                              message: z.string(),
                            }),
                          )
                          .optional(),
                      }),
                    ),
                  }),
                }),
              },
            },
          },
          207: {
            description: 'Import completed with partial failures',
            content: {
              'application/json': {
                schema: z.object({
                  success: z.literal(true),
                  result: z.object({
                    summary: z.object({
                      total: z.number(),
                      created: z.number(),
                      updated: z.number(),
                      skipped: z.number(),
                      failed: z.number(),
                    }),
                    results: z.array(
                      z.object({
                        rowNumber: z.number(),
                        status: z.enum(IMPORT_ROW_STATUSES),
                        data: z.unknown().optional(),
                        error: z.string().optional(),
                        code: z.string().optional(),
                        validationErrors: z
                          .array(
                            z.object({
                              path: z.string(),
                              message: z.string(),
                            }),
                          )
                          .optional(),
                      }),
                    ),
                  }),
                }),
              },
            },
          },
          400: errorResponseSchema('Validation error'),
        },
      },
      this.schema,
    );
  }

  /**
   * Parses import options from query parameters.
   */
  protected async getImportOptions(): Promise<ImportOptions> {
    const { query } = await this.getValidatedData();
    const skipInvalidRows =
      query?.skipInvalid === 'true'
        ? true
        : query?.skipInvalid === 'false'
          ? false
          : this.skipInvalidRows;
    const stopOnError =
      query?.stopOnError === 'true'
        ? true
        : query?.stopOnError === 'false'
          ? false
          : this.stopOnError;

    return {
      mode: (query?.mode as ImportMode) || this.defaultMode,
      skipInvalidRows,
      stopOnError,
    };
  }

  /**
   * Parses the import data from the request body.
   * Handles JSON, CSV, and multipart/form-data content types.
   */
  protected async parseImportData(): Promise<Array<Partial<ModelObject<M['model']>>>> {
    const ctx = this.context;
    if (!ctx) {
      throw new InputValidationException('No request available');
    }

    const contentType = ctx.req.header('content-type') || '';

    // Handle JSON
    if (contentType.includes('application/json')) {
      const body = (await ctx.req.json()) as { items?: unknown[] };

      if (!body) {
        throw new InputValidationException('Request body is empty');
      }

      if (!body.items || !Array.isArray(body.items)) {
        throw new InputValidationException('Request body must contain an "items" array');
      }
      if (body.items.length > this.maxBatchSize) {
        throw new InputValidationException(`Maximum ${this.maxBatchSize} items allowed per import`);
      }
      return body.items as Array<Partial<ModelObject<M['model']>>>;
    }

    // Handle CSV - body is not consumed by OpenAPI validator for text/csv
    if (contentType.includes('text/csv')) {
      const csvContent = await ctx.req.text();
      if (csvContent.length > this.maxBodySize) {
        throw new InputValidationException(
          `Request body exceeds maximum size of ${this.maxBodySize} bytes`,
        );
      }
      return this.parseCsvData(csvContent);
    }

    // Handle multipart/form-data - body is not consumed by OpenAPI validator
    if (contentType.includes('multipart/form-data')) {
      const formData = await ctx.req.formData();
      const file = formData.get('file') as File | null;

      if (!file) {
        throw new InputValidationException('No file provided in form data');
      }

      const content = await file.text();
      if (content.length > this.maxBodySize) {
        throw new InputValidationException(
          `Uploaded file exceeds maximum size of ${this.maxBodySize} bytes`,
        );
      }
      const filename = file.name.toLowerCase();

      if (filename.endsWith('.json')) {
        let body: { items?: unknown[] } | unknown[];
        try {
          body = JSON.parse(content) as { items?: unknown[] } | unknown[];
        } catch {
          throw new InputValidationException('Invalid JSON content in uploaded file');
        }
        const items = Array.isArray(body) ? body : body.items;
        if (!items || !Array.isArray(items)) {
          throw new InputValidationException(
            'JSON file must contain an array or an object with "items" array',
          );
        }
        if (items.length > this.maxBatchSize) {
          throw new InputValidationException(
            `Maximum ${this.maxBatchSize} items allowed per import`,
          );
        }
        return items as Array<Partial<ModelObject<M['model']>>>;
      }

      if (filename.endsWith('.csv')) {
        return this.parseCsvData(content);
      }

      // Try to detect format from content
      const trimmed = content.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        let body: { items?: unknown[] } | unknown[];
        try {
          body = JSON.parse(content) as { items?: unknown[] } | unknown[];
        } catch {
          throw new InputValidationException('Invalid JSON content in uploaded file');
        }
        const items = Array.isArray(body) ? body : body.items;
        if (!items || !Array.isArray(items)) {
          throw new InputValidationException(
            'JSON file must contain an array or an object with "items" array',
          );
        }
        return items as Array<Partial<ModelObject<M['model']>>>;
      }

      // Default to CSV
      return this.parseCsvData(content);
    }

    throw new InputValidationException(
      'Unsupported content type. Use application/json, text/csv, or multipart/form-data',
    );
  }

  /**
   * Parses CSV content into import data.
   */
  protected parseCsvData(content: string): Array<Partial<ModelObject<M['model']>>> {
    const result = parseCsv(content, this.csvOptions);

    if (result.errors.length > 0) {
      throw new InputValidationException(
        `CSV parsing errors: ${result.errors.map((e) => `Row ${e.row}: ${e.message}`).join('; ')}`,
      );
    }

    if (result.data.length === 0) {
      throw new InputValidationException('CSV file is empty');
    }

    if (result.data.length > this.maxBatchSize) {
      throw new InputValidationException(`Maximum ${this.maxBatchSize} items allowed per import`);
    }

    // Validate headers against schema
    const schema = this._meta.fields || this.getModelSchema();
    const validation = validateCsvHeaders(result.headers, schema, {
      allowUnknownFields: true,
      optionalFields: this.optionalImportFields,
    });

    if (!validation.valid && validation.missingFields.length > 0) {
      throw new InputValidationException(
        `Missing required fields in CSV: ${validation.missingFields.join(', ')}`,
      );
    }

    return result.data as Array<Partial<ModelObject<M['model']>>>;
  }

  /**
   * Validates a single row against the schema.
   */
  protected validateRow(
    data: Partial<ModelObject<M['model']>>,
    _rowNumber: number,
  ): { valid: boolean; errors?: Array<{ path: string; message: string }> } {
    const schema = this._meta.fields || this.getModelSchema();

    // Engine-managed fields (`Model.id` PK + `Model.timestamps`) are
    // generated/stamped at the write site, so a row must never be
    // forced to supply them. Mirrors the single-create / batch-create
    // / clone derivation — same exclusion set, computed centrally so
    // the precedence is never duplicated. Marked optional (vs
    // omitted) here so `validateRow` keeps reporting unexpected /
    // unknown keys for everything else, matching the long-standing
    // per-row error format.
    const partialKeys: Record<string, true> = {};
    for (const field of getManagedInputExclusions(this._meta.model)) {
      partialKeys[field] = true;
    }

    // Also make optional import fields partial
    for (const field of this.optionalImportFields) {
      partialKeys[field] = true;
    }

    const validationSchema = schema.partial(partialKeys);

    try {
      validationSchema.parse(data);
      return { valid: true };
    } catch (err) {
      if (err instanceof z.ZodError) {
        const errors = err.issues.map((e) => ({
          path: e.path.join('.'),
          message: e.message,
        }));
        return { valid: false, errors };
      }
      return {
        valid: false,
        errors: [{ path: '', message: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  /**
   * Removes immutable fields from update data.
   */
  protected removeImmutableFields(
    data: Partial<ModelObject<M['model']>>,
  ): Partial<ModelObject<M['model']>> {
    if (this.immutableFields.length === 0) {
      return data;
    }

    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (!this.immutableFields.includes(key)) {
        filtered[key] = value;
      }
    }
    return filtered as Partial<ModelObject<M['model']>>;
  }

  /**
   * Lifecycle hook: called before each row is processed.
   * Override to transform data before import.
   */
  async before(
    data: Partial<ModelObject<M['model']>>,
    _rowNumber: number,
    _mode: ImportMode,
    _tx?: unknown,
  ): Promise<Partial<ModelObject<M['model']>>> {
    return data;
  }

  /**
   * Lifecycle hook: called after each row is processed.
   * Override to perform post-processing.
   */
  async after(
    result: ImportRowResult<InferModelRow<M['model']>>,
    _rowNumber: number,
    _mode: ImportMode,
    _tx?: unknown,
  ): Promise<ImportRowResult<InferModelRow<M['model']>>> {
    return result;
  }

  /**
   * Finds an existing record for upsert mode.
   * Must be implemented by ORM-specific subclasses.
   *
   * Contract: MUST match soft-deleted rows too. In upsert mode the core
   * orchestrator restores a soft-deleted match by clearing the soft-delete
   * field on update ("match-and-restore"); in create mode a soft-deleted
   * match counts as an existing record (duplicate).
   */
  abstract findExisting(
    data: Partial<ModelObject<M['model']>>,
    tx?: unknown,
  ): Promise<InferModelRow<M['model']> | null>;

  /**
   * Creates a new record.
   * Must be implemented by ORM-specific subclasses.
   */
  abstract create(
    data: Partial<ModelObject<M['model']>>,
    tx?: unknown,
  ): Promise<InferModelRow<M['model']>>;

  /**
   * Updates an existing record.
   * Must be implemented by ORM-specific subclasses.
   */
  abstract update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
    tx?: unknown,
  ): Promise<InferModelRow<M['model']>>;

  /**
   * Processes a single row for import.
   */
  protected async processRow(
    data: Partial<ModelObject<M['model']>>,
    rowNumber: number,
    options: ImportOptions,
    tx?: unknown,
  ): Promise<ImportRowResult<InferModelRow<M['model']>>> {
    // Validate the row
    const validation = this.validateRow(data, rowNumber);
    if (!validation.valid) {
      if (options.skipInvalidRows) {
        return {
          rowNumber,
          status: 'skipped',
          error: 'Validation failed',
          validationErrors: validation.errors,
        };
      }
      return {
        rowNumber,
        status: 'failed',
        error: 'Validation failed',
        validationErrors: validation.errors,
      };
    }

    try {
      // Apply before hook
      const processedData = await this.before(data, rowNumber, options.mode, tx);

      // Encrypt configured fields before persisting — same lifecycle position
      // as create/update (after the before-hook, before the write). Matching
      // (`findExisting`) still runs against the plaintext row so the
      // upsert/dedup keys compare correctly.
      const dataToWrite = (await this.encryptOnWrite(
        processedData as Record<string, unknown>,
      )) as Partial<ModelObject<M['model']>>;

      if (options.mode === 'upsert') {
        // Check for existing record
        const existing = await this.findExisting(processedData, tx);

        if (existing) {
          // Update existing record. Match-and-restore: clear the soft-delete
          // field when updating a soft-deleted match (see applyUpsertRestore).
          const updateData = applyUpsertRestore(
            this.removeImmutableFields(dataToWrite) as Record<string, unknown>,
            existing as Record<string, unknown>,
            this.getSoftDeleteConfig(),
          ) as Partial<ModelObject<M['model']>>;
          const updated = await this.update(existing, updateData, tx);
          return {
            rowNumber,
            status: 'updated',
            data: updated,
          };
        }
      } else {
        // Create mode: check for duplicates
        const existing = await this.findExisting(processedData, tx);
        if (existing) {
          if (options.skipInvalidRows) {
            return {
              rowNumber,
              status: 'skipped',
              error: 'Record already exists',
            };
          }
          return {
            rowNumber,
            status: 'failed',
            error: 'Record already exists (duplicate key)',
          };
        }
      }

      // Create new record
      const created = await this.create(dataToWrite, tx);
      return {
        rowNumber,
        status: 'created',
        data: created,
      };
    } catch (err) {
      // Map a driver-level UNIQUE-constraint violation on the row's
      // create/update to a `CONFLICT`-coded entry — matches the rest of
      // the insert paths (`create` / `batchCreate` / `upsert` / `clone`)
      // which raise a 409 at the response level. Import keeps the
      // existing per-row error shape (no global 500) and now adds a
      // structured `code` so a client can distinguish a duplicate-key
      // failure from a generic adapter error.
      const conflict = mapUniqueViolation(err);
      if (conflict) {
        return {
          rowNumber,
          status: 'failed',
          code: 'CONFLICT',
          error: conflict.message,
        };
      }
      return {
        rowNumber,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Main handler for the import operation.
   */
  async handle(): Promise<Response> {
    const options = await this.getImportOptions();
    const items = await this.parseImportData();
    if (!Number.isInteger(this.importBatchSize) || this.importBatchSize < 1) {
      throw new ConfigurationException('importBatchSize must be a positive integer');
    }

    const summary: ImportSummary = {
      total: items.length,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
    };

    const results: ImportRowResult<InferModelRow<M['model']>>[] = [];
    let stopped = false;
    const effectiveBatchSize = options.stopOnError ? 1 : this.importBatchSize;

    // Process rows in batches for memory efficiency
    for (let i = 0; i < items.length && !stopped; i += effectiveBatchSize) {
      const batch = items.slice(i, i + effectiveBatchSize);
      const batchResults = await Promise.all(
        batch.map(async (data, idx) => {
          const rowNumber = i + idx + 1;
          let result = await this.processRow(data, rowNumber, options);
          // Decrypt the persisted row before the after-hook / response
          // (mirrors read/create), so import returns plaintext, not ciphertext.
          if (result.data) {
            result = {
              ...result,
              data: (await this.decryptOnRead(
                result.data as Record<string, unknown>,
              )) as InferModelRow<M['model']>,
            };
          }
          result = await this.after(result, rowNumber, options.mode);
          return result;
        }),
      );

      for (const result of batchResults) {
        results.push(result);

        // Update summary. Statuses are exactly the countable summary keys,
        // so indexing is exhaustive by construction: a new ImportRowStatus
        // member without a matching ImportSummary counter fails to compile.
        summary[result.status]++;

        // Stop on error if configured
        if (options.stopOnError && result.status === 'failed') {
          stopped = true;
          break;
        }
      }
    }

    // Audit logging
    const successfulResults = results.filter(
      (r) => r.status === 'created' || r.status === 'updated',
    );
    this.logBatchAudit(
      successfulResults.map((r) => r.data),
      options.mode === 'upsert' ? 'batch_upsert' : 'batch_create',
    );

    // Emit an `imported` event per successful row (data is already decrypted
    // above). Each row carries whether it was a create or an update as
    // `metadata.status` — the same distinction the row result exposes.
    for (const row of successfulResults) {
      if (!row.data) continue;
      const recordId = this.getRecordId(row.data);
      if (recordId === null) continue;
      this.runAfterResponse(
        this.emitEvent('imported', {
          recordId,
          data: row.data,
          metadata: { status: row.status },
        }),
      );
    }

    const importResult: ImportResult<unknown> = {
      summary,
      results: await Promise.all(
        results.map(async (row) =>
          row.data ? { ...row, data: await this.finalizeRecord(row.data) } : row,
        ),
      ),
    };

    // Return 207 Multi-Status if there were partial failures
    const status = summary.failed > 0 && summary.failed < summary.total ? 207 : 200;

    // Mutation changes which rows a cached list/read would return.
    await this.invalidateModelCache();

    return this.json({ success: true, result: importResult }, status);
  }
}
