import { describe, it, expect } from '@jest/globals';
import Ajv from 'ajv';
import { z } from 'zod';
import { convertZodToJsonSchema } from '@/sdk/json-schema-converter';
import { extractSchemaShape } from '@/lib/zod-utils';

describe('native Zod 4 JSON Schema conversion', () => {
  it('preserves required fields, bounds, defaults and record value constraints', () => {
    const schema = z.object({
      repositoryPath: z.string().min(1),
      depth: z.number().int().min(1).max(5).default(3),
      labels: z.record(z.string(), z.string()).optional(),
    });
    const json = convertZodToJsonSchema(schema);
    const validate = new Ajv({ strict: false }).compile(json);
    expect(validate({ repositoryPath: '/repo' })).toBe(true);
    expect(validate({})).toBe(false);
    expect(validate({ repositoryPath: '' })).toBe(false);
    expect(validate({ repositoryPath: '/repo', depth: 6 })).toBe(false);
    expect(validate({ repositoryPath: '/repo', labels: { app: 42 } })).toBe(false);
    expect(validate({ repositoryPath: '/repo', labels: { app: 'web' } })).toBe(true);
  });

  it('retains explicit closed-object behavior when stripping is disabled', () => {
    const validate = new Ajv().compile(
      convertZodToJsonSchema(z.object({ name: z.string() }), {
        stripAdditionalProperties: false,
      }),
    );
    expect(validate({ name: 'app', unexpected: true })).toBe(false);
  });

  it('preserves union alternatives and rejects values outside either branch', () => {
    const validate = new Ajv().compile(
      convertZodToJsonSchema(
        z.union([
          z.object({ mode: z.literal('file'), path: z.string().min(1) }),
          z.object({ mode: z.literal('inline'), content: z.string().min(1) }),
        ]),
      ),
    );
    expect(validate({ mode: 'file', path: '/repo' })).toBe(true);
    expect(validate({ mode: 'inline', content: 'data' })).toBe(true);
    expect(validate({ mode: 'file' })).toBe(false);
  });

  it('keeps reference targets resolvable for reused schemas', () => {
    const child = z.object({ value: z.string().min(1) });
    const json = convertZodToJsonSchema(z.object({ first: child, second: child }), {
      $refStrategy: 'root',
    });
    const validate = new Ajv().compile(json);
    expect(validate({ first: { value: 'a' }, second: { value: '' } })).toBe(false);
    expect(validate({ first: { value: 'a' }, second: { value: 'b' } })).toBe(true);
  });

  it('extracts refined object inputs and transform inputs for MCP registration', () => {
    const schema = z.object({ path: z.string() }).refine((value) => value.path.length > 0);
    expect(Object.keys(extractSchemaShape(schema))).toEqual(['path']);
    expect(Object.keys(extractSchemaShape(schema.transform((value) => value.path)))).toEqual([
      'path',
    ]);
    expect(extractSchemaShape(z.string())).toEqual({});
  });

  it('extracts preprocessed object fields through wrappers and subsequent transforms', () => {
    const object = z.object({ path: z.string().min(1) });
    const preprocessed = z.preprocess((value) => value, object);
    const wrapped = z.preprocess((value) => value, object.optional());
    const transformed = preprocessed.transform((value) => value.path);

    for (const schema of [preprocessed, wrapped, transformed]) {
      const registered = z.object(extractSchemaShape(schema));
      expect(registered.safeParse({ path: '/repo' }).success).toBe(true);
      expect(registered.safeParse({}).success).toBe(false);
      expect(registered.safeParse({ path: '' }).success).toBe(false);
    }
    // An ordinary object-to-object transform must still register its INPUT fields.
    const renamed = object.transform((value) => ({ renamed: value.path }));
    expect(Object.keys(extractSchemaShape(renamed))).toEqual(['path']);
    expect(extractSchemaShape(z.string().transform((path) => ({ path })))).toEqual({});
  });

  it('inlines named and reused schemas while preserving their non-ID metadata', () => {
    const name = z
      .string()
      .min(2)
      .meta({
        id: 'ca-inline-name',
        title: 'Customer name',
        description: 'At least two characters',
        examples: ['Ada'],
      });
    const schema = z.object({ first: name, second: name }).meta({
      id: 'ca-inline-root',
      description: 'Named input object',
    });
    const json = convertZodToJsonSchema(schema);

    expect(JSON.stringify(json)).not.toContain('"$ref"');
    expect(json).not.toHaveProperty('definitions');
    expect(json).not.toHaveProperty('$defs');
    expect(json.description).toBe('Named input object');
    expect(json.properties?.first).toMatchObject({
      type: 'string',
      minLength: 2,
      title: 'Customer name',
      description: 'At least two characters',
      examples: ['Ada'],
    });
    const validate = new Ajv().compile(json);
    expect(validate({ first: 'Ada', second: 'Bo' })).toBe(true);
    expect(validate({ first: 'A', second: 'Bo' })).toBe(false);
    expect(validate({ first: 'Ada' })).toBe(false);

    // Inline conversion must not mutate global metadata or affect later ref mode.
    expect(name.meta()?.id).toBe('ca-inline-name');
    expect(schema.meta()?.id).toBe('ca-inline-root');
    expect(JSON.stringify(convertZodToJsonSchema(schema, { $refStrategy: 'root' }))).toContain(
      '"$ref"',
    );
  });

  it('keeps the 2019-09 target and its input constraints', () => {
    const json = convertZodToJsonSchema(z.object({ name: z.string().min(2) }), {
      target: 'jsonSchema2019-09',
    });
    expect(json.$schema).toBe('https://json-schema.org/draft/2019-09/schema#');
    // The converter intentionally emits the Draft 7-compatible 2019-09 subset.
    const validate = new Ajv({ validateSchema: false }).compile(json);
    expect(validate({ name: 'a' })).toBe(false);
    expect(validate({ name: 'ab' })).toBe(true);
  });

  it('emits OpenAPI nullable schemas without a JSON Schema dialect marker', () => {
    const json = convertZodToJsonSchema(z.string().nullable(), { target: 'openApi3' });
    expect(json).toMatchObject({ type: 'string', nullable: true });
    expect(json.$schema).toBeUndefined();
  });

  it('uses relative pointers for reused schemas without rewriting default data', () => {
    const child = z.object({ value: z.string() });
    const json = convertZodToJsonSchema(
      z.object({
        first: child,
        second: child,
        default: child,
        examples: child,
        $ref: child,
        metadata: z
          .record(z.string(), z.string())
          .default({ $ref: '#/user-data' })
          .meta({ 'x-widget': { $ref: '#/annotation' } }),
      }),
      { $refStrategy: 'relative' },
    );
    const properties = json.properties as Record<string, Record<string, unknown>>;
    const ref = properties.second.$ref as string;
    expect(ref.startsWith('2/')).toBe(true);
    for (const name of ['default', 'examples', '$ref']) {
      expect(properties[name].$ref).toBe(ref);
    }
    const target = ref
      .split('/')
      .slice(1)
      .reduce<unknown>(
        (object, key) =>
          (object as Record<string, unknown>)[key.replace(/~1/g, '/').replace(/~0/g, '~')],
        json,
      );
    expect(target).toMatchObject({ type: 'object', required: ['value'] });
    expect(properties.metadata.default).toEqual({ $ref: '#/user-data' });
    expect(properties.metadata['x-widget']).toEqual({ $ref: '#/annotation' });
  });
});
