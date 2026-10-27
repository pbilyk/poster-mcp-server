import { z } from 'zod';
import type { PosterClient } from '../posterClient.js';
import { toSafeErrorMessage } from './registry.js';
import type { ErasedToolDefinition, ToolKind } from './types.js';

/**
 * Where a write tool's target can be read back before the write: the read tool, and which of the
 * write's arguments carries the id it takes. Only targets a get-by-id read pins down are listed.
 * Every other write (creates, write-offs, open POS transactions, list-shaped targets) is planned
 * from its arguments alone, and the plan says so rather than guessing at a read.
 */
export interface SnapshotSpec {
  read: string;
  /** The write argument holding the target's id. */
  id: string;
  /** The read tool's name for that id, when it differs from `id`. */
  readId?: string;
  /** Compare `ingredients` per tech-card line (added / removed / changed) instead of as one value. */
  techCard?: true;
  /** Narrows the read to the part the write touches (one modifier group of a dish). */
  focus?: (state: unknown, input: Record<string, unknown>) => unknown;
  /** Write argument -> the read side's name for the same field, where the two differ. */
  aliases?: Readonly<Record<string, string>>;
  /** Show the whole current record: the arguments are deltas that never match a field by name. */
  showCurrent?: true;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The dish's modifier group the call names, from a menu.getProduct read. */
const modifierGroup = (state: unknown, input: Record<string, unknown>) =>
  (asRecord(state)?.['group_modifications'] as unknown[] | undefined)?.find(
    (group) =>
      String(asRecord(group)?.['dish_modification_group_id']) ===
      String(input['dish_modification_group_id']),
  );

const product = { read: 'poster_menu_get_product', id: 'product_id' } as const;
const client = { read: 'poster_clients_get_client', id: 'client_id', readId: 'id' } as const;

export const SNAPSHOTS: Readonly<Record<string, SnapshotSpec>> = {
  poster_menu_update_product: product,
  poster_menu_remove_product: product,
  poster_menu_update_dish: { ...product, techCard: true },
  poster_menu_update_dish_ingredients: { ...product, techCard: true },
  poster_menu_update_dish_modifiers: {
    ...product,
    focus: modifierGroup,
    aliases: { group_name: 'name' },
  },
  poster_menu_remove_dish_modifiers: { ...product, focus: modifierGroup },
  poster_menu_remove_dish: { ...product, id: 'dish_id', readId: 'product_id' },
  poster_menu_update_prepack: { read: 'poster_menu_get_prepack', id: 'product_id', techCard: true },
  poster_menu_remove_prepack: { read: 'poster_menu_get_prepack', id: 'product_id' },
  poster_menu_update_ingredient: { read: 'poster_menu_get_ingredient', id: 'ingredient_id' },
  poster_menu_remove_ingredient: { read: 'poster_menu_get_ingredient', id: 'ingredient_id' },
  poster_menu_update_category: { read: 'poster_menu_get_category', id: 'category_id' },
  poster_menu_remove_category: { read: 'poster_menu_get_category', id: 'category_id' },
  poster_menu_update_workshop: { read: 'poster_menu_get_workshop', id: 'workshop_id' },
  poster_menu_remove_workshop: { read: 'poster_menu_get_workshop', id: 'workshop_id' },

  poster_clients_update_client: client,
  poster_clients_remove_client: { ...client, id: 'id' },
  poster_clients_set_1c_id: { ...client, id: 'id' },
  poster_clients_change_client_bonus: { ...client, id: 'clientId', showCurrent: true },
  poster_clients_change_payed_sum: { ...client, showCurrent: true },
  poster_clients_withdraw_ewallet: { ...client, showCurrent: true },
  poster_clients_add_ewallet_payment: { ...client, showCurrent: true },
  poster_clients_update_group: {
    read: 'poster_clients_get_group',
    id: 'client_groups_id',
    readId: 'group_id',
  },
  poster_clients_remove_group: { read: 'poster_clients_get_group', id: 'group_id' },
  poster_clients_remove_promotion: { read: 'poster_clients_get_promotion', id: 'promotion_id' },

  poster_finance_update_account: { read: 'poster_finance_get_account', id: 'account_id' },
  poster_finance_update_tax: { read: 'poster_finance_get_tax', id: 'tax_id' },
  poster_finance_remove_tax: { read: 'poster_finance_get_tax', id: 'tax_id' },
  poster_finance_update_transaction: {
    read: 'poster_finance_get_transaction',
    id: 'transaction_id',
  },
  poster_finance_update_cash_shift_transaction: {
    read: 'poster_finance_get_cash_shift_transaction',
    id: 'cash_shift_transaction_id',
  },
  poster_finance_remove_cash_shift_transaction: {
    read: 'poster_finance_get_cash_shift_transaction',
    id: 'cash_shift_transaction_id',
  },
  poster_finance_close_cash_shift: { read: 'poster_finance_get_cash_shift', id: 'cash_shift_id' },

  poster_settings_update_payment_method: {
    read: 'poster_settings_get_payment_method',
    id: 'payment_method_id',
  },
  poster_settings_remove_payment_method: {
    read: 'poster_settings_get_payment_method',
    id: 'payment_method_id',
  },

  poster_storage_update_butchery: { read: 'poster_storage_get_butchery', id: 'butchery_id' },
  poster_storage_delete_butchery: { read: 'poster_storage_get_butchery', id: 'butchery_id' },
  poster_storage_update_manufacture: {
    read: 'poster_storage_get_manufacture',
    id: 'manufacture_id',
  },
  poster_storage_delete_manufacture: {
    read: 'poster_storage_get_manufacture',
    id: 'manufacture_id',
  },
  poster_storage_update_moving: {
    read: 'poster_storage_get_move',
    id: 'moving_id',
    readId: 'move_id',
  },
  poster_storage_delete_moving: {
    read: 'poster_storage_get_move',
    id: 'moving_id',
    readId: 'move_id',
  },
  poster_storage_update_storage: { read: 'poster_storage_get_storage', id: 'storage_id' },
  poster_storage_update_supply: { read: 'poster_storage_get_supply', id: 'supply_id' },
  poster_storage_delete_supply: { read: 'poster_storage_get_supply', id: 'supply_id' },
};

/** Read-side names for write arguments that differ on every menu tool that has them. */
const GLOBAL_ALIASES: Readonly<Record<string, string>> = { product_color: 'color' };

interface Change {
  field: string;
  before: unknown;
  after: unknown;
}

interface TechCardLine {
  ingredient_id: unknown;
  name?: unknown;
  [field: string]: unknown;
}

interface TechCardDiff {
  /** Lines on the dish now that the write leaves out -- Poster drops them. */
  removed: TechCardLine[];
  added: TechCardLine[];
  changed: (TechCardLine & { changes: Change[] })[];
  unchanged: number;
}

/**
 * What a write would do, computed before doing it. `changes` / `unchanged` / `ingredients` compare
 * the arguments with the target's current state; `set` holds arguments with nothing to compare
 * against (a new record, or a field the read side doesn't carry under any known name).
 */
export interface WritePlan {
  tool: string;
  kind: ToolKind;
  /** The read used for the current state, so the model can repeat it if the user asks. */
  before_from?: { tool: string; arguments: Record<string, unknown> };
  /** The current state could not be read; the plan holds the arguments only. */
  before_error?: string;
  changes?: Change[];
  unchanged?: string[];
  set?: Record<string, unknown>;
  ingredients?: TechCardDiff;
  /** The record as it stands: what a delete removes, or the slice a narrowed write edits. */
  current?: unknown;
  note?: string;
}

/**
 * A Poster read for the plan's "before". Mirrors createToolExecutor's request path (preload,
 * build, call, transform) without its field projection or audit line, which belong to a call
 * the client made, not to this internal look-up.
 */
async function readState(
  def: ErasedToolDefinition,
  input: Record<string, unknown>,
  posterClient: PosterClient,
): Promise<unknown> {
  const parsed = z.object(def.inputSchema).parse(input);
  const preloaded = def.preload ? await def.preload(parsed, posterClient) : undefined;
  const request = def.buildRequest(parsed, preloaded);
  const raw = await posterClient.call({
    method: def.posterMethod,
    path: request.path,
    httpMethod: def.httpMethod,
    query: request.query,
    body: request.body,
  });
  return def.transformResponse ? await def.transformResponse(raw, parsed, posterClient) : raw;
}

/** Poster answers numbers as strings ("12000", "1.50"); a write sends them as numbers. */
function scalarKey(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  const text = (typeof value === 'string' ? value : String(value as number | boolean)).trim();
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? String(number) : text;
}

/** Equality across Poster's read and write encodings of the same value. */
export function sameValue(before: unknown, after: unknown): boolean {
  if (Array.isArray(before) && Array.isArray(after)) {
    return before.length === after.length && before.every((item, i) => sameValue(item, after[i]));
  }
  const b = asRecord(before);
  const a = asRecord(after);
  if (b && a) {
    const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
    return [...keys].every((key) => sameValue(b[key], a[key]));
  }
  // One value written over a per-spot map (price: 12000 against {"1": "12000"}) sets every spot.
  if (b && typeof after !== 'object') {
    return Object.values(b).every((value) => sameValue(value, after));
  }
  if (typeof before === 'object' || typeof after === 'object') {
    return before === after;
  }
  return scalarKey(before) === scalarKey(after);
}

/** A field's current value under the write argument's name, or undefined when the read lacks it. */
function currentValue(
  state: Record<string, unknown>,
  field: string,
  aliases: Readonly<Record<string, string>>,
): unknown {
  const name = aliases[field] ?? (field in state ? field : GLOBAL_ALIASES[field]);
  if (name !== undefined && name in state) return state[name];
  // menu.getProduct carries visibility per spot rather than as a top-level field.
  if (field === 'visible' && Array.isArray(state['spots'])) {
    return Object.fromEntries(
      state['spots'].flatMap((spot) => {
        const row = asRecord(spot);
        return row ? [[String(row['spot_id']), row['visible']]] : [];
      }),
    );
  }
  return undefined;
}

/** menu.getProduct's tech-card row field -> the write side's per-line argument. */
const TECH_CARD_FIELDS: Readonly<Record<string, string>> = {
  type: 'structure_type',
  brutto: 'structure_brutto',
  netto: 'structure_netto',
  lock: 'structure_lock',
  clear: 'pr_in_clear',
  cook: 'pr_in_cook',
  fry: 'pr_in_fry',
  stew: 'pr_in_stew',
  bake: 'pr_in_bake',
};

/**
 * Line-by-line comparison of a tech card. The write replaces the whole list, so a line on the
 * dish that the arguments leave out is about to be dropped -- listed under `removed`, which is the
 * part of this plan a person most needs to see.
 */
function techCardDiff(beforeRows: unknown, afterRows: unknown): TechCardDiff {
  /** Lines keyed by element type and id; a repeat of the same line gets "#2", "#3", ... */
  const keyed = (rows: unknown, typeField: string): Map<string, Record<string, unknown>> => {
    const seen = new Map<string, number>();
    const lines = new Map<string, Record<string, unknown>>();
    for (const row of Array.isArray(rows) ? rows : []) {
      const line = asRecord(row);
      if (!line) continue;
      const key = `${scalarKey(line[typeField])}:${scalarKey(line['ingredient_id'])}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      lines.set(n === 1 ? key : `${key}#${n}`, line);
    }
    return lines;
  };

  const before = keyed(beforeRows, 'structure_type');
  const after = keyed(afterRows, 'type');

  const diff: TechCardDiff = { removed: [], added: [], changed: [], unchanged: 0 };
  for (const [key, row] of before) {
    if (after.has(key)) continue;
    diff.removed.push({
      ingredient_id: row['ingredient_id'],
      name: row['ingredient_name'],
      brutto: row['structure_brutto'],
      netto: row['structure_netto'],
    });
  }
  for (const [key, row] of after) {
    const current = before.get(key);
    if (!current) {
      diff.added.push(row as TechCardLine);
      continue;
    }
    const changes = Object.entries(row).flatMap(([field, value]) => {
      const readField = TECH_CARD_FIELDS[field];
      if (!readField || !(readField in current)) return [];
      return sameValue(current[readField], value)
        ? []
        : [{ field, before: current[readField], after: value }];
    });
    if (changes.length === 0) {
      diff.unchanged += 1;
    } else {
      diff.changed.push({
        ingredient_id: row['ingredient_id'],
        name: current['ingredient_name'],
        changes,
      });
    }
  }
  return diff;
}

/**
 * Plans a write without performing it: reads the target's current state (when `SNAPSHOTS` knows
 * how) and lays the arguments over it. Never throws -- a failed read is reported in the plan, so
 * the person confirming sees that "before" is missing rather than an empty diff.
 */
export async function planWrite(
  def: ErasedToolDefinition,
  input: Record<string, unknown>,
  readTools: ReadonlyMap<string, ErasedToolDefinition>,
  posterClient: PosterClient,
): Promise<WritePlan> {
  const plan: WritePlan = { tool: def.name, kind: def.kind };
  const spec = SNAPSHOTS[def.name];
  const readDef = spec && readTools.get(spec.read);
  if (!spec || !readDef) {
    plan.set = input;
    plan.note =
      'No current state is read for this tool (it creates a record, or its target has no ' +
      'read-back by id), so the plan is the arguments as they will be sent.';
    return plan;
  }

  const readArgs = { [spec.readId ?? spec.id]: input[spec.id] };
  plan.before_from = { tool: spec.read, arguments: readArgs };

  let state: unknown;
  try {
    state = await readState(readDef, readArgs, posterClient);
  } catch (error) {
    plan.before_error = toSafeErrorMessage(error);
    plan.set = input;
    return plan;
  }

  // clients.getClient and a few others answer a one-element list for a single record.
  if (Array.isArray(state) && state.length === 1) state = state[0];
  if (spec.focus) state = spec.focus(state, input);
  if (spec.focus || spec.showCurrent || def.kind === 'delete') plan.current = state ?? null;

  const record = asRecord(state) ?? {};
  const changes: Change[] = [];
  const unchanged: string[] = [];
  const set: Record<string, unknown> = {};
  for (const [field, after] of Object.entries(input)) {
    if (field === spec.id || after === undefined) continue;
    if (spec.techCard && field === 'ingredients') {
      plan.ingredients = techCardDiff(record['ingredients'], after);
      continue;
    }
    const before = currentValue(record, field, spec.aliases ?? {});
    if (before === undefined) set[field] = after;
    else if (sameValue(before, after)) unchanged.push(field);
    else changes.push({ field, before, after });
  }

  if (changes.length > 0) plan.changes = changes;
  if (unchanged.length > 0) plan.unchanged = unchanged;
  if (Object.keys(set).length > 0) plan.set = set;
  return plan;
}
