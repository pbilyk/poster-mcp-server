import { defineTool } from './types.js';

export const settingsTools = [
  defineTool({
    name: 'poster_settings_get_settings',
    title: 'Get account settings',
    description:
      'Retrieves account-wide settings: company name/type, currency (currency_code_iso, symbol), ' +
      'timezone, language, and feature flags (uses_tables, uses_cash_shifts, uses_taxes, ' +
      'uses_manufacturing, uses_fiscality, ...). Useful first call for orienting in an unfamiliar ' +
      'account -- e.g. to learn which currency the minor-unit amounts elsewhere are denominated in.',
    kind: 'read',
    posterMethod: 'settings.getAllSettings',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),
];
