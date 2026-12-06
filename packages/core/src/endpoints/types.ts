import type { ZodObject, ZodRawShape } from 'zod';
import { InputValidationException } from '../core/exceptions';
import type {
  FilterCondition,
  FilterConfig,
  FilterOperator,
  HookMode,
  InferMeta,
  InferModel,
  ListFilters,
  ListOptions,
  MetaInput,
  Model,
  SchemaKeys,
  SortSpec,
  defineMeta,
  defineModel,
} from '../core/types';
import { isFilterOperator } from '../core/types';

// Re-export core types
export type {
  FilterConfig,
  FilterCondition,
  FilterOperator,
  HookMode,
  ListFilters,
  ListOptions,
  MetaInput,
  Model,
  InferModel,
  InferMeta,
  SchemaKeys,
};
export type { defineModel, defineMeta };

// Query-string parsing options for `parseListFilters` (runtime parser input).
// Distinct from the declarative author-facing list config in `config/index.ts`.
export interface ListFilterParseOptions {
  // Filter configuration
  filterFields?: string[];
  filterConfig?: FilterConfig;

  // Search configuration
  searchFields?: string[];
  searchParamName?: string;

  // Sorting configuration
  sortFields?: string[];
  defaultSort?: SortSpec;

  // Pagination configuration
  defaultPerPage?: number;
  maxPerPage?: number;

  // Cursor pagination configuration
  cursorPaginationEnabled?: boolean;
  cursorField?: string;

  // Soft delete configuration
  softDeleteQueryParam?: string;

  // Relations configuration
  allowedIncludes?: string[];

  // Field selection configuration
  fieldSelectionEnabled?: boolean;
  allowedSelectFields?: string[];
  blockedSelectFields?: string[];
  alwaysIncludeFields?: string[];
  defaultSelectFields?: string[];

  /**
   * The model's zod shape (`schema.shape`), keyed by field. When present,
   * query-string filter values are coerced to the field's declared type
   * before they reach the adapter: `z.number()` → number, `z.boolean()` →
   * boolean, `z.date()` → `Date`, and a string `z.enum` / `z.literal` value
   * must be one of its members (array operators elementwise). Without it
   * every value stays a raw string, which SQL drivers with typed column
   * modes (Drizzle `integer({ mode: 'boolean' | 'timestamp' })`) misread —
   * `"false"` is truthy, and a string is not a `Date`.
   */
  fieldSchemas?: Readonly<Record<string, unknown>>;
}

// Read/Update/Delete endpoint configuration
export interface SingleEndpointConfig {
  lookupField?: string;
  lookupFields?: string[];
  additionalFilters?: string[];
}

// Update endpoint configuration
export interface UpdateEndpointConfig extends SingleEndpointConfig {
  allowedUpdateFields?: string[];
  blockedUpdateFields?: string[];
}

/**
 * The zod kind a query-string filter value is coerced to. `enum` covers
 * string `z.enum` / `z.literal` fields and carries the allowed values.
 */
type FilterValueKind =
  | { kind: 'number' | 'boolean' | 'date' | 'other' }
  | { kind: 'enum'; values: readonly string[] };

const OTHER_KIND: FilterValueKind = { kind: 'other' };

/** Zod wrappers whose `def.innerType` carries the meaningful schema. */
const ZOD_WRAPPER_TYPES = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'catch',
  'readonly',
  'nonoptional',
]);

/**
 * Resolve the coercion kind of a zod schema, structurally (zod v4 `def.type`,
 * with the `_def.type` alias as a fallback) so no zod internals are imported.
 * Wrappers are unwrapped; a `pipe` (`z.preprocess`, `.transform`) is read
 * through its output side. Enums and literals resolve to `enum` only when
 * every value is a string; a non-string member (number, boolean, null)
 * leaves them `other` (raw pass-through).
 */
