import { z } from 'zod';
import { positiveInt, spotIdKey, zeroOrOne } from '../schemas/common.js';
import { TECH_CARD_ELEMENT_TYPE, entityTypeSchema } from '../schemas/posterEnums.js';
import { ToolInputError } from '../errors.js';
import type { PosterClient } from '../posterClient.js';
import { defineTool } from './types.js';

/**
 * Poster's own tech-card element type, distinct from every other `type` enum in the API -- most
 * dangerously from the manufacture enum, which uses the same 1/2 range with 1 = prepack. Declared
 * in src/schemas/posterEnums.ts so the validation and the description text share one source.
 */
const techCardIngredientType = entityTypeSchema(
  TECH_CARD_ELEMENT_TYPE,
  'Not the manufacture enum: poster_storage_create_manufacture numbers a prepack 1, not 2.',
);

const techCardIngredient = z.object({
  ingredient_id: positiveInt.describe(
    'Ingredient or semi-finished product ID (see poster_menu_get_product or poster_storage_get_leftovers). Name-based lookup is not supported -- resolve the ID first rather than guessing by name.',
  ),
  type: techCardIngredientType,
  brutto: z.coerce
    .number()
    .nonnegative()
    .describe("Gross weight/volume in the ingredient's unit (e.g. grams)."),
  netto: z.coerce
    .number()
    .nonnegative()
    .describe("Net weight/volume after prep loss, in the ingredient's unit."),
  lock: z
    .union([z.literal(0), z.literal(1)])
    .optional()
    .default(0)
    .describe(
      'Whether Poster keeps brutto/netto chained by ratio for future edits in its own UI: 0 = independent (default), 1 = chained. Both values are always sent explicitly either way -- this only affects Poster\'s own "chain" toggle behavior afterward, not what gets saved now.',
    ),
  clear: z
    .union([z.literal(0), z.literal(1)])
    .optional()
    .default(0)
    .describe(
      'Whether this ingredient undergoes the "clean" prep step (e.g. peeling) before cooking: 0 = no (default), 1 = yes. Poster\'s public API does not expose the cook/fry/stew/bake prep flags for this endpoint.',
    ),
});

const prepStepFlag = (step: string) =>
  z
    .union([z.literal(0), z.literal(1)])
    .optional()
    .default(0)
    .describe(
      `Whether this ingredient undergoes the "${step}" prep step: 0 = no (default), 1 = yes.`,
    );

/**
 * Prepack tech cards accept the full set of prep-step flags (per Poster's own createPrepack
 * example), unlike the dish endpoints, where only `clear` is exposed -- hence this extension
 * rather than widening `techCardIngredient` for everyone.
 */
const prepackTechCardIngredient = techCardIngredient.extend({
  clear: prepStepFlag('clean (e.g. peeling)'),
  cook: prepStepFlag('boil'),
  fry: prepStepFlag('fry'),
  stew: prepStepFlag('stew'),
  bake: prepStepFlag('bake'),
});

/** Poster's fixed category color palette -- any other value is rejected by its API. */
const categoryColor = z
  .enum([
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
  ])
  .describe("Category tile color in Poster's POS UI.");

const categoryHidden = z
  .union([z.literal(0), z.literal(1)])
  .describe('Whether the category is hidden on the POS: 0 = visible, 1 = hidden.');

/** Shared by poster_menu_recover_product and poster_menu_recover_dish -- identical shape, only wording differs. */
function recoverIntoCategorySchema(kind: 'product' | 'dish') {
  return {
    product_id: positiveInt.describe(
      kind === 'dish'
        ? 'Dish ID to recover (Poster names this product_id here).'
        : 'Product ID to recover.',
    ),
    menu_category_id: z.coerce
      .number()
      .int()
      .min(0)
      .describe(
        `Category to restore the ${kind} into; 0 = Home Screen. Required. (Poster's parameter ` +
          'table calls this "menu_category", but both of its request examples send ' +
          'menu_category_id, which is what this tool sends.)',
      ),
    workshop: positiveInt.optional().describe(`Station (workshop) ID to restore the ${kind} to.`),
    tax_id: positiveInt.optional().describe('Tax group ID (see poster_finance_get_taxes).'),
  };
}

/**
 * Shared by the product/dish create+update tools. Poster does not document either parameter on
 * these four endpoints (only the recover endpoints mention tax_id), but live testing on
 * 2026-08-21 (create -> read-back -> update -> read-back) showed all four accept and persist
 * both, and that an update omitting them leaves the stored values unchanged.
 */
const taxFiscalFields = {
  tax_id: positiveInt
    .optional()
    .describe(
      'Tax group ID (see poster_finance_get_taxes). Poster does not document this parameter on ' +
        'this endpoint, but it is live-verified to persist (2026-08-21). Omitting it leaves the ' +
        'stored value unchanged (also live-verified).',
    ),
  fiscal_code: z
    .string()
    .regex(/^\d{1,15}$/)
    .optional()
    .describe(
      'УКТЗЕД commodity code (digits only) used for Ukrainian fiscalization, e.g. via Checkbox. ' +
        'Poster does not document this parameter on this endpoint, but it is live-verified to ' +
        'persist (2026-08-21). Omitting it leaves the stored value unchanged (also live-verified).',
    ),
};

/** The slice of a menu.getProduct response the dish read-modify-write tools carry back. */
interface RawDish {
  type?: unknown;
  product_name?: unknown;
  menu_category_id?: unknown;
  workshop?: unknown;
  weight_flag?: unknown;
  different_spots_prices?: unknown;
  color?: unknown;
  nodiscount?: unknown;
  barcode?: string;
  group_modifications?: {
    dish_modification_group_id: unknown;
    name: unknown;
    num_min: unknown;
    num_max: unknown;
    type: unknown;
    is_deleted?: unknown;
    modifications?: {
      dish_modification_id: unknown;
      name: unknown;
      ingredient_id?: unknown;
      type: unknown;
      brutto: unknown;
      price: unknown;
      sort_order?: unknown;
    }[];
  }[];
  ingredients?: Record<string, unknown>[];
}

/** menu.updateDish's write shape of one modifier, as Poster's parameter table names it. */
interface DishModification {
  dish_modification_id?: number;
  ingredientId: number;
  type: number;
  name: string;
  brutto: number;
  price: number;
  /**
   * Not in Poster's updateDish docs, but read back on every modifier, and a live write that left
   * it out (2026-10-01) reset the whole group to 0 -- so it is always sent from the read value.
   */
  sort_order: number;
}

interface DishModificationGroup {
  dish_modification_group_id: number;
  type: number;
  minNum: number;
  maxNum: number;
  name: string;
  modifications: DishModification[];
}

const loadDish = (input: { product_id: number }, client: PosterClient) =>
  client.call({
    method: 'menu.getProduct',
    httpMethod: 'GET',
    query: { product_id: input.product_id },
  });

/**
 * The dish's live modifier groups in menu.updateDish's write shape, ids included. Poster's
 * updateDish docs: "All product modification groups that do not come with the request will be
 * removed" (same for modifications within a group), so every write to that method has to carry
 * these back. Groups flagged is_deleted are left out rather than resurrected.
 */
function currentModificationGroups(dish: RawDish): DishModificationGroup[] {
  return (dish.group_modifications ?? [])
    .filter((g) => Number(g.is_deleted) !== 1)
    .map((g) => ({
      dish_modification_group_id: Number(g.dish_modification_group_id),
      type: Number(g.type),
      minNum: Number(g.num_min),
      maxNum: Number(g.num_max),
      name: String(g.name),
      modifications: (g.modifications ?? [])
        .map((m, index) => ({
          dish_modification_id: Number(m.dish_modification_id),
          ingredientId: Number(m.ingredient_id ?? 0),
          type: Number(m.type),
          name: String(m.name),
          brutto: Number(m.brutto),
          price: Number(m.price),
          sort_order: Number(m.sort_order ?? index),
        }))
        .sort(bySortOrder),
    }));
}

/** Display order; Array#sort is stable, so ties keep Poster's own array order. */
const bySortOrder = (a: DishModification, b: DishModification) => a.sort_order - b.sort_order;

/** `{ modificationgroup }` to spread into an updateDish body, or nothing when the dish has none. */
function keepModificationGroups(preloaded: unknown) {
  if (preloaded === undefined) return {};
  const groups = currentModificationGroups(preloaded as RawDish);
  return groups.length > 0 ? { modificationgroup: groups } : {};
}

/**
 * The whole current dish as a menu.updateDish body: identity fields (which Poster rejects the call
 * without), the tech card with every prep flag the updateDish docs list, and the given modifier
 * groups. price/visible are left out, as poster_menu_update_dish_ingredients has always done.
 */
