import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compileCustomDecompilerWorkflow } from "./custom-workflow.js";
import { withFileTransaction, writeJsonAtomic } from "../shared/atomic-json.js";

export const DECOMPILER_PROVIDER_IDS = [
  "builtin",
  "luaexpert",
  "shiny",
  "luacid",
  "composite",
  "oracle",
  "konstant",
  "fission",
  "tovek",
  "custom",
] as const;

export type BuiltInDecompilerProviderId = (typeof DECOMPILER_PROVIDER_IDS)[number];
export type CustomDecompilerProviderId = `custom:${string}`;
export type DecompilerProviderId = BuiltInDecompilerProviderId | CustomDecompilerProviderId;

export interface DecompilerProviderInfo {
  id: DecompilerProviderId;
  label: string;
  description: string;
  local: boolean;
  requiresApiKey: boolean;
  bodyFormat:
    | "builtin"
    | "json-script"
    | "plain-base64"
    | "plain-bytecode"
    | "luacid"
    | "composite"
    | "oracle-json"
    | "fission-json"
    | "configurable";
}

export interface DecompilerProviderSettings {
  enabled: boolean;
  endpoint: string;
  apiKey: string;
  version: number | null;
  options: Record<string, unknown>;
}

export interface DecompilerRuntimeSettings {
  adaptiveFallback: boolean;
  loadBalanceSlowProviders: boolean;
  overallTimeoutMs: number;
  slowAfterMs: number;
  cooldownMs: number;
  slowSuccessLimit: number;
  timeoutLimit: number;
  localMaxMemoryMb: number;
  providerTimeoutsMs: Record<string, number>;
}

export interface DecompilerSettings {
  providerOrder: DecompilerProviderId[];
  providers: Record<string, DecompilerProviderSettings>;
  runtime: DecompilerRuntimeSettings;
}

export interface PublicDecompilerProviderSettings
  extends Omit<DecompilerProviderSettings, "apiKey"> {
  apiKeySet: boolean;
  apiKeyMasked: string;
}

export interface PublicDecompilerSettings {
  providerOrder: DecompilerProviderId[];
  providers: Record<string, PublicDecompilerProviderSettings>;
  providerInfo: DecompilerProviderInfo[];
  runtime: DecompilerRuntimeSettings;
  health?: unknown;
}

export type DecompilerSettingsInput = Partial<{
  providerOrder: unknown;
  providers: unknown;
  runtime: unknown;
}>;

