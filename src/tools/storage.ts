import { z } from 'zod';
import {
  dateIso8601,
  dateYmd,
  dateYmdCompact,
  dateYmdHis,
  page,
  perPage,
  positiveInt,
} from '../schemas/common.js';
import type { PosterClient } from '../posterClient.js';
import type { PosterEnum } from '../schemas/posterEnums.js';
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
  describeEntityEnum,
  describeValueEnum,
  entityTypeSchema,
  translateEntityType,
} from '../schemas/posterEnums.js';
import {
  deriveSettlement,
  resolvePaidAmounts,
  toMajorUnits,
  unpaidOnlyKeeps,
} from './supplySettlement.js';
import { defineTool } from './types.js';

/**
 * Poster's supply line `sum` is the price per UNIT excluding tax -- NOT the line total, which is
 * the easiest thing to get wrong here since a supplier invoice prints line totals. Rather than
 * only document that, this schema takes either: pass `sum` when you already have a unit price, or
 * `total_cost` when you have the invoice's line total and let `toSupplyLine` divide it by `num`.
 * Exactly one of the two is required, so a total can't be silently misread as a unit price.
 */
const supplyIngredient = z
  .object({
    id: positiveInt.describe('Ingredient, product, or product-modifier ID.'),
    type: entityTypeSchema(
      SUPPLY_LINE_TYPE,
      'Note a supply cannot carry a prepack, and that this is NOT the enum poster_storage_get_supply returns.',
    ),
    num: z.coerce.number().positive().describe('Quantity supplied, in the line unit or pack.'),
    sum: z.coerce
      .number()
      .nonnegative()
      .optional()
      .describe(
        'Price per UNIT excluding tax, in major currency units -- not the line total. Pass ' +
          'total_cost instead if what you have is the whole-line cost.',
      ),
    total_cost: z.coerce
      .number()
      .nonnegative()
      .optional()
      .describe(
        'Whole-line cost excluding tax, in major currency units. Divided by num into the ' +
          "per-unit price Poster's `sum` actually wants. Alternative to sum, not an extra field.",
      ),
    packing: positiveInt.optional().describe('Pack ID (see poster_storage_get_packs).'),
    tax_id: positiveInt.optional().describe('Tax ID to apply to this line.'),
  })
  .refine((line) => (line.sum === undefined) !== (line.total_cost === undefined), {
    message: 'Provide exactly one of sum (price per unit) or total_cost (whole-line cost).',
  });

/**
 * Poster's write-off lines carry no price at all -- it values the waste itself from the stock's
 * own cost. An earlier version of this schema had a required `sum` field described as the line
 * total; it was neither of those things and is gone rather than renamed.
 */
const writeOffIngredient = z.object({
  id: positiveInt.describe('Ingredient, product, dish, prepack, or product-modifier ID.'),
  type: entityTypeSchema(
    WRITE_OFF_LINE_TYPE,
    'The only write enum that numbers all five kinds separately -- 1 here means product only, unlike on a supply or transfer line.',
  ),
  weight: z.coerce.number().positive().describe('Quantity written off.'),
  packing: positiveInt.optional().describe('Pack ID (see poster_storage_get_packs).'),
  reason: z
    .string()
    .max(2000)
    .optional()
    .describe('Free-text reason for this line only; overrides the record-level comment.'),
});

type WriteOffLine = z.infer<typeof writeOffIngredient>;

const writeOffComment = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .optional()
  .describe(
    'Free-text detail of why the stock is written off ("guest birthday", "dropped on the floor"), ' +
      'on top of the reason_id category. Poster has no record-level text field on a write-off, so ' +
      "this is copied into every line's `reason` that does not set its own.",
  );

/**
 * Poster's write-off has no record-level free-text field: a line's `reason` is the only place
 * text goes, so a record-level comment is spread onto every line that carries none of its own.
 */
function toWriteOffLines(lines: readonly WriteOffLine[], comment?: string): WriteOffLine[] {
  return lines.map((line) =>
    comment === undefined || line.reason !== undefined ? line : { ...line, reason: comment },
  );
}

/**
 * The write-off body for create and update alike. `reason_id` goes in the write_off object, where
 * every other record-level field sits, as well as at the top level where this server first sent it:
 * a live dish write-off sent with only the top-level one saved with no reason, which then had to be
 * set by hand in the admin panel. That the write_off placement fixes it is not yet verified, so the
 * top-level key stays too; a key Poster does not read is expected to be ignored.
 */
function buildWriteOffBody(
  writeOff: Record<string, number | string>,
  input: { ingredients: WriteOffLine[]; reason_id?: number; comment?: string },
): Record<string, unknown> {
  return {
    write_off: { ...writeOff, reason_id: input.reason_id },
    ingredient: toWriteOffLines(input.ingredients, input.comment),
    reason_id: input.reason_id,
  };
}

/**
 * Reads a write-off back after Poster accepted it and reports the reason it actually stored, so a
 * dropped reason surfaces in the reply instead of being discovered later in the admin panel. Only
 * runs when a reason_id was asked for. Never throws: the write has already happened, and an error
 * here would read as a failed write and invite a duplicate retry.
 */
async function confirmWriteOffReason(
  result: unknown,
  wasteId: number,
  input: { storage_id: number; reason_id?: number },
  client: PosterClient,
): Promise<unknown> {
  if (input.reason_id === undefined || !Number.isInteger(wasteId) || wasteId <= 0) return result;
  const unconfirmed = {
    response: result,
    warning:
      `Poster accepted the write-off, but its reason could not be confirmed. Check waste ${wasteId} ` +
      'with poster_storage_get_waste before reporting the reason as saved.',
  };

  try {
    const waste = await client.call<{
      storage_id?: unknown;
      reason_id?: unknown;
      reason_name?: unknown;
    }>({ method: 'storage.getWaste', httpMethod: 'GET', query: { waste_id: wasteId } });
    // The id came back from a write; if it does not name a waste on the same storage, it is not
    // the record just written, and nothing it says about a reason can be trusted.
    if (Number(waste?.storage_id) !== input.storage_id) return unconfirmed;

    const savedId = Number(waste.reason_id) > 0 ? Number(waste.reason_id) : null;
    const confirmed = {
      waste_id: wasteId,
      reason_id: savedId,
      reason_name: typeof waste.reason_name === 'string' && savedId ? waste.reason_name : null,
    };
    return savedId === input.reason_id
      ? confirmed
      : {
          ...confirmed,
          warning:
            `Poster did not store reason_id ${input.reason_id}: the write-off was saved with ` +
            `${savedId ? `reason_id ${savedId}` : 'no reason'}. The stock is written off either ` +
            "way; the reason has to be set in Poster's admin panel.",
        };
  } catch {
    return unconfirmed;
  }
}

/** Places the derived per-unit price is rounded to when it comes from a `total_cost`. */
const SUPPLY_UNIT_PRICE_DECIMALS = 4;

interface SupplyLineInput {
  id: number;
  type: number;
  num: number;
  sum?: number;
  total_cost?: number;
  packing?: number;
  tax_id?: number;
}

/**
 * Normalizes one supply line into the body Poster wants: `total_cost` becomes a per-unit `sum`,
 * rounded to SUPPLY_UNIT_PRICE_DECIMALS places -- so a total that doesn't divide evenly by `num`
 * can land a fraction of a cent away from the original once Poster multiplies back out.
 */
function toSupplyLine(line: SupplyLineInput): Record<string, number | undefined> {
  const { total_cost: totalCost, ...rest } = line;
  const factor = 10 ** SUPPLY_UNIT_PRICE_DECIMALS;
  const sum =
    line.sum ??
    (totalCost === undefined ? 0 : Math.round((totalCost / line.num) * factor) / factor);
  return { ...rest, sum };
}

const movingIngredient = z.object({
  id: positiveInt.describe('Ingredient, product, or product-modifier ID.'),
  type: entityTypeSchema(MOVING_LINE_TYPE, 'Unlike a supply line, 1 here also covers a prepack.'),
  num: z.coerce.number().positive().describe('Quantity transferred.'),
  sum: z.coerce.number().nonnegative().describe('Cost per unit, in major currency units.'),
  packing: positiveInt.optional().describe('Pack ID (see poster_storage_get_packs).'),
  reason: z.string().max(2000).optional().describe('Comment for this line.'),
});

