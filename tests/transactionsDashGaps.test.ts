import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { transactionsTools } from '../src/tools/transactions.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = transactionsTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('transactions write-gap tools', () => {
  it('updates a delivery order by transaction_id', () => {
    const tool = find('poster_transactions_update_transaction');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('transactions.updateTransaction');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ spot_id: 1, spot_tablet_id: 1 })).toThrow();

    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1978,
      courier_id: 12,
      processing_status: 40,
      comment: 'ring the bell',
      delivery_price: 55.75,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1978,
      courier_id: 12,
      processing_status: 40,
      comment: 'ring the bell',
      delivery_price: 55.75,
    });
  });

  it('rejects a processing_status outside the documented 40/50 pair', () => {
    const schema = z.object(find('poster_transactions_update_transaction').inputSchema);
    expect(() =>
      schema.parse({ spot_id: 1, spot_tablet_id: 1, transaction_id: 1, processing_status: 30 }),
    ).toThrow();
  });

  it('attaches a customer to an order', () => {
    const tool = find('poster_transactions_change_client');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('transactions.changeClient');

    const parsed = z
      .object(tool.inputSchema)
      .parse({ spot_id: 1, spot_tablet_id: 1, transaction_id: 1950, client_id: 3 });
    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      client_id: 3,
    });
  });

  it('sets an order comment', () => {
    const tool = find('poster_transactions_change_comment');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('transactions.changeComment');

    const parsed = z
      .object(tool.inputSchema)
      .parse({ spot_id: 1, spot_tablet_id: 1, transaction_id: 1950, comment: 'Birthday' });
    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      comment: 'Birthday',
    });
  });

  it('sets a line-item comment, serializing modifications the way Poster wants them', () => {
    const tool = find('poster_transactions_change_product_comment');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('transactions.changeProductComment');

    const parsed = z.object(tool.inputSchema).parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      product_id: 112,
      modification: [{ m: 19, a: 1 }],
      comment: 'Without onion',
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      product_id: 112,
      modificator_id: undefined,
      modification: '[{"m":19,"a":1}]',
      comment: 'Without onion',
      guest_number: undefined,
    });
  });

  it('marks an order fiscally printed, or returned when fiscal_return is set', () => {
    const tool = find('poster_transactions_change_fiscal_status');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('transactions.changeFiscalStatus');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ transaction_id: 1322 })).toThrow();

    const parsed = schema.parse({
      transaction_id: 1322,
      fiscal_return: true,
      products: [
        { product_id: 120, promotion_id: 2, modification_id: 24, count: 3 },
        { product_id: 122, count: 0.35 },
      ],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      transaction_id: 1322,
      fiscal_return: true,
      products: [
        { product_id: 120, promotion_id: 2, modification_id: 24, count: 3 },
        { product_id: 122, count: 0.35 },
      ],
    });
  });
});

describe('dash read-gap tools', () => {
  it('reports per-customer sales over a range with camelCase dates', () => {
    const tool = find('poster_dash_get_clients_sales');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('dash.getClientsSales');

    const parsed = z.object(tool.inputSchema).parse({ date_from: '20170920', date_to: '20170922' });
    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20170920',
      dateTo: '20170922',
    });
  });

  it('reports payments by day/month with snake_case dates', () => {
    const tool = find('poster_dash_get_payments_report');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('dash.getPaymentsReport');

    const parsed = z
      .object(tool.inputSchema)
      .parse({ date_from: '20170501', date_to: '20170531', spot_id: 2 });
    expect(tool.buildRequest(parsed).query).toEqual({
      date_from: '20170501',
      date_to: '20170531',
      spot_id: 2,
    });
  });

  it('reports location sales with camelCase dates plus spot_id', () => {
    const tool = find('poster_dash_get_spots_sales');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('dash.getSpotsSales');

    const parsed = z
      .object(tool.inputSchema)
      .parse({ date_from: '20170905', date_to: '20170908', spot_id: 1 });
    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20170905',
      dateTo: '20170908',
      spot_id: 1,
    });
  });

  it('rejects a YYYY-MM-DD date where Poster wants YYYYMMDD', () => {
    const schema = z.object(find('poster_dash_get_spots_sales').inputSchema);
    expect(() => schema.parse({ date_from: '2017-09-05' })).toThrow();
  });

  it.each([
    ['poster_dash_get_transaction_history', 'dash.getTransactionHistory'],
    ['poster_dash_get_transaction_products', 'dash.getTransactionProducts'],
    ['poster_dash_get_transaction_write_offs', 'dash.getTransactionWriteoffs'],
  ])('%s reads one order by required transaction_id', (name, posterMethod) => {
    const tool = find(name);
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe(posterMethod);
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    expect(tool.buildRequest(schema.parse({ transaction_id: 388678 })).query).toEqual({
      transaction_id: 388678,
    });
  });

  it('keeps the singular and plural line-item tools distinct', () => {
    const singular = find('poster_dash_get_transaction_products');
    const plural = find('poster_dash_get_transactions_products');
    expect(plural.posterMethod).toBe('dash.getTransactionsProducts');
    // Near-identical names, genuinely different Poster methods -- each description has to say
    // which one a caller wants, or the LLM picks by coin flip.
    expect(singular.description).toMatch(/poster_dash_get_transactions_products/);
    expect(plural.description).toMatch(/poster_dash_get_transaction_products\b/);
  });
});

