import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { numericEnumSchema } from '../schemas/posterEnums.js';
import { defineTool } from './types.js';

/**
 * The role decides what the person can reach, so it is stated the same way on create and update.
 * 1 is deliberately absent -- Poster documents only 0, 2, 3 and 4.
 */
const userType = numericEnumSchema(
  [0, 2, 3, 4],
  '0 = waiter (register only, no management console), 2 = marketer (reports and marketing ' +
    'tools), 3 = storekeeper (storages and supplies), 4 = floor section administrator (order ' +
    'management at the register).',
);

/**
 * Credentials Poster accepts for an employee. Shared by create and update so the two cannot
 * describe the same fields differently.
 */
const employeeCredentials = {
  pos_pass: z
    .string()
    .max(64)
    .optional()
    .describe(
      'Register PIN code, used by waiters and floor section administrators to sign in at the POS.',
    ),
  login: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe('Management console login. Needed only for marketers and storekeepers.'),
  pass: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe('Management console password. Needed only for marketers and storekeepers.'),
};

export const accessTools = [
  defineTool({
    name: 'poster_access_get_spots',
    title: 'List locations (spots)',
    description: 'Lists all locations/spots on the account and their attached storages.',
    kind: 'read',
    posterMethod: 'access.getSpots',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_access_get_employees',
    title: 'List employees',
    description: 'Lists employees on the account with their role and access permissions.',
    kind: 'read',
    posterMethod: 'access.getEmployees',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_access_get_tablets',
    title: 'List registers (tablets)',
    description:
      'Lists the registers on the account: tablet_id, tablet_name, the spot_id each is attached ' +
      'to, and type (mobile/default). The spot_id matches poster_access_get_spots.',
    kind: 'read',
    posterMethod: 'access.getTablets',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_access_create_employee',
    title: 'Create an employee',
    description:
      'Creates an employee AND grants them access: user_type decides what they can reach, and a ' +
      'marketer or storekeeper login/password signs in to the management console -- reports, ' +
      'storages, and supplies -- not just the register. A waiter or floor section administrator ' +
      'gets a POS PIN instead. Choose the narrowest role that fits, and set credentials the ' +
      'account holder chose rather than generating them. Returns the new employee ID. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'access.createEmployee',
    httpMethod: 'POST',
    inputSchema: {
      name: z.string().min(1).max(255).describe('Employee first and last name.'),
      user_type: userType,
      ...employeeCredentials,
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_access_update_employee',
    title: 'Update an employee',
    description:
      'Updates an employee, including their access level: changing user_type re-grants what they ' +
      'can reach (e.g. promoting a waiter to storekeeper opens storages and supplies), and ' +
      'sending login/pass resets management-console credentials. Read the current values with ' +
      'poster_access_get_employees first -- Poster does not document whether an omitted field is ' +
      'left alone. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'access.updateEmployee',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      user_id: positiveInt.describe('Employee ID from poster_access_get_employees.'),
      name: z.string().min(1).max(255).optional().describe('Employee first and last name.'),
      user_type: userType.optional(),
      ...employeeCredentials,
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_access_update_spot',
    title: 'Rename a location (spot)',
    description:
      'Renames a location. Poster documents no other updatable property on this method -- ' +
      'storages, registers, and settings attached to the spot are untouched. Returns the ' +
      'location ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'access.updateSpot',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      spot_id: positiveInt.describe('Location ID from poster_access_get_spots.'),
      spot_name: z.string().min(1).max(255).describe('New location name.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),
];
