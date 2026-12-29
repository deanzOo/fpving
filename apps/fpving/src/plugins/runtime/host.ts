import { Worker } from "node:worker_threads";
import { pluginIdSchema } from "@fpving/core";
import type { PluginId } from "@fpving/core";
import {
  catalogEntrySchema,
  CatalogErrorKind,
  err,
  fetchedListingSchema,
  ok,
  PluginCapability,
  SDK_VERSION,
  searchCandidateSchema,
  StoreErrorKind,
} from "@fpving/plugin-sdk";
import type {
  CatalogEntry,
  CatalogError,
  CatalogManifest,
  CountryCode,
  CurrencyCode,
  FetchedListing,
  PluginManifest,
  Result,
  SearchCandidate,
  SearchQuery,
  StoreError,
  StoreResult,
} from "@fpving/plugin-sdk";
import { z } from "zod";
import { checkSdkCompatibility } from "../compatibility.js";
import type { PluginEntry } from "../config.js";
import { buildDomainRegistry, duplicateId } from "../registry.js";
import type { DomainRegistry } from "../registry.js";
import { PluginIssueKind, PluginStatusKind } from "../status.js";
import type { PluginIssue, PluginStatus } from "../status.js";
import { connect } from "./connection.js";
import type { Connection, HostServices, SpawnWorker } from "./connection.js";
import { CallMethod, catalogResultSchema, storeResultSchema } from "./protocol.js";
import type { CallRequest } from "./protocol.js";

// Room for per-host limiter waits plus several 15 s HTTP or 30 s browser steps in one call.
const CALL_TIMEOUT_MS = 120_000;

const LOAD_TIMEOUT_MS = 30_000;

const MAX_WORKER_FAILURES = 2;
const SHUT_DOWN = "the plugin host is shut down";
const STARTUP_FAILURE = "the plugin worker failed while the plugins were starting: ";
const CHANGED_MANIFEST = "the restarted plugin reported a different manifest than it loaded with";
const INVALID_OUTPUT = "invalid plugin output";

/** The built worker entry, next to this module in `dist`. */
export const WORKER_ENTRY = new URL("./worker-entry.js", import.meta.url);

/**
 * Spawns plugin workers from a worker entry file, each with an empty environment so no host secret reaches a plugin.
 *
 * @param entry - The worker entry module.
 * @param execArgv - Node options for the worker, such as a source condition in tests.
 * @returns The spawner.
 */
export const spawnWorker = (entry: URL, execArgv: readonly string[] = []): SpawnWorker => (data) =>
  new Worker(entry, { workerData: data, execArgv: [...execArgv], env: {} });

/** What the host needs to start the plugins. */
export interface PluginHostOptions {
  readonly entries: readonly PluginEntry[];
  readonly services: HostServices;
  readonly shipTo: CountryCode;
  readonly currencyPreference: CurrencyCode;
  readonly spawn?: SpawnWorker;
  readonly callTimeoutMs?: number;
  readonly loadTimeoutMs?: number;
}

/** One `plugins.json` entry as the host sees it: its manifest once loaded, and its status. */
export interface PluginState {
  readonly entry: PluginEntry;
  readonly manifest: PluginManifest | CatalogManifest | null;
  readonly status: PluginStatus;
}

/** The running plugins. Calls resolve to a `StoreResult` and never reject. */
export interface PluginHost {
  readonly registry: DomainRegistry;
  plugins(): readonly PluginState[];
  /** Calls the listener with every plugin's state after any status changes; returns an unsubscribe. */
  subscribe(listener: (plugins: readonly PluginState[]) => void): () => void;
  fetchListing(pluginId: PluginId, url: string): Promise<StoreResult<FetchedListing>>;
  search(pluginId: PluginId, query: SearchQuery): Promise<StoreResult<SearchCandidate[]>>;
  /** The loaded catalog plugins, in `plugins.json` order. */
  catalogPlugins(): PluginId[];
  /** A catalog's entries matching the text; entries that fail `catalogEntrySchema` are dropped with a warning. */
  searchCatalog(pluginId: PluginId, text: string): Promise<Result<CatalogEntry[], CatalogError>>;
  /** A catalog's entry with this key, or null when it has none or its entry fails `catalogEntrySchema`. */
  getCatalogEntry(pluginId: PluginId, key: string): Promise<Result<CatalogEntry | null, CatalogError>>;
  /** Terminates every worker and fails every open call. Idempotent. */
  shutdown(): Promise<void>;
}

interface Slot {
  readonly entry: PluginEntry;
  manifest: PluginManifest | CatalogManifest | null;
  status: PluginStatus;
  connection: Connection;
  current: Promise<Connection | null>;
  failures: number;
  startupFailure: string | null;
}

