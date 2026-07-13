import type { ErasedToolDefinition } from './types.js';
import { accessTools } from './access.js';
import { clientsTools } from './clients.js';
import { financeTools } from './finance.js';
import { menuTools } from './menu.js';
import { storageTools } from './storage.js';
import { transactionsTools } from './transactions.js';

export const allToolDefinitions: readonly ErasedToolDefinition[] = [
  ...menuTools,
  ...clientsTools,
  ...transactionsTools,
  ...financeTools,
  ...storageTools,
  ...accessTools,
];

export { registerTools } from './registry.js';
