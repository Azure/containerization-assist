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

  // Transforms are pipes; expose the object accepted as input, not its output.
  if (schema instanceof z.ZodPipe && schema.in instanceof z.ZodType) {
    return extractSchemaShape(schema.in);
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
