import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { incomingOrdersTools } from '../src/tools/incomingOrders.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = incomingOrdersTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

function parse(name: string, input: unknown): ErasedToolDefinition['inputSchema'] {
  return z.object(find(name).inputSchema).parse(input);
}

describe('incomingOrders module shape', () => {
  it('exports eleven uniquely named, correctly prefixed tools', () => {
    const names = incomingOrdersTools.map((t) => t.name);
    expect(names).toHaveLength(11);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^poster_incoming_orders_[a-z_]+$/);
  });

  it('marks only the two create tools as writes, everything else as reads', () => {
    const writes = incomingOrdersTools.filter((t) => t.kind === 'write').map((t) => t.name);
    expect(writes).toEqual([
      'poster_incoming_orders_create_order',
      'poster_incoming_orders_create_reservation',
    ]);
    for (const tool of incomingOrdersTools) {
      expect(tool.kind).toBe(tool.httpMethod === 'POST' ? 'write' : 'read');
      expect(tool.annotations.readOnlyHint).toBe(tool.kind === 'read');
      expect(tool.posterMethod).toMatch(/^incomingOrders\./);
    }
  });

  // The whole point of the own/non-own split is scope, and it is invisible from the method name.
  // An LLM given two tools with interchangeable descriptions will pick arbitrarily.
  it('states the application-scoping difference in every getOwn* description', () => {
    const ownNames = [
      'poster_incoming_orders_get_own_order',
      'poster_incoming_orders_get_own_orders',
      'poster_incoming_orders_get_own_reservation',
      'poster_incoming_orders_get_own_reservations',
    ];
    for (const name of ownNames) {
      const description = find(name).description;
      expect(description).toMatch(/only/i);
      expect(description).toContain('application');
    }
  });
});

describe('incomingOrders.createIncomingOrder', () => {
  it('builds a realistic multi-product delivery order body', () => {
    const tool = find('poster_incoming_orders_create_order');
    expect(tool.posterMethod).toBe('incomingOrders.createIncomingOrder');
    expect(tool.httpMethod).toBe('POST');

    const parsed = parse('poster_incoming_orders_create_order', {
      spot_id: 1,
      phone: '+380680000000',
      first_name: 'Volodymyr',
      last_name: 'Ivanov',
      email: 'contact@joinposter.com',
      sex: 1,
      birthday: '1986-11-23',
      service_mode: 3,
      delivery_price: 5000,
      delivery_time: '2025-01-15 18:30:00',
      client_address: {
        address1: 'Nezalezhnosti st., 3',
        address2: 'fl. 7',
        lat: 50.45,
        lng: 30.52,
      },
      comment: 'no onions',
      payment: { type: 1, sum: 24000, currency: 'UAH' },
      products: [
        { product_id: 169, count: 2, price: 12000 },
        {
          product_id: 113,
          count: 1,
          modificator_id: 4,
          modification: [
            { m: 36, a: 1 },
            { m: 34, a: 2 },
          ],
        },
      ],
    });

    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      phone: '+380680000000',
      first_name: 'Volodymyr',
      last_name: 'Ivanov',
      email: 'contact@joinposter.com',
      sex: 1,
      birthday: '1986-11-23',
      service_mode: 3,
      delivery_price: 5000,
      delivery_time: '2025-01-15 18:30:00',
      client_address: {
        address1: 'Nezalezhnosti st., 3',
        address2: 'fl. 7',
        lat: 50.45,
        lng: 30.52,
      },
      comment: 'no onions',
      payment: { type: 1, sum: 24000, currency: 'UAH' },
      products: [
        { product_id: 169, count: 2, price: 12000 },
        // Poster wants `modification` as a JSON string, sorted ascending by `m`.
        {
          product_id: 113,
          count: 1,
          modificator_id: 4,
          modification: '[{"m":34,"a":2},{"m":36,"a":1}]',
        },
      ],
    });
  });

  it('requires spot_id and at least one product', () => {
    const schema = z.object(find('poster_incoming_orders_create_order').inputSchema);
    expect(() => schema.parse({ products: [{ product_id: 169, count: 1 }] })).toThrow();
    expect(() => schema.parse({ spot_id: 1, products: [] })).toThrow();
    expect(() => schema.parse({ spot_id: 1 })).toThrow();
  });

  it('serializes promotion involved/result products, keeping modification as JSON', () => {
    const tool = find('poster_incoming_orders_create_order');
    const parsed = parse('poster_incoming_orders_create_order', {
      spot_id: 1,
      products: [{ product_id: 139, count: 1 }],
      promotion: [
        {
          id: 1,
          involved_products: [
            { id: 139, count: 1 },
            { id: 10, count: 1, modification: [{ m: 34, a: 1 }] },
          ],
          result_products: [{ id: 161 }],
        },
      ],
    });

    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      products: [{ product_id: 139, count: 1 }],
      promotion: [
        {
          id: 1,
          involved_products: [
            { id: 139, count: 1 },
            { id: 10, count: 1, modification: '[{"m":34,"a":1}]' },
          ],
          result_products: [{ id: 161 }],
        },
      ],
    });
  });

  it('rejects a service_mode outside 1/2/3 and a sex outside 0/1/2', () => {
    const schema = z.object(find('poster_incoming_orders_create_order').inputSchema);
    const base = { spot_id: 1, products: [{ product_id: 1, count: 1 }] };
    expect(() => schema.parse({ ...base, service_mode: 4 })).toThrow();
    expect(() => schema.parse({ ...base, sex: 3 })).toThrow();
    expect(schema.parse({ ...base, service_mode: '2', sex: '0' })).toMatchObject({
      service_mode: 2,
      sex: 0,
    });
  });

  // Placing a real order is the one thing a caller must not discover after the fact.
  it('warns in its description that a real order lands in the account', () => {
    const description = find('poster_incoming_orders_create_order').description;
    expect(description).toContain('REAL');
    expect(description).toContain('POSTER_ALLOW_WRITE=true');
    expect(description).toMatch(/minor currency units/i);
  });
});