type CatalogSlot = Slot & { readonly id: PluginId };

type RoutedSlot = CatalogSlot & {
  readonly domains: PluginManifest["domains"];
  readonly searchable: boolean;
};

const network = (detail: string): StoreResult<never> => err({ kind: StoreErrorKind.Network, detail });

const parseOutput = <T extends z.ZodType>(schema: T, raw: StoreResult<unknown>) => {
  if (!raw.ok) {
    return raw;
  }
  const parsed = storeResultSchema(schema).safeParse(raw.value);
  return parsed.success ? parsed.data : err<StoreError>({ kind: StoreErrorKind.ParseFailed, detail: INVALID_OUTPUT });
};

const failed = (detail: string): Result<never, CatalogError> => err({ kind: CatalogErrorKind.Failed, detail });

/**
 * Starts one worker per entry, waits for each to report, then disables every plugin that failed to load, is
 * incompatible with the running SDK or, for a store, loses all its domains, and stops their workers. Catalog plugins
 * own no domains and are routed apart from stores, so a store call never reaches a catalog nor the reverse. A loaded
 * worker that misses a call deadline, errors or exits is restarted once; a second failure disables the plugin for the
 * session.
 *
 * @param options - The entries, the real services, the context settings and, for tests, the spawner and deadlines.
 * @returns The host, once every worker has reported.
 */
