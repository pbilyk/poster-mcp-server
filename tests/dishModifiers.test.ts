import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { PosterClient } from '../src/posterClient.js';
import { allToolDefinitions } from '../src/tools/index.js';
import { menuTools } from '../src/tools/menu.js';
import { registerTools } from '../src/tools/registry.js';
import { registerToolSearch } from '../src/tools/toolSearch.js';

const config = {
  posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
  allowWrite: true,
  allowDelete: true,
  auditLog: false,
  requestTimeoutMs: 15_000,
  maxConcurrency: 4,
  toolSearch: true,
} as Config;

/** A trimmed copy of a live menu.getProduct response (Капучино, 2026-10-01), shared group 12. */
function cappuccino() {
  return {
    product_id: '3',
    product_name: 'Капучино',
    type: '2',
    menu_category_id: '8',
    workshop: '6',
    weight_flag: '0',
    different_spots_prices: '1',
    color: 'grey',
    nodiscount: '0',
    barcode: '',
    group_modifications: [
      {
        dish_modification_group_id: 12,
        name: 'Вибір молока, 170 мл - 2',
        num_min: 1,
        num_max: 1,
        type: 1,
        is_deleted: 0,
        modifications: [
          {
            dish_modification_id: 38,
            name: 'Мигдалеве молоно',
            ingredient_id: 185,
            type: 10,
            brutto: 180,
            price: 0,
            sort_order: 2,
          },
          {
            dish_modification_id: 36,
            name: 'Класика',
            ingredient_id: 8,
            type: 10,
            brutto: 180,
            price: 0,
            sort_order: 1,
          },
        ],
      },
      {
        dish_modification_group_id: 5,
        name: 'Old',
        num_min: 0,
        num_max: 1,
        type: 1,
        is_deleted: 1,
        modifications: [],
      },
    ],
    ingredients: [
      {
        ingredient_id: '9',
        structure_type: '1',
        structure_brutto: 8,
        structure_netto: 20,
        structure_lock: '0',
        pr_in_clear: '0',
        pr_in_cook: '0',
        pr_in_fry: '1',
        pr_in_stew: '0',
        pr_in_bake: '0',
      },
    ],
  };
}

const identityBody = {
  dish_id: 3,
  product_name: 'Капучино',
  menu_category_id: 8,
  workshop: 6,
  weight_flag: 0,
  different_spots_prices: 1,
  product_color: 'grey',
  nodiscount: 0,
  ingredient: [
    { id: 9, type: 1, brutto: 8, netto: 20, lock: 0, clear: 0, cook: 0, fry: 1, stew: 0, bake: 0 },
  ],
};

const milkGroup = (modifications: unknown[], extra: Record<string, unknown> = {}) => ({
  dish_modification_group_id: 12,
  type: 1,
  minNum: 1,
  maxNum: 1,
  name: 'Вибір молока, 170 мл - 2',
  modifications,
  ...extra,
});
const classic = {
  dish_modification_id: 36,
  ingredientId: 8,
  type: 10,
  name: 'Класика',
  brutto: 180,
  price: 0,
  sort_order: 1,
};
const almond = {
  dish_modification_id: 38,
  ingredientId: 185,
  type: 10,
  name: 'Мигдалеве молоно',
  brutto: 180,
  price: 0,
  sort_order: 2,
};

function setup(product: unknown = cappuccino()) {
  const call = vi.fn((args: { method: string }) =>
    Promise.resolve(args.method === 'menu.getProduct' ? product : 3),
  );
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const server = {
    registerTool: (name: string, _c: unknown, handler: (input: unknown) => Promise<unknown>) =>
      handlers.set(name, handler),
  } as unknown as McpServer;
  registerTools(server, { call } as unknown as PosterClient, config, menuTools);
  const run = (name: string, input: unknown) =>
    handlers.get(name)!(input) as Promise<{ isError?: boolean; content: { text: string }[] }>;
  const sentBody = () => (call.mock.calls.at(-1)![0] as { body: unknown }).body;
  return { call, run, sentBody };
}