describe('incomingOrders online-order reads', () => {
  it.each([
    ['poster_incoming_orders_get_order', 'incomingOrders.getIncomingOrder'],
    ['poster_incoming_orders_get_own_order', 'incomingOrders.getOwnIncomingOrder'],
  ])('%s fetches one order by incoming_order_id', (name, method) => {
    const tool = find(name);
    expect(tool.posterMethod).toBe(method);
    expect(() => z.object(tool.inputSchema).parse({})).toThrow();

    const parsed = parse(name, { incoming_order_id: 1, timezone: 'client' });
    expect(tool.buildRequest(parsed).query).toEqual({ incoming_order_id: 1, timezone: 'client' });
  });

  it.each([
    ['poster_incoming_orders_get_orders', 'incomingOrders.getIncomingOrders'],
    ['poster_incoming_orders_get_own_orders', 'incomingOrders.getOwnIncomingOrders'],
  ])('%s lists orders filtered by status and datetime range', (name, method) => {
    const tool = find(name);
    expect(tool.posterMethod).toBe(method);
    // Every filter is optional: Poster returns the unfiltered list with no parameters.
    expect(tool.buildRequest(parse(name, {})).query).toEqual({});

    const parsed = parse(name, {
      status: 7,
      date_from: '2017-10-26 14:00:00',
      date_to: '2017-10-26 15:00:00',
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      status: 7,
      date_from: '2017-10-26 14:00:00',
      date_to: '2017-10-26 15:00:00',
      timezone: undefined,
    });

    // 0 new / 1 accepted / 7 canceled -- nothing else is a real Poster status.
    expect(() => z.object(tool.inputSchema).parse({ status: 2 })).toThrow();
    // A date without a time component would silently filter nothing.
    expect(() => z.object(tool.inputSchema).parse({ date_from: '2017-10-26' })).toThrow();
  });
});