// POST /api/orders -- a REST path, not `namespace.verb`, reached through buildRequest's `path`.
describe('transactions.createOrder', () => {
  const minimal = {
    spot_id: 1,
    client: { phone: '+380501111111' },
    products: [{ product_id: 25, count: 2 }],
  };

  it('posts a whole order to the orders path in camelCase', () => {
    const tool = find('poster_transactions_create_order');
    expect(tool.posterMethod).toBe('transactions.createOrder');
    expect(tool.httpMethod).toBe('POST');

    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      table_id: 1,
      waiter_id: 4,
      guests_count: 1,
      service_mode: 3,
      auto_accept: false,
      comment: 'Some comment',
      client: {
        client_id: 1,
        first_name: 'Test',
        last_name: 'Test',
        phone: '+380501111111',
        email: 'test@gmail.com',
        address: {
          street: 'address1',
          additional_info: 'address2',
          comment: 'c',
          lat: '',
          lng: '',
        },
      },
      products: [
        { product_id: 25, count: 2, price: 33.11, comment: 'Some comment' },
        { product_id: 39, count: 1, modification: [{ id: 6, count: 1 }] },
      ],
      delivery: {
        courier_id: 1,
        processing_status: 40,
        delivery_price: 100.66,
        time: '2024-07-15 16:30:02',
        payment_method_id: 2,
      },
      payments: [{ sum: 762.86 }],
      acquirer_payments: [
        {
          amount: 1660.11,
          bank_acquirer: 'CREDIT AGRICOLE BANK JSC',
          payment_system_name: 'liqpay',
          pan: '544535*51',
          auth_code: '461384',
          rrn: '461386',
          terminal_id: '414963',
          company_code: '34554363',
          payment_system_method: 'cardTransfer',
        },
      ],
    });

    expect(tool.buildRequest(parsed)).toEqual({
      path: 'orders',
      body: {
        spotId: 1,
        tableId: 1,
        waiterId: 4,
        guestsCount: 1,
        serviceMode: 3,
        autoAccept: false,
        comment: 'Some comment',
        client: {
          id: 1,
          firstName: 'Test',
          lastName: 'Test',
          phone: '+380501111111',
          email: 'test@gmail.com',
          address: {
            street: 'address1',
            additionalInfo: 'address2',
            comment: 'c',
            lat: '',
            lng: '',
          },
        },
        products: [
          {
            id: 25,
            count: 2,
            price: 33.11,
            comment: 'Some comment',
            modificatorId: undefined,
            modification: undefined,
          },
          {
            id: 39,
            count: 1,
            price: undefined,
            comment: undefined,
            modificatorId: undefined,
            modification: [{ id: 6, count: 1 }],
          },
        ],
        delivery: {
          courierId: 1,
          processingStatus: 40,
          deliveryPrice: 100.66,
          time: '2024-07-15 16:30:02',
          paymentMethodId: 2,
        },
        payments: [{ sum: 762.86 }],
        acquirerPayments: [
          {
            amount: 1660.11,
            bankAcquirer: 'CREDIT AGRICOLE BANK JSC',
            paymentSystemName: 'liqpay',
            pan: '544535*51',
            authCode: '461384',
            rrn: '461386',
            terminalId: '414963',
            companyCode: '34554363',
            paymentSystemMethod: 'cardTransfer',
          },
        ],
      },
    });
  });

  it('omits the optional sub-objects entirely when they are not given', () => {
    const tool = find('poster_transactions_create_order');
    const built = tool.buildRequest(z.object(tool.inputSchema).parse(minimal));
    expect(built.path).toBe('orders');
    const body = built.body as Record<string, unknown>;
    expect(body.delivery).toBeUndefined();
    expect(body.payments).toBeUndefined();
    expect(body.acquirerPayments).toBeUndefined();
  });

  // It books takings and consumes stock on its own, with no separate close step to gate -- so it
  // is delete-kind, like poster_transactions_close_transaction, not an ordinary write.
  it('is gated as a delete-kind tool because it places a real, closed order', () => {
    const tool = find('poster_transactions_create_order');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.annotations.idempotentHint).toBe(false);
  });

  it('requires a spot, at least one product, and a way to identify the customer', () => {
    const schema = z.object(find('poster_transactions_create_order').inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ ...minimal, products: [] })).toThrow();
    // Poster needs client_id or phone; neither is enough on its own to leave both out.
    expect(() => schema.parse({ ...minimal, client: { first_name: 'Test' } })).toThrow();
    // A client_id on its own is enough -- Poster only needs one of the two identifiers.
    const tool = find('poster_transactions_create_order');
    const built = tool.buildRequest(schema.parse({ ...minimal, client: { client_id: 1 } }));
    expect((built.body as { client: { id: number } }).client.id).toBe(1);
  });

  it('rejects a delivery processing_status outside the documented 40/50 pair', () => {
    const schema = z.object(find('poster_transactions_create_order').inputSchema);
    expect(() => schema.parse({ ...minimal, delivery: { processing_status: 30 } })).toThrow();
    expect(() => schema.parse({ ...minimal, service_mode: 4 })).toThrow();
  });

  // Near-identical names, opposite blast radius: one opens an empty check, this one places and
  // closes a paid order. The description has to say which is which or an LLM picks by coin flip.
  it('distinguishes itself from poster_transactions_create_transaction in its description', () => {
    const description = find('poster_transactions_create_order').description;
    expect(description).toContain('poster_transactions_create_transaction');
    expect(description).toMatch(/close/i);
    expect(description).toMatch(/major currency units/i);
  });
});

describe('transactions tool registry hygiene', () => {
  it('has no duplicate tool names and no duplicate Poster methods', () => {
    const names = transactionsTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    const methods = transactionsTools.map((t) => t.posterMethod);
    expect(new Set(methods).size).toBe(methods.length);
  });

  it('only calls Poster methods the client will accept', () => {
    for (const tool of transactionsTools) {
      expect(tool.posterMethod).toMatch(/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/);
    }
  });
});
