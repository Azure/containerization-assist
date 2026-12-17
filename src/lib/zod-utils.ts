/**
 * Zod utility functions
 */

import { z, type ZodRawShape } from 'zod';

/**
 * Extract the shape from a Zod schema for MCP protocol compatibility
 * Handles different Zod schema types safely
 */
export function extractSchemaShape(schema: z.ZodTypeAny): ZodRawShape {
  // Zod 4 keeps refinements on the object itself.
  if (schema instanceof z.ZodObject) {
    return schema.shape;
  }

  if (schema instanceof z.ZodPipe) {
    // Preprocessing starts with a bare transform and validates against the
    // output schema. Ordinary transforms must retain their input object shape.
    const inner = schema.in instanceof z.ZodTransform ? schema.out : schema.in;
    return inner instanceof z.ZodType ? extractSchemaShape(inner) : {};
  }

  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly
  ) {
    const inner = schema.unwrap();
    return inner instanceof z.ZodType ? extractSchemaShape(inner) : {};
  }

  // For ZodAny or other types without shape, return empty object
  return {};
}