function resolveFilterValueKind(schema: unknown, depth = 0): FilterValueKind {
  if (!schema || typeof schema !== 'object' || depth > 8) return OTHER_KIND;
  const holder = schema as { def?: { type?: unknown }; _def?: { type?: unknown } };
  const def = (holder.def ?? holder._def) as
    | {
        type?: unknown;
        innerType?: unknown;
        out?: unknown;
        entries?: Record<string, unknown>;
        values?: unknown[];
      }
    | undefined;
  const type = typeof def?.type === 'string' ? def.type : undefined;
  if (!type) return OTHER_KIND;
  if (ZOD_WRAPPER_TYPES.has(type)) return resolveFilterValueKind(def?.innerType, depth + 1);
  if (type === 'pipe') return resolveFilterValueKind(def?.out, depth + 1);
  if (type === 'number' || type === 'int') return { kind: 'number' };
  if (type === 'boolean') return { kind: 'boolean' };
  if (type === 'date') return { kind: 'date' };
  if (type === 'enum') return enumKind(Object.values(def?.entries ?? {}));
  if (type === 'literal') return enumKind(def?.values ?? []);
  return OTHER_KIND;
}

/** `enum` when every member is a string; any non-string member makes it `other`. */
function enumKind(values: unknown[]): FilterValueKind {
  return values.length > 0 && values.every((v): v is string => typeof v === 'string')
    ? { kind: 'enum', values }
    : OTHER_KIND;
}

/**
 * How a raw `?field[operator]=` value is read: `null` takes a boolean flag,
 * `like` / `ilike` a raw substring needle, `in` / `nin` / `between` a comma
 * list, and every other operator a single value of the field's kind.
 */
type FilterValueForm = 'flag' | 'needle' | 'list' | 'single';

function filterValueForm(operator: FilterOperator): FilterValueForm {
  if (operator === 'null') return 'flag';
  if (operator === 'like' || operator === 'ilike') return 'needle';
  if (operator === 'in' || operator === 'nin' || operator === 'between') return 'list';
  return 'single';
}

/**
 * The members a `?field[operator]=` value must be one of: a string `z.enum` /
 * `z.literal` field's members when the operator takes a single value, else
 * `undefined`. Shares the operator split and the resolver the filter
 * coercion uses, so for one field schema a documented enum param and the
 * runtime membership check can never disagree.
 */
export function filterEnumValues(
  operator: FilterOperator,
  fieldSchema: unknown,
): readonly string[] | undefined {
  if (filterValueForm(operator) !== 'single') return undefined;
  const kind = resolveFilterValueKind(fieldSchema);
  return kind.kind === 'enum' ? kind.values : undefined;
}

/**
 * Coerce ONE raw query-string value to the field's declared kind. Garbage
 * (a non-numeric string for a number field, an unrecognised boolean token,
 * an unparseable date, a value outside an enum) is a client error — 400,
 * never a silent no-match.
 */
function coerceScalarFilterValue(field: string, raw: string, kind: FilterValueKind): unknown {
  switch (kind.kind) {
    case 'number': {
      const trimmed = raw.trim();
      const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
      if (Number.isNaN(parsed)) {
        throw new InputValidationException(`Filter '${field}' expects a number, got '${raw}'`);
      }
      return parsed;
    }
    case 'boolean': {
      const token = raw.trim().toLowerCase();
      if (token === 'true' || token === '1') return true;
      if (token === 'false' || token === '0') return false;
      throw new InputValidationException(`Filter '${field}' expects a boolean, got '${raw}'`);
    }
    case 'date': {
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        throw new InputValidationException(`Filter '${field}' expects a date, got '${raw}'`);
      }
      return parsed;
    }
    case 'enum': {
      if (!kind.values.includes(raw)) {
        throw new InputValidationException(
          `Filter '${field}' expects one of ${kind.values.join(', ')}, got '${raw}'`,
        );
      }
      return raw;
    }
    default:
      return raw;
  }
}

/**
 * Coerce a raw filter value string based on operator type and, when the
 * field's zod schema is known, the field's declared kind.
 *
 * Array operators (in, nin, between) split on commas and coerce elementwise;
 * the null operator coerces to boolean; substring operators (like, ilike)
 * always keep the raw string.
 */
export function coerceFilterValue(
  operator: FilterOperator,
  raw: string,
  field = '',
  fieldSchema?: unknown,
): unknown {
  const form = filterValueForm(operator);
  if (form === 'flag') {
    return raw.toLowerCase() === 'true';
  }
  if (form === 'needle') {
    return raw;
  }
  const kind = fieldSchema === undefined ? OTHER_KIND : resolveFilterValueKind(fieldSchema);
  if (form === 'list') {
    return raw.split(',').map((v) => coerceScalarFilterValue(field, v.trim(), kind));
  }
  return coerceScalarFilterValue(field, raw, kind);
}

