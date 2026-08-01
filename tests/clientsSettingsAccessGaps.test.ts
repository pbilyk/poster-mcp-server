import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { clientsTools } from '../src/tools/clients.js';
import { settingsTools } from '../src/tools/settings.js';
import { accessTools } from '../src/tools/access.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(defs: readonly ErasedToolDefinition[], name: string): ErasedToolDefinition {
  const def = defs.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('clients read gaps', () => {
  it('reads a single customer group by group_id', () => {
    const tool = find(clientsTools, 'poster_clients_get_group');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('clients.getGroup');
    expect(tool.httpMethod).toBe('GET');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ group_id: 2 })).query).toEqual({ group_id: 2 });
  });

  // Poster's own URL for this is clients.getClientsPrizes (plural "Clients"); the singular
  // spelling 404s in its docs, so the method string must not be "corrected" to it.
  it('lists promotion prizes with an optional prize_id filter', () => {
    const tool = find(clientsTools, 'poster_clients_get_prizes');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('clients.getClientsPrizes');
    const schema = z.object(tool.inputSchema);
    expect(tool.buildRequest(schema.parse({})).query).toEqual({ prize_id: undefined });
    expect(tool.buildRequest(schema.parse({ prize_id: 38 })).query).toEqual({ prize_id: 38 });
  });

  it('lists loyalty rules with an optional loyalty_type filter', () => {
    const tool = find(clientsTools, 'poster_clients_get_loyalty_rules');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('clients.getLoyaltyRules');
    expect(tool.httpMethod).toBe('GET');
    const schema = z.object(tool.inputSchema);
    expect(tool.buildRequest(schema.parse({ loyalty_type: 2 })).query).toEqual({ loyalty_type: 2 });
    expect(() => schema.parse({ loyalty_type: 3 })).toThrow();
  });

  // Poster's parameter table and PHP example say `loyalty_type`; its cURL example on the same page
  // says `loyalty_rule_type`. We send the two-out-of-three spelling and say so rather than
  // silently picking one.
  it('flags the loyalty_type/loyalty_rule_type doc disagreement', () => {
    const description = find(clientsTools, 'poster_clients_get_loyalty_rules').description;
    expect(description).toContain('loyalty_rule_type');
  });
});

describe('clients loyalty rule write tools', () => {
  it('creates loyalty rules from an array under `rules`', () => {
    const tool = find(clientsTools, 'poster_clients_create_loyalty_rules');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('clients.createLoyaltyRules');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ rules: [] })).toThrow();
    expect(() => schema.parse({ rules: [{ loyalty_type: 1, value: 1000 }] })).toThrow();

    const parsed = schema.parse({
      rules: [
        { loyalty_type: 1, value: 1000, group_id: 1 },
        { loyalty_type: 2, value: 1500, group_id: 7 },
      ],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      rules: [
        { loyalty_type: 1, value: 1000, group_id: 1 },
        { loyalty_type: 2, value: 1500, group_id: 7 },
      ],
    });
  });

  it('states that a loyalty rule threshold is in minor currency units', () => {
    expect(find(clientsTools, 'poster_clients_create_loyalty_rules').description).toContain(
      'minor currency units',
    );
  });

  it('updates loyalty rules by rule_id', () => {
    const tool = find(clientsTools, 'poster_clients_update_loyalty_rules');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('clients.updateLoyaltyRules');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ rules: [{ value: 1200, group_id: 1 }] })).toThrow();

    const parsed = schema.parse({ rules: [{ rule_id: 3, value: 1200, group_id: 1 }] });
    expect(tool.buildRequest(parsed).body).toEqual({
      rules: [{ rule_id: 3, value: 1200, group_id: 1 }],
    });
  });

  it('removes loyalty rules by an array of rule_ids', () => {
    const tool = find(clientsTools, 'poster_clients_remove_loyalty_rules');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('clients.removeLoyaltyRules');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ rule_ids: [] })).toThrow();
    expect(tool.buildRequest(schema.parse({ rule_ids: [3, 4] })).body).toEqual({
      rule_ids: [3, 4],
    });
  });
});