export const DECOMPILER_CONFIG_DIR = path.join(os.homedir(), ".roblox-mcp");
export const DECOMPILER_SETTINGS_PATH = path.join(
  DECOMPILER_CONFIG_DIR,
  "decompiler-settings.json"
);
const DECOMPILER_SETTINGS_CACHE_MS = 1000;
let decompilerSettingsCache: { settings: DecompilerSettings; expiresAt: number } | null = null;
let decompilerSettingsLoadPromise: Promise<DecompilerSettings> | null = null;
export const SHINY_LOCAL_ENDPOINT = "http://localhost:3000/luau/decompile";
export const SHINY_HOSTED_ENDPOINT = "https://medal.upio.dev/decompile";
export const TOVEK_LOCAL_ENDPOINT = "http://localhost:16385/decompile";
export const TOVEK_FLAGS = {
  dontReuseVar: "DONT_REUSE_VAR",
  compactStyle: "COMPACT_STYLE",
  assumeStandardLibraries: "ASSUME_STANDARD_LIBRARIES",
  strictNoSyntheticControl: "STRICT_NO_SYNTHETIC_CONTROL",
} as const;
export const TOVEK_DEFAULT_OPTIONS = {
  dontReuseVar: false,
  compactStyle: false,
  assumeStandardLibraries: false,
  strictNoSyntheticControl: false,
};
export const FISSION_LOCAL_ENDPOINT = "http://localhost:8080/decompile";
export const FISSION_LEGACY_LOCAL_ENDPOINT = "http://localhost:3001/luau/decompile";
export const FISSION_SAFE_FLAGS = [
  "inferTypes",
  "optimizeIR",
  "inferRobloxTypes",
  "autoNameVariables",
  "omitFissionComments",
  "fissionDebugNotes",
] as const;
export type FissionSafeFlag = (typeof FISSION_SAFE_FLAGS)[number];
export type FissionBytecodeMode = "vanilla" | "roblox";
export const FISSION_DEFAULT_OPTIONS: {
  mode: FissionBytecodeMode;
} & Record<FissionSafeFlag, boolean> = {
  mode: "roblox",
  inferTypes: true,
  optimizeIR: true,
  inferRobloxTypes: true,
  autoNameVariables: true,
  omitFissionComments: false,
  fissionDebugNotes: false,
};
export const LUACID_DEFAULT_OPTIONS: Record<string, unknown> = {
  transport: "auto",
  transportExplicit: false,
  indent: "tab",
  type_annotations: "functions",
  discard_names: "named",
  generated_names: "readable",
  inferred_name_case: "preserve",
  prefer_const: false,
  if_expressions: true,
  early_return: true,
  early_continue: true,
  interpolated_strings: true,
  math_constants: true,
  fold_single_use_temps: true,
  uninline_local_functions: true,
  reroll_unrolled_loops: true,
  unfold_module_tables: false,
  keep_dead_functions: true,
  unicode_strings: true,
  upvalue_comments: false,
  conditional_bindings: "off",
  function_line_comments: false,
};
export const COMPOSITE_ENDPOINT = "https://composite.mspaint.cc/decompile";
export const COMPOSITE_DEFAULT_OPTIONS: Record<string, unknown> = {
  variableNameStyle: "preserve",
  infer: "basic",
  decompileTime: false,
  functionComments: false,
  conditionalBindings: false,
  recoverInlinedCalls: "all",
  telemetry: true,
};

export const DECOMPILER_PROVIDER_INFO: DecompilerProviderInfo[] = [
  {
    id: "builtin",
    label: "Built-in",
    description: "Executor-provided decompile() function. Tried before network decompilers by default.",
    local: true,
    requiresApiKey: false,
    bodyFormat: "builtin",
  },
  {
    id: "luaexpert",
    label: "lua.expert",
    description: "Remote lua.expert decompiler.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "json-script",
  },
  {
    id: "shiny",
    label: "Shiny",
    description: "Shiny decompiler using either a local server or the hosted Medal Server endpoint.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "plain-base64",
  },
  {
    id: "luacid",
    label: "Luacid",
    description: "Luacid HTTP or WebSocket decompiler with optional paid API key.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "luacid",
  },
  {
    id: "composite",
    label: "Composite",
    description: "Composite hosted decompiler by mspaint with an optional API key.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "composite",
  },
  {
    id: "oracle",
    label: "Oracle",
    description: "Oracle API decompiler. Requires your Oracle key.",
    local: false,
    requiresApiKey: true,
    bodyFormat: "oracle-json",
  },
  {
    id: "konstant",
    label: "Konstant",
    description: "Existing Konstant endpoint.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "plain-bytecode",
  },
  {
    id: "fission",
    label: "Fission",
    description: "Local Fission.Server HTTP API (POST /decompile).",
    local: true,
    requiresApiKey: false,
    bodyFormat: "fission-json",
  },
  {
    id: "tovek",
    label: "Tovek",
    description: "Local Tovek Luau decompiler using POST /decompile.",
    local: true,
    requiresApiKey: false,
    bodyFormat: "plain-base64",
  },
  {
    id: "custom",
    label: "Custom",
    description: "User-configured HTTP decompiler endpoint.",
    local: false,
    requiresApiKey: false,
    bodyFormat: "configurable",
  },
];

