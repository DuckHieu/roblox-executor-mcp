import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { withFileTransaction, writeJsonAtomic } from "../../../../shared/atomic-json.js";
import {
  DECOMPILER_CONFIG_DIR,
  FISSION_LOCAL_ENDPOINT,
  SHINY_LOCAL_ENDPOINT,
  TOVEK_LOCAL_ENDPOINT,
  loadDecompilerSettings,
  rewriteFissionDecompilePath,
  type DecompilerSettings,
  type DecompilerProviderId,
} from "../../../../decompiler/settings.js";
import { readJsonBody } from "../../../body.js";
import { logServerEvent } from "../../../server-logs.js";
import { startManagedLocalProvider } from "../../../../decompiler/local-provider-process.js";
import { stopManagedLocalProvider } from "../../../../decompiler/local-process-lifetime.js";

const SETUP_ROOT = path.join(DECOMPILER_CONFIG_DIR, "decompilers");
const DECOMPILER_INSTALLS_PATH = path.join(DECOMPILER_CONFIG_DIR, "decompiler-installs.json");
const LATEST_RELEASE = "latest";
const PORT_SCAN_LIMIT = 40;
const BRIDGE_HOST_ENDPOINT_TOKEN = "{{BridgeHost}}";
const TOVEK_REPOSITORY = "https://github.com/Kiet1308/Tovek";
const execFileAsync = promisify(execFile);

type SetupProviderId = Extract<DecompilerProviderId, "shiny" | "fission" | "tovek">;

interface ProviderRuntime {
  provider: SetupProviderId;
  preferredPort: number;
  installPath: string;
  binaryPath: string | null;
  logPath: string;
  endpoint: (port: number) => string;
  args: (port: number) => string[];
  unsupportedError?: string;
}

interface SetupResponse {
  version?: string | null;
  ok: boolean;
  provider: SetupProviderId;
  endpoint?: string | null;
  repoPath?: string;
  binaryPath?: string | null;
  runCommand?: string | null;
  logPath?: string | null;
  started?: boolean;
  alreadyRunning?: boolean;
  output?: string;
  error?: string | null;
}

interface SetupRequestBody {
  provider?: string;
  endpoint?: string;
}

interface SetupStatusResponse {
  ok: boolean;
  provider: SetupProviderId;
  installed: boolean;
  binaryExists: boolean;
  serverRunning: boolean;
  endpoint?: string | null;
  repoPath?: string;
  binaryPath?: string | null;
  logPath?: string | null;
  assetName?: string | null;
  assetUrl?: string | null;
  installedAt?: string | null;
  updatedAt?: string | null;
  version?: string | null;
  latestVersion?: string | null;
  error?: string | null;
}

interface InstalledDecompilerRecord {
  releaseTag?: string;
  provider: SetupProviderId;
  installPath: string;
  binaryPath: string;
  logPath: string;
  endpoint: string;
  port: number;
  assetName: string;
  assetUrl: string;
  platform: string;
  arch: string;
  installedAt: string;
  updatedAt: string;
}

interface DecompilerInstallState {
  version: 1;
  providers: Partial<Record<SetupProviderId, InstalledDecompilerRecord>>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export function isLocalDecompilerSetupRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress || "";
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address === "localhost"
  );
}

function displayQuote(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function displayCommand(file: string, args: string[]): string {
  return [file, ...args].map(displayQuote).join(" ");
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

function httpReady(url: string, timeoutMs = 1500, expectedStatus?: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, (response) => {
      response.resume();
      resolve(expectedStatus !== undefined
        ? response.statusCode === expectedStatus
        : Boolean(response.statusCode && response.statusCode >= 200 && response.statusCode < 500));
    });
    req.on("error", () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 15000, expectedStatus?: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await httpReady(url, 1500, expectedStatus)) return true;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return false;
}

function providerDecompileEndpoint(provider: SetupProviderId, port: number): string {
  return provider !== "shiny"
    ? `http://localhost:${port}/decompile`
    : `http://localhost:${port}/luau/decompile`;
}

function providerStatusUrl(provider: SetupProviderId, port: number): string {
  return provider === "fission"
    ? `http://127.0.0.1:${port}/health`
    : `http://127.0.0.1:${port}/${provider === "tovek" ? "decompile" : ""}`;
}

function localPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (available: boolean) => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      resolve(available);
    };

    server.unref();
    server.once("error", () => done(false));
    server.listen({ host: "127.0.0.1", port }, () => {
      server.close(() => done(true));
    });
  });
}