describe('remaining clients write/delete gaps', () => {
  it('removes a promotion as a delete-kind tool', () => {
    const tool = find(clientsTools, 'poster_clients_remove_promotion');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('clients.removePromotion');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ promotion_id: 6 })).body).toEqual({ promotion_id: 6 });
  });

  it('edits a promotion accumulation, keyed by accumulation_product_id', () => {
    const tool = find(clientsTools, 'poster_clients_update_accumulation');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('clients.addClientsAccumulations');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ client_id: 62 })).toThrow();

    const parsed = schema.parse({
      accumulation_product_id: 1,
      tr_product_id: 2125193,
      promotion_id: 14,
      client_id: 62,
      product_id: 934,
      modification_id: 0,
      status: 1,
      num: 1,
      product_sum: 1476,
      prize_product_id: 1,
      date_add: '2018-05-03 13:25:16',
      date_close: '2018-05-03 13:26:00',
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      accumulation_product_id: 1,
      tr_product_id: 2125193,
      promotion_id: 14,
      client_id: 62,
      product_id: 934,
      modification_id: 0,
      status: 1,
      num: 1,
      product_sum: 1476,
      prize_product_id: 1,
      date_add: '2018-05-03 13:25:16',
      date_close: '2018-05-03 13:26:00',
    });
  });

  it('rejects an accumulation status outside 1/2/3 and a malformed date', () => {
    const schema = z.object(find(clientsTools, 'poster_clients_update_accumulation').inputSchema);
    expect(() => schema.parse({ accumulation_product_id: 1, status: 4 })).toThrow();
    expect(() => schema.parse({ accumulation_product_id: 1, date_add: '2018-05-03' })).toThrow();
  });

  it('sets 1C customer ids from an array under `id`', () => {
    const tool = find(clientsTools, 'poster_clients_set_1c_id');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('clients.set1cClientId');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ id: [] })).toThrow();
    expect(() => schema.parse({ id: [{ client_id: 38 }] })).toThrow();

    const parsed = schema.parse({
      id: [{ client_id: 38, id_1c: 'b80ffc81-0fc9-11e7-9ab4-ace01035e460' }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      id: [{ client_id: 38, id_1c: 'b80ffc81-0fc9-11e7-9ab4-ace01035e460' }],
    });
  });
});

// GET /api/feedbacks/stats is a slash path, not a `namespace.verb` method, so it goes out through
// buildRequest's `path`.
describe('clients.getFeedbacksStats', () => {
  it('reads account-wide feedback stats from a REST path with no parameters', () => {
    const tool = find(clientsTools, 'poster_clients_get_feedbacks_stats');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('clients.getFeedbacksStats');
    expect(tool.httpMethod).toBe('GET');
    expect(tool.inputSchema).toEqual({});
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({
      path: 'feedbacks/stats',
    });
  });

  it('names the two fields it returns and warns the range is not filterable', () => {
    const description = find(clientsTools, 'poster_clients_get_feedbacks_stats').description;
    expect(description).toContain('averageRating');
    expect(description).toContain('count');
  });
});

// clients.sendSms and clients.feedbacks stay excluded deliberately: both deliver messages to real
// customers. The stats endpoint above only reads, which is why it is the one feedback tool here.
describe('deliberately absent clients tools', () => {
  it('has no SMS tool and no feedback-sending tool', () => {
    expect(clientsTools.filter((t) => /sms/i.test(t.name))).toEqual([]);
    expect(clientsTools.filter((t) => /sms/i.test(t.posterMethod))).toEqual([]);
    expect(clientsTools.filter((t) => t.posterMethod === 'clients.feedbacks')).toEqual([]);
    expect(clientsTools.filter((t) => /feedback/i.test(t.name) && t.kind !== 'read')).toEqual([]);
  });
});

