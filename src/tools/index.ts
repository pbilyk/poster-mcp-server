import type { ErasedToolDefinition } from './types.js';
import { accessTools } from './access.js';
import { clientsTools } from './clients.js';
import { financeTools } from './finance.js';
import { incomingOrdersTools } from './incomingOrders.js';
import { menuTools } from './menu.js';
import { settingsTools } from './settings.js';
import { spotsTools } from './spots.js';
import { storageTools } from './storage.js';
import { transactionsTools } from './transactions.js';

export const allToolDefinitions: readonly ErasedToolDefinition[] = [
  ...menuTools,
  ...clientsTools,
  ...transactionsTools,
  ...incomingOrdersTools,
  ...financeTools,
  ...storageTools,
  ...accessTools,
  ...spotsTools,
  ...settingsTools,
];

export { registerTools } from './registry.js';
export { registerToolSearch } from './toolSearch.js';
