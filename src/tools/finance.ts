import { z } from 'zod';
import { dateYmdCompact, dateYmdHis, positiveInt, zeroOrOne } from '../schemas/common.js';
import {
  TAX_TYPE,
  type ValueEnum,
  describeValueEnum,
  numericEnumSchema,
  numericStringOnly,
} from '../schemas/posterEnums.js';
import { defineTool } from './types.js';

const accountType = z
  .union([z.literal(1), z.literal(2), z.literal(3)])
  .describe('Account type: 1 = non-cash, 2 = bank card, 3 = cash.');

const currencyId = positiveInt.describe(
  'Poster currency ID: 1 = hryvnia, 3 = dollar, 4 = euro, 5 = tenge, 6 = lari, 7 = baht, 8 = dram.',
);

/**
 * Cash-shift endpoints time-stamp to the minute, not the second, so `dateYmdHis` does not fit.
 * Local rather than in `src/schemas/common.ts` only because this change is scoped to this file --
 * it belongs next to the other date helpers if a second namespace ever needs it.
 */
const dateYmdHi = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'Expected date in "YYYY-MM-DD HH:MM" format');

/** finance.getCashShiftTransactions `type` / createCashShiftTransaction `type_id`. */
const CASH_SHIFT_TRANSACTION_TYPE: ValueEnum = {
  1: 'opening',
  2: 'income',
  3: 'expenditure',
  4: 'safe drop (collection)',
  5: 'closing',
};

/**
 * Only 2/3/4 are writable: Poster generates the opening (1) and closing (5) transactions itself
 * from openCashShift/closeCashShift and rejects both create and update calls carrying them.
 */
const cashShiftTransactionType = numericEnumSchema(
  [2, 3, 4],
  `Register-shift transaction type: ${describeValueEnum(CASH_SHIFT_TRANSACTION_TYPE)}. Only ` +
    '2, 3 and 4 can be written -- 1 and 5 are created by opening and closing the shift itself.',
);

// Same strictness rationale as `fiscal` above: this drives a fiscal printer, and 0 is a meaningful
// default, so `z.coerce` (which turns null/''/false into 0) must not stand in for a deliberate value.
const isFiscal = numericEnumSchema(
  [0, 1],
  'Whether the operation is registered on the fiscal printer: 0 = no (Poster default), 1 = yes.',
);

/**
 * Cash-shift amounts are written in MAJOR currency units (Poster's own examples pass 123.45), while
 * every cash-shift read endpoint returns minor units. 0 is a legitimate value (an empty register),
 * so the strict preprocess is used instead of `z.coerce`, which would turn null/''/false into 0 --
 * an opening float of "nothing" is exactly the value that must not be reachable by accident.
 */
const cashShiftAmount = z
  .preprocess(numericStringOnly, z.number().nonnegative())
  .describe(
    'Amount in MAJOR currency units (e.g. 123.45), unlike the minor units (cents) the cash-shift ' +
      'read tools return.',
  );

const cashShiftReadUnitsNote =
  'All amounts in the response are in minor currency units (e.g. cents), and timestart/timeend are ' +
  'millisecond timestamps.';

// Poster's docs disagree with themselves on this endpoint's date parameter: the parameter table
// says `Ymd`, while their own request example passes '16112017', which reads as `dmY`. Both forms
// are 8 digits, so neither can be told from the other by validation -- the ambiguity is passed on
// to the caller in the description instead of being guessed at here.
const updateTransactionDate = z
  .union([dateYmdHis, dateYmdCompact])
  .describe(
    'Transaction date. Pass "YYYY-MM-DD HH:MM:SS" -- the unambiguous form finance.createTransactions ' +
      'documents. An 8-digit form is also accepted, but Poster documents it as `Ymd` while its own ' +
      'example for this endpoint ("16112017") reads as `dmY`, so which one it parses is unverified.',
  );

const taxType = numericEnumSchema(
  Object.keys(TAX_TYPE).map(Number),
  `Tax type: ${describeValueEnum(TAX_TYPE)}.`,
);