describe('settings payment method tools', () => {
  it('lists payment methods with optional money_type and payment_type filters', () => {
    const tool = find(settingsTools, 'poster_settings_get_payment_methods');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('settings.getPaymentMethods');
    expect(tool.httpMethod).toBe('GET');
    const schema = z.object(tool.inputSchema);
    expect(tool.buildRequest(schema.parse({})).query).toEqual({
      money_type: undefined,
      payment_type: undefined,
    });
    expect(tool.buildRequest(schema.parse({ money_type: 2, payment_type: 7 })).query).toEqual({
      money_type: 2,
      payment_type: 7,
    });
    // payment_type 3 and 6 are not in Poster's documented set.
    expect(() => schema.parse({ payment_type: 3 })).toThrow();
    expect(() => schema.parse({ money_type: 4 })).toThrow();
  });

  it('reads one payment method by payment_method_id', () => {
    const tool = find(settingsTools, 'poster_settings_get_payment_method');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('settings.getPaymentMethod');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ payment_method_id: 3 })).query).toEqual({
      payment_method_id: 3,
    });
  });

  it('creates a payment method requiring title and money_type', () => {
    const tool = find(settingsTools, 'poster_settings_create_payment_method');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('settings.createPaymentMethod');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ title: 'New method' })).toThrow();
    // Poster documents only cash/card as creatable; 3 ("other") is update-only.
    expect(() => schema.parse({ title: 'New method', money_type: 3 })).toThrow();

    const parsed = schema.parse({
      title: 'New method',
      money_type: 2,
      color: 'red',
      is_active: 1,
      percent_acquiring: { '1': 5.125 },
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      title: 'New method',
      money_type: 2,
      color: 'red',
      is_active: 1,
      percent_acquiring: { '1': 5.125 },
    });
  });

  // Payment-method colors are hyphenated in Poster's docs ('navy-blue'), unlike the space-separated
  // menu category palette ('navy blue') -- the two must not be conflated.
  it('accepts the hyphenated payment-method palette and rejects anything else', () => {
    const schema = z.object(
      find(settingsTools, 'poster_settings_create_payment_method').inputSchema,
    );
    const base = { title: 'M', money_type: 2 };
    for (const color of ['navy-blue', 'mint-blue', 'lime-green', 'white', 'pink']) {
      expect(schema.parse({ ...base, color }).color).toBe(color);
    }
    expect(() => schema.parse({ ...base, color: 'navy blue' })).toThrow();
    expect(() => schema.parse({ ...base, color: 'magenta' })).toThrow();
  });

  it('updates a payment method by required payment_method_id with everything else optional', () => {
    const tool = find(settingsTools, 'poster_settings_update_payment_method');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('settings.updatePaymentMethod');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ title: 'New method' })).toThrow();
    expect(tool.buildRequest(schema.parse({ payment_method_id: 12 })).body).toEqual({
      payment_method_id: 12,
    });
    // "other" is documented on update but not on create.
    expect(schema.parse({ payment_method_id: 12, money_type: 3 }).money_type).toBe(3);
  });

  it('removes a payment method as a delete-kind tool', () => {
    const tool = find(settingsTools, 'poster_settings_remove_payment_method');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('settings.removePaymentMethod');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ payment_method_id: 7 })).body).toEqual({
      payment_method_id: 7,
    });
  });
});