async function findLocalPort(preferredPort: number, logs: string[]): Promise<number> {
  const skipped: number[] = [];
  for (let port = preferredPort; port < preferredPort + PORT_SCAN_LIMIT; port += 1) {
    if (await localPortAvailable(port)) {
      if (skipped.length === 1) {
        logs.push(`Port ${skipped[0]} is in use; using ${port}.`);
      } else if (skipped.length > 1) {
        logs.push(`Ports ${skipped[0]}-${skipped[skipped.length - 1]} are in use; using ${port}.`);
      }
      return port;
    }
    skipped.push(port);
  }

  throw new Error(`No available localhost port found from ${preferredPort} to ${preferredPort + PORT_SCAN_LIMIT - 1}.`);
}

function shinyAsset(): { name: string; url: string } | null {
  const baseUrl = "https://github.com/ActualMasterOogway/shiny/releases/latest/download";
  if (process.platform === "win32" && process.arch === "x64") {
    return { name: "medal-x86_64.exe", url: `${baseUrl}/medal-x86_64.exe` };
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return { name: "medal-x86_64-linux-musl", url: `${baseUrl}/medal-x86_64-linux-musl` };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return { name: "medal-aarch64-macos", url: `${baseUrl}/medal-aarch64-macos` };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return { name: "medal-x86_64-macos", url: `${baseUrl}/medal-x86_64-macos` };
  }
  return null;
}

function fissionAsset(): { name: string; url: string } | null {
  const baseUrl = "https://github.com/SecondNewtonLaw/Fission/releases/latest/download";
  if (process.platform === "win32" && process.arch === "x64") {
    return { name: "fission-server-windows-x86_64.exe", url: `${baseUrl}/fission-server-windows-x86_64.exe` };
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return { name: "fission-server-linux-x86_64", url: `${baseUrl}/fission-server-linux-x86_64` };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return { name: "fission-server-macos-arm64", url: `${baseUrl}/fission-server-macos-arm64` };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return { name: "fission-server-macos-x86_64", url: `${baseUrl}/fission-server-macos-x86_64` };
  }
  return null;
}