const DEFAULT_PROVIDERS: Record<BuiltInDecompilerProviderId, DecompilerProviderSettings> = {
  builtin: {
    enabled: true,
    endpoint: "",
    apiKey: "",
    version: null,
    options: {},
  },
  luaexpert: {
    enabled: true,
    endpoint: "https://api.lua.expert/decompile",
    apiKey: "",
    version: null,
    options: {},
  },
  shiny: {
    enabled: true,
    endpoint: SHINY_HOSTED_ENDPOINT,
    apiKey: "",
    version: null,
    options: { mode: "hosted" },
  },
  luacid: {
    enabled: false,
    endpoint: "https://api.luacid.dev/decompile",
    apiKey: "",
    version: null,
    options: LUACID_DEFAULT_OPTIONS,
  },
  composite: {
    enabled: false,
    endpoint: COMPOSITE_ENDPOINT,
    apiKey: "",
    version: null,
    options: COMPOSITE_DEFAULT_OPTIONS,
  },
  oracle: {
    enabled: false,
    endpoint: "https://oracle.mshq.dev/decompile",
    apiKey: "",
    version: null,
    options: {},
  },
  konstant: {
    enabled: true,
    endpoint: "http://api.plusgiant5.com/konstant/decompile",
    apiKey: "",
    version: null,
    options: {},
  },
  fission: {
    enabled: false,
    endpoint: FISSION_LOCAL_ENDPOINT,
    apiKey: "",
    version: null,
    options: { ...FISSION_DEFAULT_OPTIONS },
  },
  tovek: {
    enabled: false,
    endpoint: TOVEK_LOCAL_ENDPOINT,
    apiKey: "",
    version: null,
    options: { ...TOVEK_DEFAULT_OPTIONS },
  },
  custom: {
    enabled: false,
    endpoint: "",
    apiKey: "",
    version: null,
    options: {
      name: "Custom",
      requestFormat: "json-script",
      requestField: "script",
      responseFormat: "text",
      responseField: "source",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "Bearer",
      headers: {},
    },
  },
};

export const DEFAULT_PROVIDER_TIMEOUTS_MS: Record<string, number> = {
  builtin: 8000,
  luaexpert: 10000,
  shiny: 6000,
  luacid: 15000,
  composite: 15000,
  oracle: 15000,
  konstant: 10000,
  fission: 35000,
  tovek: 15000,
  custom: 10000,
};

export const DEFAULT_DECOMPILER_RUNTIME_SETTINGS: DecompilerRuntimeSettings = {
  adaptiveFallback: true,
  loadBalanceSlowProviders: true,
  overallTimeoutMs: 12000,
  slowAfterMs: 6000,
  cooldownMs: 60000,
  slowSuccessLimit: 3,
  timeoutLimit: 2,
  localMaxMemoryMb: 4096,
  providerTimeoutsMs: DEFAULT_PROVIDER_TIMEOUTS_MS,
};