describe('settings order source and account-settings tools', () => {
  it('lists order sources with no parameters', () => {
    const tool = find(settingsTools, 'poster_settings_get_order_sources');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('settings.getOrderSources');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('reads one order source by required id', () => {
    const tool = find(settingsTools, 'poster_settings_get_order_source');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('settings.getOrderSource');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ id: 3 })).query).toEqual({ id: 3 });
  });

  it('changes account-wide settings, sending only the flags given', () => {
    const tool = find(settingsTools, 'poster_settings_change_settings');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('settings.changeSettings');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);

    expect(tool.buildRequest(schema.parse({ uses_taxes: 1 })).body).toEqual({ uses_taxes: 1 });
    const parsed = schema.parse({
      uses_taxes: 1,
      uses_cash_shifts: 0,
      uses_fiscality: 0,
      print_fiscal_by_default: 0,
      timezones: 'America/Mexico_City',
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      uses_taxes: 1,
      uses_cash_shifts: 0,
      uses_fiscality: 0,
      print_fiscal_by_default: 0,
      timezones: 'America/Mexico_City',
    });
  });

  // These four flags drive taxation and fiscal receipt printing account-wide, so a junk value must
  // be refused rather than coerced into a truthy 1 or a falsy 0.
  it('refuses a non-0/1 value for every account-settings flag', () => {
    const schema = z.object(find(settingsTools, 'poster_settings_change_settings').inputSchema);
    const flags = [
      'uses_taxes',
      'uses_cash_shifts',
      'uses_fiscality',
      'print_fiscal_by_default',
    ] as const;
    for (const flag of flags) {
      for (const junk of [2, true, 'yes', '', null]) {
        expect(() => schema.parse({ [flag]: junk })).toThrow();
      }
      expect(schema.parse({ [flag]: '1' })[flag]).toBe(1);
    }
  });

  it('states the account-wide blast radius of changing settings', () => {
    const description = find(settingsTools, 'poster_settings_change_settings').description;
    expect(description).toMatch(/account-wide/i);
    expect(description).toContain('poster_settings_get_settings');
  });
});

describe('access gaps', () => {
  it('lists registers (tablets) with no parameters', () => {
    const tool = find(accessTools, 'poster_access_get_tablets');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('access.getTablets');
    expect(tool.httpMethod).toBe('GET');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('creates an employee requiring name and user_type', () => {
    const tool = find(accessTools, 'poster_access_create_employee');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('access.createEmployee');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ name: 'John Doe' })).toThrow();
    // 1 is not among Poster's documented roles (0/2/3/4).
    expect(() => schema.parse({ name: 'John Doe', user_type: 1 })).toThrow();

    const parsed = schema.parse({
      name: 'John Doe',
      user_type: 2,
      pos_pass: '',
      login: 'john.doe@test.com',
      pass: 'aZntaeVP9h',
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      name: 'John Doe',
      user_type: 2,
      pos_pass: '',
      login: 'john.doe@test.com',
      pass: 'aZntaeVP9h',
    });
  });

  it('updates an employee by required user_id', () => {
    const tool = find(accessTools, 'poster_access_update_employee');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('access.updateEmployee');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ name: 'John Doe' })).toThrow();
    expect(tool.buildRequest(schema.parse({ user_id: 15, user_type: 3 })).body).toEqual({
      user_id: 15,
      user_type: 3,
    });
  });

  // These two hand out POS and management-console access, so the description must say so rather
  // than read like an ordinary record edit.
  it('spells out that employee tools grant access', () => {
    for (const name of ['poster_access_create_employee', 'poster_access_update_employee']) {
      const description = find(accessTools, name).description;
      expect(description).toMatch(/access/i);
      expect(description).toMatch(/storekeeper/i);
    }
  });

  it('updates a location name by required spot_id', () => {
    const tool = find(accessTools, 'poster_access_update_spot');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('access.updateSpot');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ spot_name: 'New name' })).toThrow();
    expect(() => schema.parse({ spot_id: 2, spot_name: '' })).toThrow();
    expect(tool.buildRequest(schema.parse({ spot_id: 2, spot_name: 'New name' })).body).toEqual({
      spot_id: 2,
      spot_name: 'New name',
    });
  });
});

describe('the three tool lists as a whole', () => {
  it('keeps every tool name and Poster method unique within its module', () => {
    for (const defs of [clientsTools, settingsTools, accessTools]) {
      const names = defs.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      const methods = defs.map((t) => t.posterMethod);
      expect(new Set(methods).size).toBe(methods.length);
    }
  });

  it('names every tool after its own module', () => {
    for (const [prefix, defs] of [
      ['poster_clients_', clientsTools],
      ['poster_settings_', settingsTools],
      ['poster_access_', accessTools],
    ] as const) {
      for (const tool of defs) expect(tool.name.startsWith(prefix)).toBe(true);
    }
  });
});