/**
 * `fiscal` reaches a fiscal printer, so it stays a strict 0/1 union rather than a coerced boolean.
 * `'1'` is admitted because string -> number is lossless and Poster writes the value that way;
 * everything else (2, true, 'yes', '') is refused instead of being rounded to a plausible value.
 */
const taxFiscal = numericEnumSchema(
  [0, 1],
  'Whether the tax is applied fiscally: 0 = no (Poster default), 1 = yes.',
);

// Same strictness as `fiscal`, and for the same reason: this addresses a physical fiscal printer,
// and 0 is Poster's meaningful default, so junk must not be silently indistinguishable from a
// deliberate reset. `z.coerce` would turn null/'' into 0 and true into 1.
const taxFiscalProgram = z
  .preprocess(numericStringOnly, z.number().int().min(0))
  .describe('Tax program number on the fiscal printer. Poster defaults to 0.');

const taxName = z.string().min(1).max(255).describe('Tax group name.');

/**
 * The rate decides what customers are charged, so it gets the strict preprocess rather than
 * `z.coerce`: coercion sends every falsy junk value (null, '', ' ', false, []) to 0 -- the one
 * number that means "no tax" -- and true to 1. A caller passing `value: null` on updateTax to mean
 * "leave the rate alone" would otherwise write a live 0% rate to every menu category on that
 * tax_id. Only a lossless numeric string is converted; everything else is refused.
 */
const taxValue = z
  .preprocess(numericStringOnly, z.number().min(0).max(100))
  .describe(
    'Tax rate, e.g. 20 for 20%. Read as a percentage for standard tax groups, and capped at 100 ' +
      "here on that basis; Poster's `fixed` flag on the read side is undocumented, and such taxes " +
      'may carry an absolute amount rather than a percentage -- not verified.',
  );

const taxDeleteFieldNote =
  'Poster documents the `delete` field inconsistently: its prose says 0 means removed, while its own response example shows an active tax with "delete":0 (the latter also matching how the rest of Poster\'s API numbers soft deletion). 0 appears to mean active, but this is not live-verified -- confirm against your own account before filtering on it.';

const taxIdNote =
  'The tax_id is most likely the ID poster_menu_create_category and poster_menu_update_category take as their tax_id, though those endpoints only call that field "Tax ID" and the link between the two namespaces is not verified -- either way, resolve tax IDs with poster_finance_get_taxes rather than guessing.';