// Parse query string filter syntax
export function parseFilterValue(value: string): { operator: FilterOperator; value: unknown } {
  // Check for operator syntax: field[operator]=value
  const operatorMatch = value.match(/^\[([a-z]+)\](.*)$/);
  // Only treat the bracketed token as an operator when it is a real
  // `FilterOperator`. An unrecognized token (e.g. `[foo]bar`) must NOT be cast
  // blindly — doing so produced an invalid operator that downstream adapters
  // silently ignored, disabling the filter and returning every record. Fall
  // through to literal equality so an unknown operator simply fails to match.
  if (operatorMatch && isFilterOperator(operatorMatch[1])) {
    const operator = operatorMatch[1];
    return { operator, value: coerceFilterValue(operator, operatorMatch[2]) };
  }

  // Default to equality
  return { operator: 'eq', value };
}

// Parse query parameters into list filters
export function parseListFilters(
  query: Record<string, unknown>,
  config: ListFilterParseOptions,
): ListFilters {
  const filters: FilterCondition[] = [];
  const options: ListOptions = {};

  const {
    filterFields = [],
    filterConfig = {},
    searchFields = [],
    searchParamName = 'search',
    sortFields = [],
    defaultSort,
    defaultPerPage = 20,
    maxPerPage = 100,
    cursorPaginationEnabled = false,
    cursorField,
    softDeleteQueryParam = 'withDeleted',
    allowedIncludes = [],
    fieldSelectionEnabled = false,
    allowedSelectFields = [],
    blockedSelectFields = [],
    alwaysIncludeFields = [],
    defaultSelectFields = [],
    fieldSchemas,
  } = config;

  // Build allowed filters map
  const allowedFilters: FilterConfig = {};
  for (const field of filterFields) {
    allowedFilters[field] = ['eq'];
  }
  Object.assign(allowedFilters, filterConfig);

  for (const [key, rawValue] of Object.entries(query)) {
    if (rawValue === undefined || rawValue === null) continue;

    const value = String(rawValue);

    // Handle cursor-based pagination
    if (cursorPaginationEnabled && key === 'cursor') {
      options.cursor = value;
      continue;
    }
    if (cursorPaginationEnabled && key === 'limit') {
      options.limit = Math.min(
        maxPerPage,
        Math.max(1, Number.parseInt(value, 10) || defaultPerPage),
      );
      continue;
    }

    // Handle pagination
    if (key === 'page') {
      options.page = Math.max(1, Number.parseInt(value, 10) || 1);
      continue;
    }
    if (key === 'per_page') {
      options.per_page = Math.min(
        maxPerPage,
        Math.max(1, Number.parseInt(value, 10) || defaultPerPage),
      );
      continue;
    }

    // Handle sorting (?sort=field&order=asc|desc)
    if (key === 'sort') {
      if (sortFields.length === 0 || sortFields.includes(value)) {
        options.order_by = value;
      }
      continue;
    }
    if (key === 'order') {
      if (value === 'asc' || value === 'desc') {
        options.order_by_direction = value;
      }
      continue;
    }

    // Handle search
    if (key === searchParamName && searchFields.length > 0) {
      options.search = value;
      continue;
    }

    // Handle soft delete query params
    if (key === softDeleteQueryParam) {
      options.withDeleted = value.toLowerCase() === 'true';
      continue;
    }
    if (key === 'onlyDeleted') {
      options.onlyDeleted = value.toLowerCase() === 'true';
      continue;
    }

    // Handle include parameter for relations
    if (key === 'include') {
      const requested = value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (allowedIncludes && allowedIncludes.length > 0) {
        // Filter to only allowed includes
        options.include = requested.filter((r) => allowedIncludes.includes(r));
      } else {
        options.include = requested;
      }
      continue;
    }

    // Handle fields parameter for field selection
    if (key === 'fields' && fieldSelectionEnabled) {
      const requested = value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      let selected = requested;

      // Filter to allowed fields if specified
      if (allowedSelectFields.length > 0) {
        selected = selected.filter((f) => allowedSelectFields.includes(f));
      }

      // Remove blocked fields
      if (blockedSelectFields.length > 0) {
        selected = selected.filter((f) => !blockedSelectFields.includes(f));
      }

      // Always include required fields
      if (alwaysIncludeFields.length > 0) {
        selected = [...new Set([...alwaysIncludeFields, ...selected])];
      }

      options.fields = selected;
      continue;
    }

    // Handle filters with bracket syntax: field[operator]=value
    const bracketMatch = key.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\[([a-z]+)\]$/);
    if (bracketMatch) {
      const field = bracketMatch[1];
      const operator = bracketMatch[2] as FilterOperator;

      if (allowedFilters[field]?.includes(operator)) {
        filters.push({
          field,
          operator,
          value: coerceFilterValue(operator, value, field, fieldSchemas?.[field]),
        });
      }
      continue;
    }

    // Handle simple field=value filters
    if (allowedFilters[key]) {
      filters.push({
        field: key,
        operator: 'eq',
        value: coerceFilterValue('eq', value, key, fieldSchemas?.[key]),
      });
    }
  }

  // Apply defaults
  if (!options.page) options.page = 1;
  if (!options.per_page) options.per_page = defaultPerPage;
  if (!options.order_by && defaultSort?.field) options.order_by = defaultSort.field;
  if (!options.order_by_direction) options.order_by_direction = defaultSort?.order ?? 'asc';

  // Cursor-mode ordering contract (defined ONCE, for every adapter): when a
  // cursor walk is in play (`cursor` and/or `limit` supplied with cursor
  // pagination enabled), ORDER BY is forced to the cursor field ascending —
  // user `sort`/`order` are ignored. Keyset pagination is only correct when
  // rows are ordered by the cursor key, so adapters must never see a
  // conflicting order_by alongside cursor options. A `prev` cursor walks the
  // same order backwards; adapters flip the direction from the decoded token
  // (see `resolveCursorWindow`), so the contract here stays ascending.
  if (cursorPaginationEnabled && (options.cursor !== undefined || options.limit !== undefined)) {
    options.order_by = cursorField ?? 'id';
    options.order_by_direction = 'asc';
  }

  // Apply default fields if field selection is enabled but no fields were specified
  if (fieldSelectionEnabled && !options.fields && defaultSelectFields.length > 0) {
    let selected = [...defaultSelectFields];
    if (alwaysIncludeFields.length > 0) {
      selected = [...new Set([...alwaysIncludeFields, ...selected])];
    }
    options.fields = selected;
  }

  return { filters, options };
}