function dishStateBody(productId: number, dish: RawDish, groups: DishModificationGroup[]) {
  if (Number(dish.type) !== 2) {
    throw new ToolInputError(
      `Product ${productId} is not a dish (type ${String(dish.type)}); dish modifiers only exist on dishes.`,
    );
  }
  const ingredient = (dish.ingredients ?? []).map((i) => ({
    id: Number(i.ingredient_id),
    type: Number(i.structure_type),
    brutto: Number(i.structure_brutto),
    netto: Number(i.structure_netto),
    lock: Number(i.structure_lock),
    clear: Number(i.pr_in_clear),
    cook: Number(i.pr_in_cook),
    fry: Number(i.pr_in_fry),
    stew: Number(i.pr_in_stew),
    bake: Number(i.pr_in_bake),
  }));
  return {
    dish_id: productId,
    product_name: String(dish.product_name),
    menu_category_id: Number(dish.menu_category_id),
    workshop: Number(dish.workshop),
    weight_flag: Number(dish.weight_flag),
    different_spots_prices: Number(dish.different_spots_prices),
    product_color: String(dish.color),
    nodiscount: Number(dish.nodiscount),
    ...(dish.barcode ? { barcode: dish.barcode } : {}),
    ...(ingredient.length > 0 ? { ingredient } : {}),
    ...(groups.length > 0
      ? {
          modificationgroup: groups.map((g) => ({
            ...g,
            modifications: [...g.modifications].sort(bySortOrder),
          })),
        }
      : {}),
  };
}

/** Finds the group being edited on the preloaded dish, or refuses with the ids that do exist. */
function targetGroup(productId: number, groupId: number, groups: DishModificationGroup[]) {
  const group = groups.find((g) => g.dish_modification_group_id === groupId);
  if (!group) {
    throw new ToolInputError(
      `Dish ${productId} has no modifier group ${groupId}. Its groups: ` +
        (groups.map((g) => `${g.dish_modification_group_id} "${g.name}"`).join(', ') || 'none') +
        '.',
    );
  }
  return group;
}

function requireModifier(group: DishModificationGroup, id: number) {
  const modifier = group.modifications.find((m) => m.dish_modification_id === id);
  if (!modifier) {
    throw new ToolInputError(
      `Modifier group ${group.dish_modification_group_id} has no modifier ${id}. Its modifiers: ` +
        group.modifications.map((m) => `${m.dish_modification_id} "${m.name}"`).join(', ') +
        '.',
    );
  }
  return modifier;
}

/** Ukrainian/Russian look-alikes typed interchangeably ("різотто" vs "ризото"); '' drops apostrophes. */
const lookAlikes: Record<string, string> = {
  і: 'и',
  ї: 'и',
  ы: 'и',
  є: 'е',
  э: 'е',
  ё: 'е',
  ʼ: '',
  "'": '',
  '’': '',
};