export const DEFAULT_DECOMPILER_SETTINGS: DecompilerSettings = {
  providerOrder: ["builtin", "luaexpert", "luacid", "composite", "fission", "tovek", "shiny", "oracle", "konstant", "custom"],
  providers: DEFAULT_PROVIDERS,
  runtime: DEFAULT_DECOMPILER_RUNTIME_SETTINGS,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCustomDecompilerProviderId(
  value: unknown
): value is "custom" | CustomDecompilerProviderId {
  return (
    value === "custom" ||
    (typeof value === "string" && /^custom:[a-zA-Z0-9_-]{1,80}$/.test(value))
  );
}

export function isDecompilerProviderId(value: unknown): value is DecompilerProviderId {
  return (
    typeof value === "string" &&
    ((DECOMPILER_PROVIDER_IDS as readonly string[]).includes(value) ||
      isCustomDecompilerProviderId(value))
  );
}

function toProviderId(value: unknown): DecompilerProviderId | null {
  if (isDecompilerProviderId(value)) return value;
  if (value === "medal") return "shiny";
  return null;
}

function cloneProvider(provider: DecompilerProviderSettings): DecompilerProviderSettings {
  return {
    enabled: provider.enabled,
    endpoint: provider.endpoint,
    apiKey: provider.apiKey,
    version: provider.version,
    options: { ...provider.options },
  };
}

function cloneSettings(settings: DecompilerSettings): DecompilerSettings {
  return {
    providerOrder: [...settings.providerOrder],
    providers: Object.fromEntries(
      Object.entries(settings.providers).map(([id, provider]) => [id, cloneProvider(provider)])
    ),
    runtime: cloneRuntimeSettings(settings.runtime),
  };
}

function cloneRuntimeSettings(settings: DecompilerRuntimeSettings): DecompilerRuntimeSettings {
  return {
    adaptiveFallback: settings.adaptiveFallback,
    loadBalanceSlowProviders: settings.loadBalanceSlowProviders,
    overallTimeoutMs: settings.overallTimeoutMs,
    slowAfterMs: settings.slowAfterMs,
    cooldownMs: settings.cooldownMs,
    slowSuccessLimit: settings.slowSuccessLimit,
    timeoutLimit: settings.timeoutLimit,
    localMaxMemoryMb: settings.localMaxMemoryMb,
    providerTimeoutsMs: { ...settings.providerTimeoutsMs },
  };
}

function normalizeString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function normalizeEndpoint(value: unknown, fallback: string): string {
  const raw = normalizeString(value, fallback);
  if (!raw) return fallback;
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withProtocol);
    return url.toString().replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function normalizeApiKey(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const key = value.trim();
  return key.startsWith("••") ? fallback : key;
}

function normalizeVersion(value: unknown, fallback: number | null): number | null {
  if (value === null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

function normalizeOptions(value: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(value)) return { ...fallback };
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  } catch {
    return { ...fallback };
  }
}

function normalizeNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function normalizeLocalMaxMemoryMb(value: unknown, fallback: number): number {
  return normalizeNumber(value, fallback, 0, 65536);
}

function normalizeRuntimeSettings(
  value: unknown,
  fallback: DecompilerRuntimeSettings,
  providerIds: DecompilerProviderId[]
): DecompilerRuntimeSettings {
  const input = isObject(value) ? value : {};
  const inputTimeouts = isObject(input.providerTimeoutsMs) ? input.providerTimeoutsMs : {};
  const fallbackTimeouts = fallback.providerTimeoutsMs ?? DEFAULT_PROVIDER_TIMEOUTS_MS;

  return {
    adaptiveFallback:
      typeof input.adaptiveFallback === "boolean"
        ? input.adaptiveFallback
        : fallback.adaptiveFallback,
    loadBalanceSlowProviders:
      typeof input.loadBalanceSlowProviders === "boolean"
        ? input.loadBalanceSlowProviders
        : fallback.loadBalanceSlowProviders,
    overallTimeoutMs: normalizeNumber(
      input.overallTimeoutMs,
      fallback.overallTimeoutMs,
      3000,
      60000
    ),
    slowAfterMs: normalizeNumber(input.slowAfterMs, fallback.slowAfterMs, 500, 60000),
    cooldownMs: normalizeNumber(input.cooldownMs, fallback.cooldownMs, 5000, 600000),
    slowSuccessLimit: normalizeNumber(
      input.slowSuccessLimit,
      fallback.slowSuccessLimit,
      1,
      20
    ),
    timeoutLimit: normalizeNumber(input.timeoutLimit, fallback.timeoutLimit, 1, 20),
    localMaxMemoryMb: normalizeLocalMaxMemoryMb(input.localMaxMemoryMb, fallback.localMaxMemoryMb ?? DEFAULT_DECOMPILER_RUNTIME_SETTINGS.localMaxMemoryMb),
    providerTimeoutsMs: Object.fromEntries(
      providerIds.map((id) => {
        const fallbackTimeout =
          fallbackTimeouts[id] ??
          DEFAULT_PROVIDER_TIMEOUTS_MS[id] ??
          DEFAULT_PROVIDER_TIMEOUTS_MS.custom;
        const storedTimeout = inputTimeouts[id];
        if (id === "fission" && storedTimeout === 6000) {
          return [id, DEFAULT_PROVIDER_TIMEOUTS_MS.fission];
        }
        return [
          id,
          normalizeNumber(storedTimeout, fallbackTimeout, 500, 60000),
        ];
      })
    ),
  };
}

function normalizeProviderOrderSource(
  value: unknown,
  fallback: DecompilerProviderId[]
): unknown[] {
  if (typeof value === "string") return value.split(",").map((part) => part.trim());
  if (Array.isArray(value)) return value;
  return fallback;
}

function normalizeProviderOrder(
  value: unknown,
  fallback: DecompilerProviderId[],
  providerIds: DecompilerProviderId[]
): DecompilerProviderId[] {
  const source = normalizeProviderOrderSource(value, fallback);

  const order: DecompilerProviderId[] = [];
  for (const id of source) {
    const providerId = toProviderId(id);
    if (providerId && !order.includes(providerId)) order.push(providerId);
  }
  if (!order.includes("builtin")) {
    order.unshift("builtin");
  }
  for (const id of providerIds) {
    if (!order.includes(id)) order.push(id);
  }
  return order;
}

function normalizeShinyMode(provider: DecompilerProviderSettings): "local" | "hosted" {
  const mode = provider.options.mode;
  if (mode === "local" || mode === "hosted") return mode;
  return provider.endpoint.includes("medal.upio.dev") ? "hosted" : "local";
}

function withShinyMode(
  provider: DecompilerProviderSettings,
  mode = normalizeShinyMode(provider)
): DecompilerProviderSettings {
  const endpoint = provider.endpoint || (mode === "hosted" ? SHINY_HOSTED_ENDPOINT : SHINY_LOCAL_ENDPOINT);
  return {
    ...provider,
    endpoint,
    options: {
      ...provider.options,
      mode,
    },
  };
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function isLegacyFissionDefaultEndpoint(endpoint: string): boolean {
  return stripTrailingSlash(endpoint) === stripTrailingSlash(FISSION_LEGACY_LOCAL_ENDPOINT);
}

export function rewriteFissionDecompilePath(endpoint: string): string {
  const raw = normalizeString(endpoint, FISSION_LOCAL_ENDPOINT) || FISSION_LOCAL_ENDPOINT;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (pathname === "/luau/decompile" || pathname === "/") {
      url.pathname = "/decompile";
    }
    return stripTrailingSlash(url.toString());
  } catch {
    return raw.replace(/\/luau\/decompile\/?$/, "/decompile");
  }
}

export function migrateFissionEndpoint(endpoint: string): string {
  const raw = normalizeString(endpoint, FISSION_LOCAL_ENDPOINT) || FISSION_LOCAL_ENDPOINT;
  if (isLegacyFissionDefaultEndpoint(raw)) return FISSION_LOCAL_ENDPOINT;
  return rewriteFissionDecompilePath(raw);
}

function normalizeFissionMode(value: unknown): FissionBytecodeMode {
  return value === "vanilla" ? "vanilla" : FISSION_DEFAULT_OPTIONS.mode;
}

function normalizeFissionFlag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function withFissionContract(provider: DecompilerProviderSettings): DecompilerProviderSettings {
  const options = isObject(provider.options) ? provider.options : {};
  return {
    ...provider,
    endpoint: migrateFissionEndpoint(provider.endpoint || FISSION_LOCAL_ENDPOINT),
    options: {
      ...options,
      mode: normalizeFissionMode(options.mode),
      inferTypes: normalizeFissionFlag(options.inferTypes, FISSION_DEFAULT_OPTIONS.inferTypes),
      optimizeIR: normalizeFissionFlag(options.optimizeIR, FISSION_DEFAULT_OPTIONS.optimizeIR),
      inferRobloxTypes: normalizeFissionFlag(
        options.inferRobloxTypes,
        FISSION_DEFAULT_OPTIONS.inferRobloxTypes
      ),
      autoNameVariables: normalizeFissionFlag(
        options.autoNameVariables,
        FISSION_DEFAULT_OPTIONS.autoNameVariables
      ),
      omitFissionComments: normalizeFissionFlag(
        options.omitFissionComments,
        FISSION_DEFAULT_OPTIONS.omitFissionComments
      ),
      fissionDebugNotes: normalizeFissionFlag(
        options.fissionDebugNotes,
        FISSION_DEFAULT_OPTIONS.fissionDebugNotes
      ),
    },
  };
}

function normalizeProvider(
  id: DecompilerProviderId,
  value: unknown,
  fallback: DecompilerProviderSettings
): DecompilerProviderSettings {
  const input = isObject(value) ? value : {};
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : fallback.enabled,
    endpoint: normalizeEndpoint(input.endpoint, fallback.endpoint),
    apiKey: normalizeApiKey(input.apiKey, fallback.apiKey),
    version: normalizeVersion(input.version, fallback.version),
    options: normalizeOptions(input.options, fallback.options),
  };
}