export const financeTools = [
  defineTool({
    name: 'poster_finance_get_accounts',
    title: 'List finance accounts',
    description: 'Lists cash/bank/card accounts and their balances.',
    kind: 'read',
    posterMethod: 'finance.getAccounts',
    httpMethod: 'GET',
    inputSchema: {
      type: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .optional()
        .describe('Account type: 1 = non-cash, 2 = bank card, 3 = cash. Omit for all.'),
    },
    buildRequest: (input) => ({ query: { type: input.type } }),
  }),

  defineTool({
    name: 'poster_finance_get_categories',
    title: 'List finance categories',
    description: 'Lists financial transaction categories (income/expense buckets).',
    kind: 'read',
    posterMethod: 'finance.getCategories',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_finance_get_transactions',
    title: 'List finance transactions',
    description:
      'Lists financial ledger transactions (income/expense), filterable by account, category, type, and date range (YYYYMMDD).',
    kind: 'read',
    posterMethod: 'finance.getTransactions',
    httpMethod: 'GET',
    inputSchema: {
      account_id: positiveInt.optional(),
      category_id: positiveInt.optional(),
      type: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('0 = expenditure, 1 = income.'),
      dateFrom: dateYmdCompact.optional(),
      dateTo: dateYmdCompact.optional(),
    },
    buildRequest: (input) => ({
      query: {
        account_id: input.account_id,
        category_id: input.category_id,
        type: input.type,
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
      },
    }),
  }),

  defineTool({
    name: 'poster_finance_get_transaction',
    title: 'Get a finance transaction',
    description: 'Retrieves a single financial ledger transaction by ID.',
    kind: 'read',
    posterMethod: 'finance.getTransaction',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt,
    },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),

  defineTool({
    name: 'poster_finance_create_transaction',
    title: 'Record a finance transaction',
    description:
      'Records a financial ledger entry. type 0 (expenditure) needs account_from + amount_from; ' +
      'type 1 (income) needs account_to + amount_to; type 2 (transfer between own accounts) needs ' +
      'all four. Amounts are in major currency units. Which fields a given type needs is enforced ' +
      "by Poster server-side, not by this schema. Requires POSTER_ALLOW_WRITE=true. (Poster's " +
      'docs also list an `id` "group ID" parameter whose meaning they leave undocumented; it is ' +
      'exposed here as optional and untested against a live account.)',
    kind: 'write',
    posterMethod: 'finance.createTransactions',
    httpMethod: 'POST',
    inputSchema: {
      type: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .describe('0 = expenditure, 1 = income, 2 = transfer between own accounts.'),
      category: positiveInt.describe(
        'Finance category ID (see poster_finance_get_categories or poster_finance_create_category).',
      ),
      date: dateYmdHis.describe('Transaction date, "YYYY-MM-DD HH:MM:SS".'),
      account_from: positiveInt
        .optional()
        .describe('Source account ID. Required for expenditures (type 0) and transfers (type 2).'),
      amount_from: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount leaving account_from, in major currency units.'),
      account_to: positiveInt
        .optional()
        .describe('Destination account ID. Required for income (type 1) and transfers (type 2).'),
      amount_to: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount entering account_to, in major currency units.'),
      user_id: positiveInt.optional().describe('Employee ID to attribute the entry to.'),
      comment: z.string().max(2000).optional().describe('Commentary on the transaction.'),
      id: positiveInt
        .optional()
        .describe('Transaction group ID, per Poster docs (meaning underdocumented).'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_create_account',
    title: 'Create a finance account',
    description:
      'Creates a cash/bank/card account for the finance ledger. Requires POSTER_ALLOW_WRITE=true. ' +
      'Returns the new account ID.',
    kind: 'write',
    posterMethod: 'finance.createAccount',
    httpMethod: 'POST',
    inputSchema: {
      account_name: z.string().min(1).max(255).describe('Account name.'),
      currency_id: positiveInt.describe(
        'Poster currency ID: 1 = hryvnia, 3 = dollar, 4 = euro, 5 = tenge, 6 = lari, 7 = baht, 8 = dram.',
      ),
      type: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .describe('Account type: 1 = non-cash, 2 = bank card, 3 = cash.'),
      balance_start: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe('Opening balance in major currency units. Defaults to 0.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_create_category',
    title: 'Create a finance category',
    description:
      'Creates a financial transaction category (income/expense bucket). Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new category ID.',
    kind: 'write',
    posterMethod: 'finance.createCategory',
    httpMethod: 'POST',
    inputSchema: {
      category_name: z.string().min(1).max(255).describe('Category name.'),
      category_parent: z.coerce
        .number()
        .int()
        .min(0)
        .describe('Parent category ID; 0 puts the category at the top level.'),
      operations_in: zeroOrOne.describe('Whether income transactions are valid: 0 = no, 1 = yes.'),
      operations_out: zeroOrOne.describe(
        'Whether expenditure transactions are valid: 0 = no, 1 = yes.',
      ),
      visible_pnl: zeroOrOne.optional().describe('Show in the P&L report: 0 = no, 1 = yes.'),
      pnl_group: z.coerce
        .number()
        .int()
        .min(0)
        .max(4)
        .optional()
        .describe('P&L group: 0 = none, 1 = income, 2 = cost, 3 = selfcost, 4 = profit after tax.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_get_taxes',
    title: 'List tax groups',
    description:
      'Lists the tax groups on the account: tax_id, country, tax_name, ' +
      `tax_value (percent), type (${describeValueEnum(TAX_TYPE)}), fiscal, fiscal_program, fixed, ` +
      `and delete. ${taxIdNote} ${taxDeleteFieldNote}`,
    kind: 'read',
    posterMethod: 'finance.getTaxes',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_finance_get_tax',
    title: 'Get a tax group',
    description:
      'Retrieves a single tax group by ID, with the same fields as poster_finance_get_taxes. ' +
      taxDeleteFieldNote,
    kind: 'read',
    posterMethod: 'finance.getTax',
    httpMethod: 'GET',
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID (see poster_finance_get_taxes).'),
    },
    buildRequest: (input) => ({ query: { tax_id: input.tax_id } }),
  }),

  defineTool({
    name: 'poster_finance_create_tax',
    title: 'Create a tax group',
    description:
      'Creates a tax group. Requires POSTER_ALLOW_WRITE=true. Returns the new tax_id. ' + taxIdNote,
    kind: 'write',
    posterMethod: 'finance.createTax',
    httpMethod: 'POST',
    inputSchema: {
      name: taxName,
      value: taxValue,
      type: taxType,
      fiscal: taxFiscal.optional(),
      fiscal_program: taxFiscalProgram.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  // Why patch-vs-full-state is treated as unverified: Poster's sibling update endpoints behave as
  // full state (poster_menu_update_prepack) or reject calls omitting fields their own docs mark
  // optional (poster_menu_update_dish_ingredients).
  defineTool({
    name: 'poster_finance_update_tax',
    title: 'Update a tax group',
    description:
      'Updates a tax group. Call poster_finance_get_tax first and pass every field that should ' +
      'keep its current value back explicitly: whether Poster treats this endpoint as a patch or ' +
      'as the new full state is not verified. If it is full-state, omitting `fiscal` would reset ' +
      "it to Poster's default 0 -- silently un-fiscalizing a tax that drives a fiscal printer. " +
      'Changing a tax rate affects every menu category already pointing at this tax_id -- check ' +
      'poster_menu_get_categories first. Requires POSTER_ALLOW_WRITE=true. Returns the tax_id.',
    kind: 'write',
    posterMethod: 'finance.updateTax',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID to update (see poster_finance_get_taxes).'),
      name: taxName.optional(),
      value: taxValue.optional(),
      type: taxType.optional(),
      fiscal: taxFiscal.optional(),
      fiscal_program: taxFiscalProgram.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_remove_tax',
    title: 'Remove a tax group',
    description:
      'Removes a tax group. This may be a soft delete rather than a permanent one -- the record ' +
      'can come back from poster_finance_get_taxes with its `delete` flag set, the way Poster ' +
      'soft-deletes elsewhere in this API -- and which it is here is not live-verified, so check ' +
      'poster_finance_get_taxes afterward rather than assuming the tax is gone. Menu categories ' +
      'still referencing this tax_id may be affected in ways Poster does not document -- check ' +
      'poster_menu_get_categories first. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'finance.removeTax',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID to remove (see poster_finance_get_taxes).'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_get_cash_shifts',
    title: 'List register shifts',
    description:
      'Lists register (cash) shifts over a date range: cash_shift_id, spot_id, open/close times, ' +
      'amount_start, amount_end, amount_debit (income), amount_credit (expenses), ' +
      'amount_sell_cash, amount_sell_card, amount_collection (safe drops), and the employees who ' +
      `opened and closed each shift. ${cashShiftReadUnitsNote} Defaults to the last month when no ` +
      'dates are given. Use poster_finance_get_cash_shift_transactions for the individual ' +
      'movements inside one shift.',
    kind: 'read',
    posterMethod: 'finance.getCashShifts',
    httpMethod: 'GET',
    inputSchema: {
      spot_id: positiveInt.optional().describe('Location ID (see poster_access_get_spots).'),
      date_from: dateYmdCompact.optional().describe('Start date, YYYYMMDD, inclusive.'),
      date_to: dateYmdCompact.optional().describe('End date, YYYYMMDD, inclusive.'),
      timezone: z
        .literal('client')
        .optional()
        .describe("Pass 'client' to get date_start/date_end in the account's time zone."),
    },
    // Poster wants camelCase dateFrom/dateTo here; snake_case is kept caller-facing per the house
    // convention. The timezone flag is sent under both spellings on purpose: Poster's parameter
    // table names it `timezones` while its own request example sends `timezone`, and getting it
    // wrong silently returns timestamps in the wrong zone rather than erroring.
    buildRequest: (input) => ({
      query: {
        spot_id: input.spot_id,
        dateFrom: input.date_from,
        dateTo: input.date_to,
        timezone: input.timezone,
        timezones: input.timezone,
      },
    }),
  }),

  defineTool({
    name: 'poster_finance_get_cash_shift',
    title: 'Get a register shift',
    description:
      'Retrieves one register (cash) shift by ID, with the same fields as ' +
      `poster_finance_get_cash_shifts. ${cashShiftReadUnitsNote}`,
    kind: 'read',
    posterMethod: 'finance.getCashShift',
    httpMethod: 'GET',
    inputSchema: {
      cash_shift_id: positiveInt.describe(
        'Register shift ID (see poster_finance_get_cash_shifts).',
      ),
    },
    buildRequest: (input) => ({ query: { cash_shift_id: input.cash_shift_id } }),
  }),

  defineTool({
    name: 'poster_finance_get_cash_shift_transactions',
    title: 'List register shift transactions',
    description:
      'Lists the cash movements inside one register shift: shift_tr_id, type ' +
      `(${describeValueEnum(CASH_SHIFT_TRANSACTION_TYPE)}), tr_amount in minor currency units ` +
      '(e.g. cents), user_id, comment, is_fiscal, and the edit/delete flags (edit and delete are ' +
      '1 when the row has been superseded or removed -- an edited row stays in the list and points ' +
      'at its predecessor through shift_tr_id_edit).',
    kind: 'read',
    posterMethod: 'finance.getCashShiftTransactions',
    httpMethod: 'GET',
    inputSchema: {
      // Poster names this parameter `shift_id` on this endpoint alone; every sibling calls the same
      // ID `cash_shift_id`. Kept as Poster spells it so the request is literally what its docs show.
      shift_id: positiveInt.describe(
        'Register shift ID (see poster_finance_get_cash_shifts). Poster names this parameter ' +
          'shift_id here and cash_shift_id everywhere else -- it is the same ID.',
      ),
    },
    buildRequest: (input) => ({ query: { shift_id: input.shift_id } }),
  }),

  defineTool({
    name: 'poster_finance_get_cash_shift_transaction',
    title: 'Get a register shift transaction',
    description:
      'Retrieves one register-shift transaction by ID, with the same fields as ' +
      'poster_finance_get_cash_shift_transactions (tr_amount in minor currency units). Poster ' +
      'documents the parameter as cash_shift_transaction_id but its own request example sends ' +
      'shift_id; the parameter table is followed here. Get the ID from ' +
      'poster_finance_get_cash_shift_transactions.',
    kind: 'read',
    posterMethod: 'finance.getCashShiftTransaction',
    httpMethod: 'GET',
    inputSchema: {
      cash_shift_transaction_id: positiveInt.describe(
        'Register shift transaction ID (shift_tr_id from ' +
          'poster_finance_get_cash_shift_transactions).',
      ),
    },
    buildRequest: (input) => ({
      query: { cash_shift_transaction_id: input.cash_shift_transaction_id },
    }),
  }),

  defineTool({
    name: 'poster_finance_open_cash_shift',
    title: 'Open a register shift',
    description:
      'Opens a register (cash) shift at a location and records the opening float. Only one shift ' +
      'can be open per location at a time -- check poster_finance_get_cash_shifts for a shift with ' +
      'no date_end before calling, since Poster rejects a second open rather than merging. ' +
      '`amount` is in MAJOR currency units (e.g. 123.45), unlike the minor units the read tools ' +
      'return. Returns the new cash_shift_id. is_fiscal=1 registers the opening on the fiscal ' +
      'printer. The opening transaction this writes is one Poster will not let you update or ' +
      'remove afterward, so a shift opened at the wrong location or with the wrong float is fixed ' +
      'by closing it and opening a new one, not by editing. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.openCashShift',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID (see poster_access_get_spots).'),
      user_id: positiveInt.describe(
        'Employee ID opening the shift (see poster_access_get_employees).',
      ),
      amount: cashShiftAmount.describe(
        'Opening float in the register, in MAJOR currency units (e.g. 123.45).',
      ),
      time: dateYmdHi
        .optional()
        .describe('Opening time, "YYYY-MM-DD HH:MM" (minutes, no seconds). Defaults to now.'),
      is_fiscal: isFiscal.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_close_cash_shift',
    title: 'Close a register shift',
    description:
      'Closes an open register (cash) shift with the counted closing amount. This finalizes the ' +
      "shift's Z-report and cannot be undone through this API, so confirm the counted cash first " +
      '-- `amount` is what was physically in the drawer, in MAJOR currency units (e.g. 234.56), ' +
      'and any difference against poster_finance_get_cash_shift becomes the recorded discrepancy. ' +
      'is_fiscal=1 registers the closing on the fiscal printer. Returns true. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    // delete-kind despite being a "close": this finalizes the shift's Z-report irreversibly, and
    // the closing transaction it writes is one Poster itself refuses to update or remove. Same
    // call as poster_transactions_close_transaction, per CONTRIBUTING.md.
    kind: 'delete',
    posterMethod: 'finance.closeCashShift',
    httpMethod: 'POST',
    inputSchema: {
      cash_shift_id: positiveInt.describe(
        'Register shift ID to close (see poster_finance_get_cash_shifts).',
      ),
      user_id: positiveInt.describe(
        'Employee ID closing the shift (see poster_access_get_employees).',
      ),
      amount: cashShiftAmount.describe(
        'Counted amount in the register at closing, in MAJOR currency units (e.g. 234.56).',
      ),
      time: dateYmdHi.describe('Closing time, "YYYY-MM-DD HH:MM" (minutes, no seconds).'),
      is_fiscal: isFiscal.optional(),
      comment: z.string().max(2000).optional().describe('Shift comment.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_create_cash_shift_transaction',
    title: 'Record a register shift transaction',
    description:
      'Records a cash movement in an open register shift: type_id 2 = income (cash in), ' +
      '3 = expenditure (cash out), 4 = safe drop. Opening (1) and closing (5) transactions are ' +
      'not creatable here -- use poster_finance_open_cash_shift / poster_finance_close_cash_shift. ' +
      '`amount` is always positive and in MAJOR currency units (e.g. 499.99); the direction comes ' +
      'from type_id, not from a sign. category_id (from poster_finance_get_categories) is ' +
      'mandatory for types 2 and 3 when the location has a cash account attached, and Poster ' +
      'enforces that server-side. Returns the new cash_shift_transaction_id. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.createCashShiftTransaction',
    httpMethod: 'POST',
    inputSchema: {
      cash_shift_id: positiveInt.describe(
        'Open register shift ID (see poster_finance_get_cash_shifts).',
      ),
      type_id: cashShiftTransactionType,
      category_id: positiveInt
        .optional()
        .describe(
          'Finance category ID (see poster_finance_get_categories). Required for type_id 2 and 3 ' +
            'when a cash account is attached to the location.',
        ),
      user_id: positiveInt.describe('Employee ID (see poster_access_get_employees).'),
      amount: cashShiftAmount.describe(
        'Transaction amount, always positive, in MAJOR currency units (e.g. 499.99).',
      ),
      time: dateYmdHi.describe('Transaction time, "YYYY-MM-DD HH:MM" (minutes, no seconds).'),
      is_fiscal: isFiscal.optional(),
      comment: z.string().max(2000).optional().describe('Comment.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_update_cash_shift_transaction',
    title: 'Update a register shift transaction',
    description:
      'Corrects an income, expenditure or safe-drop transaction in a register shift. Opening (1) ' +
      'and closing (5) transactions cannot be updated. Every field except the ID keeps its ' +
      'previous value when omitted, so pass only what changes. This is NOT idempotent: Poster ' +
      'supersedes the old row and returns a NEW cash_shift_transaction_id, leaving the original ' +
      'in poster_finance_get_cash_shift_transactions flagged edit=1 -- calling it twice writes two ' +
      'corrections. `amount` is in MAJOR currency units. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.updateCashShiftTransaction',
    httpMethod: 'POST',
    inputSchema: {
      cash_shift_transaction_id: positiveInt.describe(
        'Register shift transaction ID to update (shift_tr_id from ' +
          'poster_finance_get_cash_shift_transactions).',
      ),
      type_id: cashShiftTransactionType.optional(),
      category_id: positiveInt
        .optional()
        .describe('Finance category ID (see poster_finance_get_categories).'),
      user_id: positiveInt.optional().describe('Employee ID (see poster_access_get_employees).'),
      amount: cashShiftAmount
        .optional()
        .describe('Transaction amount, in MAJOR currency units (e.g. 499.99).'),
      time: dateYmdHi
        .optional()
        .describe('Transaction time, "YYYY-MM-DD HH:MM" (minutes, no seconds).'),
      is_fiscal: isFiscal.optional(),
      comment: z.string().max(2000).optional().describe('Comment.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_remove_cash_shift_transaction',
    title: 'Remove a register shift transaction',
    description:
      'Removes an income, expenditure or safe-drop transaction from a register shift; opening and ' +
      'closing transactions cannot be removed. This changes the cash balance the shift reports, ' +
      'so read poster_finance_get_cash_shift_transactions first to confirm the ID. Poster appears ' +
      'to soft-delete (rows carry a `delete` flag) but that is not live-verified -- re-read the ' +
      'list afterward rather than assuming the row is gone. Returns true. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'finance.removeCashShiftTransaction',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      cash_shift_transaction_id: positiveInt.describe(
        'Register shift transaction ID to remove (shift_tr_id from ' +
          'poster_finance_get_cash_shift_transactions).',
      ),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_get_account',
    title: 'Get a finance account',
    description:
      'Retrieves one cash/bank/card account by ID: name, type, currency_id, currency_symbol, ' +
      'currency_code_iso, percent_acquiring, balance and balance_start. Poster describes the two ' +
      'balances only as "in currency" without naming the unit; their magnitudes match the minor ' +
      'units (e.g. cents) the rest of these read endpoints return, but this is not live-verified ' +
      '-- compare against a known balance before treating it as major units.',
    kind: 'read',
    posterMethod: 'finance.getAccount',
    httpMethod: 'GET',
    inputSchema: {
      account_id: positiveInt.describe('Account ID (see poster_finance_get_accounts).'),
      type: accountType
        .optional()
        .describe(
          'Account type filter: 1 = non-cash, 2 = bank card, 3 = cash. Optional per Poster docs; ' +
            'account_id already identifies the account.',
        ),
    },
    buildRequest: (input) => ({ query: { account_id: input.account_id, type: input.type } }),
  }),

  defineTool({
    name: 'poster_finance_update_account',
    title: 'Update a finance account',
    description:
      'Updates a cash/bank/card account. Call poster_finance_get_account first and pass every ' +
      'field that should keep its current value back explicitly: whether Poster treats this as a ' +
      'patch or as the new full state is not verified, and if it is full-state, omitting ' +
      'currency_id or type would rewrite them. balance_start is the opening balance in MAJOR ' +
      'currency units and changing it restates every balance derived from it. Returns the account ' +
      'ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.updateAccount',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      account_id: positiveInt.describe('Account ID to update (see poster_finance_get_accounts).'),
      account_name: z.string().min(1).max(255).optional().describe('Account name.'),
      currency_id: currencyId.optional(),
      type: accountType.optional(),
      balance_start: z
        .preprocess(numericStringOnly, z.number())
        .optional()
        .describe('Opening balance in MAJOR currency units, at the time the account was created.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_update_category',
    title: 'Update a finance category',
    description:
      'Updates a financial transaction category (income/expense bucket). Call ' +
      'poster_finance_get_categories first and pass every field that should keep its current value ' +
      'back explicitly: whether Poster treats this as a patch or as the new full state is not ' +
      'verified, and if it is full-state, omitting operations_in/operations_out would stop the ' +
      'category accepting the transaction direction it accepts today. Existing transactions keep ' +
      'pointing at this category. Returns the category ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.updateCategory',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      category_id: positiveInt.describe(
        'Category ID to update (see poster_finance_get_categories).',
      ),
      category_name: z.string().min(1).max(255).optional().describe('Category name.'),
      category_parent: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Parent category ID; 0 puts the category at the top level.'),
      operations_in: zeroOrOne
        .optional()
        .describe('Whether income transactions are valid: 0 = no, 1 = yes.'),
      operations_out: zeroOrOne
        .optional()
        .describe('Whether expenditure transactions are valid: 0 = no, 1 = yes.'),
      visible_pnl: zeroOrOne.optional().describe('Show in the P&L report: 0 = no, 1 = yes.'),
      pnl_group: z.coerce
        .number()
        .int()
        .min(0)
        .max(4)
        .optional()
        .describe(
          'P&L group: 0 = none, 1 = income, 2 = cost, 3 = selfcost, 4 = profit after tax. Poster ' +
            'constrains this by the operations flags: 0 when neither is valid, 1 for income only, ' +
            '2 when both are, and 2/3/4 for expenditure only.',
        ),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_update_transaction',
    title: 'Update a finance transaction',
    description:
      'Updates an existing financial ledger entry (Poster names the method plural, ' +
      'finance.updateTransactions, but it edits the single transaction_id -- the same naming ' +
      'quirk poster_finance_create_transaction wraps). type 0 (expenditure) uses account_from + ' +
      'amount_from; type 1 (income) uses account_to + amount_to; type 2 (transfer) uses all four. ' +
      'Amounts are in MAJOR currency units, while poster_finance_get_transaction returns them in ' +
      'minor units -- do not round-trip a read value straight back in. Which fields a given type ' +
      'needs is enforced by Poster server-side, not by this schema; pass the whole transaction ' +
      'back rather than a partial patch, as full-state vs patch semantics here are unverified. ' +
      'Returns the transaction ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'finance.updateTransactions',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      transaction_id: positiveInt.describe(
        'Transaction ID to update (see poster_finance_get_transactions).',
      ),
      type: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .describe('0 = expenditure, 1 = income, 2 = transfer between own accounts.'),
      category: positiveInt.describe('Finance category ID (see poster_finance_get_categories).'),
      // Required rather than optional: Poster's table lists it unmarked, and if this endpoint is
      // full-state, an omitted date is the difference between a corrected entry and one silently
      // re-dated -- which moves money between reporting periods.
      date: updateTransactionDate,
      account_from: positiveInt
        .optional()
        .describe('Source account ID. Used by expenditures (type 0) and transfers (type 2).'),
      amount_from: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount leaving account_from, in MAJOR currency units.'),
      account_to: positiveInt
        .optional()
        .describe('Destination account ID. Used by income (type 1) and transfers (type 2).'),
      amount_to: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount entering account_to, in MAJOR currency units.'),
      user_id: positiveInt.optional().describe('Employee ID to attribute the entry to.'),
      comment: z.string().max(2000).optional().describe('Commentary on the transaction.'),
      agreement_date: updateTransactionDate
        .optional()
        .describe('Optional agreement date, same format ambiguity as `date`.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_get_report',
    title: 'Get the finance category report',
    description:
      'Returns income and expense totals per finance category, bucketed into periods (months by ' +
      'default). The response has `periods` (title plus unix-timestamp start/end) and `categories` ' +
      'keyed by category_id, each carrying `amounts` -- period title to amount in MINOR currency ' +
      'units (e.g. cents) -- plus the category tree fields (parent_id, level, left, right), its ' +
      'transaction count for the period, and its `delete` flag. Defaults to the last month, all ' +
      'accounts.',
    kind: 'read',
    posterMethod: 'finance.getReport',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact.optional().describe('Start date, YYYYMMDD, inclusive.'),
      date_to: dateYmdCompact.optional().describe('End date, YYYYMMDD, inclusive.'),
      account_id: positiveInt
        .optional()
        .describe('Restrict to one account (see poster_finance_get_accounts). Omit for all.'),
      period: numericEnumSchema(
        [1, 2, 3, 4, 5],
        'Bucket size: 1 = years, 2 = quarters, 3 = months (default), 4 = weeks, 5 = days.',
      ).optional(),
    },
    // Poster wants camelCase dateFrom/dateTo here, as on the other finance list endpoints.
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        account_id: input.account_id,
        period: input.period,
      },
    }),
  }),
];
