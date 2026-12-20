import {
  MODULE_STORAGE_IDENTIFIER_PATTERN,
  MODULE_STORAGE_TABLE_PATTERN,
  type ModuleStorageNamespace,
} from '@goodvibes/contracts';

const MODULE_ID_SAFE_RAW_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

export interface ModuleStorageOwnershipRegistry {
  readonly prefixOwners: Map<string, string>;
  readonly tableOwners: Map<string, string>;
}

export function createModuleStorageOwnershipRegistry(): ModuleStorageOwnershipRegistry {
  return {
    prefixOwners: new Map<string, string>(),
    tableOwners: new Map<string, string>(),
  };
}

export function buildModuleStorageNamespace(
  moduleId: string,
  ownership?: {
    readonly registry: ModuleStorageOwnershipRegistry;
    readonly onOwnTable: (table: string) => void;
    readonly assertActive: (methodName: string) => void;
  },
): ModuleStorageNamespace {
  if (typeof moduleId !== 'string' || !MODULE_ID_SAFE_RAW_PATTERN.test(moduleId)) {
    throw new Error(`Invalid module ID for storage namespace: ${String(moduleId)}`);
  }
  const sanitized = moduleId
    .toLowerCase()
    .replace(/[.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!MODULE_STORAGE_IDENTIFIER_PATTERN.test(sanitized)) {
    throw new Error(
      `Invalid sanitized module storage ID "${sanitized}" for module "${moduleId}": must match ${MODULE_STORAGE_IDENTIFIER_PATTERN.source}`,
    );
  }
  const tablePrefix = sanitized.startsWith('mod_') ? `${sanitized}_` : `mod_${sanitized}_`;
  const localOwned = new Set<string>();

  const registerOwnedTables = (tables: readonly string[]): readonly string[] => {
    ownership?.assertActive('getStorageNamespace.registerOwnedTables');
    const normalized: string[] = [];
    for (const raw of tables) {
      if (typeof raw !== 'string' || !MODULE_STORAGE_TABLE_PATTERN.test(raw)) {
        throw new Error(
          `Invalid module storage table name "${String(raw)}" for module "${moduleId}": must match ${MODULE_STORAGE_TABLE_PATTERN.source}`,
        );
      }
      if (ownership) {
        const existingOwner = ownership.registry.tableOwners.get(raw);
        if (existingOwner !== undefined && existingOwner !== moduleId) {
          throw new Error(
            `Duplicate module storage table "${raw}" requested by "${moduleId}" (already owned by "${existingOwner}")`,
          );
        }
        for (const [registeredPrefix, ownerId] of ownership.registry.prefixOwners.entries()) {
          if (ownerId === moduleId) continue;
          const prefixRoot = registeredPrefix.endsWith('_') ? registeredPrefix.slice(0, -1) : registeredPrefix;
          if (raw.startsWith(registeredPrefix) || raw === prefixRoot) {
            throw new Error(
              `Module storage table "${raw}" requested by "${moduleId}" conflicts with namespace prefix "${registeredPrefix}" owned by "${ownerId}"`,
            );
          }
        }
      }
      normalized.push(raw);
    }
    for (const table of normalized) {
      if (ownership) {
        ownership.registry.tableOwners.set(table, moduleId);
        ownership.onOwnTable(table);
      }
      localOwned.add(table);
    }
    return Object.freeze([...localOwned]);
  };

  return Object.freeze({
    moduleId,
    tablePrefix,
    tableName: (suffix: string): string => {
      if (typeof suffix !== 'string' || !MODULE_STORAGE_IDENTIFIER_PATTERN.test(suffix)) {
        throw new Error(
          `Invalid storage table suffix "${String(suffix)}": must match ${MODULE_STORAGE_IDENTIFIER_PATTERN.source}`,
        );
      }
      return `${tablePrefix}${suffix}`;
    },
    ownedTables: (): readonly string[] => Object.freeze([...localOwned]),
    registerOwnedTables,
  });
}

export function claimModuleStorageNamespace(
  registry: ModuleStorageOwnershipRegistry,
  moduleId: string,
  assertActive: (methodName: string) => void,
  onOwnPrefix: (prefix: string) => void,
  onOwnTable: (table: string) => void,
): ModuleStorageNamespace {
  assertActive('getStorageNamespace');
  const ns = buildModuleStorageNamespace(moduleId, {
    registry,
    onOwnTable,
    assertActive,
  });
  const existingOwner = registry.prefixOwners.get(ns.tablePrefix);
  if (existingOwner !== undefined && existingOwner !== moduleId) {
    throw new Error(
      `Duplicate storage namespace prefix "${ns.tablePrefix}" (already owned by module "${existingOwner}")`,
    );
  }
  for (const [registeredPrefix, ownerId] of registry.prefixOwners.entries()) {
    if (ownerId === moduleId) continue;
    if (registeredPrefix.startsWith(ns.tablePrefix) || ns.tablePrefix.startsWith(registeredPrefix)) {
      throw new Error(
        `Overlapping storage namespace prefix "${ns.tablePrefix}" conflicts with "${registeredPrefix}" (owned by module "${ownerId}")`,
      );
    }
  }
  const prefixRoot = ns.tablePrefix.endsWith('_') ? ns.tablePrefix.slice(0, -1) : ns.tablePrefix;
  for (const [registeredTable, ownerId] of registry.tableOwners.entries()) {
    if (ownerId === moduleId) continue;
    if (registeredTable.startsWith(ns.tablePrefix) || registeredTable === prefixRoot) {
      throw new Error(
        `Storage namespace prefix "${ns.tablePrefix}" conflicts with table "${registeredTable}" already owned by module "${ownerId}"`,
      );
    }
  }
  registry.prefixOwners.set(ns.tablePrefix, moduleId);
  onOwnPrefix(ns.tablePrefix);
  return ns;
}