// Helper to extract schema fields for create/update.
// Thin wrapper over Zod v4's native `ZodObject.omit(...)`. Kept as a
// helper because every call site passes a `string[]` of field names and
// `omit` wants a `{ name: true }` mask object — the helper handles that
// translation in one place.
//
// Names that are not actually present in the schema are filtered out
// before calling `omit`: Zod v4's `.omit()` THROWS on an unknown key,
// and the engine-managed exclusion set (`getManagedInputExclusions`)
// can legitimately reference renamed timestamp field names that a given
// model's schema doesn't declare as columns. Omitting an absent key is
// a semantic no-op anyway, so filtering is safe and keeps every derived
// input-schema site robust.
export function getSchemaFields<T extends ZodObject<ZodRawShape>>(
  schema: T,
  exclude: string[] = [],
): ZodObject<ZodRawShape> {
  if (exclude.length === 0) return schema;
  const present = new Set(Object.keys(schema.shape));
  const applicable = exclude.filter((k) => present.has(k));
  if (applicable.length === 0) return schema;
  const mask = Object.fromEntries(applicable.map((k) => [k, true as const]));
  return schema.omit(mask) as unknown as ZodObject<ZodRawShape>;
}

/**
 * Infer the object type from a model.
 * @deprecated Identical to `InferModel<M>`; kept as an alias to avoid churn.
 * Prefer `InferModel` for new code.
 */
export type ModelObject<M extends Model> = InferModel<M>;

// ============================================================================
// Field Selection Types
// ============================================================================

/**
 * Configuration for field selection on endpoints.
 */
export interface FieldSelectionConfig {
  /**
   * Fields that are allowed to be selected.
   * If empty, all schema fields are allowed.
   */
  allowedFields?: string[];