/** A name's letter/digit words as written, apostrophes kept inside them ("різнотравʼя"). */
const nameTokens = (name: string | undefined) =>
  (name ?? '').split(/[^\p{L}\p{N}ʼ'’]+/u).filter((w) => /[\p{L}\p{N}]/u.test(w));

/**
 * Cyrillic onto Latin, one letter for one so word lengths and typo budgets hold: "Азімут" meets
 * "Azimut", "Грей" meets "Grey". Lossy (ц/ч, ш/щ, у/ю, а/я collide); ь/ъ stay as they are. ш is
 * w, not s: with с and ш both s, "апсти" reached "Паштел" in the same tier as "Паста".
 */
const cyrillic = 'абвгґдежзийклмнопрстуфхцчшщюя';
const latin = 'abvggdejziyklmnoprstufhccwwua';

/**
 * Lowercased, look-alikes folded, then transliterated: the form name matching compares,
 * index-aligned with nameTokens.
 */
export const nameWords = (name: string | undefined) =>
  nameTokens(name).map((w) =>
    w
      .toLowerCase()
      .replace(/[іїыєэёʼ'’]/g, (c) => lookAlikes[c]!)
      .replace(/[а-яґ]/g, (c) => latin[cyrillic.indexOf(c)] ?? c),
  );

/**
 * Optimal string alignment distance: Levenshtein where swapping two adjacent letters costs half an
 * edit, so "апст" is closer to "паст" (swap) than to "авст" (wrong letter). Distances are fractional.
 */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 0.5);
      }
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * Drops one trailing vowel or soft ending from a 4+ letter word, so an inflected query ("пасти",
 * "пасту") compares by its stem "паст". Runs after nameWords folding, so the word is already Latin.
 */
const stem = (word: string) => (word.length >= 4 ? word.replace(/[aeiouyь]$/, '') : word);

/**
 * Typos a query word may carry and still match. Two only from 7 letters: at 6, two edits already
 * turn "ризото" into "ризнот" from "різнотравʼя".
 */
const typoBudget = (word: string) => (word.length <= 3 ? 0 : word.length <= 6 ? 1 : 2);

/**
 * How far query word `q` is from the closest word of a name: 0 when a word contains it, else the
 * best edit distance to a word prefix q's length or one longer ("ризото" vs "ризотт" from
 * "ризотто"), or the whole word when it is shorter. Never a shorter prefix: "ква" from "квасолею"
 * is one edit from "кава". `word` is the index of that closest word.
 */
function wordDistance(q: string, words: string[]): { d: number; word: number } {
  let best = { d: q.length, word: -1 };
  for (const [i, w] of words.entries()) {
    if (w.includes(q)) return { d: 0, word: i };
    const shortest = Math.min(q.length, w.length);
    for (let len = shortest; len <= Math.min(q.length + 1, w.length); len++) {
      const d = editDistance(q, w.slice(0, len));
      if (d < best.d) best = { d, word: i };
    }
  }
  return best;
}

/** Distinct category_ids a name-less get_products may touch within SCAN_WINDOW_MS. */
const SCAN_LIMIT = 5;
const SCAN_WINDOW_MS = 60_000;
// ponytail: process-wide, not per client, and a restart resets it -- fine for a single operator;
// key it by client/session if the server ever serves several at once.
const scannedCategories = new Map<number, number>();

/** Test hook: forgets every category seen, so each test starts with an empty window. */
export const resetCategoryScan = () => scannedCategories.clear();

/**
 * Refuses a model walking the menu category by category (it did ~75 calls after doubting a name
 * hit) once it opens more than SCAN_LIMIT new categories in the window; a repeat is always fine.
 */
function noteCategoryScan(categoryId: number) {
  const now = Date.now();
  for (const [id, at] of scannedCategories) {
    if (now - at > SCAN_WINDOW_MS) scannedCategories.delete(id);
  }
  if (!scannedCategories.has(categoryId) && scannedCategories.size >= SCAN_LIMIT) {
    throw new ToolInputError(
      'You are scanning the menu category by category. Stop and ask the user what they mean, ' +
        'or search by name.',
    );
  }
  scannedCategories.set(categoryId, now);
}

type RawMenuProduct = { product_id?: string | number; product_name?: string };

/**
 * Narrows a menu.getProducts list to names where every query word is in some name word, allowing a
 * typo or two (typoBudget); substring hits rank before fuzzy ones. An empty result is refused rather
 * than returned: menus are mostly Ukrainian while callers often search in English, and a bare `[]`
 * reads as "no such product" when the model should retry with a name from the menu.
 */
function filterProductsByName(result: unknown, query: string): unknown {
  const products = Array.isArray(result) ? (result as RawMenuProduct[]) : [];
  // ponytail: O(products x words x prefixes) edit distance per call, fine for ~800 rows; index the
  // menu if it grows by orders of magnitude.
  const needles = nameWords(query);
  const score = (queryWords: string[], slack = 0) =>
    products.map((p) => {
      const words = nameWords(p.product_name);
      const hits = queryWords.map((q) => wordDistance(q, words));
      const distances = hits.map((h) => h.d);
      // A stemmed query hit is a correction too: "пасти" was not in "Паста" as typed.
      const exact = distances.every((d, i) => d === 0 && queryWords[i] === needles[i]);
      const tokens = nameTokens(p.product_name);
      return {
        p,
        matched: exact ? undefined : hits.map((h) => tokens[h.word]).join(' '),
        words: words.length,
        fits: distances.every((d, i) => d <= typoBudget(queryWords[i]!) + slack),
        typos: distances.reduce((a, b) => a + b, 0),
        closeness: distances.reduce((sum, d, i) => sum + d / queryWords[i]!.length, 0),
      };
    });
  // Fewer typos first, then shorter names: on a tie the name with fewer extra words is the closer
  // match. Substring hits (0 typos) always stay; of the fuzzy ones only the closest tier does, so
  // "апсти" returns the pastas a swap away, not the wines ("Австрія") a wrong letter away.
  // ponytail: a slightly-worse right answer is hidden behind a closer wrong one; `matched` and the
  // no-match suggestions are the mitigation. Return a second tier if that starts costing retries.
  const matching = (s: ReturnType<typeof score>) => {
    const fits = s.filter((m) => m.fits).sort((a, b) => a.typos - b.typos || a.words - b.words);
    const bestFuzzy = fits.find((m) => m.typos > 0)?.typos;
    return fits.filter((m) => m.typos === 0 || m.typos === bestFuzzy);
  };
  const scored = score(needles);
  // Stems only as a fallback: the shorter stem widens the prefix window, and "ризот" is one
  // insertion from "ризнот" in "різнотравʼя", so stemming every query would add noise.
  let matches = matching(scored);
  if (matches.length === 0) matches = matching(score(needles.map(stem)));
  // Last resort, one more typo per word: lets a 3-letter "апс" reach "паста" rather than send the
  // caller off scanning every category.
  if (matches.length === 0) matches = matching(score(needles, 1));
  // Typo hits name the word they were corrected to, so the caller sees "апсти" meant "Паста".
  if (matches.length > 0) {
    return matches.map(({ p, matched }) => (matched === undefined ? p : { ...p, matched }));
  }
  if (products.length === 0) {
    throw new ToolInputError(
      `No product name contains "${query}": Poster returned no products for these filters.`,
    );
  }
  const closest = scored
    .sort((a, b) => a.closeness - b.closeness)
    .slice(0, 5)
    .map(({ p }) => `"${p.product_name ?? ''}" (product_id ${p.product_id ?? '?'})`);
  throw new ToolInputError(
    `No product name contains "${query}". Closest names: ${closest.join(', ')}. Retry with one ` +
      "of these, or search in the menu's language (names are often Ukrainian). If none of these " +
      'fit, ask the user to clarify -- do not scan categories or open products one by one.',
  );
}

/** Type of the thing a modifier writes off, per Poster's updateDish modifications table. */
const dishModificationType = z
  .union([z.literal(1), z.literal(2), z.literal(3), z.literal(8), z.literal(10)])
  .describe(
    'What the modifier writes off: 10 = ingredient, 1 = product, 2 = dish, 3 = prepack ' +
      '(semi-finished), 8 = product modification.',
  );

const modifierPrice = z.coerce
  .number()
  .nonnegative()
  .describe(
    'Price added to the dish when this modifier is picked; 0 is allowed. Same unit ' +
      'poster_menu_get_product reports in group_modifications[].modifications[].price.',
  );

const modifierBrutto = z.coerce
  .number()
  .nonnegative()
  .describe("Amount written off, in the ingredient's unit (weight, pieces or liters).");

const sharedGroupWarning =
  'Modifier groups are shared: the same dish_modification_group_id appears on every dish that ' +
  'uses the set (live data shows one milk group on 9 drinks), so a change made through one dish ' +
  'is expected to apply to all of them -- Poster does not document this, so check one other dish ' +
  'with poster_menu_get_product afterward. ';

const dishModifierTarget = {
  product_id: positiveInt.describe(
    'Any dish that carries the modifier group (see poster_menu_get_product, group_modifications).',
  ),
  dish_modification_group_id: positiveInt.describe(
    'The group to edit, from group_modifications[].dish_modification_group_id.',
  ),
};

export const menuTools = [
  defineTool({
    name: 'poster_menu_get_categories',
    title: 'List menu categories',
    description:
      'Lists all product categories in the Poster menu, including nesting and fiscal status.',
    kind: 'read',
    posterMethod: 'menu.getCategories',
    httpMethod: 'GET',
    inputSchema: {
      fiscal: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Filter by fiscal status: 0 = non-fiscal, 1 = fiscal. Omit for all categories.'),
    },
    buildRequest: (input) => ({ query: { fiscal: input.fiscal } }),
  }),

  defineTool({
    name: 'poster_menu_get_category',
    title: 'Get a menu category',
    description:
      'Retrieves one product category by ID: category_name, parent_category, category_color, ' +
      'category_hidden, fiscal, nodiscount, tax_id, sort_order, the nested-set left/right/level ' +
      'fields, a per-spot `visible` array ({spot_id, visible}), and category_tag -- a ' +
      'machine-learned guess at what the category holds (e.g. "coffee", "alcohol"), which is often ' +
      'null and is not an authoritative label. Use poster_menu_get_categories to find the ' +
      'category_id; that list endpoint is the cheaper choice when scanning several categories.',
    kind: 'read',
    posterMethod: 'menu.getCategory',
    httpMethod: 'GET',
    inputSchema: {
      category_id: positiveInt.describe('Category ID (see poster_menu_get_categories).'),
      id_1c: z
        .boolean()
        .optional()
        .describe("Also return the category's 1C accounting ID. Sent to Poster as the `1c` param."),
    },
    buildRequest: (input) => ({
      query: { category_id: input.category_id, '1c': input.id_1c },
    }),
  }),

  defineTool({
    name: 'poster_menu_get_products',
    title: 'List menu products and dishes',
    description:
      'Lists menu products and dishes matching `name` or `category_id` (one is required). Each ' +
      'row is product_id, product_name, category_name, type (1 = semi-finished, 2 = dish, 3 = ' +
      'product) and price -- an object keyed by spot_id, in minor currency units (kopecks: ' +
      '"12000" is 120 UAH), the same unit the update/create tools take -- unless you pass ' +
      'poster_call_tool "fields" for other columns, e.g. menu_category_id, spots, cost, ' +
      "modifications, group_modifications, ingredients, workshop, hidden. For one item's full " +
      'detail use poster_menu_get_product. Typo matches carry `matched`: the name word(s) the ' +
      'query was corrected to -- check it before trusting the hit.',
    kind: 'read',
    posterMethod: 'menu.getProducts',
    httpMethod: 'GET',
    inputSchema: {
      category_id: positiveInt.optional().describe('Only return products in this category.'),
      type: z
        .enum(['products', 'dishes'])
        .optional()
        .describe(
          'Restrict results to plain products or manufactured dishes. Sent to Poster as ' +
            "type=products or type=batchtickets (Poster silently ignores 'dishes'). Not a filter " +
            'on its own: combine with name or category_id.',
        ),
      name: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          'Words to find in product_name, matched after Poster responds: case-insensitive, any ' +
            'order, і/и look-alikes folded, a typo or two forgiven. Menu names are usually ' +
            'Ukrainian; no match returns an error listing the closest names.',
        ),
    },
    defaultFields: ['product_id', 'product_name', 'category_name', 'type', 'price'],
    requiresOneOf: ['category_id', 'name'],
    keepFields: ['matched'],
    // Refuses an unfiltered call before the menu is fetched, handing back the categories to pick
    // from: models otherwise pull all ~800 rows, then fetch the few they wanted one by one.
    preload: async (input, client) => {
      if (input.name === undefined && input.category_id !== undefined) {
        noteCategoryScan(input.category_id);
      }
      if (input.name !== undefined || input.category_id !== undefined) return;
      const categories = await client.call<
        { category_id?: string | number; category_name?: string }[]
      >({ method: 'menu.getCategories', httpMethod: 'GET' });
      const list = Array.isArray(categories)
        ? categories.map((c) => `${c.category_id} ${c.category_name}`).join('; ')
        : '';
      throw new ToolInputError(
        'poster_menu_get_products needs a filter: retry with category_id or name. ' +
          `Categories (id name): ${list}`,
      );
    },
    buildRequest: (input) => ({
      query: {
        category_id: input.category_id,
        type: input.type === 'dishes' ? 'batchtickets' : input.type,
      },
    }),
    transformResponse: (result, input) =>
      input.name === undefined ? result : filterProductsByName(result, input.name),
  }),

  defineTool({
    name: 'poster_menu_get_product',
    title: 'Get a product or dish (with tech card)',
    description:
      'Retrieves the full properties of a single product or dish by ID, including its tech-card ' +
      'ingredient list (brutto/netto/cost per ingredient) and overall cost/cost_netto. Use this ' +
      'before and after poster_menu_update_dish_ingredients to look up current ingredient IDs and ' +
      'to confirm the recalculated cost after an edit.',
    kind: 'read',
    posterMethod: 'menu.getProduct',
    httpMethod: 'GET',
    inputSchema: {
      product_id: positiveInt.describe('Product or dish ID.'),
    },
    buildRequest: (input) => ({ query: { product_id: input.product_id } }),
  }),

  defineTool({
    name: 'poster_menu_create_category',
    title: 'Create a menu category',
    description:
      'Creates a product category. Requires POSTER_ALLOW_WRITE=true. Returns the new category ID.',
    kind: 'write',
    posterMethod: 'menu.createCategory',
    httpMethod: 'POST',
    inputSchema: {
      category_name: z.string().min(1).max(255).describe('Category name.'),
      parent_category: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Parent category ID; 0 (the default) puts the category at the top level.'),
      category_color: categoryColor.optional(),
      category_hidden: categoryHidden.optional(),
      tax_id: positiveInt.optional().describe('Tax ID to associate with the category.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_category',
    title: 'Update a menu category',
    description:
      'Updates a product category (name, parent, color, hidden status, tax). Only the fields ' +
      'given are changed. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateCategory',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe('Category ID to update.'),
      category_name: z.string().min(1).max(255).optional().describe('New category name.'),
      parent_category: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('New parent category ID; 0 moves the category to the top level.'),
      category_color: categoryColor.optional(),
      category_hidden: categoryHidden.optional(),
      tax_id: positiveInt.optional().describe('Tax ID to associate with the category.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_remove_category',
    title: 'Remove a menu category',
    description:
      'Permanently removes a product category. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeCategory',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe('Category ID to remove.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_recover_category',
    title: 'Recover a removed menu category',
    description:
      'Restores a category previously removed with poster_menu_remove_category, returning true on ' +
      'success. Poster gives no endpoint that lists removed categories, so the category_id has to ' +
      'come from whatever recorded the removal -- poster_menu_get_categories will not show it. ' +
      'parent_category_id decides where the category lands in the tree; omit it to let Poster ' +
      'decide. Recovering the category does not recover the products that were inside it -- use ' +
      'poster_menu_recover_product / poster_menu_recover_dish for those. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.recoverCategory',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe(
        'Category ID to recover. Poster\'s own parameter table calls this "category", but both of ' +
          'its request examples send category_id, which is what this tool sends.',
      ),
      parent_category_id: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Parent category ID to restore it under; 0 puts it at the top level.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_create_product',
    title: 'Create a menu product (no tech card)',
    description:
      'Creates a simple product -- a bought-and-resold item without a tech card (for dishes with ' +
      'recipes, use poster_menu_create_dish). cost and price are in minor currency units. ' +
      'workshop is mandatory on cafe-type accounts; product_code applies to store-type accounts ' +
      'only. Products with modifiers or per-location prices are not supported by this tool (they ' +
      "use Poster's indexed-key body encoding) -- create those in the Poster admin instead; " +
      'modifications is always sent as 0. Can also set tax_id and fiscal_code (УКТЗЕД) -- see ' +
      'those fields for the live-verified caveats. Requires POSTER_ALLOW_WRITE=true. Returns the ' +
      'new product ID.',
    kind: 'write',
    posterMethod: 'menu.createProduct',
    httpMethod: 'POST',
    inputSchema: {
      product_name: z.string().min(1).max(255).describe('Product name.'),
      menu_category_id: z.coerce
        .number()
        .int()
        .min(0)
        .describe('Category ID; 0 puts the product on the Home Screen.'),
      workshop: positiveInt
        .optional()
        .describe('Station (workshop) ID. Mandatory for cafe-type accounts.'),
      weight_flag: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('0 = sold by piece (default), 1 = sold by weight.'),
      color: categoryColor.optional(),
      barcode: z
        .string()
        .max(32)
        .optional()
        .describe('Barcode (13 digits recommended for piece-sold, 7 for weight-sold).'),
      product_code: z.string().max(32).optional().describe('SKU. Store-type accounts only.'),
      cost: z.coerce
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Food cost, in minor currency units.'),
      price: z.coerce
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Selling price, in minor currency units.'),
      visible: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Visible on the register: 0 = no, 1 = yes.'),
      ...taxFiscalFields,
    },
    buildRequest: (input) => ({ body: { ...input, modifications: 0 } }),
  }),

  defineTool({
    name: 'poster_menu_remove_product',
    title: 'Remove a menu product',
    description:
      'Permanently removes a product from the menu. For dishes (tech-card items), use ' +
      'poster_menu_remove_dish. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeProduct',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      product_id: positiveInt.describe('Product ID to remove.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_product',
    title: 'Update a menu product (no tech card)',
    description:
      'Updates a simple product -- name, category, station, color, barcode, SKU, price, and ' +
      'per-location visibility. For dishes (tech-card items) use poster_menu_update_dish instead; ' +
      'this endpoint is for bought-and-resold products only. price is in minor currency units ' +
      '(e.g. cents). Call poster_menu_get_product first and pass every field back unchanged unless ' +
      'a change is intended: Poster update endpoints treat the submitted fields as the new full ' +
      'state, not a patch. THIS TOOL SENDS modifications: 0 UNCONDITIONALLY -- running it against ' +
      'a product that has modifiers (poster_menu_get_product returns a non-empty modifications ' +
      "array) is expected to strip them, because per-modifier bodies use Poster's indexed-key " +
      'encoding (modificator_id[0], price[0][1]) that this tool does not build. Edit ' +
      'modifier-bearing products in the Poster admin instead. Can also set tax_id and fiscal_code ' +
      '(УКТЗЕД), and omitting them preserves the stored values -- see those fields for the ' +
      'live-verified caveats. Returns the updated product ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateProduct',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      product_id: positiveInt.describe(
        'Product ID to update (see poster_menu_get_products). Sent to Poster as `id`.',
      ),
      product_name: z
        .string()
        .min(1)
        .max(255)
        .describe(
          "The product's product_name from poster_menu_get_product. Pass it through unchanged " +
            'unless the intent is to rename.',
        ),
      menu_category_id: z.coerce
        .number()
        .int()
        .min(0)
        .describe(
          "The product's menu_category_id from poster_menu_get_product; 0 = Home Screen. Pass it " +
            'through unchanged unless the intent is to move the product.',
        ),
      different_spots_prices: zeroOrOne.describe(
        "The product's different_spots_prices from poster_menu_get_product: 0 = one price " +
          'everywhere, 1 = per-location prices. It decides whether price/visible are read as a ' +
          'single value or as a per-spot map, so pass it through unchanged unless switching modes.',
      ),
      workshop: positiveInt
        .optional()
        .describe(
          "The product's station (workshop) ID from poster_menu_get_product. Mandatory on " +
            'cafe-type accounts; omit only on store-type accounts, which have no stations.',
        ),
      weight_flag: zeroOrOne
        .optional()
        .describe('0 = sold by piece, 1 = sold by weight. Pass the current value through.'),
      color: categoryColor
        .optional()
        .describe('Product card color. Note poster_menu_get_product returns it as `color` too.'),
      barcode: z
        .string()
        .max(32)
        .optional()
        .describe('Barcode (13 digits recommended for piece-sold, 7 for weight-sold).'),
      product_code: z.string().max(32).optional().describe('SKU. Store-type accounts only.'),
      price: z
        .union([
          z.coerce.number().int().nonnegative(),
          z.record(spotIdKey, z.coerce.number().int().nonnegative()),
        ])
        .optional()
        .describe(
          'Selling price in minor currency units (e.g. cents). A single number when ' +
            'different_spots_prices is 0, or an object keyed by spot_id (e.g. {"1": 3100, ' +
            '"2": 3200}) when it is 1 -- Poster encodes the latter as price[spot_id].',
        ),
      visible: z
        .union([zeroOrOne, z.record(spotIdKey, zeroOrOne)])
        .optional()
        .describe(
          'Visibility on the register: 0 = hidden, 1 = visible. Per Poster, the per-spot map form ' +
            '(e.g. {"1": 1, "2": 0}) applies only when different_spots_prices is 1.',
        ),
      ...taxFiscalFields,
    },
    buildRequest: (input) => {
      const { product_id, ...rest } = input;
      return { body: { id: product_id, ...rest, modifications: 0 } };
    },
  }),

  defineTool({
    name: 'poster_menu_recover_product',
    title: 'Recover a removed menu product',
    description:
      'Restores a product previously removed with poster_menu_remove_product, returning true on ' +
      'success. Poster gives no endpoint that lists removed products, so the product_id has to ' +
      'come from whatever recorded the removal -- poster_menu_get_products will not show it. ' +
      'menu_category_id is required because the product may have been removed along with its ' +
      'category: pick a category that currently exists (poster_menu_get_categories). For dishes ' +
      '(tech-card items) use poster_menu_recover_dish instead. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.recoverProduct',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: recoverIntoCategorySchema('product'),
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_create_dish',
    title: 'Create a dish (with tech card)',
    description:
      'Creates a dish -- a menu item manufactured from a tech card of ingredients (for simple ' +
      'resold items, use poster_menu_create_product). ingredients uses the same shape as ' +
      'poster_menu_update_dish_ingredients (brutto/netto per ingredient). price/visible are ' +
      'objects keyed by spot_id (e.g. {"1": 5500}); the price unit is documented inconsistently ' +
      'by Poster (their example looks like major units, but its own product endpoints use minor ' +
      'units) and is not yet live-verified -- create one test dish and check the admin UI before ' +
      'bulk use. Modifier groups are not supported by this tool. Can also set tax_id and ' +
      'fiscal_code (УКТЗЕД) -- see those fields for the live-verified caveats. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new dish ID.',
    kind: 'write',
    posterMethod: 'menu.createDish',
    httpMethod: 'POST',
    inputSchema: {
      product_name: z.string().min(1).max(255).describe('Dish name.'),
      menu_category_id: z.coerce
        .number()
        .int()
        .min(0)
        .describe('Category ID; 0 puts the dish on the Home Screen.'),
      workshop: positiveInt
        .optional()
        .describe('Station (workshop) ID. Mandatory for cafe-type accounts.'),
      weight_flag: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('0 = sold by piece (default), 1 = sold by weight.'),
      product_color: categoryColor.optional(),
      nodiscount: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('1 = discounts cannot apply to this dish.'),
      different_spots_prices: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('1 = per-location prices (then give price/visible per spot_id).'),
      price: z
        .record(z.string().regex(/^\d+$/, 'Keys must be spot IDs'), z.coerce.number().nonnegative())
        .optional()
        .describe('Prices keyed by spot_id, e.g. {"1": 5500}.'),
      visible: z
        .record(
          z.string().regex(/^\d+$/, 'Keys must be spot IDs'),
          z.union([z.literal(0), z.literal(1)]),
        )
        .optional()
        .describe('Visibility per spot_id: 0 = hidden, 1 = visible.'),
      ingredients: techCardIngredient
        .array()
        .min(1)
        .max(200)
        .optional()
        .describe('Tech-card ingredient list.'),
      ...taxFiscalFields,
    },
    buildRequest: (input) => {
      const { ingredients, ...rest } = input;
      return {
        body: {
          ...rest,
          ingredient: ingredients?.map((i) => ({
            id: i.ingredient_id,
            type: i.type,
            brutto: i.brutto,
            netto: i.netto,
            lock: i.lock,
          })),
        },
      };
    },
  }),

  defineTool({
    name: 'poster_menu_remove_dish',
    title: 'Remove a dish',
    description:
      'Permanently removes a dish (tech-card item) from the menu. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeDish',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      dish_id: positiveInt.describe('Dish ID to remove.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_dish',
    title: "Update a dish's properties (name, category, price, visibility)",
    description:
      "Updates a dish's own properties -- name, category, station, color, barcode, discount " +
      'eligibility, per-location price and visibility. Its sibling ' +
      'poster_menu_update_dish_ingredients calls the same Poster method but exists to retitle the ' +
      'tech card while holding every other field steady; use this one when a property is what ' +
      'changes, and that one when the recipe is. The ingredient list is required here for the same ' +
      "reason: menu.updateDish takes the submitted fields as the dish's new full state, so an " +
      'omitted tech card risks being cleared. Call poster_menu_get_product first, pass its current ' +
      'ingredients back verbatim, and change only the properties you mean to. Poster documents ' +
      'every one of the identity fields as optional, but its API rejects the call without them ' +
      '(established by live testing on this endpoint). The price unit is documented ' +
      'inconsistently by Poster (its example looks like major units, while its own product ' +
      'endpoints use minor units) and is not live-verified here -- change one dish and check the ' +
      "admin UI before bulk use. The dish's current modifier groups are read first and sent back " +
      'unchanged (Poster deletes any group an updateDish call leaves out); edit them with ' +
      'poster_menu_update_dish_modifiers. Can also set tax_id and fiscal_code (УКТЗЕД), and omitting them ' +
      'preserves the stored values -- see those fields for the live-verified caveats. Returns the ' +
      'updated dish ID; call poster_menu_get_product afterward to confirm the recalculated cost. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateDish',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      product_id: positiveInt.describe(
        'Dish ID to update (see poster_menu_get_products with type="dishes"). Sent to Poster as ' +
          'dish_id -- the read side calls it product_id.',
      ),
      product_name: z
        .string()
        .min(1)
        .max(255)
        .describe(
          "The dish's product_name from poster_menu_get_product. Pass it through unchanged unless " +
            'the intent is to rename.',
        ),
      menu_category_id: positiveInt.describe(
        "The dish's menu_category_id from poster_menu_get_product. Pass it through unchanged " +
          'unless the intent is to move the dish.',
      ),
      workshop: positiveInt.describe(
        "The dish's workshop (station) ID from poster_menu_get_product.",
      ),
      weight_flag: zeroOrOne.describe(
        '0 = sold by piece, 1 = sold by weight. A dish containing a piece-sold ingredient cannot ' +
          'be sold by weight.',
      ),
      different_spots_prices: zeroOrOne.describe(
        "The dish's different_spots_prices from poster_menu_get_product: 0 = one price " +
          'everywhere, 1 = per-location prices.',
      ),
      product_color: z
        .string()
        .min(1)
        .describe(
          "The dish's color from poster_menu_get_product (named `color` on the read side, " +
            '`product_color` here).',
        ),
      nodiscount: zeroOrOne.describe(
        "The dish's nodiscount from poster_menu_get_product: 0 = discounts can apply, 1 = they " +
          'cannot.',
      ),
      barcode: z.string().max(32).optional().describe('Dish barcode.'),
      price: z
        .union([
          z.coerce.number().nonnegative(),
          z.record(spotIdKey, z.coerce.number().nonnegative()),
        ])
        .optional()
        .describe(
          'Selling price. A single number is applied to every location; an object keyed by ' +
            'spot_id (e.g. {"1": 5500, "2": 5700}) sets them per location. Unit is unverified -- ' +
            "see this tool's description.",
        ),
      visible: z
        .union([zeroOrOne, z.record(spotIdKey, zeroOrOne)])
        .optional()
        .describe(
          'Visibility on the register: 0 = hidden, 1 = visible. A single value applies to every ' +
            'location; an object keyed by spot_id sets them per location.',
        ),
      ingredients: techCardIngredient
        .array()
        .min(1)
        .max(200)
        .describe(
          "The dish's complete current tech card from poster_menu_get_product, passed back " +
            'verbatim unless the recipe is what is changing.',
        ),
      ...taxFiscalFields,
    },
    preload: loadDish,
    buildRequest: (input, preloaded) => {
      const { product_id, ingredients, ...rest } = input;
      return {
        body: {
          dish_id: product_id,
          ...rest,
          ingredient: ingredients.map((i) => ({
            id: i.ingredient_id,
            type: i.type,
            brutto: i.brutto,
            netto: i.netto,
            lock: i.lock,
            clear: i.clear,
          })),
          ...keepModificationGroups(preloaded),
        },
      };
    },
  }),

  defineTool({
    name: 'poster_menu_recover_dish',
    title: 'Recover a removed dish',
    description:
      'Restores a dish previously removed with poster_menu_remove_dish, returning true on success. ' +
      'Poster gives no endpoint that lists removed dishes, so the product_id has to come from ' +
      'whatever recorded the removal -- poster_menu_get_products will not show it. ' +
      'menu_category_id is required because the dish may have been removed along with its ' +
      'category: pick a category that currently exists (poster_menu_get_categories). Whether the ' +
      "dish's tech card comes back with it is not documented by Poster -- check with " +
      'poster_menu_get_product afterward. For simple products use poster_menu_recover_product. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.recoverDish',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: recoverIntoCategorySchema('dish'),
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_create_ingredient',
    title: 'Create an ingredient',
    description:
      'Creates an ingredient in the master list, for use on tech cards. type is the unit: kg, p ' +
      '(pieces), or l (liters). Loss rates (percent lost per prep step) apply only to ' +
      'non-piece-sold ingredients; weight_ingredient only to piece-sold ones. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new ingredient ID.',
    kind: 'write',
    posterMethod: 'menu.createIngredient',
    httpMethod: 'POST',
    inputSchema: {
      ingredient_name: z.string().min(1).max(255).describe('Ingredient name.'),
      category_id: z.coerce
        .number()
        .int()
        .min(0)
        .describe('Ingredient category ID; 0 = uncategorized.'),
      type: z.enum(['kg', 'p', 'l']).describe('Unit: kg = kilograms, p = pieces, l = liters.'),
      ingredient_barcode: z.string().max(64).optional().describe('Barcode.'),
      weight_ingredient: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Weight per piece, for piece-sold ingredients.'),
      loss_clear: z.coerce.number().min(0).max(100).optional().describe('Loss % at cleaning.'),
      loss_cook: z.coerce.number().min(0).max(100).optional().describe('Loss % at boiling.'),
      loss_fry: z.coerce.number().min(0).max(100).optional().describe('Loss % at frying.'),
      loss_stew: z.coerce.number().min(0).max(100).optional().describe('Loss % at stewing.'),
      loss_bake: z.coerce.number().min(0).max(100).optional().describe('Loss % at baking.'),
      partial_write_off: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Allow piece-sold ingredient to be wasted fractionally: 0 = no, 1 = yes.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_ingredient',
    title: 'Update an ingredient',
    description:
      'Updates an ingredient in the master list -- name, category, unit, barcode, per-piece ' +
      'weight, prep-loss rates, fractional-waste flag. Returns the updated ingredient ID. ' +
      "Poster's own example sends only a subset of fields, which reads like a patch, but its docs " +
      'never state whether omitted fields are left alone or reset, and this is not live-verified ' +
      '-- call poster_menu_get_ingredient first and pass back anything that must survive. Changing ' +
      '`type` (the unit) is refused by Poster once the ingredient has been supplied into storage, ' +
      'and loss rates recalculate the cost of every tech card using this ingredient, so check ' +
      'poster_menu_get_product afterward on an affected dish. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateIngredient',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      ingredient_id: positiveInt.describe(
        'Ingredient ID to update (see poster_menu_get_ingredients). Sent to Poster as `id`.',
      ),
      ingredient_name: z.string().min(1).max(255).optional().describe('New ingredient name.'),
      category_id: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Ingredient category ID (see poster_menu_get_categories_ingredients); 0 = uncategorized.',
        ),
      type: z
        .enum(['kg', 'p', 'l'])
        .optional()
        .describe(
          'Unit: kg = kilograms, p = pieces, l = liters. Poster refuses a unit change once the ' +
            'ingredient has been supplied into storage.',
        ),
      ingredient_barcode: z.string().max(64).optional().describe('Barcode.'),
      weight_ingredient: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Weight per piece, for piece-sold ingredients.'),
      loss_clear: z.coerce.number().min(0).max(100).optional().describe('Loss % at cleaning.'),
      loss_cook: z.coerce.number().min(0).max(100).optional().describe('Loss % at boiling.'),
      loss_fry: z.coerce.number().min(0).max(100).optional().describe('Loss % at frying.'),
      loss_stew: z.coerce.number().min(0).max(100).optional().describe('Loss % at stewing.'),
      loss_bake: z.coerce.number().min(0).max(100).optional().describe('Loss % at baking.'),
      partial_write_off: zeroOrOne
        .optional()
        .describe('Allow piece-sold ingredient to be wasted fractionally: 0 = no, 1 = yes.'),
    },
    buildRequest: (input) => {
      const { ingredient_id, ...rest } = input;
      return { body: { id: ingredient_id, ...rest } };
    },
  }),

  defineTool({
    name: 'poster_menu_get_ingredients',
    title: 'List ingredients',
    description:
      'Lists every ingredient on the account (id, name, category, unit, current stock, prep-loss ' +
      'rates). This is the ingredient master list -- distinct from a dish tech card, which only ' +
      "shows the ingredients already on that dish. Use it to resolve ingredient_id's for " +
      'poster_menu_update_dish_ingredients. Entries with delete="1" or hidden="1" are ' +
      "soft-deleted/hidden in Poster's own UI.",
    kind: 'read',
    posterMethod: 'menu.getIngredients',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_menu_get_ingredient',
    title: 'Get an ingredient',
    description:
      'Retrieves one ingredient by ID: name, category, unit (kg/p/l), current stock, low-stock ' +
      'threshold, and prep-loss rates (clean/cook/fry/stew/bake).',
    kind: 'read',
    posterMethod: 'menu.getIngredient',
    httpMethod: 'GET',
    inputSchema: {
      ingredient_id: positiveInt.describe('Ingredient ID.'),
    },
    buildRequest: (input) => ({ query: { ingredient_id: input.ingredient_id } }),
  }),

  defineTool({
    name: 'poster_menu_remove_ingredient',
    title: 'Remove an ingredient',
    description:
      'Removes an ingredient from the master list. This may be a soft delete rather than a ' +
      'permanent one -- poster_menu_get_ingredients can still return the record with delete="1" ' +
      '-- and which it is here is not live-verified, so check that list afterward rather than ' +
      'assuming the ingredient is gone. Check dish and prepack tech cards first ' +
      '(poster_menu_get_product, poster_menu_get_prepack): a tech card still referencing the ' +
      'ingredient risks breaking, though Poster may instead refuse the removal -- neither outcome ' +
      'is verified. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeIngredient',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      ingredient_id: positiveInt.describe(
        'Ingredient ID to remove (see poster_menu_get_ingredients).',
      ),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_get_prepacks',
    title: 'List semi-finished products (prepacks)',
    description:
      'Lists semi-finished products (prepacks) with their full tech cards: cost, weight (out), and ' +
      'per-ingredient brutto/netto/selfprice. Costs are in minor currency units.',
    kind: 'read',
    posterMethod: 'menu.getPrepacks',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_menu_get_prepack',
    title: 'Get a semi-finished product (prepack)',
    description:
      'Retrieves one semi-finished product (prepack) by its product_id, including its tech-card ' +
      'ingredient list (brutto/netto/selfprice per ingredient) and overall cost. Costs are in ' +
      'minor currency units.',
    kind: 'read',
    posterMethod: 'menu.getPrepack',
    httpMethod: 'GET',
    inputSchema: {
      product_id: positiveInt.describe('Prepack product ID (see poster_menu_get_prepacks).'),
    },
    buildRequest: (input) => ({ query: { product_id: input.product_id } }),
  }),

  defineTool({
    name: 'poster_menu_create_prepack',
    title: 'Create a semi-finished product (prepack)',
    description:
      'Creates a semi-finished product (prepack) -- a tech-card intermediate that dishes and other ' +
      'prepacks reference as ingredient type 2. ingredients uses the same brutto/netto shape as ' +
      'the dish tools, plus the full per-ingredient prep-step flags (clear/cook/fry/stew/bake), ' +
      "which this endpoint does expose (unlike the dish endpoints); a prepack's tech card may " +
      'itself contain other prepacks (type 2). Requires POSTER_ALLOW_WRITE=true. Returns the new ' +
      'prepack product ID -- call poster_menu_get_prepack afterward to confirm the computed cost.',
    kind: 'write',
    posterMethod: 'menu.createPrepack',
    httpMethod: 'POST',
    inputSchema: {
      product_name: z.string().min(1).max(255).describe('Prepack name.'),
      ingredients: prepackTechCardIngredient
        .array()
        .min(1)
        .max(200)
        .describe('Tech-card ingredient list.'),
    },
    buildRequest: (input) => ({
      body: {
        product_name: input.product_name,
        ingredient: input.ingredients.map((i) => ({
          id: i.ingredient_id,
          type: i.type,
          brutto: i.brutto,
          netto: i.netto,
          lock: i.lock,
          clear: i.clear,
          cook: i.cook,
          fry: i.fry,
          stew: i.stew,
          bake: i.bake,
        })),
      },
    }),
  }),

  defineTool({
    name: 'poster_menu_update_prepack',
    title: 'Update a semi-finished product (prepack) and its tech card',
    description:
      'Updates a semi-finished product (prepack): its name and its tech-card ingredient list ' +
      '(brutto/netto plus prep-step flags per ingredient, same shape as ' +
      'poster_menu_create_prepack). Requires POSTER_ALLOW_WRITE=true. Call ' +
      'poster_menu_get_prepack first and pass its product_name back unchanged unless a rename is ' +
      'intended -- Poster update endpoints treat the submitted fields as the new full state, not a ' +
      'patch. Likewise the ingredients array replaces the stored tech card with exactly what is ' +
      'given here: include every ingredient that should remain, not only the ones being changed. ' +
      "The body shape matches Poster's own docs example (which sends only prepack_id, " +
      'product_name, and the ingredient array -- no updateDish-style extra identity fields). The ' +
      'response is an ID only -- call poster_menu_get_prepack afterward to confirm the ' +
      'recalculated cost.',
    kind: 'write',
    posterMethod: 'menu.updatePrepack',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      product_id: positiveInt.describe(
        'Prepack product ID to update (see poster_menu_get_prepacks). Sent to Poster as ' +
          'prepack_id -- the read side calls it product_id, the write side prepack_id, same ' +
          'naming split as the dish endpoints.',
      ),
      product_name: z
        .string()
        .min(1)
        .max(255)
        .describe(
          "The prepack's product_name from poster_menu_get_prepack. Pass it through unchanged " +
            'unless the intent is to rename.',
        ),
      ingredients: prepackTechCardIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete tech-card ingredient list to set on this prepack.'),
    },
    buildRequest: (input) => ({
      body: {
        prepack_id: input.product_id,
        product_name: input.product_name,
        ingredient: input.ingredients.map((i) => ({
          id: i.ingredient_id,
          type: i.type,
          brutto: i.brutto,
          netto: i.netto,
          lock: i.lock,
          clear: i.clear,
          cook: i.cook,
          fry: i.fry,
          stew: i.stew,
          bake: i.bake,
        })),
      },
    }),
  }),

  defineTool({
    name: 'poster_menu_remove_prepack',
    title: 'Remove a semi-finished product (prepack)',
    description:
      'Permanently removes a semi-finished product (prepack). Check dish tech cards first ' +
      '(poster_menu_get_product) -- removing a prepack that dishes still reference as a type-2 ' +
      'ingredient breaks those tech cards. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removePrepack',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      product_id: positiveInt.describe(
        'Prepack product ID to remove (see poster_menu_get_prepacks). Sent to Poster as prepack_id.',
      ),
    },
    buildRequest: (input) => ({ body: { prepack_id: input.product_id } }),
  }),

  defineTool({
    name: 'poster_menu_update_dish_ingredients',
    title: "Edit a dish's tech card (ingredients)",
    description:
      "Sets a dish's tech-card ingredient list (brutto/netto weights per ingredient). Requires " +
      'POSTER_ALLOW_WRITE=true. This replaces the ingredient list Poster stores for the dish with ' +
      'exactly the array given here -- include every ingredient that should remain on the dish, not ' +
      "only the ones you're changing, or they may be dropped. Poster does not document whether " +
      'this endpoint merges or fully replaces the list server-side, so if you are relying on this ' +
      "in production, verify the exact behavior on a low-stakes dish first. Poster's API rejects " +
      "this call without a full set of the dish's other identity fields, despite its own docs " +
      'marking every one of them optional (discovered by live testing, one "Bad X value" error at ' +
      'a time) -- call poster_menu_get_product first and pass its weight_flag, workshop, ' +
      'menu_category_id, product_name, different_spots_prices, product_color (its `color` field), ' +
      'and nodiscount straight through unchanged. This tool does not intend to change any of those ' +
      "properties; they're required here only because Poster's API demands them on every update. " +
      "The dish's current modifier groups are read first and sent back unchanged (Poster deletes " +
      'any group an updateDish call leaves out). The response is the updated dish ID only -- call ' +
      'poster_menu_get_product afterward to confirm the recalculated cost and margin.',
    kind: 'write',
    posterMethod: 'menu.updateDish',
    httpMethod: 'POST',
    inputSchema: {
      product_id: positiveInt.describe('Dish ID to update.'),
      weight_flag: z
        .union([z.literal(0), z.literal(1)])
        .describe(
          "The dish's current weight_flag from poster_menu_get_product (0 = sold by piece, " +
            '1 = sold by weight). Pass it through unchanged.',
        ),
      workshop: positiveInt.describe(
        "The dish's current workshop (station) ID from poster_menu_get_product. Pass it through unchanged.",
      ),
      menu_category_id: positiveInt.describe(
        "The dish's current menu_category_id from poster_menu_get_product. Pass it through unchanged.",
      ),
      product_name: z
        .string()
        .min(1)
        .describe(
          "The dish's current product_name from poster_menu_get_product. Pass it through unchanged.",
        ),
      different_spots_prices: z
        .union([z.literal(0), z.literal(1)])
        .describe(
          "The dish's current different_spots_prices from poster_menu_get_product (0 = same " +
            'price everywhere, 1 = per-location prices). Pass it through unchanged.',
        ),
      product_color: z
        .string()
        .min(1)
        .describe(
          "The dish's current color from poster_menu_get_product (note: that field is named " +
            '`color` on the read side, `product_color` here). Pass it through unchanged.',
        ),
      nodiscount: z
        .union([z.literal(0), z.literal(1)])
        .describe(
          "The dish's current nodiscount from poster_menu_get_product (0 = discounts can apply, " +
            '1 = discounts cannot apply). Pass it through unchanged.',
        ),
      ingredients: techCardIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete tech-card ingredient list to set on this dish.'),
    },
    idempotent: true,
    preload: loadDish,
    buildRequest: (input, preloaded) => ({
      body: {
        dish_id: input.product_id,
        weight_flag: input.weight_flag,
        workshop: input.workshop,
        menu_category_id: input.menu_category_id,
        product_name: input.product_name,
        different_spots_prices: input.different_spots_prices,
        product_color: input.product_color,
        nodiscount: input.nodiscount,
        ingredient: input.ingredients.map((i) => ({
          id: i.ingredient_id,
          type: i.type,
          brutto: i.brutto,
          netto: i.netto,
          lock: i.lock,
          clear: i.clear,
        })),
        ...keepModificationGroups(preloaded),
      },
    }),
  }),

  defineTool({
    name: 'poster_menu_update_dish_modifiers',
    title: 'Edit or add modifiers in a dish modifier group',
    description:
      'Renames or re-prices existing dish modifiers (modificators), changes what they write off, ' +
      'adds new ones, and edits the group itself (name, min/max picks) -- all within one modifier ' +
      'group. Only what is named changes: the tool reads the dish, edits that group in place by ' +
      'its ids, and sends back every other group, modifier and the tech card unchanged, because ' +
      'Poster deletes whatever an updateDish call leaves out. Display order (sort_order) is sent ' +
      'back too, and update[].sort_order moves a modifier. ' +
      sharedGroupWarning +
      'To remove modifiers use poster_menu_remove_dish_modifiers. Poster refuses modifiers on a ' +
      'dish sold by weight or in a promotion. Requires POSTER_ALLOW_WRITE=true. Returns the dish ID.',
    kind: 'write',
    posterMethod: 'menu.updateDish',
    httpMethod: 'POST',
    idempotent: false,
    inputSchema: {
      ...dishModifierTarget,
      group_name: z.string().min(1).max(255).optional().describe('New name for the group.'),
      num_min: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('New minimum number of modifiers to pick from the group.'),
      num_max: z.coerce
        .number()
        .int()
        .min(1)
        .optional()
        .describe('New maximum number of modifiers to pick from the group.'),
      update: z
        .object({
          dish_modification_id: positiveInt.describe(
            'Modifier to edit, from group_modifications[].modifications[].dish_modification_id.',
          ),
          name: z.string().min(1).max(255).optional().describe('New modifier name.'),
          price: modifierPrice.optional(),
          brutto: modifierBrutto.optional(),
          ingredient_id: positiveInt
            .optional()
            .describe('New ingredient/product/prepack the modifier writes off.'),
          type: dishModificationType.optional(),
          sort_order: z.coerce
            .number()
            .int()
            .min(0)
            .optional()
            .describe('New display position (lower shows first), as read in sort_order.'),
        })
        .array()
        .max(100)
        .optional()
        .describe('Modifiers to change; fields left out keep their current values.'),
      add: z
        .object({
          name: z.string().min(1).max(255).describe('Modifier name.'),
          type: dishModificationType,
          ingredient_id: positiveInt.describe(
            'Ingredient/product/prepack the modifier writes off (see poster_menu_get_ingredients).',
          ),
          brutto: modifierBrutto,
          price: modifierPrice,
        })
        .array()
        .max(100)
        .optional()
        .describe('New modifiers to append to the group.'),
    },
    preload: loadDish,
    buildRequest: (input, preloaded) => {
      const dish = preloaded as RawDish;
      const groups = currentModificationGroups(dish);
      const group = targetGroup(input.product_id, input.dish_modification_group_id, groups);
      if (
        input.group_name === undefined &&
        input.num_min === undefined &&
        input.num_max === undefined &&
        !input.update?.length &&
        !input.add?.length
      ) {
        throw new ToolInputError(
          'Nothing to change: give group_name, num_min, num_max, update or add.',
        );
      }

      if (input.group_name !== undefined) group.name = input.group_name;
      if (input.num_min !== undefined) group.minNum = input.num_min;
      if (input.num_max !== undefined) group.maxNum = input.num_max;
      if (group.minNum > group.maxNum) {
        throw new ToolInputError(`num_min (${group.minNum}) exceeds num_max (${group.maxNum}).`);
      }
      for (const change of input.update ?? []) {
        const modifier = requireModifier(group, change.dish_modification_id);
        if (change.name !== undefined) modifier.name = change.name;
        if (change.price !== undefined) modifier.price = change.price;
        if (change.brutto !== undefined) modifier.brutto = change.brutto;
        if (change.ingredient_id !== undefined) modifier.ingredientId = change.ingredient_id;
        if (change.type !== undefined) modifier.type = change.type;
        if (change.sort_order !== undefined) modifier.sort_order = change.sort_order;
      }
      for (const added of input.add ?? []) {
        group.modifications.push({
          sort_order: Math.max(-1, ...group.modifications.map((m) => m.sort_order)) + 1,
          ingredientId: added.ingredient_id,
          type: added.type,
          name: added.name,
          brutto: added.brutto,
          price: added.price,
        });
      }
      return { body: dishStateBody(input.product_id, dish, groups) };
    },
  }),

  defineTool({
    name: 'poster_menu_remove_dish_modifiers',
    title: 'Remove modifiers from a dish modifier group',
    description:
      'Removes modifiers (modificators) from one dish modifier group. The tool reads the dish and ' +
      'sends back everything else -- other groups, the remaining modifiers, the tech card -- ' +
      'unchanged, leaving out only the named modifiers, which is how Poster deletes them. ' +
      sharedGroupWarning +
      'It will not empty a group. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true. ' +
      'Returns the dish ID.',
    kind: 'delete',
    posterMethod: 'menu.updateDish',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      ...dishModifierTarget,
      dish_modification_ids: positiveInt
        .array()
        .min(1)
        .max(100)
        .describe(
          'Modifiers to remove, from group_modifications[].modifications[].dish_modification_id.',
        ),
    },
    preload: loadDish,
    buildRequest: (input, preloaded) => {
      const dish = preloaded as RawDish;
      const groups = currentModificationGroups(dish);
      const group = targetGroup(input.product_id, input.dish_modification_group_id, groups);
      for (const id of input.dish_modification_ids) requireModifier(group, id);
      const remove = new Set(input.dish_modification_ids);
      group.modifications = group.modifications.filter((m) => !remove.has(m.dish_modification_id!));
      if (group.modifications.length === 0) {
        throw new ToolInputError(
          `Removing these would leave group ${group.dish_modification_group_id} empty; keep at least one modifier.`,
        );
      }
      return { body: dishStateBody(input.product_id, dish, groups) };
    },
  }),

  defineTool({
    name: 'poster_menu_get_workshops',
    title: 'List stations (workshops)',
    description:
      'Lists every station (workshop) on the account: workshop_id, workshop_name, and a `delete` ' +
      'flag ("0" = active, "1" = removed, returned unfiltered). This is where the `workshop` ID ' +
      'that poster_menu_create_product, poster_menu_create_dish, poster_menu_update_product and ' +
      'poster_menu_update_dish require comes from -- resolve it here rather than guessing, and ' +
      'skip entries with delete="1".',
    kind: 'read',
    posterMethod: 'menu.getWorkshops',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_menu_get_workshop',
    title: 'Get a station (workshop)',
    description:
      'Retrieves one station (workshop) by ID: workshop_id, workshop_name, and a `delete` flag ' +
      '("0" = active, "1" = removed). poster_menu_get_workshops is the cheaper choice when ' +
      'scanning; use this to confirm a single known ID still exists before assigning products to ' +
      'it.',
    kind: 'read',
    posterMethod: 'menu.getWorkshop',
    httpMethod: 'GET',
    inputSchema: {
      workshop_id: positiveInt.describe('Station ID (see poster_menu_get_workshops).'),
    },
    buildRequest: (input) => ({ query: { workshop_id: input.workshop_id } }),
  }),

  defineTool({
    name: 'poster_menu_create_workshop',
    title: 'Create a station (workshop)',
    description:
      'Creates a station (workshop) -- the kitchen/bar destination a product or dish is routed to ' +
      'on the POS. Returns the new workshop ID, usable straight away as the `workshop` field of ' +
      'poster_menu_create_product and poster_menu_create_dish. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.createWorkshop',
    httpMethod: 'POST',
    inputSchema: {
      workshop_name: z.string().min(1).max(255).describe('Station name, e.g. "Bar".'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_workshop',
    title: 'Rename a station (workshop)',
    description:
      'Renames a station (workshop); the name is the only property Poster exposes here. Returns ' +
      "the updated workshop ID. (Poster's own request example mislabels the field as " +
      '`product_name`; its parameter table says workshop_name, which is what this tool sends.) ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateWorkshop',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      workshop_id: positiveInt.describe('Station ID to rename (see poster_menu_get_workshops).'),
      workshop_name: z.string().min(1).max(255).describe('New station name.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_remove_workshop',
    title: 'Remove a station (workshop)',
    description:
      'Removes a station (workshop), returning true on success. Check first which products and ' +
      "dishes route to it (poster_menu_get_products exposes each item's `workshop`): Poster does " +
      'not document what happens to items still pointing at a removed station, and there is no ' +
      'recoverWorkshop endpoint. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeWorkshop',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      workshop_id: positiveInt.describe('Station ID to remove (see poster_menu_get_workshops).'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_get_categories_ingredients',
    title: 'List ingredient categories',
    description:
      'Lists the ingredient categories -- the storeroom grouping used by ingredients, which is a ' +
      'separate tree from the menu categories that poster_menu_get_categories returns. Each entry ' +
      "has category_id and the category name (Poster's response example labels that field `name` " +
      'while its parameter table calls it category_name, so read whichever is present). This is ' +
      'where the category_id for poster_menu_create_ingredient and poster_menu_update_ingredient ' +
      'comes from.',
    kind: 'read',
    posterMethod: 'menu.getCategoriesIngredients',
    httpMethod: 'GET',
    inputSchema: {
      id_1c: z
        .boolean()
        .optional()
        .describe(
          "Also return each category's 1C accounting ID. Sent to Poster as the `1c` param.",
        ),
    },
    buildRequest: (input) => ({ query: { '1c': input.id_1c } }),
  }),

  defineTool({
    name: 'poster_menu_get_category_ingredients',
    title: 'Get an ingredient category',
    description:
      'Retrieves one ingredient category by ID: category_id and its name (labelled `name` in ' +
      "Poster's response example, category_name in its parameter table). Ingredient categories are " +
      'a separate tree from menu categories -- for those use poster_menu_get_category. ' +
      'poster_menu_get_categories_ingredients is the cheaper choice when scanning.',
    kind: 'read',
    posterMethod: 'menu.getCategoryIngredients',
    httpMethod: 'GET',
    inputSchema: {
      category_id: positiveInt.describe(
        'Ingredient category ID (see poster_menu_get_categories_ingredients).',
      ),
      id_1c: z
        .boolean()
        .optional()
        .describe("Also return the category's 1C accounting ID. Sent to Poster as the `1c` param."),
    },
    buildRequest: (input) => ({
      query: { category_id: input.category_id, '1c': input.id_1c },
    }),
  }),

  defineTool({
    name: 'poster_menu_create_category_ingredients',
    title: 'Create an ingredient category',
    description:
      'Creates an ingredient category (the storeroom grouping, not a menu category -- for those ' +
      'use poster_menu_create_category). Returns the new category ID, usable as the category_id ' +
      'of poster_menu_create_ingredient. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.createCategoryIngredients',
    httpMethod: 'POST',
    inputSchema: {
      category_name: z.string().min(1).max(255).describe('Ingredient category name.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_update_category_ingredients',
    title: 'Rename an ingredient category',
    description:
      'Renames an ingredient category; the name is the only property Poster exposes here. Returns ' +
      'the updated category ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'menu.updateCategoryIngredients',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe(
        'Ingredient category ID to rename (see poster_menu_get_categories_ingredients).',
      ),
      category_name: z.string().min(1).max(255).describe('New ingredient category name.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_menu_remove_category_ingredients',
    title: 'Remove an ingredient category',
    description:
      'Removes an ingredient category. with_ingredients decides the blast radius: 0 (the default) ' +
      'removes only the category, 1 ALSO REMOVES EVERY INGREDIENT IN IT -- which can break the ' +
      'tech cards of every dish and prepack using them (poster_menu_get_product, ' +
      'poster_menu_get_prepack). List the members with poster_menu_get_ingredients before passing ' +
      '1, and there is no recover endpoint for either. Responds with a `success` message string ' +
      'rather than an ID. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'menu.removeCategoryIngredients',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe(
        'Ingredient category ID to remove (see poster_menu_get_categories_ingredients).',
      ),
      with_ingredients: zeroOrOne
        .optional()
        .describe(
          'Also delete the ingredients inside the category: 0 = no (default, category only), ' +
            '1 = yes, delete every ingredient in it too.',
        ),
    },
    buildRequest: (input) => ({ body: input }),
  }),
];