function providerAsset(provider: SetupProviderId, releaseTag = "latest"): { name: string; url: string } | null {
  if (provider === "shiny") return shinyAsset();
  if (provider === "fission") return fissionAsset();
  const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  if (!["windows-x86_64", "linux-x86_64", "linux-aarch64", "macos-aarch64"].includes(`${platform}-${arch}`)) return null;
  const name = `Tovek-${releaseTag.replace(/^v/, "V")}-${platform}-${arch}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
  return { name, url: `${TOVEK_REPOSITORY}/releases/download/${releaseTag}/${name}` };
}

async function extractTovekServer(archivePath: string, target: string, assetName: string): Promise<void> {
  const directory = await fsp.mkdtemp(path.join(path.dirname(target), ".tovek-extract-"));
  const root = assetName.replace(/\.(?:tar\.gz|zip)$/, "");
  const binaryName = process.platform === "win32" ? "web-server.exe" : "web-server";
  try {
    await execFileAsync("tar", ["-xf", archivePath, "-C", directory, `${root}/${binaryName}`, `${root}/LICENSE.txt`], {
      timeout: 30000,
      windowsHide: true,
    });
    await fsp.rename(path.join(directory, root, binaryName), target);
    await fsp.copyFile(path.join(directory, root, "LICENSE.txt"), path.join(path.dirname(target), "LICENSE.txt"));
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
}

function runtimeForProvider(provider: SetupProviderId): ProviderRuntime {
  const preferredPort = provider === "fission" ? 8080 : 3000;
  const installPath = path.join(SETUP_ROOT, provider, LATEST_RELEASE);
  const asset = providerAsset(provider);
  return {
    provider,
    preferredPort,
    installPath,
    binaryPath: asset ? path.join(installPath, provider === "tovek" ? (process.platform === "win32" ? "web-server.exe" : "web-server") : asset.name) : null,
    logPath: path.join(installPath, `${provider}-server.log`),
    endpoint: (port) => providerDecompileEndpoint(provider, port),
    args: (port) =>
      provider === "tovek" ? [] : provider === "shiny"
        ? ["serve", "--port", String(port)]
        : ["--port", String(port), "--max-timeout", "30"],
    unsupportedError: asset
      ? undefined
      : provider === "shiny"
        ? `Shiny latest release does not publish a binary for ${process.platform}/${process.arch}.`
        : `${provider === "tovek" ? "Tovek" : "Fission"} latest release does not publish a server binary for ${process.platform}/${process.arch}.`,
  };
}

function loopbackPortFromEndpoint(endpoint: string, fallbackPort: number): number | null {
  try {
    const url = new URL(endpoint || `http://localhost:${fallbackPort}/`);
    const hostname = url.hostname.toLowerCase();
    if (
      hostname !== "localhost" &&
      hostname !== "127.0.0.1" &&
      hostname !== "::1" &&
      hostname !== "[::1]"
    ) {
      return null;
    }
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function normalizeSetupEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(
    new RegExp(`^(https?:\\/\\/)${BRIDGE_HOST_ENDPOINT_TOKEN.replace(/[{}]/g, "\\$&")}(?=[:/?#]|$)`, "i"),
    "$1localhost"
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validInstallRecord(
  provider: SetupProviderId,
  value: unknown
): InstalledDecompilerRecord | null {
  if (!isObject(value)) return null;
  if (value.provider !== provider) return null;
  if (
    typeof value.installPath !== "string" ||
    typeof value.binaryPath !== "string" ||
    typeof value.logPath !== "string" ||
    typeof value.endpoint !== "string" ||
    typeof value.assetName !== "string" ||
    typeof value.assetUrl !== "string" ||
    typeof value.platform !== "string" ||
    typeof value.arch !== "string" ||
    typeof value.installedAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    typeof value.port !== "number" ||
    !Number.isInteger(value.port)
  ) {
    return null;
  }

  return {
    provider,
    installPath: value.installPath,
    binaryPath: value.binaryPath,
    logPath: value.logPath,
    endpoint:
      provider === "fission"
        ? rewriteFissionDecompilePath(value.endpoint)
        : value.endpoint,
    port: value.port,
    assetName: value.assetName,
    assetUrl: value.assetUrl,
    platform: value.platform,
    arch: value.arch,
    installedAt: value.installedAt,
    updatedAt: value.updatedAt,
    ...(typeof value.releaseTag === "string" && value.releaseTag ? { releaseTag: value.releaseTag } : {}),
  };
}

async function readInstallState(): Promise<DecompilerInstallState> {
  try {
    const raw = await fsp.readFile(DECOMPILER_INSTALLS_PATH, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const providers = isObject(parsed) && isObject(parsed.providers) ? parsed.providers : {};
    return {
      version: 1,
      providers: {
        shiny: validInstallRecord("shiny", providers.shiny) ?? undefined,
        fission: validInstallRecord("fission", providers.fission) ?? undefined,
        tovek: validInstallRecord("tovek", providers.tovek) ?? undefined,
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { version: 1, providers: {} };
    throw error;
  }
}

async function readInstallRecord(provider: SetupProviderId): Promise<InstalledDecompilerRecord | null> {
  const state = await readInstallState();
  return state.providers[provider] ?? null;
}

async function writeInstallRecord(record: InstalledDecompilerRecord): Promise<void> {
  await withFileTransaction(DECOMPILER_INSTALLS_PATH, async () => {
    const state = await readInstallState().catch(
      (): DecompilerInstallState => ({ version: 1, providers: {} })
    );
    state.providers[record.provider] = record;
    await writeJsonAtomic(DECOMPILER_INSTALLS_PATH, state);
  });
}

function installRecordForRuntime(options: {
  provider: SetupProviderId;
  runtime: ProviderRuntime;
  asset: { name: string; url: string };
  binaryPath: string;
  endpoint: string;
  port: number;
  previous?: InstalledDecompilerRecord | null;
  releaseTag?: string | null;
}): InstalledDecompilerRecord {
  const now = new Date().toISOString();
  const releaseTag = options.releaseTag ?? options.previous?.releaseTag;
  return {
    ...(releaseTag ? { releaseTag } : {}),
    provider: options.provider,
    installPath: options.runtime.installPath,
    binaryPath: options.binaryPath,
    logPath: options.runtime.logPath,
    endpoint: options.endpoint,
    port: options.port,
    assetName: options.asset.name,
    assetUrl: options.asset.url,
    platform: process.platform,
    arch: process.arch,
    installedAt: options.previous?.installedAt ?? now,
    updatedAt: now,
  };
}

function updateInstallRecordEndpoint(
  record: InstalledDecompilerRecord,
  endpoint: string,
  port: number
): InstalledDecompilerRecord {
  return {
    ...record,
    endpoint,
    port,
    updatedAt: new Date().toISOString(),
  };
}

function endpointPreference(
  provider: SetupProviderId,
  configuredEndpoint: string | undefined,
  fallbackPort: number
): { endpoint?: string; port?: number; error?: string } {
  if (!configuredEndpoint) return {};

  const port = loopbackPortFromEndpoint(configuredEndpoint, fallbackPort);
  if (!port) {
    return {
      endpoint: configuredEndpoint,
      error: `${provider === "shiny" ? "Shiny" : provider === "tovek" ? "Tovek" : "Fission"} setup can only start localhost endpoints. Change the endpoint to localhost or use the hosted/remote server as-is.`,
    };
  }

  if (provider === "tovek" && port !== 3000) {
    return {
      endpoint: configuredEndpoint,
      error: "Tovek web-server listens on port 3000. Set the local endpoint to http://localhost:3000/decompile.",
    };
  }

  return {
    endpoint: providerDecompileEndpoint(provider, port),
    port,
  };
}

async function configuredEndpointForProvider(
  provider: SetupProviderId,
  requestEndpoint: unknown
): Promise<string | undefined> {
  const endpoint = normalizeSetupEndpoint(requestEndpoint);
  if (endpoint) return endpoint;

  try {
    const settings = await loadDecompilerSettings();
    const settingsEndpoint = normalizeSetupEndpoint(settings.providers[provider]?.endpoint);
    if (settingsEndpoint) return settingsEndpoint;
  } catch {
    // Fall through to the install manifest.
  }

  return normalizeSetupEndpoint((await readInstallRecord(provider))?.endpoint);
}

async function setupStatusForProvider(
  provider: SetupProviderId,
  configuredEndpoint?: string
): Promise<SetupStatusResponse> {
  const runtime = runtimeForProvider(provider);
  const installRecord = await readInstallRecord(provider);
  const preferredEndpoint = configuredEndpoint || installRecord?.endpoint || runtime.endpoint(runtime.preferredPort);
  const port = loopbackPortFromEndpoint(preferredEndpoint, installRecord?.port ?? runtime.preferredPort);
  const endpoint = port ? runtime.endpoint(port) : preferredEndpoint;
  const binaryPath = installRecord?.binaryPath ?? runtime.binaryPath;
  const binaryExists = binaryPath ? await pathExists(binaryPath) : false;
  const [serverRunning, latestVersion] = await Promise.all([
    port ? httpReady(providerStatusUrl(provider, port), 1500, provider === "tovek" ? 405 : undefined) : Promise.resolve(false),
    latestReleaseTag(provider),
  ]);
  const asset = providerAsset(provider, latestVersion ?? "latest");

  return {
    ok: true,
    provider,
    installed: installRecord !== null,
    binaryExists,
    serverRunning,
    endpoint,
    repoPath: installRecord?.installPath ?? runtime.installPath,
    binaryPath,
    logPath: installRecord?.logPath ?? runtime.logPath,
    assetName: installRecord?.assetName ?? asset?.name ?? null,
    assetUrl: provider === "tovek" && !latestVersion ? `${TOVEK_REPOSITORY}/releases/latest` : asset?.url ?? installRecord?.assetUrl ?? null,
    installedAt: installRecord?.installedAt ?? null,
    updatedAt: installRecord?.updatedAt ?? null,
    version: installRecord?.releaseTag ?? null,
    latestVersion,
    error: runtime.unsupportedError ?? null,
  };
}

async function chooseSetupPort(options: {
  provider: SetupProviderId;
  preferredPort: number;
  configuredEndpoint?: string;
  installRecord: InstalledDecompilerRecord | null;
  logs: string[];
}): Promise<{ ok: true; port: number; alreadyRunning: boolean } | { ok: false; endpoint?: string; error: string }> {
  const preferred = endpointPreference(options.provider, options.configuredEndpoint, options.preferredPort);
  const isInstalled = options.installRecord !== null;
  if (preferred.error) {
    return { ok: false, endpoint: preferred.endpoint, error: preferred.error };
  }

  const explicitPort = preferred.port ?? (options.provider === "tovek" ? 3000 : undefined);
  if (explicitPort) {
    const statusUrl = providerStatusUrl(options.provider, explicitPort);
    if (isInstalled && await httpReady(statusUrl, 1500, options.provider === "tovek" ? 405 : undefined)) {
      options.logs.push(`Existing ${options.provider} install record is already running at ${providerDecompileEndpoint(options.provider, explicitPort)}.`);
      return { ok: true, port: explicitPort, alreadyRunning: true };
    }

    const portIsAvailable = await localPortAvailable(explicitPort);
    if (options.provider === "tovek" && !portIsAvailable) {
      return {
        ok: false,
        endpoint: providerDecompileEndpoint(options.provider, explicitPort),
        error: "Tovek requires port 3000, which is already in use. Stop that server or move Shiny to another port before running Tovek setup.",
      };
    }
    if (!isInstalled && explicitPort === options.preferredPort) {
      if (portIsAvailable) {
        return { ok: true, port: explicitPort, alreadyRunning: false };
      }
      options.logs.push(`Port ${explicitPort} is in use; looking for another available port.`);
      return {
        ok: true,
        port: await findLocalPort(options.preferredPort, options.logs),
        alreadyRunning: false,
      };
    }

    if (!portIsAvailable) {
      return {
        ok: false,
        endpoint: providerDecompileEndpoint(options.provider, explicitPort),
        error: `Port ${explicitPort} is already in use, but the existing local ${options.provider} server did not answer. Stop that process or change the endpoint before running setup again.`,
      };
    }

    if (isInstalled) {
      options.logs.push(`Existing ${options.provider} install record found; reusing configured port ${explicitPort}.`);
    }
    return { ok: true, port: explicitPort, alreadyRunning: false };
  }

  if (isInstalled) {
    if (await httpReady(providerStatusUrl(options.provider, options.preferredPort), 1500, options.provider === "tovek" ? 405 : undefined)) {
      options.logs.push(`Existing ${options.provider} install record is already running at ${providerDecompileEndpoint(options.provider, options.preferredPort)}.`);
      return { ok: true, port: options.preferredPort, alreadyRunning: true };
    }
    if (!(await localPortAvailable(options.preferredPort))) {
      return {
        ok: false,
        endpoint: providerDecompileEndpoint(options.provider, options.preferredPort),
        error: `Port ${options.preferredPort} is already in use. Stop the existing process or change the endpoint before running setup again.`,
      };
    }
    options.logs.push(`Existing ${options.provider} install record found; reusing port ${options.preferredPort}.`);
    return { ok: true, port: options.preferredPort, alreadyRunning: false };
  }

  return {
    ok: true,
    port: await findLocalPort(options.preferredPort, options.logs),
    alreadyRunning: false,
  };
}

async function startLocalDecompilerProvider(
  provider: SetupProviderId,
  configuredEndpoint?: string
): Promise<SetupResponse> {
  const runtime = runtimeForProvider(provider);
  const installRecord = await readInstallRecord(provider);
  const configuredOrInstalledEndpoint = configuredEndpoint || installRecord?.endpoint || runtime.endpoint(runtime.preferredPort);
  const port = loopbackPortFromEndpoint(configuredOrInstalledEndpoint, runtime.preferredPort);
  const endpoint = port ? runtime.endpoint(port) : configuredEndpoint || runtime.endpoint(runtime.preferredPort);

  if (!port || (provider === "tovek" && port !== 3000)) {
    return {
      ok: false,
      provider,
      endpoint,
      repoPath: installRecord?.installPath ?? runtime.installPath,
      binaryPath: installRecord?.binaryPath ?? runtime.binaryPath,
      logPath: installRecord?.logPath ?? runtime.logPath,
      started: false,
      error: provider === "tovek" && port ? "Tovek web-server listens on port 3000. Update the local endpoint before starting it." : "Configured endpoint is not a localhost URL, so it cannot be auto-started on this MCP host.",
    };
  }

  if (await httpReady(providerStatusUrl(provider, port), 1500, provider === "tovek" ? 405 : undefined)) {
    return {
      ok: true,
      provider,
      endpoint,
      repoPath: installRecord?.installPath ?? runtime.installPath,
      binaryPath: installRecord?.binaryPath ?? runtime.binaryPath,
      logPath: installRecord?.logPath ?? runtime.logPath,
      alreadyRunning: true,
      started: false,
    };
  }

  if (!installRecord) {
    return {
      ok: false,
      provider,
      endpoint,
      repoPath: runtime.installPath,
      binaryPath: runtime.binaryPath,
      logPath: runtime.logPath,
      started: false,
      error: "Local decompiler is not installed yet. Run setup once from the dashboard.",
    };
  }

  if (runtime.unsupportedError) {
    return {
      ok: false,
      provider,
      endpoint,
      repoPath: installRecord.installPath,
      binaryPath: installRecord.binaryPath,
      logPath: installRecord.logPath,
      started: false,
      error: runtime.unsupportedError,
    };
  }

  if (!(await pathExists(installRecord.binaryPath))) {
    return {
      ok: false,
      provider,
      endpoint,
      repoPath: installRecord.installPath,
      binaryPath: installRecord.binaryPath,
      logPath: installRecord.logPath,
      started: false,
      error: `Local decompiler install record exists at ${DECOMPILER_INSTALLS_PATH}, but the binary is missing. Run setup again to repair it.`,
    };
  }

  const args = runtime.args(port);
  startManagedLocalProvider({
    provider,
    file: installRecord.binaryPath,
    args,
    cwd: installRecord.installPath,
    logPath: installRecord.logPath,
  });
  const ready = await waitForHttpReady(providerStatusUrl(provider, port), 15000, provider === "tovek" ? 405 : undefined);
  if (ready) logServerEvent("info", `[Decompiler] Started local ${provider} on port ${port}.`);
  return {
    ok: ready,
    provider,
    endpoint,
    repoPath: installRecord.installPath,
    binaryPath: installRecord.binaryPath,
    runCommand: displayCommand(installRecord.binaryPath, args),
    logPath: installRecord.logPath,
    alreadyRunning: false,
    started: ready,
    error: ready ? null : `${provider === "shiny" ? "Shiny" : provider === "tovek" ? "Tovek" : "Fission"} is installed, but the local server did not answer on port ${port}. Check ${installRecord.logPath}.`,
  };
}

export function ensureLocalDecompilerProviderRunning(
  provider: SetupProviderId,
  configuredEndpoint?: string
): Promise<SetupResponse> {
  return withFileTransaction(path.join(SETUP_ROOT, provider), () =>
    startLocalDecompilerProvider(provider, configuredEndpoint)
  );
}

export async function ensureConfiguredLocalDecompilerProvidersRunning(
  settings: DecompilerSettings
): Promise<SetupResponse[]> {
  const results: SetupResponse[] = [];
  for (const id of settings.providerOrder) {
    if (id !== "shiny" && id !== "fission" && id !== "tovek") continue;

    const provider = settings.providers[id];
    if (!provider?.enabled) continue;

    if (id === "shiny") {
      const mode = provider.options.mode === "local" ? "local" : "hosted";
      if (mode !== "local") continue;
    }

    const endpoint = provider.endpoint || (id === "shiny" ? SHINY_LOCAL_ENDPOINT : id === "tovek" ? TOVEK_LOCAL_ENDPOINT : FISSION_LOCAL_ENDPOINT);
    const result = await ensureLocalDecompilerProviderRunning(id, endpoint);
    results.push(result);
    if (!result.ok) {
      console.error(`[Decompiler] Failed to auto-start ${id}: ${result.error || "unknown error"}`);
    }
  }
  return results;
}

export async function GET(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!isLocalDecompilerSetupRequest(req)) {
    json(res, 403, { error: "Decompiler setup status is only available from the local dashboard." });
    return;
  }

  const provider = url.searchParams.get("provider");
  const endpoint = normalizeSetupEndpoint(url.searchParams.get("endpoint"));

  if (provider === "shiny" || provider === "fission" || provider === "tovek") {
    const result = await setupStatusForProvider(
      provider,
      await configuredEndpointForProvider(provider, endpoint)
    );
    json(res, 200, result);
    return;
  }

  json(res, 400, { error: "Unsupported decompiler provider setup." });
}

function releaseTagFromUrl(url: string): string | null {
  const match = url.match(/\/releases\/(?:download|tag)\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const LATEST_RELEASE_CACHE_MS = 10 * 60 * 1000;
const latestReleaseCache = new Map<SetupProviderId, { tag: string | null; expiresAt: number; pending?: Promise<string | null> }>();

function resolveLatestReleaseTag(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const req = https.request(url, { method: "HEAD", headers: { "User-Agent": "roblox-executor-mcp" } }, (response) => {
      response.resume();
      const location = response.headers.location;
      resolve(location ? releaseTagFromUrl(new URL(location, url).toString()) : null);
    });
    req.on("error", () => resolve(null));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

async function latestReleaseTag(provider: SetupProviderId, refresh = false): Promise<string | null> {
  const asset = providerAsset(provider);
  if (!asset) return null;
  const cached = latestReleaseCache.get(provider);
  if (!refresh && cached && cached.expiresAt > Date.now()) return cached.tag;
  if (cached?.pending) return cached.pending;
  const pending = resolveLatestReleaseTag(provider === "tovek" ? `${TOVEK_REPOSITORY}/releases/latest` : asset.url).then((tag) => {
    latestReleaseCache.set(provider, { tag, expiresAt: Date.now() + (tag ? LATEST_RELEASE_CACHE_MS : 60_000) });
    return tag;
  });
  latestReleaseCache.set(provider, { tag: cached?.tag ?? null, expiresAt: 0, pending });
  return pending;
}

function downloadFile(url: string, target: string): Promise<{ releaseTag: string | null }> {
  return new Promise((resolve, reject) => {
    let releaseTag: string | null = releaseTagFromUrl(url);
    const request = (currentUrl: string, redirects: number) => {
      const req = https.get(currentUrl, (response) => {
        const status = response.statusCode || 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location) {
          response.resume();
          if (redirects > 5) {
            reject(new Error("Too many redirects while downloading release asset."));
            return;
          }
          const next = new URL(location, currentUrl).toString();
          releaseTag ??= releaseTagFromUrl(next);
          request(next, redirects + 1);
          return;
        }

        if (status < 200 || status >= 300) {
          response.resume();
          reject(new Error(`Download failed with HTTP ${status}.`));
          return;
        }

        fsp.mkdir(path.dirname(target), { recursive: true })
          .then(() => pipeline(response, fs.createWriteStream(target, { mode: 0o755 })))
          .then(() => resolve({ releaseTag }), reject);
      });
      req.on("error", reject);
      req.setTimeout(120000, () => {
        req.destroy(new Error("Download timed out."));
      });
    };

    request(url, 0);
  });
}

async function binaryHash(file: string): Promise<string | null> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function setupProvider(provider: SetupProviderId, configuredEndpoint?: string): Promise<SetupResponse> {
  const logs: string[] = [];
  const runtime = runtimeForProvider(provider);
  const preferredPort = runtime.preferredPort;
  const installPath = runtime.installPath;
  const fallbackEndpoint = runtime.endpoint(preferredPort);
  let asset = providerAsset(provider);
  if (!asset) {
    return {
      ok: false,
      provider,
      endpoint: fallbackEndpoint,
      repoPath: installPath,
      output: "",
      error: runtime.unsupportedError,
    };
  }

  const binaryPath = runtime.binaryPath!;
  const downloadPath = `${binaryPath}.${randomUUID()}.download`;
  const archivePath = `${downloadPath}.archive`;
  const logPath = runtime.logPath;
  const installRecord = await readInstallRecord(provider);
  let activeBinaryPath = binaryPath;
  let downloadSucceeded = false;
  let downloadedTag: string | null = null;

  try {
    if (installRecord) logs.push(`Existing ${provider} install record found at ${DECOMPILER_INSTALLS_PATH}`);
    try {
      if (provider === "tovek") {
        const tag = await latestReleaseTag(provider, true);
        if (!tag || !/^v[0-9][a-zA-Z0-9.-]*$/.test(tag)) throw new Error("Could not resolve the latest Tovek release.");
        asset = providerAsset(provider, tag)!;
      }
      logs.push(`Downloading ${asset.url}`);
      downloadedTag = (await downloadFile(asset.url, provider === "tovek" ? archivePath : downloadPath)).releaseTag;
      if (provider === "tovek") await extractTovekServer(archivePath, downloadPath, asset.name);
      await fsp.chmod(downloadPath, 0o755);
      downloadSucceeded = true;
      if (downloadedTag) {
        logs.push(`Latest release: ${downloadedTag}`);
        latestReleaseCache.set(provider, { tag: downloadedTag, expiresAt: Date.now() + LATEST_RELEASE_CACHE_MS });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `Failed to download ${provider} release asset.`;
      if (!installRecord) {
        return {
          ok: false,
          provider,
          endpoint: fallbackEndpoint,
          repoPath: installPath,
          binaryPath,
          output: logs.join("\n\n"),
          error: message,
        };
      }
      logs.push(`Download failed: ${message}`);
      logs.push(`Using manifest install ${installRecord.binaryPath}`);
      activeBinaryPath = installRecord.binaryPath;
    }

    const portChoice = await chooseSetupPort({ provider, preferredPort, configuredEndpoint, installRecord, logs });
    if (!portChoice.ok) {
      return {
        ok: false,
        provider,
        endpoint: portChoice.endpoint ?? fallbackEndpoint,
        repoPath: installPath,
        binaryPath: activeBinaryPath,
        output: logs.join("\n\n"),
        error: portChoice.error,
      };
    }

    const port = portChoice.port;
    const endpoint = runtime.endpoint(port);
    const args = runtime.args(port);
    let alreadyRunning = portChoice.alreadyRunning;
    if (downloadSucceeded) {
      const installedBinaryPath = installRecord?.binaryPath ?? binaryPath;
      const [installedHash, downloadedHash] = await Promise.all([
        binaryHash(installedBinaryPath), binaryHash(downloadPath),
      ]);
      if (installedHash === downloadedHash) {
        activeBinaryPath = installedBinaryPath;
        logs.push("Latest release has the same SHA-256 hash; keeping the installed binary.");
      } else {
        if (alreadyRunning) {
          logs.push(`Release SHA-256 hash changed; restarting ${provider} on port ${port}.`);
          logServerEvent("info", `[Decompiler] New ${provider} release downloaded, restarting it on port ${port}.`);
          if (!stopManagedLocalProvider(installedBinaryPath, provider === "tovek" ? null : port) || !(await localPortAvailable(port))) {
            return {
              ok: false,
              provider,
              endpoint,
              repoPath: installPath,
              binaryPath: installedBinaryPath,
              output: logs.join("\n\n"),
              error: `Could not stop the managed ${provider} server on port ${port}. Stop it manually and run setup again.`,
            };
          }
          alreadyRunning = false;
        }
        await fsp.rename(downloadPath, binaryPath);
      }
    }

    const nextRecord = downloadSucceeded
      ? installRecordForRuntime({ provider, runtime, asset, binaryPath: activeBinaryPath, endpoint, port, previous: installRecord, releaseTag: downloadedTag })
      : installRecord
        ? updateInstallRecordEndpoint(installRecord, endpoint, port)
        : null;

    if (alreadyRunning) {
      logs.push("Not starting another copy.");
      if (nextRecord) await writeInstallRecord(nextRecord);
      return {
        ok: true,
        version: nextRecord?.releaseTag ?? null,
        provider,
        endpoint,
        repoPath: installPath,
        binaryPath: activeBinaryPath,
        runCommand: displayCommand(activeBinaryPath, args),
        logPath,
        alreadyRunning: true,
        started: false,
        output: logs.join("\n\n"),
        error: null,
      };
    }

    if (!(await pathExists(activeBinaryPath))) {
      return {
        ok: false,
        provider,
        endpoint,
        repoPath: installPath,
        binaryPath: activeBinaryPath,
        output: logs.join("\n\n"),
        error: `Local decompiler install record exists at ${DECOMPILER_INSTALLS_PATH}, but the binary is missing. Run setup again to repair it.`,
      };
    }

    startManagedLocalProvider({ provider, file: activeBinaryPath, args, cwd: installPath, logPath });
    const ready = await waitForHttpReady(providerStatusUrl(provider, port), 15000, provider === "tovek" ? 405 : undefined);
    logServerEvent(ready ? "info" : "error", ready ? `[Decompiler] Setup started local ${provider} on port ${port}.` : `[Decompiler] Setup could not start local ${provider} on port ${port}. Check ${logPath}.`);
    if (nextRecord) await writeInstallRecord(nextRecord);
    return {
      ok: ready,
      version: nextRecord?.releaseTag ?? null,
      provider,
      endpoint,
      repoPath: installPath,
      binaryPath: activeBinaryPath,
      runCommand: displayCommand(activeBinaryPath, args),
      logPath,
      alreadyRunning: false,
      started: ready,
      output: logs.join("\n\n"),
      error: ready ? null : `${provider} downloaded, but the local server did not answer on port ${port}. Check ${logPath}.`,
    };
  } finally {
    await fsp.rm(downloadPath, { force: true });
    await fsp.rm(archivePath, { force: true });
  }
}

export async function POST(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isLocalDecompilerSetupRequest(req)) {
    json(res, 403, { error: "Decompiler setup actions are only available from the local dashboard." });
    return;
  }

  let body: SetupRequestBody;
  try {
    body = await readJsonBody(req);
  } catch {
    json(res, 400, { error: "Invalid JSON body." });
    return;
  }

  if (body.provider === "shiny" || body.provider === "fission" || body.provider === "tovek") {
    const provider = body.provider;
    const endpoint = await configuredEndpointForProvider(provider, body.endpoint);
    const result = await withFileTransaction(path.join(SETUP_ROOT, provider), () => setupProvider(provider, endpoint));
    json(res, result.ok ? 200 : 500, result);
    return;
  }

  json(res, 400, { error: "Unsupported decompiler provider setup." });
}