  /**
   * Fields that are never returned, even if requested.
   * Useful for sensitive fields like passwords.
   */
  blockedFields?: string[];

  /**
   * Fields that are always included in the response,
   * regardless of what the client requests.
   * Typically includes primary keys.
   */
  alwaysIncludeFields?: string[];

  /**
   * Default fields to return when no fields parameter is provided.
   * If empty, returns all allowed fields.
   */
  defaultFields?: string[];

  /**
   * Whether to allow selecting computed fields.
   * @default true
   */
  allowComputedFields?: boolean;

  /**
   * Whether to allow selecting relation fields.
   * @default true
   */
  allowRelationFields?: boolean;
}

/**
 * Parsed field selection from query parameters.
 */
export interface FieldSelection {
  /** The fields to include in the response */
  fields: string[];
  /** Whether field selection is active (fields param was provided) */
  isActive: boolean;
}

/**
 * Parse the fields query parameter.
 *
 * @param fieldsParam - The raw fields parameter value (comma-separated string)
 * @param config - Field selection configuration
 * @param schemaFields - Available fields from the schema
 * @param computedFields - Available computed field names
 * @param relationFields - Available relation field names
 * @returns Parsed field selection
 */
export function parseFieldSelection(
  fieldsParam: string | undefined | null,
  config: FieldSelectionConfig = {},
  schemaFields: string[] = [],
  computedFields: string[] = [],
  relationFields: string[] = [],
): FieldSelection {
  const {
    allowedFields = [],
    blockedFields = [],
    alwaysIncludeFields = [],
    defaultFields = [],
    allowComputedFields = true,
    allowRelationFields = true,
  } = config;

  // If no fields parameter provided, return default or all fields
  if (!fieldsParam || typeof fieldsParam !== 'string' || fieldsParam.trim() === '') {
    if (defaultFields.length > 0) {
      return {
        fields: [...new Set([...alwaysIncludeFields, ...defaultFields])],
        isActive: false,
      };
    }
    return { fields: [], isActive: false };
  }

  // Parse requested fields
  const requested = fieldsParam
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);

  // Build set of all available fields
  const available = new Set<string>();

  // Add schema fields
  for (const field of schemaFields) {
    if (allowedFields.length === 0 || allowedFields.includes(field)) {
      if (!blockedFields.includes(field)) {
        available.add(field);
      }
    }
  }

  // Add computed fields if allowed
  if (allowComputedFields) {
    for (const field of computedFields) {
      if (allowedFields.length === 0 || allowedFields.includes(field)) {
        if (!blockedFields.includes(field)) {
          available.add(field);
        }
      }
    }
  }

  // Add relation fields if allowed
  if (allowRelationFields) {
    for (const field of relationFields) {
      if (allowedFields.length === 0 || allowedFields.includes(field)) {
        if (!blockedFields.includes(field)) {
          available.add(field);
        }
      }
    }
  }

  // Filter to only available fields
  const selected = requested.filter((f) => available.has(f));

  // Always include required fields
  const result = [...new Set([...alwaysIncludeFields, ...selected])];

  return {
    fields: result,
    isActive: true,
  };
}

/**
 * Apply field selection to a single record.
 *
 * @param record - The record to filter
 * @param selection - The field selection
 * @returns The record with only selected fields
 */
export function applyFieldSelection<T extends Record<string, unknown>>(
  record: T,
  selection: FieldSelection,
): Record<string, unknown> {
  // If selection is not active, return all fields
  if (!selection.isActive || selection.fields.length === 0) {
    return record;
  }

  const result: Record<string, unknown> = {};
  for (const field of selection.fields) {
    if (field in record) {
      result[field] = record[field];
    }
  }
  return result;
}

/**
 * Apply field selection to an array of records.
 *
 * @param records - The records to filter
 * @param selection - The field selection
 * @returns The records with only selected fields
 */
export function applyFieldSelectionToArray<T extends Record<string, unknown>>(
  records: T[],
  selection: FieldSelection,
): Array<Record<string, unknown>> {
  // If selection is not active, return all fields
  if (!selection.isActive || selection.fields.length === 0) {
    return records;
  }

  return records.map((record) => applyFieldSelection(record, selection));
}
