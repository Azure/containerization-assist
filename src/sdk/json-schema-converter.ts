/**
 * JSON Schema conversion for native Zod 4 schemas.
 *
 * Keep the existing SDK options and return type while using Zod's native
 * converter. zod-to-json-schema's runtime converter only handles Zod 3 schemas.
 */

import type { JsonSchema7Type } from 'zod-to-json-schema';
import { z, type ZodTypeAny } from 'zod';

/**
 * Options for JSON Schema conversion.
 */
export interface JsonSchemaConversionOptions {
  /**
   * Strategy for handling $ref references.
   * - 'none': Inline all definitions (best for VS Code compatibility)
   * - 'root': Use $ref with definitions at root
   * - 'relative': Use relative $ref paths
   * @default 'none'
   */
  $refStrategy?: 'none' | 'root' | 'relative';

  /**
   * Target JSON Schema version.
   * @default 'jsonSchema7'
   */
  target?: 'jsonSchema7' | 'jsonSchema2019-09' | 'openApi3';

  /**
   * Whether to strip the additionalProperties field from object schemas.
   * Some consumers (e.g., VS Code package.json) don't support this field.
   * @default true
   */
  stripAdditionalProperties?: boolean;
}

const defaultOptions: Required<JsonSchemaConversionOptions> = {
  $refStrategy: 'none',
  target: 'jsonSchema7',
  stripAdditionalProperties: true,
};

/**
 * Convert a Zod schema to JSON Schema.
 *
 * Uses jsonSchema7 target for VS Code compatibility by default.
 * Disables $ref generation for simpler, self-contained schemas.
 *
 * @param schema - Zod schema to convert
 * @param options - Conversion options
 * @returns JSON Schema (Draft 7 by default)
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { convertZodToJsonSchema } from './json-schema-converter';
 *
 * const mySchema = z.object({
 *   name: z.string(),
 *   age: z.number().optional(),
 * });
 *
 * const jsonSchema = convertZodToJsonSchema(mySchema);
 * // {
 * //   type: 'object',
 * //   properties: {
 * //     name: { type: 'string' },
 * //     age: { type: 'number' }
 * //   },
 * //   required: ['name']
 * // }
 * ```
 */
export function convertZodToJsonSchema(
  schema: ZodTypeAny,
  options: JsonSchemaConversionOptions = {},
): JsonSchema7Type {
  const opts = { ...defaultOptions, ...options };

  // Named metadata forces definition extraction even with reused: 'inline'.
  // Give this conversion a metadata view without IDs, preserving descriptions,
  // examples and other annotations without mutating Zod's global registry.
  const metadata = z.registry<z.GlobalMeta>();
  metadata.get = (input) => {
    const original = z.globalRegistry.get(input);
    if (!original) return undefined;
    const annotations = { ...original };
    delete annotations.id;
    return annotations;
  };

  const result = z.toJSONSchema(schema, {
    // Draft 7 output is also valid in the supported 2019-09 subset. Generating
    // as Draft 7 avoids unsupported-target fallbacks that can drop constraints.
    target: opts.target === 'openApi3' ? 'openapi-3.0' : 'draft-7',
    io: 'input',
    reused: opts.$refStrategy === 'none' ? 'inline' : 'ref',
    cycles: opts.$refStrategy === 'none' ? 'throw' : 'ref',
    ...(opts.$refStrategy === 'none' ? { metadata } : {}),
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema instanceof z.ZodObject && !zodSchema.def.catchall) {
        // Preserve the existing opt-in closed-object schema behavior.
        jsonSchema.additionalProperties = false;
      }
      if (opts.stripAdditionalProperties && typeof jsonSchema.additionalProperties === 'boolean') {
        delete jsonSchema.additionalProperties;
      }
    },
  });
  const converted = result as Record<string, unknown>;
  if (opts.target === 'jsonSchema2019-09') {
    converted.$schema = 'https://json-schema.org/draft/2019-09/schema#';
  }

  if (opts.$refStrategy === 'relative') {
    const relativize = (value: unknown, depth: number): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        value.forEach((item) => relativize(item, depth + 1));
        return;
      }
      const object = value as Record<string, unknown>;
      if (
        typeof object.$ref === 'string' &&
        (object.$ref === '#' || object.$ref.startsWith('#/'))
      ) {
        object.$ref = `${depth}${object.$ref.slice(1)}`;
      }
      for (const [key, child] of Object.entries(object)) {
        // Only schema-valued keywords are traversed. Annotations, including
        // custom metadata, may contain literal objects with a $ref property.
        if (
          [
            'properties',
            'patternProperties',
            'definitions',
            '$defs',
            'dependentSchemas',
            'dependencies',
          ].includes(key)
        ) {
          // Map keys are user names, even when a name is also a schema keyword.
          for (const schema of Object.values(child as Record<string, unknown>)) {
            relativize(schema, depth + 2);
          }
        } else if (
          [
            'allOf',
            'anyOf',
            'oneOf',
            'not',
            'if',
            'then',
            'else',
            'items',
            'additionalItems',
            'contains',
            'additionalProperties',
            'propertyNames',
            'unevaluatedItems',
            'unevaluatedProperties',
            'contentSchema',
          ].includes(key)
        ) {
          relativize(child, depth + 1);
        }
      }
    };
    relativize(converted, 0);
  }
  return converted;
}