export const startPluginHost = async (options: PluginHostOptions): Promise<PluginHost> => {
  const spawn = options.spawn ?? spawnWorker(WORKER_ENTRY);
  const listeners = new Set<(plugins: readonly PluginState[]) => void>();
  let closed = false;
  let started = false;
  const isClosed = (): boolean => closed;

  const plugins = (): readonly PluginState[] =>
    slots.map(({ entry, manifest, status }) => ({ entry, manifest, status }));

  const disable = (slot: Slot, reason: PluginIssue): void => {
    slot.status = { kind: PluginStatusKind.Disabled, reason };
    void slot.connection.stop();
    const snapshot = plugins();
    listeners.forEach((listener) => {
      listener(snapshot);
    });
  };

  const crash = (slot: Slot, detail: string): void => {
    disable(slot, { kind: PluginIssueKind.Crashed, detail: `the plugin worker failed twice this session: ${detail}` });
  };

  const open = (entry: PluginEntry, onFailure: (detail: string, pluginId: string) => void): Connection => connect({
    spawn,
    data: { entry, shipTo: options.shipTo, currencyPreference: options.currencyPreference },
    services: options.services,
    callTimeoutMs: options.callTimeoutMs ?? CALL_TIMEOUT_MS,
    loadTimeoutMs: options.loadTimeoutMs ?? LOAD_TIMEOUT_MS,
    onFailure,
  });

  const restart = (slot: Slot, detail: string, pluginId: string): void => {
    if (!started) {
      slot.startupFailure = detail;
      return;
    }
    slot.failures += 1;
    if (slot.failures >= MAX_WORKER_FAILURES) {
      crash(slot, detail);
      return;
    }
    options.services.logger.warn("restarting a plugin worker", { pluginId, detail });
    const next = open(slot.entry, (later) => {
      restart(slot, later, pluginId);
    });
    slot.connection = next;
    slot.current = next.loaded.then((outcome) => {
      if (outcome.ok && JSON.stringify(outcome.value) === JSON.stringify(slot.manifest)) {
        return next;
      }
      if (outcome.ok) {
        disable(slot, { kind: PluginIssueKind.ManifestInvalid, detail: CHANGED_MANIFEST });
      } else if (!closed) {
        crash(slot, outcome.error.detail);
      }
      return null;
    });
  };

  const slots = options.entries.map((entry): Slot => {
    const slot: Slot = {
      entry,
      manifest: null,
      status: { kind: PluginStatusKind.Loaded, warnings: [] },
      connection: open(entry, (detail, pluginId) => {
        restart(slot, detail, pluginId);
      }),
      current: Promise.resolve(null),
      failures: 0,
      startupFailure: null,
    };
    slot.current = Promise.resolve(slot.connection);
    return slot;
  });

  const candidates: RoutedSlot[] = [];
  const catalogCandidates: CatalogSlot[] = [];
  for (const slot of slots) {
    const loaded = await slot.connection.loaded;
    if (!loaded.ok) {
      disable(slot, loaded.error);
      continue;
    }
    slot.manifest = loaded.value;
    const compatibility = checkSdkCompatibility(loaded.value, SDK_VERSION);
    if (!compatibility.ok) {
      disable(slot, compatibility.error);
      continue;
    }
    const id = pluginIdSchema.parse(loaded.value.id);
    if ("kind" in loaded.value) {
      catalogCandidates.push(Object.assign(slot, { id }));
      continue;
    }
    const { domains, capabilities } = loaded.value;
    candidates.push(Object.assign(slot, { id, domains, searchable: capabilities.includes(PluginCapability.Search) }));
  }
  const startedCleanly = (slot: Slot): boolean => {
    if (slot.startupFailure !== null) {
      disable(slot, { kind: PluginIssueKind.Crashed, detail: `${STARTUP_FAILURE}${slot.startupFailure}` });
    }
    return slot.startupFailure === null;
  };
  const cleanStores = candidates.filter(startedCleanly);
  const cleanCatalogs = catalogCandidates.filter(startedCleanly);
  const ids = [...cleanStores, ...cleanCatalogs].map(({ id }) => id);
  const unique = (slot: CatalogSlot): boolean => {
    const count = ids.filter((id) => id === slot.id).length;
    if (count > 1) {
      disable(slot, duplicateId(count, slot.id));
    }
    return count === 1;
  };
  const compatible = cleanStores.filter(unique);
  const catalogs = new Map(cleanCatalogs.filter(unique).map((slot) => [slot.id, slot]));
  const { registry, statuses } = buildDomainRegistry(compatible);
  const routes = new Map<PluginId, RoutedSlot>();
  for (const { plugin, status } of statuses) {
    plugin.status = status;
    if (status.kind === PluginStatusKind.Disabled) {
      disable(plugin, status.reason);
    } else {
      routes.set(plugin.id, plugin);
    }
  }
  started = true;

  const send = async (
    slot: CatalogSlot | undefined,
    pluginId: PluginId,
    request: CallRequest,
  ): Promise<StoreResult<unknown>> => {
    if (slot?.status.kind !== PluginStatusKind.Loaded) {
      return network(`the plugin ${pluginId} is not loaded`);
    }
    const connection = await slot.current;
    if (isClosed()) {
      return network(SHUT_DOWN);
    }
    return connection === null ? network(`the plugin ${pluginId} is not loaded`) : connection.call(request);
  };

  const call = (pluginId: PluginId, request: CallRequest) => send(routes.get(pluginId), pluginId, request);

  const callCatalog = async <T extends z.ZodType>(
    pluginId: PluginId,
    request: CallRequest,
    schema: T,
  ) => {
    const raw = await send(catalogs.get(pluginId), pluginId, request);
    if (!raw.ok) {
      return failed(raw.error.detail);
    }
    const parsed = catalogResultSchema(schema).safeParse(raw.value);
    return parsed.success ? parsed.data : failed(INVALID_OUTPUT);
  };

  const keepValid = (pluginId: PluginId, items: readonly unknown[]): CatalogEntry[] => items.flatMap((item) => {
    const entry = catalogEntrySchema.safeParse(item);
    if (entry.success) {
      return [entry.data];
    }
    const detail = z.prettifyError(entry.error);
    options.services.logger.warn("dropped an invalid catalog entry", { pluginId, detail });
    return [];
  });

  return {
    registry,
    plugins,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    fetchListing: async (pluginId, url) =>
      parseOutput(fetchedListingSchema, await call(pluginId, { method: CallMethod.FetchListing, url })),
    search: async (pluginId, query) => routes.get(pluginId)?.searchable === false
      ? network(`the plugin ${pluginId} does not declare search`)
      : parseOutput(searchCandidateSchema.array(), await call(pluginId, { method: CallMethod.Search, query })),
    catalogPlugins: () => [...catalogs.values()].filter(({ status }) => status.kind === PluginStatusKind.Loaded)
      .map(({ id }) => id),
    searchCatalog: async (pluginId, text) => {
      const found = await callCatalog(pluginId, { method: CallMethod.CatalogSearch, text }, z.array(z.unknown()));
      return found.ok ? ok(keepValid(pluginId, found.value)) : found;
    },
    getCatalogEntry: async (pluginId, key) => {
      const found = await callCatalog(pluginId, { method: CallMethod.CatalogGet, key }, z.unknown());
      if (!found.ok) {
        return found;
      }
      const entry = found.value === null ? undefined : keepValid(pluginId, [found.value])[0];
      if (entry !== undefined && entry.key !== key) {
        options.services.logger.warn("dropped a catalog entry under another key", {
          pluginId, asked: key, got: entry.key,
        });
        return ok(null);
      }
      return ok(entry ?? null);
    },
    shutdown: async () => {
      closed = true;
      await Promise.all(slots.map(({ connection }) => connection.stop()));
    },
  };
};