const manufactureProduct = z.object({
  id: positiveInt.describe('Dish or semi-finished product ID.'),
  type: entityTypeSchema(
    MANUFACTURE_PRODUCT_TYPE,
    'Beware: the tech-card enum on poster_menu_create_dish numbers these differently (there 2 = prepack).',
  ),
  num: z.coerce.number().positive().describe('Count produced, in pieces or kilograms.'),
});

/**
 * Annotates rows of a read response that carry Poster's read-side `type` with the write-side type
 * they correspond to, so a read-modify-write round trip does not have to re-derive a mapping
 * Poster gives no hint about (its read `type` numbers an ingredient 10; every write enum wants 4).
 * Poster's own `type` is preserved untouched and the added keys are clearly derived.
 *
 * A kind the target enum cannot express yields null plus a note, never a fallback number: a
 * plausible wrong type would post silently and corrupt the record. Which kinds those are depends
 * on the target -- a supply line cannot hold a prepack, while a write-off line can hold all five.
 */
function annotateReadTypes(
  rows: readonly unknown[],
  target: PosterEnum,
  writeTypeKey: string,
): unknown[] {
  return rows.map((row) => {
    if (typeof row !== 'object' || row === null) return row;
    const raw = row as { type?: unknown };
    const translation = translateEntityType(READ_ENTITY_TYPE, target, Number(raw.type));

    return translation.ok
      ? { ...raw, entity_kind: translation.kind, [writeTypeKey]: translation.value }
      : {
          ...raw,
          // A prepack decodes fine and only fails to fit some targets, so the kind is still known
          // and worth reporting even where no write type can be offered.
          entity_kind: translation.kind ?? null,
          [writeTypeKey]: null,
          [`${writeTypeKey}_note`]: translation.message,
        };
  });
}

/** Applies `annotateReadTypes` to one array-valued field of an object response, if present. */
function annotateResponseField(
  result: unknown,
  field: string,
  target: PosterEnum,
  writeTypeKey: string,
): unknown {
  if (typeof result !== 'object' || result === null) return result;
  const body = result as Record<string, unknown>;
  const rows = body[field];
  if (!Array.isArray(rows)) return result;
  return { ...body, [field]: annotateReadTypes(rows as unknown[], target, writeTypeKey) };
}

/**
 * Butchery lines. Unlike every older storage write, these endpoints are REST paths taking a
 * camelCase body, so the snake_case parameters this repo exposes are translated in buildRequest.
 */
const butcheryFromIngredient = z.object({
  ingredient_id: positiveInt.describe(
    'Ingredient being broken down (poster_menu_get_ingredients).',
  ),
  storage_id: positiveInt.describe('Storage the ingredient is deducted from.'),
  count: z.coerce.number().positive().describe('Quantity consumed, in the ingredient unit.'),
});

const butcheryToIngredient = z.object({
  ingredient_id: positiveInt.describe('Resulting ingredient (poster_menu_get_ingredients).'),
  storage_id: positiveInt.describe('Storage the resulting ingredient is added to.'),
  count: z.coerce.number().positive().describe('Quantity produced, in the ingredient unit.'),
  selfprice_percent: z.coerce
    .number()
    .min(0)
    .max(100)
    .describe(
      'Share of the source cost this result carries, in percent -- how the input cost is split ' +
        'across the outputs. Must total exactly 100 across all result lines.',
    ),
});

/** Poster answers 422/221 unless the cost shares total exactly 100, so it is checked before the write. */
function sharesTotal100(lines: readonly { selfprice_percent: number }[]): boolean {
  const total = lines.reduce((sum, line) => sum + line.selfprice_percent, 0);
  return Math.abs(total - 100) < 1e-9;
}

const butcheryResults = butcheryToIngredient.array().min(1).max(200).refine(sharesTotal100, {
  message: 'selfprice_percent must total exactly 100 across all result lines.',
});

interface ButcheryLineInput {
  ingredient_id: number;
  storage_id: number;
  count: number;
}

function toButcheryLine(line: ButcheryLineInput): Record<string, number> {
  return { ingredientId: line.ingredient_id, storageId: line.storage_id, count: line.count };
}

function toButcheryResult(
  line: ButcheryLineInput & { selfprice_percent: number },
): Record<string, number> {
  return { ...toButcheryLine(line), selfpricePercent: line.selfprice_percent };
}

function butcheryBody(input: {
  date: string;
  comment?: string;
  from_ingredients: ButcheryLineInput[];
  to_ingredients: (ButcheryLineInput & { selfprice_percent: number })[];
}): Record<string, unknown> {
  return {
    date: input.date,
    comment: input.comment,
    fromIngredients: input.from_ingredients.map(toButcheryLine),
    toIngredients: input.to_ingredients.map(toButcheryResult),
  };
}

interface RawSupply {
  supply_id?: unknown;
  storage_id?: unknown;
  supplier_id?: unknown;
  date?: unknown;
  supply_sum?: unknown;
  supply_sum_netto?: unknown;
  supply_comment?: unknown;
  storage_name?: unknown;
  supplier_name?: unknown;
  delete?: unknown;
  account_id?: unknown;
}

