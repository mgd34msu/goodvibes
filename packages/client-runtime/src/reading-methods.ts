/**
 * What the methods that only read are called behind the last dot, in every part of GoodVibes. The service's own classes
 * are about rights: a list of mail is among what only the owner may do, and a chat saved to a file among what one may
 * who only reads.
 */
const READING = new RegExp(`\\.(?:${[
  'accuracy', 'addresses', 'agentRuns', 'attachedPdf', 'attachedPicture', 'backends', 'branches', 'browse', 'budgetStatus', 'buffer',
  'catalog', 'chatOf', 'checkpoints', 'checks', 'contextUse', 'contextWindows', 'conversation', 'deadLetters', 'detail', 'diff', 'discoverLocal',
  'discoverModels', 'drift', 'everywhere', 'export', 'exportIcs', 'file', 'firings', 'get', 'getNode', 'gone', 'governance', 'graph', 'health', 'here', 'history', 'inspect',
  'items', 'ledger', 'lent', 'list(?:[A-Z][A-Za-z]*)?', 'logs', 'metrics', 'models', 'notWatched', 'ofCall', 'older', 'outcome', 'output', 'packet',
  'panelRows', 'pdf', 'peers', 'picture', 'pinned', 'prices', 'programs', 'providers', 'range', 'read', 'readResource', 'receipts',
  'remotes', 'renderPanel', 'rooms', 'routes', 'runDetail', 'running', 'runs', 'search', 'serveList', 'servers', 'setup', 'sleepHistory', 'snapshots?',
  'states?', 'status', 'toolOutputs', 'tree', 'turnInjections', 'usage', 'usedBy', 'voices', 'volume',
].join('|')})$|^(?:session\\.(?:commands|reply)|workspace\\.files)$`);

/** Whether a method changes nothing, so that nobody has to know whether it still came to its end. */
export const onlyReads = (method: string): boolean => READING.test(method);
