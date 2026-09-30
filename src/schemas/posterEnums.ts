import { z } from 'zod';

/**
 * Poster reuses the field name `type` for at least seven different enumerations inside the
 * storage namespace alone, and the same integer means different things in each. The dangerous
 * pairs, all doc-verified:
 *
 *   - An ingredient is 4 when written to a supply/transfer/write-off line, but 10 when read back
 *     from storage.getSupply or storage.getWaste. A product modifier is 5 on write, 8 on read.
 *   - Supply and transfer lines collapse product and dish into a single 1; write-off lines split
 *     them (1 = product, 2 = dish). So `type: 1` does not mean the same thing across writes.
 *   - Manufacture products are 1 = prepack, 2 = dish. Tech-card elements are 1 = ingredient,
 *     2 = prepack. Those two are one step apart in a normal workflow and disagree on both values.
 *   - storage.getStorageLeftovers and getReportMovement agree on 1 = ingredient / 2 = product but
 *     split dish, prepack and modifier differently -- same parameter name.
 *
 * Prose in a tool description cannot stop a caller reading a type out of one endpoint and posting
 * it to another. This module makes the mappings data instead: every enum is declared once as
 * kind -> value, both the zod validation and the human-readable enum text in each tool's
 * description are generated from that single declaration, and crossing between enums has to go
 * through `translateEntityType`, which returns undefined rather than a plausible wrong number
 * when the target enum cannot express the kind at all.
 */

/** The pivot: what an entity actually is, independent of how any given endpoint numbers it. */
export type EntityKind = 'product' | 'dish' | 'prepack' | 'ingredient' | 'modifier';

/** Wording used when generating description text, so every tool phrases a kind identically. */
const KIND_LABELS: Readonly<Record<EntityKind, string>> = {
  product: 'product',
  dish: 'dish (tech card)',
  prepack: 'semi-finished product (prepack)',
  ingredient: 'ingredient',
  modifier: 'product modifier',
};

/**
 * One Poster enum, declared in the encode direction (kind -> integer) because that direction is
 * always total and unambiguous. A kind absent from `values` has no representation in this enum at
 * all -- e.g. a supply line cannot carry a prepack. Two kinds may share an integer (supply lines
 * use 1 for both product and dish), which is why decoding is the direction that can be lossy.
 */
export interface PosterEnum {
  /** Identifies the enum in error messages, e.g. "supply line type". */
  readonly label: string;
  readonly values: Readonly<Partial<Record<EntityKind, number>>>;
}

/** storage.getSupply lines and storage.getWaste elements. Non-contiguous; Poster-internal. */
export const READ_ENTITY_TYPE: PosterEnum = {
  label: 'read entity type',
  values: { product: 1, dish: 2, prepack: 3, modifier: 8, ingredient: 10 },
};

/** storage.createSupply / updateSupply lines. 1 covers product AND dish; prepack impossible. */
export const SUPPLY_LINE_TYPE: PosterEnum = {
  label: 'supply line type',
  values: { product: 1, dish: 1, ingredient: 4, modifier: 5 },
};

/** storage.createMoving / updateMoving lines. 1 additionally covers prepack, unlike supplies. */
export const MOVING_LINE_TYPE: PosterEnum = {
  label: 'transfer line type',
  values: { product: 1, dish: 1, prepack: 1, ingredient: 4, modifier: 5 },
};

/** storage.createWriteOff / updateWriteOff lines -- the only write enum that splits all five. */
export const WRITE_OFF_LINE_TYPE: PosterEnum = {
  label: 'write-off line type',
  values: { product: 1, dish: 2, prepack: 3, ingredient: 4, modifier: 5 },
};

/** storage.createManufacture / updateManufacture products. Only these two kinds are producible. */
export const MANUFACTURE_PRODUCT_TYPE: PosterEnum = {
  label: 'manufacture product type',
  values: { prepack: 1, dish: 2 },
};

/** menu.createDish / createPrepack tech-card elements. Disagrees with the manufacture enum. */
export const TECH_CARD_ELEMENT_TYPE: PosterEnum = {
  label: 'tech-card element type',
  values: { ingredient: 1, prepack: 2 },
};

