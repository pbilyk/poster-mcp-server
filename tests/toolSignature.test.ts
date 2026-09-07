import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  dateIso8601,
  dateYmd,
  dateYmdCompact,
  dateYmdHis,
  spotIdKey,
} from '../src/schemas/common.js';
import {
  compactSignature,
  propertySchema,
  summarize,
  typeLabel,
} from '../src/tools/toolSignature.js';

/** The same conversion toolSearch.ts feeds these helpers, so the fixtures match production. */
function jsonSchema(shape: z.ZodRawShape): Record<string, unknown> {
  const schema = zodToJsonSchema(z.object(shape), {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
  delete schema['$schema'];
  return schema;
}

function labelOf(schema: z.ZodTypeAny): string {
  return typeLabel(propertySchema(jsonSchema({ field: schema }), 'field')!);
}

describe('compactSignature', () => {
  it('renders each scalar type in its short form', () => {
    expect(
      compactSignature(
        jsonSchema({
          name: z.string(),
          count: z.coerce.number().int(),
          amount: z.number(),
          flag: z.boolean(),
        }),
      ),
    ).toBe('name!:str, count!:int, amount!:num, flag!:bool');
  });

  it('marks required parameters with "!" and treats a defaulted one as optional', () => {
    expect(
      compactSignature(
        jsonSchema({
          storage_id: z.number(),
          spot_id: z.number().optional(),
          per_page: z.number().default(50),
        }),
      ),
    ).toBe('storage_id!:num, spot_id:num, per_page:num');
  });

  it('says so plainly when a tool takes no arguments', () => {
    expect(compactSignature(jsonSchema({}))).toBe('--');
  });

  it('spells a nested object and an array of objects out inline', () => {
    expect(
      compactSignature(
        jsonSchema({
          ingredients: z.array(z.object({ ingredient_id: z.number(), brutto: z.number() })),
          window: z.object({ from: z.string(), to: z.string().optional() }),
        }),
      ),
    ).toBe('ingredients!:{ingredient_id!:num, brutto!:num}[], window!:{from!:str, to:str}');
  });

  it('collapses a shape nested deeper than it spells out, rather than growing without bound', () => {
    expect(
      compactSignature(
        jsonSchema({
          outer: z.object({ middle: z.object({ inner: z.string() }) }),
        }),
      ),
    ).toBe('outer!:{middle!:obj}');
  });

  it('renders a record as its value type under a wildcard key', () => {
    // Poster's per-spot maps, e.g. price[spot_id] -- the keys are account data, not a fixed set.
    expect(compactSignature(jsonSchema({ price: z.record(spotIdKey, z.number()) }))).toBe(
      'price!:{*:num}',
    );
  });
});

describe('typeLabel', () => {
  it('lists a short enum value by value and summarizes a long one by size', () => {
    expect(labelOf(z.enum(['day', 'week', 'month']))).toBe('day|week|month');
    expect(labelOf(z.union([z.literal(0), z.literal(1)]))).toBe('0|1');
    // Poster's 12-name color palette: past the cap, the values live in detail: "full".
    expect(
      labelOf(
        z.enum([
          'white',
          'red',
          'orange',
          'yellow',
          'green',
          'blue',
          'navy blue',
          'purple',
          'black',
          'mint blue',
          'lime green',
          'pink',
        ]),
      ),
    ).toBe('enum(12)');
  });

  it('joins a union of types, however zod-to-json-schema spells it', () => {
    // A union of primitives collapses into `type: [...]`; anything else stays an anyOf.
    expect(labelOf(z.union([z.string(), z.number()]))).toBe('str|num');
    expect(labelOf(dateYmd.nullable())).toBe('str(YYYY-MM-DD)|null');
    expect(labelOf(z.union([z.string(), z.object({ a: z.string() })]))).toBe('str|{a!:str}');
  });

  it('names the format of every date shape in the shared schema module', () => {
    // A pattern nobody named renders as a bare `str`, so this is what keeps PATTERN_LABELS in
    // step with src/schemas/common.ts: add a date format there and this fails until it's listed.
    expect(labelOf(dateYmd)).toBe('str(YYYY-MM-DD)');
    expect(labelOf(dateYmdCompact)).toBe('str(YYYYMMDD)');
    expect(labelOf(dateYmdHis)).toBe('str(YYYY-MM-DD HH:MM:SS)');
    expect(labelOf(dateIso8601)).toBe('str(ISO-8601)');
    expect(labelOf(spotIdKey)).toBe('str(digits)');
  });

  it('falls back to str for a pattern it has no name for', () => {
    expect(labelOf(z.string().regex(/^[A-Z]{3}$/))).toBe('str');
  });
});

describe('summarize', () => {
  it('keeps the first sentence and drops the caveats after it', () => {
    expect(
      summarize('Creates a customer. Requires POSTER_ALLOW_WRITE=true. Returns the new id.'),
    ).toBe('Creates a customer.');
  });

  it('does not mistake an abbreviation or a decimal for the end of a sentence', () => {
    expect(summarize('Prices are e.g. 5.50 per unit. Later text.')).toBe(
      'Prices are e.g. 5.50 per unit.',
    );
  });

  it('collapses the line wrapping a concatenated description carries', () => {
    expect(summarize('Lists tables\n  (table_id, number)  per hall.')).toBe(
      'Lists tables (table_id, number) per hall.',
    );
  });

  it('cuts an over-long sentence at a word boundary', () => {
    const summary = summarize('word '.repeat(60), 40);

    expect(summary.length).toBeLessThanOrEqual(43);
    expect(summary.endsWith('word...')).toBe(true);
  });

  it('returns a description with no sentence break unchanged', () => {
    expect(summarize('Lists menu products')).toBe('Lists menu products');
  });
});