describe('poster_menu_update_dish_modifiers', () => {
  it('renames one modifier and sends everything else on the dish back unchanged', async () => {
    const { call, run, sentBody } = setup();

    const result = await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      update: [{ dish_modification_id: 38, name: 'Мигдалеве молоко' }],
    });

    expect(result.isError).toBeUndefined();
    expect(call.mock.calls.map((c) => (c[0] as { method: string }).method)).toEqual([
      'menu.getProduct',
      'menu.updateDish',
    ]);
    // The deleted group is not resurrected; the live one keeps its ids so Poster edits in place.
    expect(sentBody()).toEqual({
      ...identityBody,
      modificationgroup: [milkGroup([classic, { ...almond, name: 'Мигдалеве молоко' }])],
    });
  });

  it('adds a modifier without an id and edits the group bounds', async () => {
    const { run, sentBody } = setup();

    await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      num_max: 2,
      add: [{ name: 'Соєве', type: 10, ingredient_id: 141, brutto: 180, price: 0 }],
    });

    expect((sentBody() as { modificationgroup: unknown }).modificationgroup).toEqual([
      milkGroup(
        [
          classic,
          almond,
          { ingredientId: 141, type: 10, name: 'Соєве', brutto: 180, price: 0, sort_order: 3 },
        ],
        { maxNum: 2 },
      ),
    ]);
  });

  // Live 2026-10-01: a write without sort_order reset every modifier in the group to 0.
  it('sends each modifier sort_order back, ordered by it, and can move one', async () => {
    const { run, sentBody } = setup();

    await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      update: [{ dish_modification_id: 38, sort_order: 0 }],
    });

    expect((sentBody() as { modificationgroup: unknown }).modificationgroup).toEqual([
      milkGroup([{ ...almond, sort_order: 0 }, classic]),
    ]);
  });

  it('refuses an id that is not on the dish, without writing anything', async () => {
    const { call, run } = setup();

    const unknownGroup = await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 99,
      update: [{ dish_modification_id: 38, name: 'x' }],
    });
    const unknownModifier = await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      update: [{ dish_modification_id: 777, name: 'x' }],
    });

    expect(unknownGroup.isError).toBe(true);
    expect(unknownGroup.content[0]!.text).toContain('99');
    expect(unknownModifier.isError).toBe(true);
    expect(unknownModifier.content[0]!.text).toContain('777');
    expect(
      call.mock.calls.every((c) => (c[0] as { method: string }).method === 'menu.getProduct'),
    ).toBe(true);
  });

  it('refuses to run against something that is not a dish', async () => {
    const { run } = setup({ ...cappuccino(), type: '3' });
    const result = await run('poster_menu_update_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      update: [{ dish_modification_id: 38, name: 'x' }],
    });
    expect(result.isError).toBe(true);
  });
});

describe('poster_menu_remove_dish_modifiers', () => {
  it('is gated as a delete and drops only the named modifier', async () => {
    const tool = menuTools.find((t) => t.name === 'poster_menu_remove_dish_modifiers')!;
    expect(tool.kind).toBe('delete');

    const { run, sentBody } = setup();
    await run('poster_menu_remove_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      dish_modification_ids: [38],
    });

    expect((sentBody() as { modificationgroup: unknown }).modificationgroup).toEqual([
      milkGroup([classic]),
    ]);
  });

  it('refuses to empty a group', async () => {
    const { run } = setup();
    const result = await run('poster_menu_remove_dish_modifiers', {
      product_id: 3,
      dish_modification_group_id: 12,
      dish_modification_ids: [36, 38],
    });
    expect(result.isError).toBe(true);
  });
});

// Poster: "All product modification groups that do not come with the request will be removed."
describe('the other menu.updateDish tools keep the dish modifiers', () => {
  const identity = {
    product_id: 3,
    product_name: 'Капучино',
    menu_category_id: 8,
    workshop: 6,
    weight_flag: 0,
    different_spots_prices: 1,
    product_color: 'grey',
    nodiscount: 0,
    ingredients: [{ ingredient_id: 9, type: 1, brutto: 8, netto: 20 }],
  };

  for (const name of ['poster_menu_update_dish', 'poster_menu_update_dish_ingredients']) {
    it(`${name} reads the current groups and sends them back`, async () => {
      const { run, sentBody } = setup();
      const result = await run(name, identity);
      expect(result.isError).toBeUndefined();
      expect((sentBody() as { modificationgroup: unknown }).modificationgroup).toEqual([
        milkGroup([classic, almond]),
      ]);
    });
  }
});

describe('tool search', () => {
  it('finds the modifier tools from a Ukrainian query', async () => {
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const server = {
      registerTool: (name: string, _c: unknown, handler: (input: unknown) => Promise<unknown>) =>
        handlers.set(name, handler),
    } as unknown as McpServer;
    registerToolSearch(
      server,
      { call: vi.fn() } as unknown as PosterClient,
      config,
      allToolDefinitions,
    );

    for (const query of ['змінити модифікатор страви', 'видалити модифікацію']) {
      const result = (await handlers.get('poster_search_tools')!({ query, limit: 3 })) as {
        content: { text: string }[];
      };
      expect(result.content[0]!.text, query).toMatch(/poster_menu_(update|remove)_dish_modifiers/);
    }
  });
});
