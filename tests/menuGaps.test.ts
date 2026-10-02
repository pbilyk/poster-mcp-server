import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PosterClient } from '../src/posterClient.js';
import { menuTools, resetCategoryScan } from '../src/tools/menu.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = menuTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

/** The tools this file covers, with the kind that gates their registration behind env flags. */
const addedTools = {
  poster_menu_get_category: 'read',
  poster_menu_update_product: 'write',
  poster_menu_update_dish: 'write',
  poster_menu_update_ingredient: 'write',
  poster_menu_recover_product: 'write',
  poster_menu_recover_dish: 'write',
  poster_menu_recover_category: 'write',
  poster_menu_get_workshops: 'read',
  poster_menu_get_workshop: 'read',
  poster_menu_create_workshop: 'write',
  poster_menu_update_workshop: 'write',
  poster_menu_remove_workshop: 'delete',
  poster_menu_get_categories_ingredients: 'read',
  poster_menu_get_category_ingredients: 'read',
  poster_menu_create_category_ingredients: 'write',
  poster_menu_update_category_ingredients: 'write',
  poster_menu_remove_category_ingredients: 'delete',
} as const;

describe('menu tool registry hygiene', () => {
  it('gives every added tool the kind that gates its env flag, and matching annotations', () => {
    for (const [name, kind] of Object.entries(addedTools)) {
      const tool = find(name);
      expect(`${name}:${tool.kind}`).toBe(`${name}:${kind}`);
      expect(tool.annotations.readOnlyHint).toBe(kind === 'read');
      expect(tool.annotations.destructiveHint).toBe(kind === 'delete');
      expect(tool.httpMethod).toBe(kind === 'read' ? 'GET' : 'POST');
    }
  });

  it('keeps every menu tool name unique', () => {
    const names = menuTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('menu read gaps', () => {
  it('reads one category, mapping id_1c onto Poster\'s "1c" query param', () => {
    const tool = find('poster_menu_get_category');
    expect(tool.posterMethod).toBe('menu.getCategory');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    expect(tool.buildRequest(schema.parse({ category_id: 30 })).query).toEqual({
      category_id: 30,
      '1c': undefined,
    });
    expect(tool.buildRequest(schema.parse({ category_id: 30, id_1c: true })).query).toEqual({
      category_id: 30,
      '1c': true,
    });
  });

  it('lists workshops with no parameters and reads one by workshop_id', () => {
    const list = find('poster_menu_get_workshops');
    expect(list.posterMethod).toBe('menu.getWorkshops');
    expect(list.buildRequest(z.object(list.inputSchema).parse({}))).toEqual({});

    const one = find('poster_menu_get_workshop');
    expect(one.posterMethod).toBe('menu.getWorkshop');
    const schema = z.object(one.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(one.buildRequest(schema.parse({ workshop_id: 2 })).query).toEqual({ workshop_id: 2 });
  });

  it('lists and reads ingredient categories, both accepting the 1c flag', () => {
    const list = find('poster_menu_get_categories_ingredients');
    expect(list.posterMethod).toBe('menu.getCategoriesIngredients');
    expect(list.buildRequest(z.object(list.inputSchema).parse({ id_1c: true })).query).toEqual({
      '1c': true,
    });

    const one = find('poster_menu_get_category_ingredients');
    expect(one.posterMethod).toBe('menu.getCategoryIngredients');
    const schema = z.object(one.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(one.buildRequest(schema.parse({ category_id: 3 })).query).toEqual({
      category_id: 3,
      '1c': undefined,
    });
  });
});

describe('poster_menu_update_product', () => {
  const tool = find('poster_menu_update_product');
  const schema = z.object(tool.inputSchema);

  it('sends product_id as `id` and the identity fields Poster demands', () => {
    expect(tool.posterMethod).toBe('menu.updateProduct');
    expect(tool.annotations.idempotentHint).toBe(true);
    // Poster rejects an update missing the identity fields, so the schema must too.
    expect(() => schema.parse({ product_id: 142, product_name: 'Bread' })).toThrow();

    const parsed = schema.parse({
      product_id: 142,
      product_name: 'Bread',
      menu_category_id: 0,
      different_spots_prices: 1,
      workshop: 1,
      weight_flag: 0,
      color: 'blue',
      barcode: '4820098749621',
      price: { '1': 3100, '2': 3200 },
      visible: 1,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      id: 142,
      product_name: 'Bread',
      menu_category_id: 0,
      different_spots_prices: 1,
      workshop: 1,
      weight_flag: 0,
      color: 'blue',
      barcode: '4820098749621',
      price: { '1': 3100, '2': 3200 },
      visible: 1,
      modifications: 0,
      product_code: undefined,
    });
  });

  // The tool cannot build Poster's indexed modifier body, so it pins modifications to 0 rather
  // than letting a caller believe modifiers survived the update.
  it('never lets a caller set modifications, and never forwards product_id verbatim', () => {
    const parsed = schema.parse({
      product_id: 142,
      product_name: 'Bread',
      menu_category_id: 0,
      different_spots_prices: 0,
      modifications: 1,
    });
    const body = tool.buildRequest(parsed).body as Record<string, unknown>;
    expect(body.modifications).toBe(0);
    expect(body).not.toHaveProperty('product_id');
    expect(tool.description).toContain('modifications: 0');
  });

  it('accepts a scalar price and rejects a non-numeric spot key', () => {
    const base = {
      product_id: 142,
      product_name: 'Bread',
      menu_category_id: 0,
      different_spots_prices: 0,
    };
    expect(schema.parse({ ...base, price: 3100 }).price).toBe(3100);
    expect(() => schema.parse({ ...base, price: { main: 3100 } })).toThrow();
    expect(() => schema.parse({ ...base, visible: 2 })).toThrow();
  });
});

describe('poster_menu_update_dish', () => {
  const tool = find('poster_menu_update_dish');
  const schema = z.object(tool.inputSchema);
  const identity = {
    product_id: 171,
    product_name: 'Veal burger',
    menu_category_id: 10,
    workshop: 2,
    weight_flag: 0,
    different_spots_prices: 1,
    product_color: 'red',
    nodiscount: 0,
  };

  it('sends product_id as dish_id and maps the tech card onto `ingredient`', () => {
    expect(tool.posterMethod).toBe('menu.updateDish');
    const parsed = schema.parse({
      ...identity,
      barcode: '159687',
      price: { '1': 55, '2': 57 },
      visible: { '1': 1, '2': 0 },
      ingredients: [{ ingredient_id: 815, type: 1, brutto: 3, netto: 6, lock: 1, clear: 1 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      dish_id: 171,
      product_name: 'Veal burger',
      menu_category_id: 10,
      workshop: 2,
      weight_flag: 0,
      different_spots_prices: 1,
      product_color: 'red',
      nodiscount: 0,
      barcode: '159687',
      price: { '1': 55, '2': 57 },
      visible: { '1': 1, '2': 0 },
      ingredient: [{ id: 815, type: 1, brutto: 3, netto: 6, lock: 1, clear: 1 }],
    });
  });

  // menu.updateDish takes the submitted fields as the dish's new full state, so an omitted tech
  // card risks clearing the recipe -- the schema must not let one through.
  it('requires the full tech card, rejecting an update that omits it', () => {
    expect(() => schema.parse(identity)).toThrow();
    expect(() => schema.parse({ ...identity, ingredients: [] })).toThrow();
    expect(tool.description).toContain('poster_menu_update_dish_ingredients');
  });

  it('rejects a tech-card element type outside the 1/2 tech-card enum', () => {
    expect(() =>
      schema.parse({
        ...identity,
        ingredients: [{ ingredient_id: 815, type: 3, brutto: 3, netto: 6 }],
      }),
    ).toThrow();
  });
});

describe('poster_menu_update_ingredient', () => {
  const tool = find('poster_menu_update_ingredient');
  const schema = z.object(tool.inputSchema);

  it('sends ingredient_id as `id` with every other field optional', () => {
    expect(tool.posterMethod).toBe('menu.updateIngredient');
    expect(() => schema.parse({ ingredient_name: 'Lemon' })).toThrow();

    const parsed = schema.parse({
      ingredient_id: 811,
      ingredient_name: 'Lemon',
      category_id: 4,
      type: 'p',
      weight_ingredient: 150,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      id: 811,
      ingredient_name: 'Lemon',
      category_id: 4,
      type: 'p',
      weight_ingredient: 150,
    });
  });

  it('rejects an unknown unit and an out-of-range loss rate', () => {
    expect(() => schema.parse({ ingredient_id: 811, type: 'oz' })).toThrow();
    expect(() => schema.parse({ ingredient_id: 811, loss_fry: 101 })).toThrow();
  });
});

// Poster does not document tax_id/fiscal_code on these four endpoints, but live testing
// (2026-08-21) shows all four accept and persist both, and omitting them preserves stored values.
describe('tax_id + fiscal_code on product/dish create+update', () => {
  const cases: Record<string, Record<string, unknown>> = {
    poster_menu_create_product: { product_name: 'Cola', menu_category_id: 3 },
    poster_menu_update_product: {
      product_id: 142,
      product_name: 'Cola',
      menu_category_id: 3,
      different_spots_prices: 0,
    },
    poster_menu_create_dish: { product_name: 'Soup', menu_category_id: 3 },
    poster_menu_update_dish: {
      product_id: 171,
      product_name: 'Soup',
      menu_category_id: 3,
      workshop: 2,
      weight_flag: 0,
      different_spots_prices: 0,
      product_color: 'red',
      nodiscount: 0,
      ingredients: [{ ingredient_id: 815, type: 1, brutto: 3, netto: 3 }],
    },
  };

  for (const [name, base] of Object.entries(cases)) {
    it(`${name} passes both through when given, and omits both when omitted`, () => {
      const tool = find(name);
      const schema = z.object(tool.inputSchema);

      const body = tool.buildRequest(
        schema.parse({ ...base, tax_id: 1, fiscal_code: '2202100000' }),
      ).body as Record<string, unknown>;
      expect(body.tax_id).toBe(1);
      expect(body.fiscal_code).toBe('2202100000');

      const bare = tool.buildRequest(schema.parse(base)).body as Record<string, unknown>;
      expect(bare).not.toHaveProperty('tax_id');
      expect(bare).not.toHaveProperty('fiscal_code');
    });
  }

  // All four tools spread the same taxFiscalFields const, so one tool covers the regex.
  it('rejects a non-digit or overlong fiscal_code', () => {
    const schema = z.object(find('poster_menu_create_product').inputSchema);
    const base = cases.poster_menu_create_product;
    expect(() => schema.parse({ ...base, fiscal_code: '22ABC' })).toThrow();
    expect(() => schema.parse({ ...base, fiscal_code: '1'.repeat(16) })).toThrow();
  });
});

describe('menu recover tools', () => {
  it('recovers a product and a dish, both requiring a destination category', () => {
    for (const [name, method] of [
      ['poster_menu_recover_product', 'menu.recoverProduct'],
      ['poster_menu_recover_dish', 'menu.recoverDish'],
    ] as const) {
      const tool = find(name);
      expect(tool.posterMethod).toBe(method);
      const schema = z.object(tool.inputSchema);
      expect(() => schema.parse({ product_id: 48 })).toThrow();

      const parsed = schema.parse({
        product_id: 48,
        menu_category_id: 10,
        workshop: 3,
        tax_id: 1,
      });
      expect(tool.buildRequest(parsed).body).toEqual({
        product_id: 48,
        menu_category_id: 10,
        workshop: 3,
        tax_id: 1,
      });
    }
  });

  it('recovers a category by category_id with an optional parent', () => {
    const tool = find('poster_menu_recover_category');
    expect(tool.posterMethod).toBe('menu.recoverCategory');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    expect(tool.buildRequest(schema.parse({ category_id: 48 })).body).toEqual({ category_id: 48 });
    expect(
      tool.buildRequest(schema.parse({ category_id: 48, parent_category_id: 10 })).body,
    ).toEqual({ category_id: 48, parent_category_id: 10 });
  });
});

describe('workshop write tools', () => {
  it('creates a workshop from a name alone', () => {
    const tool = find('poster_menu_create_workshop');
    expect(tool.posterMethod).toBe('menu.createWorkshop');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ workshop_name: '' })).toThrow();
    expect(tool.buildRequest(schema.parse({ workshop_name: 'Grill' })).body).toEqual({
      workshop_name: 'Grill',
    });
  });

  // Poster's own example mislabels the field `product_name`; its parameter table says
  // workshop_name, and sending the example's key would silently rename nothing.
  it("renames a workshop with workshop_name, not the docs example's product_name", () => {
    const tool = find('poster_menu_update_workshop');
    expect(tool.posterMethod).toBe('menu.updateWorkshop');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ workshop_id: 5 })).toThrow();

    const body = tool.buildRequest(schema.parse({ workshop_id: 5, workshop_name: 'Sushi' })).body;
    expect(body).toEqual({ workshop_id: 5, workshop_name: 'Sushi' });
    expect(body).not.toHaveProperty('product_name');
  });

  it('removes a workshop as a delete-kind tool', () => {
    const tool = find('poster_menu_remove_workshop');
    expect(tool.posterMethod).toBe('menu.removeWorkshop');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ workshop_id: 2 })).body).toEqual({ workshop_id: 2 });
  });
});