export const storageTools = [
  defineTool({
    name: 'poster_storage_get_leftovers',
    title: 'Get inventory leftovers',
    description:
      'Retrieves current stock levels for ingredients, products, and semi-finished goods across ' +
      "storages. Mind the `type` filter's enum: it is specific to this endpoint (it follows the " +
      "live API, not Poster's docs) and differs from other storage endpoints beyond 1 = " +
      'ingredient / 2 = product, so do not carry a type value over from another storage tool. ' +
      'Omit it unless the question names a kind; for one item, filter the rows by name. ' +
      'storage_ingredient_sum and prime_cost are in minor currency units (kopecks).',
    kind: 'read',
    posterMethod: 'storage.getStorageLeftovers',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional().describe('Only return stock in this storage.'),
      type: entityTypeSchema(LEFTOVERS_FILTER_TYPE, 'Omit for all kinds.').optional(),
      category_id: positiveInt.optional().describe('Only return stock in this category.'),
      zero_leftovers: z.boolean().optional().describe('Include items with zero stock.'),
    },
    buildRequest: (input) => ({
      query: {
        storage_id: input.storage_id,
        type: input.type,
        category_id: input.category_id,
        zero_leftovers: input.zero_leftovers,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_report_movement',
    title: 'Ingredient movement report (Рух інгредієнтів)',
    description:
      'The stock movement report for a date range: one row per ingredient with start (opening ' +
      'balance), income (everything supplied in), write_offs (everything consumed out), and end ' +
      '(closing balance), plus cost_start/cost_end, the average food cost at each end of the ' +
      'period. This is the reconciliation view poster_storage_get_leftovers cannot give -- ' +
      'leftovers is a single snapshot of stock right now, whereas this explains how a balance got ' +
      'where it is, so start + income - write_offs should equal end and a row where it does not is ' +
      'worth investigating. Despite the ingredient_id/ingredient_name field names, rows describe ' +
      'whichever kind the `type` filter selects, not only ingredients. Mind that filter: its enum ' +
      `is ${describeEntityEnum(REPORT_MOVEMENT_FILTER_TYPE)}, which differs from ` +
      `poster_storage_get_leftovers' filter (${describeEntityEnum(LEFTOVERS_FILTER_TYPE)}) for the ` +
      'same parameter name -- never carry a type value between the two. cost_start/cost_end are ' +
      "per unit and, per Poster's docs, already in MAJOR currency units (its example shows 13.63), " +
      'unlike the minor-unit cost fields on poster_storage_get_write_offs; nothing is converted ' +
      'here either way. Doc-derived, not live-verified -- check the first real result against ' +
      "Poster's admin UI.",
    kind: 'read',
    posterMethod: 'storage.getReportMovement',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      storage_id: positiveInt.optional().describe('Only report on this storage. Omit for all.'),
      type: entityTypeSchema(
        REPORT_MOVEMENT_FILTER_TYPE,
        'Omit for all kinds. NOT the same numbering as the leftovers filter.',
      ).optional(),
    },
    // Poster wants camelCase dateFrom/dateTo but snake_case storage_id, as on the write-offs list.
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        storage_id: input.storage_id,
        type: input.type,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_inventory_ingredients',
    title: 'Get an inventory check',
    description: 'Retrieves an ingredient inventory check by storage ID or inventory check ID.',
    kind: 'read',
    posterMethod: 'storage.getInventoryIngredients',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional(),
      inventory_id: positiveInt.optional(),
    },
    buildRequest: (input) => ({
      query: { storage_id: input.storage_id, inventory_id: input.inventory_id },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_inventories',
    title: 'List inventory checks (history)',
    description:
      'Lists the inventory-check history for one storage: inventory_id, period ' +
      '(date_start/date_end), date_inventory, total sum, and inventory_status. Use ' +
      'poster_storage_get_inventory_ingredients with an inventory_id from here for the ' +
      'per-ingredient detail (estimated vs actual, differences). sum/sum_netto appear to be in ' +
      "minor currency units per Poster's response examples, not live-verified. Note: Poster's " +
      'public API cannot CREATE or submit an inventory check (enter counted amounts) -- that is ' +
      'admin-UI only; this and the ingredients tool are read-only views over checks made there.',
    kind: 'read',
    posterMethod: 'storage.getStorageInventories',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.describe('Storage to list inventory checks for.'),
    },
    buildRequest: (input) => ({ query: { storage_id: input.storage_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_supplies',
    title: 'List stock supplies (Постачання)',
    description:
      'Lists stock supply deliveries in a date range, for drafting a supplier payment report. ' +
      'dateFrom/dateTo are in YYYYMMDD format, both optional -- omitting both returns every ' +
      'supply on the account (Poster\'s own "all time" default), which can be large, so prefer ' +
      'passing at least dateFrom. storage_id and account_id filter client-side after fetching -- ' +
      "Poster's storage.getSupplies has no server-side filter for either. account_id is the " +
      "account holder's own payer/settlement account the supply is billed against (an account can " +
      'have more than one, e.g. separate accounts per legal entity) -- see ' +
      'poster_finance_get_accounts for account_id/name pairs; it is NOT a payment-completion flag ' +
      "(a supply can carry an account_id and still be entirely unpaid). Deleted supplies (Poster's " +
      'own soft-delete flag) are always excluded. supplier_name and storage_name come straight ' +
      "from Poster's response -- storage.getSupplies already embeds them, so no extra lookup is " +
      'made (poster_storage_get_suppliers exists for reconciliation/contact lookups, not for ' +
      'joining here). sum/sum_netto are supply_sum/supply_sum_netto converted from minor currency ' +
      "units (cents, per Poster's docs) to major units by dividing by 100 -- this conversion is " +
      "based on Poster's documentation, not yet live-verified against a real account (Poster's " +
      'own docs show the single-supply detail endpoint returning the same amount already in ' +
      "major units, one endpoint's worth of drift ahead of this one), so sanity-check the first " +
      "real result's totals against Poster's admin UI before trusting this for a payment report. " +
      'debt_sum and payment_status are derived, not Poster fields: every finance.getTransactions ' +
      'expenditure linked to a supply via the documented binding_type=12 ("supply") / ' +
      'binding_id=<supply_id> pairing is summed (a supply can be settled through more than one ' +
      'partial payment) and subtracted from supply_sum to get debt_sum (floored at 0); ' +
      'payment_status is "paid" when debt_sum is ~0, "partially_paid" when some but not all of ' +
      'supply_sum has been paid, "unpaid" when nothing has, and "unknown" -- with debt_sum absent ' +
      '-- only if that finance.getTransactions cross-check itself fails, in which case unpaid_only ' +
      'is NOT applied (an uncertain result is returned in full rather than silently hidden). Set ' +
      'unpaid_only=true to filter to debt_sum > 0 directly. No storage/account-to-legal-entity ' +
      'grouping is done here -- that grouping/ordering logic belongs in the caller. (An internal ' +
      'admin-panel endpoint, /listings/calculations_supplies/data, exposes a similar report with a ' +
      'server-computed debt_sum, but it requires a logged-in admin session cookie -- confirmed by ' +
      "probing it, it rejects this server's API token outright -- so it is deliberately not used " +
      'here; this tool computes debt_sum itself from the public, token-authenticated API instead.)',
    kind: 'read',
    posterMethod: 'storage.getSupplies',
    httpMethod: 'GET',
    inputSchema: {
      dateFrom: dateYmdCompact.optional().describe('Start date, YYYYMMDD, inclusive.'),
      dateTo: dateYmdCompact.optional().describe('End date, YYYYMMDD, inclusive.'),
      storage_id: positiveInt
        .array()
        .min(1)
        .optional()
        .describe('Only return supplies to these storages. Filtered client-side.'),
      account_id: positiveInt
        .array()
        .min(1)
        .optional()
        .describe(
          'Only return supplies billed against these payer accounts. Filtered client-side.',
        ),
      unpaid_only: z
        .boolean()
        .optional()
        .describe('Only return supplies with an outstanding debt_sum > 0.'),
    },
    buildRequest: (input) => ({
      query: { dateFrom: input.dateFrom, dateTo: input.dateTo },
    }),
    transformResponse: async (result, input, client) => {
      const rawList = Array.isArray(result) ? (result as RawSupply[]) : [];
      const storageIds = input.storage_id ? new Set(input.storage_id) : undefined;
      const accountIds = input.account_id ? new Set(input.account_id) : undefined;

      const filtered = rawList.filter((s) => {
        if (s.delete === '1') return false;
        if (storageIds && !storageIds.has(Number(s.storage_id))) return false;
        if (accountIds && !accountIds.has(Number(s.account_id))) return false;
        return true;
      });

      const paid = await resolvePaidAmounts(
        filtered.map((s) => ({ supply_id: Number(s.supply_id), date: String(s.date) })),
        client,
      );

      const mapped = filtered.map((s) => {
        const supplyId = Number(s.supply_id);
        const settlement = deriveSettlement(
          toMajorUnits(s.supply_sum) ?? 0,
          paid.bySupplyId.get(supplyId) ?? 0,
          paid.failed,
        );

        return {
          supply_id: supplyId,
          date: String(s.date),
          supplier_id: Number(s.supplier_id),
          supplier_name: s.supplier_name,
          storage_id: Number(s.storage_id),
          storage_name: s.storage_name,
          account_id: s.account_id ? Number(s.account_id) : undefined,
          sum: toMajorUnits(s.supply_sum),
          sum_netto: toMajorUnits(s.supply_sum_netto),
          comment: s.supply_comment,
          ...settlement,
        };
      });

      return input.unpaid_only ? mapped.filter(unpaidOnlyKeeps) : mapped;
    },
  }),

  defineTool({
    name: 'poster_storage_get_supply',
    title: 'Get a stock supply (contents)',
    description:
      'Retrieves one supply by ID, broken down per line: ingredient_id/product_id, ' +
      'supply_ingredient_num (quantity), supply_ingredient_sum, ingredient_name, ingredient_unit, ' +
      'pack_id, and tax_id -- the detail poster_storage_get_supplies (a list of headers only) ' +
      'does not carry, and the way to read the current lines before rewriting them with ' +
      'poster_storage_update_supply. Lines with ing_delete="1" are soft-deleted in Poster. ' +
      'in_inventory="1" means the supply already falls inside a completed inventory check. The ' +
      'per-line `type` Poster returns is a DIFFERENT enum from the one create/update_supply take: ' +
      `read types are ${describeEntityEnum(READ_ENTITY_TYPE)}, while a supply line is written as ` +
      `${describeEntityEnum(SUPPLY_LINE_TYPE)}. Posting a read type straight back would be wrong ` +
      '-- an ingredient reads as 10 but writes as 4 -- so each line here is annotated with two ' +
      'derived fields (not Poster fields): entity_kind, the plain-language kind, and ' +
      'supply_line_type, the value poster_storage_update_supply wants for that same line. ' +
      'supply_line_type is null with supply_line_type_note explaining why when the kind cannot be ' +
      'expressed as a supply line at all (a prepack) or the read type is unrecognized; treat null ' +
      'as "do not guess" rather than as zero. Poster\'s own type is left untouched alongside them. ' +
      'Separately, supply_sum appears already in major currency units in this endpoint (unlike ' +
      'storage.getSupplies, which documents minor units and is divided by 100 there), so nothing ' +
      "is converted. All of this is doc-derived, not live-verified: check the first real result's " +
      "totals and types against Poster's admin UI.",
    kind: 'read',
    posterMethod: 'storage.getSupply',
    httpMethod: 'GET',
    inputSchema: {
      supply_id: positiveInt.describe('Supply ID (from poster_storage_get_supplies).'),
    },
    buildRequest: (input) => ({ query: { supply_id: input.supply_id } }),
    transformResponse: (result) =>
      annotateResponseField(result, 'ingredients', SUPPLY_LINE_TYPE, 'supply_line_type'),
  }),

  defineTool({
    name: 'poster_storage_get_supply_ingredients',
    title: "Get a supply's lines only",
    description:
      'Retrieves just the line items of one supply: ingredient_id, supply_ingredient_num ' +
      '(quantity), supply_ingredient_sum, supply_ingredient_sum_netto (only when the account has ' +
      '"Calculate cost and net profit" enabled), ingredient_name, ingredient_unit (kg/p/l) and ' +
      'tax_id. A narrower sibling of poster_storage_get_supply, which returns the same lines plus ' +
      'the supply header (supplier, storage, date, totals) and annotates each line with the write ' +
      'type needed to edit it -- prefer that one for a read-modify-write round trip, and this one ' +
      'only when the header is genuinely not wanted. It carries no `type` field at all, so no ' +
      'enum translation applies. WATCH THE UNITS: Poster documents supply_ingredient_sum here as ' +
      'MINOR currency units (cents -- its example shows "15000" for a 150.00 line), while ' +
      "poster_storage_get_supply's docs show the identically named field on the same supply as " +
      '"150.00", i.e. major units. Both cannot be right; nothing is converted in either tool, so ' +
      "compare one real supply's lines against Poster's admin UI before doing arithmetic on these " +
      'numbers, and do not assume the two tools agree.',
    kind: 'read',
    posterMethod: 'storage.getSupplyIngredients',
    httpMethod: 'GET',
    inputSchema: {
      supply_id: positiveInt.describe('Supply ID (from poster_storage_get_supplies).'),
    },
    buildRequest: (input) => ({ query: { supply_id: input.supply_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_suppliers',
    title: 'List suppliers',
    description:
      'Lists suppliers on the account: supplier_id, supplier_name, supplier_phone, ' +
      'supplier_adress (Poster spells it with one "d"), supplier_comment, supplier_code (EDRPOU) ' +
      'and supplier_tin. The source of the supplier_id that poster_storage_create_supply and ' +
      'poster_storage_update_supply require, and for resolving who to contact when reconciling a ' +
      'payment report drafted from poster_storage_get_supplies. Entries with delete="1" are ' +
      'soft-deleted in Poster and are returned here as-is, unfiltered.',
    kind: 'read',
    posterMethod: 'storage.getSuppliers',
    httpMethod: 'GET',
    inputSchema: {
      id_1c: z
        .boolean()
        .optional()
        .describe("Also return each supplier's 1C accounting ID. Sent to Poster as id_1c."),
    },
    buildRequest: (input) => ({ query: { id_1c: input.id_1c } }),
  }),

  defineTool({
    name: 'poster_storage_create_supplier',
    title: 'Create a supplier',
    description:
      'Creates a supplier, returning the new supplier_id for use in ' +
      'poster_storage_create_supply. Only supplier_name is required. Note what Poster does NOT ' +
      'offer here: there is no updateSupplier and no deleteSupplier in the public Web API (the ' +
      'storage namespace ships getSuppliers and createSupplier and nothing else for suppliers), ' +
      'so a typo in a name, a changed phone number, or retiring a supplier is admin-UI-only work ' +
      '-- do not create a second supplier as a way to "edit" the first, it will split that ' +
      "supplier's supply history in two. Poster's docs type phone/code/tin as integers, but its " +
      'own getSuppliers returns them as strings and real numbers carry a leading "+", so they are ' +
      'accepted as strings here and passed through unchanged. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createSupplier',
    httpMethod: 'POST',
    inputSchema: {
      supplier_name: z.string().min(1).max(255).describe('Supplier name.'),
      supplier_address: z.string().max(500).optional().describe('Postal address.'),
      supplier_phone: z.string().min(1).max(32).optional().describe('Phone number.'),
      supplier_code: z.string().max(32).optional().describe('EDRPOU registration code.'),
      supplier_tin: z.string().max(32).optional().describe('Taxpayer identification number.'),
      supplier_comment: z.string().max(2000).optional().describe('Comment about the supplier.'),
    },
    // Poster's own body key is the misspelled supplier_adress (one "d"); the parameter is exposed
    // spelled correctly here so callers aren't required to reproduce the typo.
    buildRequest: (input) => ({
      body: {
        supplier_name: input.supplier_name,
        supplier_adress: input.supplier_address,
        supplier_phone: input.supplier_phone,
        supplier_code: input.supplier_code,
        supplier_tin: input.supplier_tin,
        supplier_comment: input.supplier_comment,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_write_offs',
    title: 'List stock write-offs (Списання)',
    description:
      'Lists ingredient-level write-off rows in a date range -- one row per ingredient consumed, ' +
      'across every mechanism that consumes stock. Its `type` is an OPERATION type, not an entity ' +
      `type: ${describeValueEnum(WRITE_OFF_OPERATION_TYPE)}. So this covers manual write-offs ` +
      'made via poster_storage_create_write_off as well as rows Poster generates itself for stock ' +
      'transfers. For the manual write-offs alone, grouped as documents with a reason and their ' +
      'own totals, use poster_storage_get_wastes instead; this tool is the flat ingredient view. ' +
      "cost/cost_netto are in minor currency units (e.g. cents), per Poster's docs, and are not " +
      "converted here (unlike poster_storage_get_supplies' sum/sum_netto, which are).",
    kind: 'read',
    posterMethod: 'storage.getIngredientWriteOff',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      storage_id: positiveInt.optional().describe('Only return write-offs from this storage.'),
      ingredient_id: positiveInt.optional().describe('Only return write-offs of this ingredient.'),
    },
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        storage_id: input.storage_id,
        ingredient_id: input.ingredient_id,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_wastes',
    title: 'List manual wastes (documents)',
    description:
      'Lists MANUAL waste documents in a date range -- one entry per waste record, with ' +
      'waste_id, date, storage_id, the user who made it, reason_id and reason_name, and ' +
      'total_sum (plus total_sum_netto when the account has "Calculate cost and net profit" ' +
      'enabled). This is the document-level view of the same events poster_storage_get_write_offs ' +
      'reports one-row-per-ingredient, and unlike that tool it covers manual wastes only -- ' +
      'transfer-generated rows do not appear. Use poster_storage_get_waste with a waste_id from ' +
      "here for the items and ingredients inside one. Poster does not state total_sum's unit: " +
      'the per-ingredient `cost` on the detail endpoint is documented in minor units (cents), so ' +
      'total_sum is probably minor too, but that is an inference and nothing is converted here -- ' +
      "check one record against Poster's admin UI before using these totals in a report. Set " +
      'include_deleted to also return removed wastes, which adds a delete flag to each entry.',
    kind: 'read',
    posterMethod: 'storage.getWastes',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      include_deleted: z
        .boolean()
        .optional()
        .describe('Also return removed wastes, each carrying a delete flag.'),
    },
    // Poster spells this flag `1c_id` (a 1C-integration leftover) and wants the literal true; the
    // parameter is exposed by what it actually does, since the Poster name starts with a digit and
    // says nothing about deletion.
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        '1c_id': input.include_deleted ? true : undefined,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_waste',
    title: 'Get a manual waste (contents)',
    description:
      'Retrieves one manual waste document by ID, including what was wasted. Each entry in ' +
      '`elements` is a sold-unit-level item (product_id, modificator_id, count) with its own ' +
      '`ingredients` array giving ingredient_id, weight, unit and cost -- so a wasted dish shows ' +
      'both the dish and the ingredients it consumed. Per-ingredient `cost` is the total for that ' +
      'line in minor currency units (cents), NOT a unit cost: divide cost by weight for food ' +
      "cost. Nothing is converted here. Each element's `type` is Poster's read-side enum " +
      `(${describeEntityEnum(READ_ENTITY_TYPE)}), which is NOT the enum ` +
      'poster_storage_create_write_off takes, so every element is annotated with two derived ' +
      'fields (not Poster fields): entity_kind, and write_off_line_type, the value the write-off ' +
      'tools want for that same item. A write-off line can express all five kinds, so unlike on ' +
      'poster_storage_get_supply the translation should always succeed; if it ever does not, ' +
      'write_off_line_type is null with a note rather than a guessed number.',
    kind: 'read',
    posterMethod: 'storage.getWaste',
    httpMethod: 'GET',
    inputSchema: {
      waste_id: positiveInt.describe('Manual waste ID (from poster_storage_get_wastes).'),
    },
    buildRequest: (input) => ({ query: { waste_id: input.waste_id } }),
    transformResponse: (result) =>
      annotateResponseField(result, 'elements', WRITE_OFF_LINE_TYPE, 'write_off_line_type'),
  }),

  defineTool({
    name: 'poster_storage_get_storages',
    title: 'List storages',
    description:
      'Lists storage locations (storage_id, name, address) -- the source for the storage_id every ' +
      'other storage tool filters by. Entries with delete="1" are soft-deleted in Poster.',
    kind: 'read',
    posterMethod: 'storage.getStorages',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_storage_get_storage',
    title: 'Get a storage',
    description:
      'Retrieves one storage location by ID: storage_name, storage_adress (Poster spells it with ' +
      'one "d"), and the delete flag ("1" = soft-deleted in Poster). Use ' +
      'poster_storage_get_storages to list them all.',
    kind: 'read',
    posterMethod: 'storage.getStorage',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.describe('Storage ID (from poster_storage_get_storages).'),
    },
    buildRequest: (input) => ({ query: { storage_id: input.storage_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_waste_reasons',
    title: 'List waste reasons',
    description:
      'Lists the waste/write-off reasons configured on the account (reason_id, name) -- the source ' +
      'of the reason_id that poster_storage_create_write_off and poster_storage_update_write_off ' +
      'accept. Without this there is no way to discover a valid reason_id short of reading it off ' +
      "Poster's admin UI. Read-only: the public API cannot create or edit reasons.",
    kind: 'read',
    posterMethod: 'storage.getWasteReasons',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_storage_get_packs',
    title: 'List packs',
    description:
      'Lists packaging units (pack_id, name, unit of kg/p/l, count) -- the source of the pack_id ' +
      'that the optional `packing` field on supply, transfer, and write-off lines takes. Those ' +
      `tools accept a packing ID but had no way to discover one before this. \`type\` is ` +
      `${describeValueEnum(PACK_TYPE)}.`,
    kind: 'read',
    posterMethod: 'storage.getPacks',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_storage_get_pack',
    title: 'Get a pack',
    description:
      'Retrieves one packaging unit by ID (name, unit, count, type). Same fields as the ' +
      `poster_storage_get_packs list entry; \`type\` is ${describeValueEnum(PACK_TYPE)}.`,
    kind: 'read',
    posterMethod: 'storage.getPack',
    httpMethod: 'GET',
    inputSchema: {
      pack_id: positiveInt.describe('Pack ID (from poster_storage_get_packs).'),
    },
    buildRequest: (input) => ({ query: { pack_id: input.pack_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_moves',
    title: 'List stock transfers (Переміщення)',
    description:
      'Lists transfers of stock between storages in a date range: from/to storage, user, date, and ' +
      "total sum (in major currency units per Poster's docs). Use poster_storage_get_move for the " +
      'per-ingredient contents of one transfer.',
    kind: 'read',
    posterMethod: 'storage.getMoves',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
    },
    // Poster wants camelCase dateFrom/dateTo here, like the write-offs list above.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_move',
    title: 'Get a stock transfer (contents)',
    description:
      'Retrieves one stock transfer by ID, including its per-ingredient contents (ingredient_id, ' +
      'count, cost).',
    kind: 'read',
    posterMethod: 'storage.getMove',
    httpMethod: 'GET',
    inputSchema: {
      move_id: positiveInt.describe('Transfer ID (moving_id from poster_storage_get_moves).'),
    },
    buildRequest: (input) => ({ query: { move_id: input.move_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_manufactures',
    title: 'List manufactures (production batches)',
    description:
      'Lists production batches of dishes and semi-finished products: storage, date, total sum ' +
      "(major currency units per Poster's docs), and the dishes/prepacks produced with counts.",
    kind: 'read',
    posterMethod: 'storage.getManufactures',
    httpMethod: 'GET',
    inputSchema: {
      num: positiveInt.optional().describe('Page size. Omit to return all manufactures.'),
      offset: z.coerce.number().int().min(0).optional().describe('Number of manufactures to skip.'),
    },
    buildRequest: (input) => ({ query: { num: input.num, offset: input.offset } }),
  }),

  defineTool({
    name: 'poster_storage_get_manufacture',
    title: 'Get a manufacture (production batch)',
    description: 'Retrieves one production batch by ID, including the products made and counts.',
    kind: 'read',
    posterMethod: 'storage.getManufacture',
    httpMethod: 'GET',
    inputSchema: {
      manufacture_id: positiveInt.describe(
        'Manufacture ID (from poster_storage_get_manufactures).',
      ),
    },
    buildRequest: (input) => ({ query: { manufacture_id: input.manufacture_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_manufactures_write_offs',
    title: 'Manufacture wastes (what production consumed)',
    description:
      'Lists production batches in a date range together with the stock each one CONSUMED -- the ' +
      'half poster_storage_get_manufactures does not report. Each data entry is a manufacture ' +
      '(manufacture_id, storage_id, date) holding `products` made, and every product holds its own ' +
      '`write_offs` array of the ingredients/prepacks burned to make it (ingredient_id, weight). ' +
      'Use it to check theoretical consumption against poster_storage_get_write_offs, or to see ' +
      'what a batch would return to stock before deleting it with ' +
      'poster_storage_delete_manufacture. Two DIFFERENT `type` enums are nested one inside the ' +
      `other here: on a product it is ${describeEntityEnum(MANUFACTURE_PRODUCT_TYPE)}, and on a ` +
      `write_offs row it is ${describeEntityEnum(TECH_CARD_ELEMENT_TYPE)} -- so 1 and 2 both flip ` +
      'meaning between the two levels of the same response. Neither is a read-side entity type, ' +
      'so nothing is annotated. Both dates are REQUIRED and use "YYYY-MM-DD" -- not the YYYYMMDD ' +
      'every other storage list tool takes. Response is paginated (count, page{per_page,page,' +
      "count}, data), defaulting to 100 per page, max 1000. per_page is Poster's own spelling " +
      'here, unlike the camelCase dates elsewhere in this namespace. Poster does not state the ' +
      'unit of the per-product sum/sum_netto and nothing is converted; sum_netto only appears when ' +
      'the account has "Calculate cost and net profit" enabled.',
    kind: 'read',
    posterMethod: 'storage.getManufacturesWriteOffs',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmd.describe('Start date, YYYY-MM-DD. Required by Poster.'),
      date_to: dateYmd.describe('End date, YYYY-MM-DD. Required by Poster.'),
      per_page: perPage.describe('Batches per page, 1-1000. Poster defaults to 100.'),
      page: page.describe('Page number, 1-based. Poster defaults to 1.'),
    },
    buildRequest: (input) => ({
      query: {
        date_from: input.date_from,
        date_to: input.date_to,
        per_page: input.per_page,
        page: input.page,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_pack',
    title: 'Create a pack',
    description:
      'Creates a packaging unit (e.g. a 0.5 kg box), returning the new pack_id for the optional ' +
      '`packing` field on supply, transfer and write-off lines. `count` is how much of `unit` one ' +
      'pack holds, so unit="kg" with count=0.5 means each pack is half a kilogram; a line then ' +
      'passes its quantity in PACKS rather than in the base unit. Check ' +
      'poster_storage_get_packs first -- packs are account-wide and duplicating an existing one ' +
      'splits future lines across two IDs for the same physical packaging. Poster offers no ' +
      'updatePack or deletePack in the public API, so a wrong name or count is admin-UI-only work ' +
      'to correct. Carries no price and moves no stock. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createPack',
    httpMethod: 'POST',
    inputSchema: {
      name: z.string().min(1).max(255).describe('Pack name, e.g. "Ящик".'),
      unit: z
        .enum(['kg', 'p', 'l'])
        .describe('Base unit the count is measured in: kg = kilograms, p = pieces, l = litres.'),
      count: z.coerce
        .number()
        .positive()
        .describe('How much of `unit` one pack holds, e.g. 0.5 for a half-kilogram box.'),
    },
    buildRequest: (input) => ({
      body: { name: input.name, unit: input.unit, count: input.count },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_moving',
    title: 'Record a stock transfer',
    description:
      'Transfers stock between two storages. Each line needs a type: 1 = product/dish/prepack, ' +
      '4 = ingredient, 5 = product modifier -- note this enum differs from the tech-card type ' +
      'enum. sum is the cost per unit in major currency units. Requires POSTER_ALLOW_WRITE=true. ' +
      'Returns the new transfer ID.',
    kind: 'write',
    posterMethod: 'storage.createMoving',
    httpMethod: 'POST',
    inputSchema: {
      date: dateYmdHis.describe('Transfer date, "YYYY-MM-DD HH:MM:SS".'),
      from_storage_id: positiveInt.describe('Storage the stock leaves.'),
      to_storage_id: positiveInt.describe('Storage the stock arrives at.'),
      comment: z.string().max(2000).optional().describe('Comment for the transfer.'),
      ingredients: movingIngredient.array().min(1).max(200).describe('Lines to transfer.'),
    },
    // Poster's body keys are from_storage/to_storage (no _id suffix), nested under `moving`.
    buildRequest: (input) => ({
      body: {
        moving: {
          date: input.date,
          from_storage: input.from_storage_id,
          to_storage: input.to_storage_id,
          comment: input.comment,
        },
        ingredient: input.ingredients,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_update_moving',
    title: 'Update a stock transfer',
    description:
      'Rewrites an existing transfer: its date, both storages, and full line list. The lines ' +
      'REPLACE the existing ones, so send every line the transfer should end up with -- read the ' +
      'current ones with poster_storage_get_move first. Line enum and per-unit `sum` work exactly ' +
      "as in poster_storage_create_moving. Poster's own docs disagree with themselves on the two " +
      'storage keys here (the parameter table says from_storage_id/to_storage_id, the request ' +
      'example says from_storage/to_storage); the example is followed, matching createMoving. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateMoving',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      moving_id: positiveInt.describe('Transfer ID to update (moving_id from get_moves).'),
      date: dateYmdHis.describe('Transfer date, "YYYY-MM-DD HH:MM:SS".'),
      from_storage_id: positiveInt.describe('Storage the stock leaves.'),
      to_storage_id: positiveInt.describe('Storage the stock arrives at.'),
      comment: z.string().max(2000).optional().describe('Comment for the transfer.'),
      ingredients: movingIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement line list.'),
    },
    buildRequest: (input) => ({
      body: {
        moving: {
          moving_id: input.moving_id,
          date: input.date,
          from_storage: input.from_storage_id,
          to_storage: input.to_storage_id,
          comment: input.comment,
        },
        ingredient: input.ingredients,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_manufacture',
    title: 'Record a manufacture (production batch)',
    description:
      'Records production of dishes and/or semi-finished products into a storage (consuming their ' +
      'tech-card ingredients). type: 1 = semi-finished product, 2 = dish. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new manufacture ID.',
    kind: 'write',
    posterMethod: 'storage.createManufacture',
    httpMethod: 'POST',
    inputSchema: {
      date: dateYmdHis.describe('Manufacture date, "YYYY-MM-DD HH:MM:SS".'),
      storage_id: positiveInt.describe('Storage the produced items go into.'),
      products: manufactureProduct.array().min(1).max(200).describe('Dishes/prepacks produced.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_storage_update_manufacture',
    title: 'Update a manufacture (production batch)',
    description:
      'Rewrites an existing production batch: its date, storage, and full product list. The ' +
      'products REPLACE the existing ones, so send every one the batch should end up with -- read ' +
      'the current ones with poster_storage_get_manufacture first. Changing what was produced also ' +
      'changes which tech-card ingredients were consumed, so this moves stock in both directions; ' +
      'how Poster reconciles that against an already-completed inventory check is not ' +
      'live-verified. type: 1 = semi-finished product, 2 = dish. Unlike the transfer and supply ' +
      'update tools, Poster takes these fields flat rather than nested. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateManufacture',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      manufacture_id: positiveInt.describe(
        'Manufacture ID to update (from poster_storage_get_manufactures).',
      ),
      date: dateYmdHis.describe('Manufacture date, "YYYY-MM-DD HH:MM:SS".'),
      storage_id: positiveInt.describe('Storage the produced items go into.'),
      products: manufactureProduct
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement product list.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_storage_create_supply',
    title: 'Record a stock supply',
    description:
      'Records a supply delivery (adds stock) from a supplier. Each line is priced by Poster ' +
      "per UNIT excluding tax (its `sum`), NOT by line total -- so pass `sum` only when that's " +
      'what you have, and `total_cost` when you are copying a whole-line cost off an invoice ' +
      '(it is divided by num for you, rounded to 4 decimal places). Exactly one of the two is ' +
      'required per line. Line type: 1 = product/dish, 4 = ingredient, 5 = product modifier. ' +
      'account_id is the payer account to bill this supply against (see ' +
      'poster_finance_get_accounts) -- setting it does not record a payment; a supply carrying ' +
      'one can still be entirely unpaid, as poster_storage_get_supplies explains. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new supply ID.',
    kind: 'write',
    posterMethod: 'storage.createSupply',
    httpMethod: 'POST',
    inputSchema: {
      supplier_id: positiveInt.describe('Supplier ID (see poster_storage_get_suppliers).'),
      storage_id: positiveInt.describe('Storage the stock arrives at.'),
      date: dateYmdHis.describe('Supply date, "YYYY-MM-DD HH:MM:SS".'),
      comment: z.string().max(2000).optional().describe('Comment for the supply.'),
      account_id: positiveInt.optional().describe('Payer account to bill the supply against.'),
      ingredients: supplyIngredient.array().min(1).max(200).describe('Lines supplied.'),
    },
    // Poster's body key for the comment is supply_comment, nested under `supply`.
    buildRequest: (input) => ({
      body: {
        supply: {
          supplier_id: input.supplier_id,
          storage_id: input.storage_id,
          date: input.date,
          supply_comment: input.comment,
          account_id: input.account_id,
        },
        ingredient: input.ingredients.map(toSupplyLine),
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_update_supply',
    title: 'Update a stock supply',
    description:
      'Rewrites an existing supply: its supplier, storage, date, and full line list. The lines ' +
      'REPLACE the existing ones (like a tech-card edit), so send every line you want the supply ' +
      'to end up with, not just the changed ones -- fetch the current lines with ' +
      'poster_storage_get_supply first. supplier_id, storage_id, and date are all required by ' +
      'Poster on update even when unchanged. Line pricing works exactly as in ' +
      'poster_storage_create_supply (`sum` is per unit; pass `total_cost` for a whole-line cost). ' +
      'Editing a supply that already falls inside a closed inventory-check period, or one with ' +
      'payments recorded against it, will shift stock and cost figures Poster has already ' +
      'reported on -- neither case is rejected here, and how Poster reconciles it is not ' +
      'live-verified. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateSupply',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      supply_id: positiveInt.describe('Supply ID to update (see poster_storage_get_supplies).'),
      supplier_id: positiveInt.describe('Supplier ID (required by Poster even if unchanged).'),
      storage_id: positiveInt.describe('Storage the stock arrived at.'),
      date: dateYmdHis.describe('Supply date, "YYYY-MM-DD HH:MM:SS".'),
      comment: z.string().max(2000).optional().describe('Comment for the supply.'),
      account_id: positiveInt.optional().describe('Payer account to bill the supply against.'),
      ingredients: supplyIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement line list.'),
    },
    buildRequest: (input) => ({
      body: {
        supply: {
          supply_id: input.supply_id,
          supplier_id: input.supplier_id,
          storage_id: input.storage_id,
          date: input.date,
          supply_comment: input.comment,
          account_id: input.account_id,
        },
        ingredient: input.ingredients.map(toSupplyLine),
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_storage',
    title: 'Create a storage',
    description:
      'Creates a storage location, returning the new storage_id. Only storage_name is required. ' +
      'Note the shape of what Poster offers: there is a createStorage and an updateStorage but no ' +
      'deleteStorage in the public API, so retiring a storage is admin-UI-only work (the delete ' +
      'flag poster_storage_get_storage returns is set there, not here). Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createStorage',
    httpMethod: 'POST',
    inputSchema: {
      storage_name: z.string().min(1).max(255).describe('Storage name.'),
      storage_address: z.string().max(500).optional().describe('Storage address.'),
    },
    // Poster's own body key is the misspelled storage_adress (one "d"), same typo as
    // supplier_adress; the parameter is exposed spelled correctly and translated here.
    buildRequest: (input) => ({
      body: { storage_name: input.storage_name, storage_adress: input.storage_address },
    }),
  }),

  defineTool({
    name: 'poster_storage_update_storage',
    title: 'Update a storage',
    description:
      'Renames a storage or changes its address. Poster takes both fields on every call, so send ' +
      'the name even when only the address changes -- read the current values with ' +
      'poster_storage_get_storage first. Stock is untouched: this edits the location record, not ' +
      'its contents. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateStorage',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      storage_id: positiveInt.describe('Storage ID to update.'),
      storage_name: z.string().min(1).max(255).describe('Storage name.'),
      storage_address: z.string().max(500).optional().describe('Storage address.'),
    },
    buildRequest: (input) => ({
      body: {
        storage_id: input.storage_id,
        storage_name: input.storage_name,
        storage_adress: input.storage_address,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_update_write_off',
    title: 'Update a stock write-off',
    description:
      'Rewrites an existing write-off record: its date (which must fall inside the same ' +
      'inventory-check period the waste was made in -- Poster rejects dates outside it), storage, ' +
      'and full ingredient list (this replaces the lines, like a tech-card edit). Line type enum: ' +
      '1 = product, 2 = dish, 3 = prepack, 4 = ingredient, 5 = product modifier -- broader than ' +
      "create_moving's 1/4/5. Lines carry no price: Poster values the waste itself from the " +
      "stock's own cost, so there is no per-line sum or total to pass (an earlier version of " +
      'this tool wrongly accepted one). The reason is reason_id (the category) plus an optional ' +
      'free-text comment. When reason_id is given, the record is read back and the reply carries ' +
      'the reason_id/reason_name Poster actually stored, with a warning if it is not the one ' +
      'asked for -- report that, not the reason you sent. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateWriteOff',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      write_off_id: positiveInt.describe(
        'Write-off ID to update (see poster_storage_get_write_offs).',
      ),
      storage_id: positiveInt.describe('Storage the waste belongs to.'),
      date: dateYmdHis.describe('Waste date, "YYYY-MM-DD HH:MM:SS", inside its inventory period.'),
      ingredients: writeOffIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement line list.'),
      reason_id: positiveInt
        .optional()
        .describe('Waste reason ID (see poster_storage_get_waste_reasons).'),
      comment: writeOffComment,
    },
    buildRequest: (input) => ({
      body: buildWriteOffBody(
        { id: input.write_off_id, storage_id: input.storage_id, date: input.date },
        input,
      ),
    }),
    transformResponse: (result, input, client) =>
      confirmWriteOffReason(result, input.write_off_id, input, client),
  }),

  defineTool({
    name: 'poster_storage_create_write_off',
    title: 'Record a stock write-off',
    description:
      'Writes off stock as waste/loss. Line type: 1 = product, 2 = dish (tech card), ' +
      '3 = prepack, 4 = ingredient, 5 = product modifier. Lines carry no price -- Poster values ' +
      "the waste itself from the stock's own cost. Deducts stock immediately; " +
      'poster_storage_delete_write_off can remove the record afterwards, but treat this as ' +
      'irreversible in Poster. The reason is two parts: reason_id, the category from ' +
      'poster_storage_get_waste_reasons ("Пригощення", "Псування"), and comment, the free-text ' +
      'detail ("guest birthday"). When reason_id is given, the new record is read back and the ' +
      'reply is {waste_id, reason_id, reason_name} as Poster stored them, with a warning if the ' +
      'reason did not stick -- report that, not the reason you sent. ' +
      'Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.createWriteOff',
    httpMethod: 'POST',
    inputSchema: {
      storage_id: positiveInt.describe('Storage the waste leaves.'),
      date: dateYmdHis.describe('Waste date, "YYYY-MM-DD HH:MM:SS".'),
      ingredients: writeOffIngredient.array().min(1).max(200).describe('Lines written off.'),
      reason_id: positiveInt
        .optional()
        .describe(
          'Waste reason ID, applied to the whole record (see poster_storage_get_waste_reasons).',
        ),
      comment: writeOffComment,
    },
    buildRequest: (input) => ({
      body: buildWriteOffBody({ storage_id: input.storage_id, date: input.date }, input),
    }),
    // Poster answers a create with the new record's id, taken here as its waste_id; that is not
    // live-verified, which is why the read-back also checks the storage before trusting it.
    transformResponse: (result, input, client) =>
      confirmWriteOffReason(result, Number(result), input, client),
  }),

  defineTool({
    name: 'poster_storage_get_butcheries',
    title: 'List butcheries (ingredient reprocessing)',
    description:
      'Lists butchery records in a date range -- Poster\'s "Обробка"/reprocessing document, where ' +
      'one bought ingredient is broken down into several derived ones (a whole salmon into steak ' +
      'and fillet, a carcass into cuts). Each entry has id, date, comment, userId, plus ' +
      'fromIngredients (what was consumed: ingredientId, storageId, name, unit, count, sum, ' +
      'sumNetto) and toIngredients (what came out, the same fields plus selfpricePercent, the ' +
      'share of the input cost that result carries). This is the operation neither ' +
      'poster_storage_create_manufacture (which builds a dish or prepack from a tech card) nor ' +
      'poster_storage_create_write_off (which only removes stock) can express: stock leaves as one ' +
      'ingredient and arrives as several, with the cost split between them. Response is paginated ' +
      'under response.data with response.pagination (total, perPage, currentPage, totalPages). Note ' +
      'the date format: these newer REST endpoints take ISO-8601 with a zone ' +
      '("2024-09-16T11:36Z"), NOT the "YYYY-MM-DD HH:MM:SS" or YYYYMMDD every older storage tool ' +
      'takes. Poster does not state whether sum/sumNetto are minor or major currency units and ' +
      'nothing is converted here -- doc-derived, not live-verified, so check one record against ' +
      "Poster's admin UI before doing arithmetic on those figures.",
    kind: 'read',
    posterMethod: 'storage.getButcheries',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateIso8601
        .optional()
        .describe('Start of the range, ISO-8601, e.g. "2024-09-01T00:00Z".'),
      date_to: dateIso8601
        .optional()
        .describe('End of the range, ISO-8601, e.g. "2024-09-30T23:59Z".'),
      per_page: perPage.describe('Butcheries per page, 1-1000. Poster defaults to 100.'),
      page: page.describe('Page number, 1-based.'),
    },
    // Poster wants camelCase perPage/dateFrom/dateTo on this endpoint; snake_case stays
    // caller-facing, as everywhere else in this repo.
    buildRequest: (input) => ({
      path: 'storage/butcheries',
      query: {
        page: input.page,
        perPage: input.per_page,
        dateFrom: input.date_from,
        dateTo: input.date_to,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_butchery',
    title: 'Get a butchery (ingredient reprocessing)',
    description:
      'Retrieves one butchery record by ID: date, comment, userId, and the full fromIngredients / ' +
      'toIngredients breakdown with per-line count, sum, sumNetto and selfpricePercent. The way to ' +
      'read the current lines before rewriting them with poster_storage_update_butchery, which ' +
      'replaces both lists wholesale. IDs come from poster_storage_get_butcheries. Same ' +
      'unverified sum/sumNetto unit caveat as the list tool.',
    kind: 'read',
    posterMethod: 'storage.getButchery',
    httpMethod: 'GET',
    inputSchema: {
      butchery_id: positiveInt.describe('Butchery ID (from poster_storage_get_butcheries).'),
    },
    buildRequest: (input) => ({ path: `storage/butcheries/${input.butchery_id}` }),
  }),

  defineTool({
    name: 'poster_storage_create_butchery',
    title: 'Record a butchery (ingredient reprocessing)',
    description:
      'Records breaking one or more ingredients down into others: the from_ingredients leave ' +
      'stock and the to_ingredients arrive in it, immediately. Use this rather than a write-off ' +
      'plus a supply -- doing it as two documents loses the cost link between input and outputs, ' +
      'which is exactly what selfprice_percent carries here. selfprice_percent is how the input ' +
      'cost is divided across the results (40/60 for steak and fillet off one salmon) and Poster ' +
      'rejects the whole call unless the shares total exactly 100, so that is checked here first. ' +
      'Each line names its own storage_id, so an input may be pulled from one storage and the ' +
      'results placed in another. `date` is ISO-8601 with a zone ("2024-09-16T11:36Z"), not the ' +
      'format the older storage tools take, and Poster refuses a date outside the currently open ' +
      'inventory period (error 219). Poster also gates this feature by pricing plan (error 512). ' +
      'Returns the created record, including the computed per-line sum/sumNetto. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createButchery',
    httpMethod: 'POST',
    inputSchema: {
      date: dateIso8601.describe('Processing date/time, ISO-8601 with a zone.'),
      comment: z.string().max(2000).optional().describe('Comment for the butchery.'),
      from_ingredients: butcheryFromIngredient
        .array()
        .min(1)
        .max(200)
        .describe('Ingredients consumed by the processing.'),
      to_ingredients: butcheryResults.describe(
        'Ingredients produced. selfprice_percent must total exactly 100 across these lines.',
      ),
    },
    buildRequest: (input) => ({ path: 'storage/butcheries', body: butcheryBody(input) }),
  }),

  defineTool({
    name: 'poster_storage_update_butchery',
    title: 'Update a butchery (ingredient reprocessing)',
    description:
      'Rewrites an existing butchery: its date, comment, and BOTH line lists. The lines REPLACE ' +
      'the existing ones, so send every line the record should end up with, not just the changed ' +
      'ones -- read the current ones with poster_storage_get_butchery first. Because the original ' +
      'lines are reversed and the new ones applied, this moves stock in both directions and ' +
      're-splits the cost; selfprice_percent must still total exactly 100. Same ISO-8601 date and ' +
      'open-inventory-period rules as poster_storage_create_butchery. This is the one storage tool ' +
      'Poster serves over HTTP PUT. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateButchery',
    httpMethod: 'PUT',
    idempotent: true,
    inputSchema: {
      butchery_id: positiveInt.describe(
        'Butchery ID to update (from poster_storage_get_butcheries).',
      ),
      date: dateIso8601.describe('Processing date/time, ISO-8601 with a zone.'),
      comment: z.string().max(2000).optional().describe('Comment for the butchery.'),
      from_ingredients: butcheryFromIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement list of consumed ingredients.'),
      to_ingredients: butcheryResults.describe(
        'The complete replacement list of produced ingredients, shares totalling exactly 100.',
      ),
    },
    buildRequest: (input) => ({
      path: `storage/butcheries/${input.butchery_id}`,
      body: butcheryBody(input),
    }),
  }),

  defineTool({
    name: 'poster_storage_delete_butchery',
    title: 'Delete a butchery (ingredient reprocessing)',
    description:
      'Permanently deletes a butchery record, reversing both halves of what it did: the produced ' +
      'ingredients come back out of stock and the consumed ones go back in. Read it with ' +
      'poster_storage_get_butchery first; there is no undo and no confirmation. If anything the ' +
      'butchery produced has since been sold, written off or reprocessed again, the reversal puts ' +
      'stock into a state Poster has already reported on -- not blocked here, and not ' +
      'live-verified. Poster returns response=true for this method rather than an ID. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.deleteButchery',
    httpMethod: 'DELETE',
    inputSchema: {
      butchery_id: positiveInt.describe(
        'Butchery ID to delete (from poster_storage_get_butcheries).',
      ),
    },
    buildRequest: (input) => ({ path: `storage/butcheries/${input.butchery_id}` }),
  }),

  defineTool({
    name: 'poster_storage_delete_supply',
    title: 'Delete a stock supply',
    description:
      'Permanently deletes a supply delivery, reversing the stock it added. Read it with ' +
      'poster_storage_get_supply first -- this takes no confirmation and there is no undo. Two ' +
      'consequences Poster does not warn about and that are not live-verified here: a supply ' +
      'already inside a completed inventory check (in_inventory="1") backdates a change into a ' +
      'period already reported on, and any finance transaction recorded as paying the supply off ' +
      '(binding_type=12, the pairing poster_storage_get_supplies derives debt_sum from) is a ' +
      'separate ledger record that this does NOT remove -- it will be left pointing at a supply ' +
      'that no longer exists. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.deleteSupply',
    httpMethod: 'POST',
    inputSchema: {
      supply_id: positiveInt.describe('Supply ID to delete (see poster_storage_get_supplies).'),
    },
    buildRequest: (input) => ({ body: { supply_id: input.supply_id } }),
  }),

  defineTool({
    name: 'poster_storage_delete_manufacture',
    title: 'Delete a manufacture (production batch)',
    description:
      'Permanently deletes a production batch, reversing both halves of what it did: the produced ' +
      'dishes/prepacks come back out of stock and their tech-card ingredients go back in. Read it ' +
      'with poster_storage_get_manufacture first; there is no undo. If anything produced by this ' +
      'batch has since been sold or written off, the reversal puts stock into a state Poster has ' +
      'already reported on -- not blocked here, and not live-verified. Note the response shape: ' +
      'Poster returns response=true/false for this method rather than an ID or a success flag, ' +
      'unlike the other storage deletes. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.deleteManufacture',
    httpMethod: 'POST',
    inputSchema: {
      manufacture_id: positiveInt.describe(
        'Manufacture ID to delete (from poster_storage_get_manufactures).',
      ),
    },
    buildRequest: (input) => ({ body: { manufacture_id: input.manufacture_id } }),
  }),

  defineTool({
    name: 'poster_storage_delete_moving',
    title: 'Delete a stock transfer',
    description:
      'Permanently deletes a transfer between storages, returning the stock to the origin storage. ' +
      'Read it with poster_storage_get_move first; there is no undo. Poster also records a ' +
      'transfer as a write-off row (type 4 on poster_storage_get_write_offs) -- delete the ' +
      'transfer here rather than deleting that row with poster_storage_delete_write_off, which ' +
      'would leave the transfer half-removed. Poster returns only success=1 for this method, no ID. ' +
      'Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.deleteMoving',
    httpMethod: 'POST',
    inputSchema: {
      moving_id: positiveInt.describe('Transfer ID to delete (moving_id from get_moves).'),
    },
    buildRequest: (input) => ({ body: { moving_id: input.moving_id } }),
  }),

  defineTool({
    name: 'poster_storage_delete_write_off',
    title: 'Delete a stock write-off',
    description:
      'Permanently deletes a write-off record, returning the written-off stock to the storage. ' +
      'No undo. Covers write-offs Poster recorded itself as well as manual ones (see the `type` ' +
      'field on poster_storage_get_write_offs: 1 = waste, 2 = manual waste, 4 = transfer) -- ' +
      'deleting the write-off half of a stock transfer would leave that transfer inconsistent, so ' +
      'check what you are deleting first; nothing here blocks it. Whether Poster accepts deleting ' +
      'a write-off inside a completed inventory-check period is not verified (updateWriteOff ' +
      'rejects dates outside one, so expect a Poster-side error rather than a silent success). ' +
      'Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.deleteWriteOff',
    httpMethod: 'POST',
    inputSchema: {
      write_off_id: positiveInt.describe(
        'Write-off ID to delete (see poster_storage_get_write_offs).',
      ),
    },
    buildRequest: (input) => ({ body: { write_off_id: input.write_off_id } }),
  }),
];
