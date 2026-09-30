import type { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { describe, expect, it } from 'vitest';
import {
  LEFTOVERS_FILTER_TYPE,
  MANUFACTURE_PRODUCT_TYPE,
  MOVING_LINE_TYPE,
  PACK_TYPE,
  READ_ENTITY_TYPE,
  REPORT_MOVEMENT_FILTER_TYPE,
  SUPPLY_LINE_TYPE,
  TECH_CARD_ELEMENT_TYPE,
  WRITE_OFF_LINE_TYPE,
  WRITE_OFF_OPERATION_TYPE,
  decodeEntityType,
  describeEntityEnum,
  describeValueEnum,
  encodeEntityType,
  entityEnumValues,
  entityTypeSchema,
  translateEntityType,
} from '../src/schemas/posterEnums.js';
import { storageTools } from '../src/tools/storage.js';
import { menuTools } from '../src/tools/menu.js';

describe('the enum tables match Poster docs exactly', () => {
  // Each of these is transcribed from the raw docs page for the method, not from a summary --
  // getting READ_ENTITY_TYPE from a summarizing proxy is how a wrong enum shipped once.
  it('read enum (getSupply lines, getWaste elements) is the non-contiguous 1/2/3/8/10', () => {
    expect(READ_ENTITY_TYPE.values).toEqual({
      product: 1,
      dish: 2,
      prepack: 3,
      modifier: 8,
      ingredient: 10,
    });
  });

  it('supply lines collapse product and dish into 1 and cannot express a prepack', () => {
    expect(SUPPLY_LINE_TYPE.values).toEqual({ product: 1, dish: 1, ingredient: 4, modifier: 5 });
    expect(encodeEntityType(SUPPLY_LINE_TYPE, 'prepack')).toBeUndefined();
  });

  it('transfer lines are like supply lines except 1 also covers a prepack', () => {
    expect(encodeEntityType(MOVING_LINE_TYPE, 'prepack')).toBe(1);
    expect(encodeEntityType(MOVING_LINE_TYPE, 'ingredient')).toBe(4);
  });

  it('write-off lines are the only write enum numbering all five kinds separately', () => {
    expect(WRITE_OFF_LINE_TYPE.values).toEqual({
      product: 1,
      dish: 2,
      prepack: 3,
      ingredient: 4,
      modifier: 5,
    });
    expect(entityEnumValues(WRITE_OFF_LINE_TYPE)).toEqual([1, 2, 3, 4, 5]);
  });

  it('manufacture and tech-card enums share the 1/2 range but disagree on prepack', () => {
    expect(encodeEntityType(MANUFACTURE_PRODUCT_TYPE, 'prepack')).toBe(1);
    expect(encodeEntityType(TECH_CARD_ELEMENT_TYPE, 'prepack')).toBe(2);
  });

  it('the leftovers filter follows the live API, not the docs: 1 = ingredient, 2 = product', () => {
    // Live: type=1 returned exactly the ingredients, type=4 (the documented ingredient) nothing.
    expect(encodeEntityType(LEFTOVERS_FILTER_TYPE, 'ingredient')).toBe(1);
    expect(encodeEntityType(LEFTOVERS_FILTER_TYPE, 'product')).toBe(2);
    expect(encodeEntityType(REPORT_MOVEMENT_FILTER_TYPE, 'ingredient')).toBe(1);
    expect(encodeEntityType(REPORT_MOVEMENT_FILTER_TYPE, 'product')).toBe(2);
  });
});

describe('value enums (not entity kinds, so not translatable)', () => {
  it('renders the write-off OPERATION enum, which is a different axis entirely', () => {
    expect(describeValueEnum(WRITE_OFF_OPERATION_TYPE)).toBe(
      '1 = waste, 2 = manual waste, 4 = transfer between storages',
    );
  });

  it('renders the pack enum including its zero value', () => {
    expect(describeValueEnum(PACK_TYPE)).toBe('0 = basic, 1 = custom');
  });
});

describe('decoding refuses to guess', () => {
  it('decodes unambiguous values', () => {
    expect(decodeEntityType(READ_ENTITY_TYPE, 10)).toBe('ingredient');
    expect(decodeEntityType(WRITE_OFF_LINE_TYPE, 2)).toBe('dish');
  });

  it('returns undefined for a value shared by two kinds rather than picking one', () => {
    // Supply line 1 is product OR dish; there is no honest single answer.
    expect(decodeEntityType(SUPPLY_LINE_TYPE, 1)).toBeUndefined();
  });

  it('returns undefined for a value outside the enum', () => {
    expect(decodeEntityType(SUPPLY_LINE_TYPE, 10)).toBeUndefined();
    expect(decodeEntityType(READ_ENTITY_TYPE, 4)).toBeUndefined();
  });
});

describe('translateEntityType', () => {
  // The exact trap the module exists for: 10 on read, 4 on write.
  it('carries an ingredient from the read enum to a supply line', () => {
    const out = translateEntityType(READ_ENTITY_TYPE, SUPPLY_LINE_TYPE, 10);
    expect(out).toEqual({ ok: true, kind: 'ingredient', value: 4 });
  });

  it('carries a modifier from 8 on read to 5 on write', () => {
    expect(translateEntityType(READ_ENTITY_TYPE, WRITE_OFF_LINE_TYPE, 8)).toEqual({
      ok: true,
      kind: 'modifier',
      value: 5,
    });
  });

  it('reports a prepack as unrepresentable on a supply line, keeping the known kind', () => {
    const out = translateEntityType(READ_ENTITY_TYPE, SUPPLY_LINE_TYPE, 3);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('expected failure');
    expect(out.reason).toBe('unrepresentable-kind');
    expect(out.kind).toBe('prepack');
    expect(out.message).toContain('prepack');
  });

  it('translates that same prepack fine onto a transfer line, which can hold one', () => {
    expect(translateEntityType(READ_ENTITY_TYPE, MOVING_LINE_TYPE, 3)).toEqual({
      ok: true,
      kind: 'prepack',
      value: 1,
    });
  });

  it('refuses an ambiguous source value instead of choosing a kind', () => {
    const out = translateEntityType(SUPPLY_LINE_TYPE, WRITE_OFF_LINE_TYPE, 1);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('expected failure');
    expect(out.reason).toBe('ambiguous-value');
  });

  it('rejects a value that is not in the source enum at all', () => {
    const out = translateEntityType(SUPPLY_LINE_TYPE, WRITE_OFF_LINE_TYPE, 10);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('expected failure');
    expect(out.reason).toBe('unknown-value');
  });

  it('never silently maps a read type onto itself', () => {
    // Posting a raw read type would be the bug; every read value either translates or fails.
    for (const value of entityEnumValues(READ_ENTITY_TYPE)) {
      const out = translateEntityType(READ_ENTITY_TYPE, SUPPLY_LINE_TYPE, value);
      if (out.ok) expect(entityEnumValues(SUPPLY_LINE_TYPE)).toContain(out.value);
    }
  });

  // Write-off lines number all five kinds, so unlike supply lines nothing is unrepresentable --
  // this is what lets poster_storage_get_waste annotate every element.
  it('translates every read value onto a write-off line without a single failure', () => {
    for (const value of entityEnumValues(READ_ENTITY_TYPE)) {
      const out = translateEntityType(READ_ENTITY_TYPE, WRITE_OFF_LINE_TYPE, value);
      expect(out.ok).toBe(true);
    }
  });
});

describe('generated descriptions and validation come from one source', () => {
  it('renders shared values as "or" rather than duplicating the number', () => {
    expect(describeEntityEnum(SUPPLY_LINE_TYPE)).toBe(
      '1 = product or dish (tech card), 4 = ingredient, 5 = product modifier',
    );
  });

  it('renders the read enum in ascending value order, gaps and all', () => {
    expect(describeEntityEnum(READ_ENTITY_TYPE)).toBe(
      '1 = product, 2 = dish (tech card), 3 = semi-finished product (prepack), ' +
        '8 = product modifier, 10 = ingredient',
    );
  });

  it('accepts exactly the enum values and rejects neighbours', () => {
    const schema = entityTypeSchema(SUPPLY_LINE_TYPE);
    expect(schema.parse(4)).toBe(4);
    expect(() => {
      schema.parse(2);
    }).toThrow();
    expect(() => {
      schema.parse(10);
    }).toThrow();
  });

  // Poster's docs write these values as strings, so coercion is kept from the old schemas.
  it('coerces a numeric string but still rejects an out-of-enum one', () => {
    const schema = entityTypeSchema(WRITE_OFF_LINE_TYPE);
    expect(schema.parse('3')).toBe(3);
    expect(() => {
      schema.parse('7');
    }).toThrow();
  });

  // The literal-union form is what puts `enum: [...]` into the JSON Schema an MCP client reads;
  // a refined number would validate the same but leave the client looking at a bare integer.
  it('emits a JSON Schema enum, not a bare integer', () => {
    const json = zodToJsonSchema(entityTypeSchema(SUPPLY_LINE_TYPE)) as {
      enum?: number[];
      type?: string;
    };
    expect(json.enum).toEqual([1, 4, 5]);
  });

  it('puts the enum text into the schema description, so the two cannot drift', () => {
    const schema = entityTypeSchema(WRITE_OFF_LINE_TYPE, 'Extra note.');
    expect(schema.description).toContain(describeEntityEnum(WRITE_OFF_LINE_TYPE));
    expect(schema.description).toContain('Extra note.');
  });
});

describe('the tools actually use the shared enums', () => {
  function lineTypeSchema(toolName: string, arrayField: string): z.ZodTypeAny {
    const tool = [...storageTools, ...menuTools].find((t) => t.name === toolName);
    if (!tool) throw new Error(`tool ${toolName} not found`);
    return tool.inputSchema[arrayField] as z.ZodTypeAny;
  }

  function parseLines(toolName: string, field: string, lines: unknown[]): () => void {
    const schema = lineTypeSchema(toolName, field);
    return () => {
      schema.parse(lines);
    };
  }

  // Regression guard: a supply line must not accept a read-side type, which is precisely what a
  // caller copying from poster_storage_get_supply would send.
  it('rejects a read-side ingredient type (10) on a supply line', () => {
    expect(
      parseLines('poster_storage_create_supply', 'ingredients', [
        { id: 1, type: 10, num: 1, sum: 1 },
      ]),
    ).toThrow();
    expect(
      parseLines('poster_storage_create_supply', 'ingredients', [
        { id: 1, type: 4, num: 1, sum: 1 },
      ]),
    ).not.toThrow();
  });

  it('rejects a prepack (write type 3) on a supply line but allows it on a write-off line', () => {
    expect(
      parseLines('poster_storage_create_supply', 'ingredients', [
        { id: 1, type: 3, num: 1, sum: 1 },
      ]),
    ).toThrow();
    expect(
      parseLines('poster_storage_create_write_off', 'ingredients', [{ id: 1, type: 3, weight: 1 }]),
    ).not.toThrow();
  });

  it('keeps the manufacture enum at 1/2 and rejects 3', () => {
    expect(
      parseLines('poster_storage_create_manufacture', 'products', [{ id: 1, type: 3, num: 1 }]),
    ).toThrow();
    expect(
      parseLines('poster_storage_create_manufacture', 'products', [{ id: 1, type: 1, num: 1 }]),
    ).not.toThrow();
  });
});