describe('ingredient category write tools', () => {
  it('creates and renames an ingredient category', () => {
    const create = find('poster_menu_create_category_ingredients');
    expect(create.posterMethod).toBe('menu.createCategoryIngredients');
    expect(() => z.object(create.inputSchema).parse({})).toThrow();
    expect(
      create.buildRequest(z.object(create.inputSchema).parse({ category_name: 'Vegetables' })).body,
    ).toEqual({ category_name: 'Vegetables' });

    const update = find('poster_menu_update_category_ingredients');
    expect(update.posterMethod).toBe('menu.updateCategoryIngredients');
    const schema = z.object(update.inputSchema);
    expect(() => schema.parse({ category_name: 'Fruit' })).toThrow();
    expect(
      update.buildRequest(schema.parse({ category_id: 2, category_name: 'Fruit' })).body,
    ).toEqual({ category_id: 2, category_name: 'Fruit' });
  });

  // with_ingredients: 1 deletes every ingredient in the category, so it must never be defaulted
  // on by this tool -- an omitted flag has to reach Poster as omitted, not as 1.
  it('removes a category, leaving with_ingredients off unless asked for', () => {
    const tool = find('poster_menu_remove_category_ingredients');
    expect(tool.posterMethod).toBe('menu.removeCategoryIngredients');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    expect(tool.buildRequest(schema.parse({ category_id: 2 })).body).toEqual({
      category_id: 2,
      with_ingredients: undefined,
    });
    expect(tool.buildRequest(schema.parse({ category_id: 2, with_ingredients: 1 })).body).toEqual({
      category_id: 2,
      with_ingredients: 1,
    });
    expect(() => schema.parse({ category_id: 2, with_ingredients: 2 })).toThrow();
  });
});

