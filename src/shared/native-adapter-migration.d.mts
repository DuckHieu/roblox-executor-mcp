type Config = { name: string; path: string; kind: string };
type Options = { serverRoot: string; configs?: Config[]; build?: () => Promise<void> };
export function migrateAdapterConfig(source: string, kind: string, serverRoot: string): { count: number; text: string };
export function getAdapterMigrationStatus(options: Options): Promise<{
  available: boolean;
  targets: (Config & { count: number })[];
  errors: { name: string; error: string }[];
}>;
export function migrateNativeAdapter(options: Options): Promise<{
  migrated: { name: string; path: string; backupPath: string }[];
  errors: { name: string; error: string }[];
}>;

export function installServerRustToolchain(serverRoot: string): Promise<{ installed: boolean; alreadyInstalled: boolean }>;

export function serverRustToolchainStatus(serverRoot: string): Promise<{ installed: boolean; command?: string }>;