/**
 * storage.getStorageLeftovers `type` filter, as the live API behaves -- NOT as documented (docs:
 * 1 = product ... 4 = ingredient). Live, 2026-09: type=1 returned exactly the ingredient rows,
 * type=4 returned nothing, so an "ingredient" filter emptied every stock question. 1 and 2 are
 * verified against `ingredients_type`; 3 (dish) and 5 (prepack) are inferred from the item names
 * each returned, and 4 (modifier) returned no rows at all.
 */
export const LEFTOVERS_FILTER_TYPE: PosterEnum = {
  label: 'leftovers type filter',
  values: { ingredient: 1, product: 2, dish: 3, modifier: 4, prepack: 5 },
};

/** storage.getReportMovement `type` filter -- agrees with the leftovers filter only on 1 and 2. */
export const REPORT_MOVEMENT_FILTER_TYPE: PosterEnum = {
  label: 'movement report type filter',
  values: { ingredient: 1, product: 2, modifier: 3, dish: 4, prepack: 5 },
};

/**
 * Enums that classify something other than an entity kind, so they have no place in the
 * EntityKind pivot and cannot be translated -- but their description text should still be
 * generated from one declaration rather than retyped into each tool.
 */
export type ValueEnum = Readonly<Record<number, string>>;

/** storage.getIngredientWriteOff's `type`: which OPERATION produced a write-off row. */
export const WRITE_OFF_OPERATION_TYPE: ValueEnum = {
  1: 'waste',
  2: 'manual waste',
  4: 'transfer between storages',
};

/** storage.getPacks / getPack `type`. */
export const PACK_TYPE: ValueEnum = { 0: 'basic', 1: 'custom' };

/** finance.getTaxes / getTax / createTax / updateTax `type`: which tax regime a tax group is. */
export const TAX_TYPE: ValueEnum = {
  1: 'sales tax',
  2: 'turnover tax',
  3: 'VAT',
  4: 'no tax',
};

/** Renders a value enum as description text, e.g. "1 = waste, 2 = manual waste". */
export function describeValueEnum(source: ValueEnum): string {
  return Object.entries(source)
    .map(([value, label]) => [Number(value), label] as const)
    .sort(([a], [b]) => a - b)
    .map(([value, label]) => `${value} = ${label}`)
    .join(', ');
}

/** The integer this enum uses for `kind`, or undefined if the enum cannot express that kind. */
export function encodeEntityType(target: PosterEnum, kind: EntityKind): number | undefined {
  return target.values[kind];
}

/**
 * The kind an integer denotes in this enum. Returns undefined when the value is not part of the
 * enum, and also when it is ambiguous -- supply/transfer `1` maps to more than one kind, so there
 * is no honest single answer and callers must not be handed a guess.
 */