describe('incomingOrders.createReservation', () => {
  it('builds a reservation body from table, time, duration, and guest count', () => {
    const tool = find('poster_incoming_orders_create_reservation');
    expect(tool.posterMethod).toBe('incomingOrders.createReservation');
    expect(tool.httpMethod).toBe('POST');

    const parsed = parse('poster_incoming_orders_create_reservation', {
      spot_id: 1,
      table_id: 1,
      date_reservation: '2018-03-22 16:20:00',
      duration: 2000,
      guests_count: 1,
      phone: '+380684112224',
      comment: 'window seat',
    });

    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      table_id: 1,
      date_reservation: '2018-03-22 16:20:00',
      duration: 2000,
      guests_count: 1,
      phone: '+380684112224',
      comment: 'window seat',
    });
  });

  it('requires spot_id, table_id, date_reservation, and duration', () => {
    const schema = z.object(find('poster_incoming_orders_create_reservation').inputSchema);
    expect(() => schema.parse({ spot_id: 1, table_id: 1, duration: 2000 })).toThrow();
    expect(() =>
      schema.parse({ spot_id: 1, date_reservation: '2018-03-22 16:20:00', duration: 2000 }),
    ).toThrow();
  });

  // Poster rejects anything under half an hour, so catching it here saves a round trip.
  it('rejects a duration below the documented 1800-second minimum', () => {
    const schema = z.object(find('poster_incoming_orders_create_reservation').inputSchema);
    const base = { spot_id: 1, table_id: 1, date_reservation: '2018-03-22 16:20:00' };
    expect(() => schema.parse({ ...base, duration: 1799 })).toThrow();
    expect(schema.parse({ ...base, duration: 1800 })).toMatchObject({ duration: 1800 });
  });

  it('warns in its description that a real reservation lands in the account', () => {
    const description = find('poster_incoming_orders_create_reservation').description;
    expect(description).toContain('REAL');
    expect(description).toContain('POSTER_ALLOW_WRITE=true');
  });
});

describe('incomingOrders reservation reads', () => {
  it.each([
    ['poster_incoming_orders_get_reservation', 'incomingOrders.getReservation'],
    ['poster_incoming_orders_get_own_reservation', 'incomingOrders.getOwnReservation'],
  ])('%s fetches one reservation by incoming_order_id', (name, method) => {
    const tool = find(name);
    expect(tool.posterMethod).toBe(method);
    expect(() => z.object(tool.inputSchema).parse({})).toThrow();

    const parsed = parse(name, { incoming_order_id: 3 });
    expect(tool.buildRequest(parsed).query).toEqual({
      incoming_order_id: 3,
      timezone: undefined,
    });
  });

  it.each([
    ['poster_incoming_orders_get_reservations', 'incomingOrders.getReservations'],
    ['poster_incoming_orders_get_own_reservations', 'incomingOrders.getOwnReservations'],
  ])('%s lists reservations filtered by status and datetime range', (name, method) => {
    const tool = find(name);
    expect(tool.posterMethod).toBe(method);
    expect(tool.buildRequest(parse(name, {})).query).toEqual({});

    const parsed = parse(name, {
      status: 0,
      date_from: '2018-03-22 00:00:00',
      date_to: '2018-03-23 00:00:00',
      timezone: 'client',
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      status: 0,
      date_from: '2018-03-22 00:00:00',
      date_to: '2018-03-23 00:00:00',
      timezone: 'client',
    });
  });
});

describe('incomingOrders.getTablesForReservation', () => {
  it('requires spot, time, and duration, and passes guests_count through', () => {
    const tool = find('poster_incoming_orders_get_free_tables');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('incomingOrders.getTablesForReservation');

    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ spot_id: 1, duration: 7200 })).toThrow();

    const parsed = schema.parse({
      spot_id: 1,
      date_reservation: '2018-07-15 13:34:00',
      duration: 7200,
      guests_count: 3,
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      spot_id: 1,
      date_reservation: '2018-07-15 13:34:00',
      duration: 7200,
      guests_count: 3,
    });
  });

  // Poster's own example writes `15-07-2018 13:34`, its parameter table says `Y-m-d H:i:s`.
  // The table is followed, so the d-m-Y form must be refused rather than sent and silently ignored.
  it("refuses the day-first format from Poster's own example", () => {
    const schema = z.object(find('poster_incoming_orders_get_free_tables').inputSchema);
    expect(() =>
      schema.parse({ spot_id: 1, date_reservation: '15-07-2018 13:34', duration: 7200 }),
    ).toThrow();
  });
});
