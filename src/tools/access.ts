import { defineTool } from './types.js';

export const accessTools = [
  defineTool({
    name: 'poster_access_get_spots',
    title: 'List locations (spots)',
    description: 'Lists all locations/spots on the account and their attached storages.',
    kind: 'read',
    posterMethod: 'access.getSpots',
    httpMethod: 'GET',
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: () => ({}),
  }),
];