export function decodeEntityType(source: PosterEnum, value: number): EntityKind | undefined {
  const matches = (Object.keys(source.values) as EntityKind[]).filter(
    (kind) => source.values[kind] === value,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export interface TranslationFailure {
  readonly ok: false;
  readonly reason: 'unknown-value' | 'ambiguous-value' | 'unrepresentable-kind';
  readonly message: string;
  /**
   * Set on 'unrepresentable-kind', where the source value decoded fine and only the target enum
   * fell short. Knowing "this is a prepack, and a supply line cannot hold one" is strictly more
   * useful than knowing the translation failed, so the kind is not discarded with the result.
   */
  readonly kind?: EntityKind;
}

export interface TranslationSuccess {
  readonly ok: true;
  readonly kind: EntityKind;
  readonly value: number;
}

/**
 * Carries a type integer from one Poster enum to another via the kind pivot -- the operation a
 * read-modify-write flow needs and the one most likely to be done wrong by hand (reading an
 * ingredient as 10 from getSupply and posting 10 back to createSupply, where 10 is not a valid
 * type at all). Never guesses: an unrepresentable kind is reported, not rounded to a neighbour.
 */
export function translateEntityType(
  source: PosterEnum,
  target: PosterEnum,
  value: number,
): TranslationSuccess | TranslationFailure {
  const kind = decodeEntityType(source, value);
  if (kind === undefined) {
    const known = (Object.keys(source.values) as EntityKind[]).some(
      (k) => source.values[k] === value,
    );
    return known
      ? {
          ok: false,
          reason: 'ambiguous-value',
          message: `${source.label} ${value} covers more than one kind, so it cannot be translated to ${target.label} without knowing which.`,
        }
      : {
          ok: false,
          reason: 'unknown-value',
          message: `${value} is not a valid ${source.label}.`,
        };
  }

  const translated = encodeEntityType(target, kind);
  if (translated === undefined) {
    return {
      ok: false,
      reason: 'unrepresentable-kind',
      kind,
      message: `${target.label} has no value for a ${KIND_LABELS[kind]}, so ${source.label} ${value} cannot be carried over.`,
    };
  }
  return { ok: true, kind, value: translated };
}

/**
 * Renders an enum as description text, e.g. "1 = product or dish, 4 = ingredient,
 * 5 = product modifier". Generated rather than hand-written so a tool's stated enum can never
 * drift from the values it actually validates -- the drift that put a wrong enum into
 * poster_storage_get_supply's description once already.
 */
export function describeEntityEnum(source: PosterEnum): string {
  const byValue = new Map<number, EntityKind[]>();
  for (const kind of Object.keys(source.values) as EntityKind[]) {
    const value = source.values[kind];
    if (value === undefined) continue;
    byValue.set(value, [...(byValue.get(value) ?? []), kind]);
  }

  return [...byValue.entries()]
    .sort(([a], [b]) => a - b)
    .map(([value, kinds]) => `${value} = ${kinds.map((k) => KIND_LABELS[k]).join(' or ')}`)
    .join(', ');
}

/** The distinct integers an enum accepts, ascending -- the allowed set for validation. */
export function entityEnumValues(source: PosterEnum): number[] {
  return [...new Set(Object.values(source.values))].sort((a, b) => a - b);
}

/**
 * The one string coercion this codebase performs on numeric fields, deliberately narrower than
 * `z.coerce`: only a non-empty numeric string is converted, because Poster's own docs write these
 * values as strings and string -> number is lossless there. Everything else (`null`, `''`, `' '`,
 * `false`, `true`, `[]`) is passed through untouched so the validator behind it refuses the value
 * instead of rounding it to a plausible one -- `z.coerce.number()` turns every one of those falsy
 * inputs into 0, which on a tax rate is the number that means "no tax".
 */
export const numericStringOnly = (raw: unknown): unknown =>
  typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;

/**
 * A zod schema accepting exactly these integers and nothing else.
 *
 * Built as a union of literals rather than a refined number on purpose: only the literal form
 * survives into the generated JSON Schema as `enum: [...]`, which is the part an MCP client
 * actually sees and is steered by. A `.refine()` would validate identically here but leave the
 * client looking at a bare "integer" -- weaker guidance than the hand-written unions this module
 * replaced, which would have made the refactor a regression. The preprocess step keeps the string
 * coercion the previous schemas had (Poster's own docs write these values as strings) without
 * costing the enum, since zod-to-json-schema renders a preprocess as its inner schema. Nothing but
 * a non-empty numeric string is touched, so `true`, `'yes'` and `''` still reach the union and are
 * still refused.
 */
export function numericEnumSchema(
  values: readonly number[],
  description: string,
  // Input is `unknown` rather than `number` because of the string-coercion preprocess step.
): z.ZodType<number, z.ZodTypeDef, unknown> {
  const literals = values.map((value) => z.literal(value));
  const inner =
    literals.length === 1
      ? literals[0]!
      : z.union(literals as unknown as [z.ZodLiteral<number>, z.ZodLiteral<number>]);

  return z.preprocess(numericStringOnly, inner).describe(description);
}

/**
 * A zod schema accepting exactly this enum's integers, described in this enum's own terms, so
 * validation and description can never go stale independently.
 */
export function entityTypeSchema(
  source: PosterEnum,
  extraNote?: string,
): z.ZodType<number, z.ZodTypeDef, unknown> {
  return numericEnumSchema(
    entityEnumValues(source),
    `${describeEntityEnum(source)}.${extraNote ? ` ${extraNote}` : ''}`,
  );
}

/**
 * The `ValueEnum` counterpart of `entityTypeSchema`, for Poster's non-entity value enums, so the
 * validated integers and the description text come from one declaration.
 */
export function valueEnumSchema(
  source: ValueEnum,
  note?: string,
): z.ZodType<number, z.ZodTypeDef, unknown> {
  return numericEnumSchema(
    Object.keys(source).map(Number),
    `${describeValueEnum(source)}.${note ? ` ${note}` : ''}`,
  );
}