describe('poster_menu_get_products name filter', () => {
  const tool = find('poster_menu_get_products');
  const schema = z.object(tool.inputSchema);
  const menu = [
    { product_id: '1', product_name: 'Колд  брю', menu_category_id: '5' },
    { product_id: '2', product_name: 'Колд брю тонік', menu_category_id: '6' },
    { product_id: '3', product_name: 'Еспресо', menu_category_id: '5' },
    { product_id: '4', product_name: 'Cold brew lemonade', menu_category_id: '5' },
  ];
  // Promise-wrapped so a synchronous throw surfaces as a rejection, as the registry's await does.
  const run = (input: Record<string, unknown>, result: unknown = menu) =>
    Promise.resolve().then(() => tool.transformResponse!(result, schema.parse(input), {} as never));

  it('matches a case-insensitive, whitespace-collapsed substring of product_name', async () => {
    const out = (await run({ name: '  КОЛД брю ' })) as typeof menu;
    expect(out.map((p) => p.product_id)).toEqual(['1', '2']);
  });

  it('leaves category_id/type to Poster and still narrows by name', async () => {
    const input = schema.parse({ category_id: 5, name: 'колд' });
    expect(tool.buildRequest(input).query).toEqual({ category_id: 5, type: undefined });
    const inCategory = menu.filter((p) => p.menu_category_id === '5');
    const out = (await run({ category_id: 5, name: 'колд' }, inCategory)) as typeof menu;
    // "Cold brew lemonade" is the cross-script typo hit ("колд" -> "kold" vs "cold").
    expect(out.map((p) => p.product_id)).toEqual(['1', '4']);
  });

  it("maps type onto Poster's values: dishes -> batchtickets (Poster ignores 'dishes')", () => {
    expect(tool.buildRequest(schema.parse({ type: 'dishes' })).query?.type).toBe('batchtickets');
    expect(tool.buildRequest(schema.parse({ type: 'products' })).query?.type).toBe('products');
  });

  it('returns the response untouched without a name', async () => {
    expect(await run({})).toBe(menu);
  });

  it('rejects an empty name', () => {
    expect(() => schema.parse({ name: '' })).toThrow();
    expect(() => schema.parse({ name: '   ' })).toThrow();
  });

  it('throws, listing the closest names with ids, when nothing matches', async () => {
    const error = await run({ name: 'iced brew' }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.name).toBe('ToolInputError');
    expect(error?.message).toMatch(/no product name contains "iced brew"/i);
    expect(error?.message).toMatch(/^.*"Cold brew lemonade" \(product_id 4\)/m);
    expect(error?.message.indexOf('Cold brew lemonade')).toBeLessThan(
      error?.message.indexOf('Еспресо') ?? -1,
    );
    expect(error?.message).toMatch(/menu's language/);
    expect(error?.message).toMatch(/ask the user to clarify/);
  });

  // Real names from a production menu where "різотто" missed and suggestions were noise.
  const realMenu = [
    { product_id: '1663', product_name: 'Ризото зі спаржевою квасолею, цукіні та пармезаном' },
    { product_id: '10', product_name: 'Шу екзотичне' },
    { product_id: '11', product_name: 'Фото-листівка' },
    { product_id: '12', product_name: 'Дріпи' },
    { product_id: '13', product_name: 'Мед Гірське різнотравʼя, 350г' },
    { product_id: '14', product_name: 'Капучино' },
    { product_id: '15', product_name: 'Картопля фрі' },
    { product_id: '16', product_name: 'Кава по-віденськи' },
  ];

  it.each(['ризото', 'різотто', 'ризотто', 'різото', 'рисотто'])(
    'tolerates typos and і/и look-alikes: "%s" finds the risotto',
    async (name) => {
      const out = (await run({ name }, realMenu)) as typeof realMenu;
      expect(out.map((p) => p.product_id)).toEqual(['1663']);
    },
  );

  it('needs every query word, matched per word in any order', async () => {
    const out = (await run({ name: 'пармезан різото' }, realMenu)) as typeof realMenu;
    expect(out.map((p) => p.product_id)).toEqual(['1663']);
  });

  it('does not fuzz a short query onto unrelated words', async () => {
    const out = (await run({ name: 'кава' }, realMenu)) as typeof realMenu;
    expect(out.map((p) => p.product_id)).toEqual(['16']);
  });

  it('ranks substring hits before fuzzy hits', async () => {
    const coffees = [
      { product_id: '1', product_name: 'Лате' },
      { product_id: '2', product_name: 'Латте' },
    ];
    const out = (await run({ name: 'латте' }, coffees)) as typeof coffees;
    expect(out.map((p) => p.product_id)).toEqual(['2', '1']);
  });

  it('suggests by per-word edit distance, not incidental bigrams', async () => {
    const error = await run({ name: 'різотто грибне' }, [...realMenu].reverse()).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toMatch(/Closest names: "Ризото зі спаржевою/);
  });

  // Real names from a production menu where "апсти" (transposed "пасти") never surfaced pasta.
  const pastaMenu = [
    { product_id: '1495', product_name: 'Паста з томатним соусом та страчателлою ' },
    {
      product_id: '495',
      product_name: 'Вино Beck Ink, Judith Beck (Австрія), сухе червоне, 125 мл',
    },
    { product_id: '1496', product_name: 'паста з песто та пармезаном' },
    { product_id: '1510', product_name: 'Bolt| паста з песто та пармезаном' },
    { product_id: '1511', product_name: 'Bolt| паста з томатним соусом та страчателлою ' },
    {
      product_id: '1217',
      product_name: 'Вино Naked Orange, Heinrich (Австралія), оранж, 125мл',
    },
    { product_id: '1050', product_name: 'Пастуший пиріг' },
    { product_id: '124', product_name: 'Паштел класичний' },
    { product_id: '1907', product_name: 'Песто, 30 г' },
    { product_id: '1757', product_name: 'Постер квадратний' },
    { product_id: '1636', product_name: 'Паска з фісташкою, 300 г' },
    { product_id: '1624', product_name: 'Паска (веган) від Середи' },
    ...realMenu,
  ];

  it.each(['апсти', 'апсті', 'пасти', 'пасту', 'паста'])(
    'forgives a transposition and an inflected ending: "%s" finds the pastas',
    async (name) => {
      const ids = ((await run({ name }, pastaMenu)) as typeof pastaMenu).map((p) => p.product_id);
      expect(ids).toEqual(expect.arrayContaining(['1495', '1496', '1510']));
    },
  );

  // "апст" -> "паст" is a transposition (0.5), "апст" -> "авст" a substitution (1): only the
  // cheaper tier comes back, so the wines one letter off stay out.
  it('returns only the best fuzzy tier for "апсти": pastas, no wines', async () => {
    const ids = ((await run({ name: 'апсти' }, pastaMenu)) as typeof pastaMenu).map(
      (p) => p.product_id,
    );
    expect(ids).toEqual(['1050', '1496', '1495', '1510', '1511']);
  });

  it('relaxes the typo budget only when nothing else matched: "апс" finds the pastas', async () => {
    const ids = ((await run({ name: 'апс' }, pastaMenu)) as typeof pastaMenu).map(
      (p) => p.product_id,
    );
    expect(ids).toEqual(expect.arrayContaining(['1495', '1496', '1510']));
    expect(ids).not.toContain('495');
    expect(ids).not.toContain('1217');
  });

  it('tags typo matches with the name word they matched, as the name spells it', async () => {
    const out = (await run({ name: 'апсти' }, pastaMenu)) as Record<string, unknown>[];
    const matched = (id: string) => out.find((p) => p.product_id === id)?.matched;
    expect([matched('1495'), matched('1496'), matched('1510')]).toEqual([
      'Паста',
      'паста',
      'паста',
    ]);
    const [risotto] = (await run({ name: 'ризотто' }, realMenu)) as Record<string, unknown>[];
    expect(risotto?.matched).toBe('Ризото');
  });

  it('leaves exact substring hits untagged', async () => {
    const out = (await run({ name: 'паста' }, pastaMenu)) as Record<string, unknown>[];
    const row = (id: string) => out.find((p) => p.product_id === id);
    for (const id of ['1495', '1496', '1510']) expect(row(id)).not.toHaveProperty('matched');
    expect(row('1050')?.matched).toBe('Пастуший');
  });

  it('joins multi-word typo matches in query order', async () => {
    const [risotto] = (await run({ name: 'пармезан різотто' }, realMenu)) as Record<
      string,
      unknown
    >[];
    expect(risotto?.matched).toBe('пармезаном Ризото');
  });

  // Production misses: a Cyrillic query for a Latin name, and the reverse.
  const crossScriptMenu = [
    { product_id: '1512', product_name: 'Вино  Azimut Brut Nature (Іспанія), 750мл' },
    { product_id: '486', product_name: 'Kusmi Tea чорний Ерл Грей, 100г' },
    { product_id: '398', product_name: 'Kusmi Tea чорний Ерл Грей' },
    { product_id: '400', product_name: 'Kusmi Tea зелений Жасмин' },
    ...pastaMenu,
  ];

  it.each([
    ['Азімут', ['1512']],
    ['Earl Grey', ['398', '486']],
    ['Kusmi', ['398', '400', '486']],
  ])('matches across scripts: "%s"', async (name, expected) => {
    const out = (await run({ name }, crossScriptMenu)) as Record<string, unknown>[];
    expect(out.map((p) => p.product_id).sort()).toEqual(expected);
  });

  it('reports the cross-script word as the name spells it', async () => {
    const [tea] = (await run({ name: 'Earl Grey' }, crossScriptMenu)) as Record<string, unknown>[];
    expect(tea?.matched).toBe('Ерл Грей');
  });

  it('says the menu is empty instead of listing suggestions', async () => {
    await expect(run({ name: 'cold brew' }, [])).rejects.toThrow(/returned no products/);
  });
});

describe('poster_menu_get_products narrowing guard', () => {
  const tool = find('poster_menu_get_products');
  const schema = z.object(tool.inputSchema);
  const categories = [
    { category_id: '5', category_name: 'Кава', parent_category: '0', fiscal: '0' },
    { category_id: '6', category_name: 'Лимонади', parent_category: '0', fiscal: '0' },
  ];
  const clientWith = () => {
    const call = vi.fn(() => Promise.resolve(categories));
    return { client: { call } as unknown as PosterClient, call };
  };

  it.each([{}, { type: 'dishes' }])(
    'refuses %j before fetching products, listing categories by id',
    async (input) => {
      const { client, call } = clientWith();
      const error = await tool.preload!(schema.parse(input), client).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error?.name).toBe('ToolInputError');
      expect(error?.message).toContain('5 Кава');
      expect(error?.message).toContain('6 Лимонади');
      expect(error?.message).toMatch(/category_id/);
      expect(error?.message).not.toMatch(/\ball\b/);
      expect(error?.message).not.toContain('fiscal');
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith({ method: 'menu.getCategories', httpMethod: 'GET' });
    },
  );

  it.each([{ category_id: 5 }, { name: 'кава' }])(
    'lets %j through without an extra call',
    async (input) => {
      const { client, call } = clientWith();
      await tool.preload!(schema.parse(input), client);
      expect(call).not.toHaveBeenCalled();
    },
  );

  describe('category scan limit', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      resetCategoryScan();
    });
    afterEach(() => vi.useRealTimers());

    const get = (input: Record<string, unknown>) =>
      tool.preload!(schema.parse(input), clientWith().client);

    it('allows five distinct categories and repeats, refuses a sixth until the window passes', async () => {
      for (const id of [1, 2, 3, 4, 5]) await get({ category_id: id });
      await get({ category_id: 3 });
      await get({ name: 'кава', category_id: 9 });
      const error = await get({ category_id: 6 }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error?.name).toBe('ToolInputError');
      expect(error?.message).toMatch(/scanning the menu category by category/);
      expect(error?.message).toMatch(/ask the user/);

      vi.advanceTimersByTime(61_000);
      await get({ category_id: 6 });
    });
  });

  it('defaults to the slim columns, price included to tell same-named items apart', () => {
    expect(tool.defaultFields).toEqual([
      'product_id',
      'product_name',
      'category_name',
      'type',
      'price',
    ]);
  });
});