function configuredProviderIds(
  inputProviders: Record<string, unknown>,
  fallback: DecompilerSettings,
  inputOrder: unknown
): DecompilerProviderId[] {
  const ids: DecompilerProviderId[] = [...DECOMPILER_PROVIDER_IDS];
  const candidates = [
    ...Object.keys(fallback.providers),
    ...Object.keys(inputProviders),
    ...normalizeProviderOrderSource(inputOrder, fallback.providerOrder),
  ];
  for (const candidate of candidates) {
    const id = toProviderId(candidate);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function normalizeSettings(value: unknown, fallback: DecompilerSettings): DecompilerSettings {
  const input = isObject(value) ? value : {};
  const inputProviders = isObject(input.providers) ? input.providers : {};
  const providerIds = configuredProviderIds(inputProviders, fallback, input.providerOrder);

  const providers = Object.fromEntries(
    providerIds.map((id) => {
      const fallbackProvider =
        fallback.providers[id] ??
        (isCustomDecompilerProviderId(id)
          ? DEFAULT_PROVIDERS.custom
          : DEFAULT_PROVIDERS[id as BuiltInDecompilerProviderId]);
      return [id, normalizeProvider(id, inputProviders[id], fallbackProvider)];
    })
  );
  providers.shiny = withShinyMode(providers.shiny);
  providers.fission = withFissionContract(providers.fission);

  if (isObject(inputProviders.medal)) {
    const hasExplicitShiny = isObject(inputProviders.shiny);
    const legacyMedal = withShinyMode(
      normalizeProvider("shiny", inputProviders.medal, {
        ...DEFAULT_PROVIDERS.shiny,
        endpoint: SHINY_HOSTED_ENDPOINT,
        options: { mode: "hosted" },
      }),
      "hosted"
    );
    const sourceOrder = normalizeProviderOrderSource(input.providerOrder, fallback.providerOrder);
    const medalIndex = sourceOrder.indexOf("medal");
    const shinyIndex = sourceOrder.indexOf("shiny");
    const medalBeforeShiny = medalIndex !== -1 && (shinyIndex === -1 || medalIndex < shinyIndex);

    if (legacyMedal.enabled && (!hasExplicitShiny || !providers.shiny.enabled || medalBeforeShiny)) {
      providers.shiny = legacyMedal;
    }
  }

  const runtime = normalizeRuntimeSettings(input.runtime, fallback.runtime, providerIds);
  if (providers.fission?.enabled) {
    const fissionTimeout =
      runtime.providerTimeoutsMs.fission ?? DEFAULT_PROVIDER_TIMEOUTS_MS.fission;
    runtime.overallTimeoutMs = Math.max(
      runtime.overallTimeoutMs,
      Math.min(60_000, fissionTimeout + 5_000)
    );
  }

  return {
    providerOrder: normalizeProviderOrder(
      input.providerOrder,
      fallback.providerOrder,
      providerIds
    ),
    providers,
    runtime,
  };
}

export function normalizeDecompilerSettingsInput(
  value: unknown,
  fallback: DecompilerSettings = DEFAULT_DECOMPILER_SETTINGS
): DecompilerSettings {
  return normalizeSettings(value, fallback);
}

function providerLabel(id: DecompilerProviderId, provider?: DecompilerProviderSettings): string {
  if (isCustomDecompilerProviderId(id)) {
    return normalizeString(provider?.options.name, "Custom provider");
  }
  return DECOMPILER_PROVIDER_INFO.find((provider) => provider.id === id)?.label ?? id;
}

export function decompilerSettingsIssues(settings: DecompilerSettings): string[] {
  const issues: string[] = [];
  for (const id of settings.providerOrder) {
    const provider = settings.providers[id];
    if (!provider?.enabled) continue;
    const label = providerLabel(id, provider);

    if (id === "oracle" && !provider.apiKey) {
      issues.push(`${label}: Authorization required. Add an Oracle API key before this provider can run.`);
    }
    if (id === "luacid" && provider.options.transport === "websocket" && !provider.apiKey) {
      issues.push(`${label}: A paid API key is required for WebSocket decompilation.`);
    }

    if (id !== "builtin" && !provider.endpoint.trim()) {
      issues.push(`${label}: Endpoint required. Open provider settings and add a URL.`);
    }
    if (isCustomDecompilerProviderId(id) && provider.options.workflow !== undefined) {
      try {
        compileCustomDecompilerWorkflow(provider.options.workflow);
      } catch (error) {
        issues.push(
          `${label}: Invalid workflow. ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
  return issues;
}

export async function loadDecompilerSettings(): Promise<DecompilerSettings> {
  const now = Date.now();
  if (decompilerSettingsCache && decompilerSettingsCache.expiresAt > now) {
    return cloneSettings(decompilerSettingsCache.settings);
  }

  if (!decompilerSettingsLoadPromise) {
    decompilerSettingsLoadPromise = (async () => {
      try {
        const raw = await fs.readFile(DECOMPILER_SETTINGS_PATH, "utf8");
        return normalizeSettings(JSON.parse(raw), DEFAULT_DECOMPILER_SETTINGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return cloneSettings(DEFAULT_DECOMPILER_SETTINGS);
        throw error;
      }
    })().finally(() => {
      decompilerSettingsLoadPromise = null;
    });
  }

  const settings = await decompilerSettingsLoadPromise;
  decompilerSettingsCache = {
    settings: cloneSettings(settings),
    expiresAt: Date.now() + DECOMPILER_SETTINGS_CACHE_MS,
  };
  return cloneSettings(settings);
}

export async function saveDecompilerSettings(
  input: DecompilerSettingsInput
): Promise<DecompilerSettings> {
  return withFileTransaction(DECOMPILER_SETTINGS_PATH, async () => {
    const existing = await loadDecompilerSettings();
    const next = normalizeSettings(input, existing);
    const issues = decompilerSettingsIssues(next);
    if (issues.length) {
      throw new Error(`Fix decompiler provider issues before saving: ${issues.join(" ")}`);
    }

    await writeJsonAtomic(DECOMPILER_SETTINGS_PATH, next);
    decompilerSettingsCache = {
      settings: cloneSettings(next),
      expiresAt: Date.now() + DECOMPILER_SETTINGS_CACHE_MS,
    };
    return next;
  });
}

export function toPublicDecompilerSettings(
  settings: DecompilerSettings,
  health?: unknown
): PublicDecompilerSettings {
  const providers = Object.fromEntries(
    Object.entries(settings.providers).map(([id, provider]) => {
      const key = provider.apiKey;
      return [
        id,
        {
          enabled: provider.enabled,
          endpoint: provider.endpoint,
          version: provider.version,
          options: provider.options,
          apiKeySet: key.length > 0,
          apiKeyMasked: key ? `${key.slice(0, 3)}...${key.slice(-4)}` : "",
        },
      ];
    })
  );

  const providerInfo = [
    ...DECOMPILER_PROVIDER_INFO,
    ...Object.entries(settings.providers)
      .filter(([id]) => id !== "custom" && isCustomDecompilerProviderId(id))
      .map(([id, provider]) => ({
        id: id as CustomDecompilerProviderId,
        label: providerLabel(id as CustomDecompilerProviderId, provider),
        description: "User-configured HTTP decompiler workflow.",
        local: false,
        requiresApiKey: false,
        bodyFormat: "configurable" as const,
      })),
  ];

  return {
    providerOrder: settings.providerOrder,
    providers,
    providerInfo,
    runtime: cloneRuntimeSettings(settings.runtime),
    ...(health ? { health } : {}),
  };
}

export function toConnectorDecompilerSettings(settings: DecompilerSettings): DecompilerSettings {
  const connectorSettings = cloneSettings(settings);
  if (!connectorSettings.providers.oracle.apiKey) {
    connectorSettings.providers.oracle.enabled = false;
  }
  if (
    connectorSettings.providers.luacid.options.transport === "websocket" &&
    !connectorSettings.providers.luacid.apiKey
  ) {
    connectorSettings.providers.luacid.enabled = false;
  }
  return connectorSettings;
}
