import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { TECH_CARD_ELEMENT_TYPE, entityTypeSchema } from '../schemas/posterEnums.js';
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
    name: 'poster_menu_get_products',
    title: 'List menu products and dishes',
    description:
      'Lists products and dishes from the Poster menu, with prices, categories, and modifications. Optionally filter by category.',
    kind: 'read',
    posterMethod: 'menu.getProducts',
    httpMethod: 'GET',
    inputSchema: {
      category_id: positiveInt.optional().describe('Only return products in this category.'),
      type: z
        .enum(['products', 'dishes'])
        .optional()
        .describe('Restrict results to plain products or manufactured dishes.'),
    },
    buildRequest: (input) => ({
      query: { category_id: input.category_id, type: input.type },
    }),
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
    name: 'poster_menu_create_product',
    title: 'Create a menu product (no tech card)',
    description:
      'Creates a simple product -- a bought-and-resold item without a tech card (for dishes with ' +
      'recipes, use poster_menu_create_dish). cost and price are in minor currency units. ' +
      'workshop is mandatory on cafe-type accounts; product_code applies to store-type accounts ' +
      'only. Products with modifiers or per-location prices are not supported by this tool (they ' +
      "use Poster's indexed-key body encoding) -- create those in the Poster admin instead; " +
      'modifications is always sent as 0. Requires POSTER_ALLOW_WRITE=true. Returns the new ' +
      'product ID.',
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
    name: 'poster_menu_create_dish',
    title: 'Create a dish (with tech card)',
    description:
      'Creates a dish -- a menu item manufactured from a tech card of ingredients (for simple ' +
      'resold items, use poster_menu_create_product). ingredients uses the same shape as ' +
      'poster_menu_update_dish_ingredients (brutto/netto per ingredient). price/visible are ' +
      'objects keyed by spot_id (e.g. {"1": 5500}); the price unit is documented inconsistently ' +
      'by Poster (their example looks like major units, but its own product endpoints use minor ' +
      'units) and is not yet live-verified -- create one test dish and check the admin UI before ' +
      'bulk use. Modifier groups are not supported by this tool. Requires POSTER_ALLOW_WRITE=true. ' +
      'Returns the new dish ID.',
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
      'The response is the updated dish ID only -- call poster_menu_get_product afterward to ' +
      'confirm the recalculated cost and margin.',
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
    buildRequest: (input) => ({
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
      },
    }),
  }),
];
