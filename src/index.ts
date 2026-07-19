/**
 * Sowel Plugin: Legrand Control
 *
 * Integrates Legrand Home+Control devices via the Netatmo Connect API.
 * Discovers modules (lights, shutters, plugs, contactors, gateways).
 * Polls status and executes orders via setstate API.
 *
 * Does NOT handle energy meters (NLPC) — see legrand-energy plugin.
 */

import * as fs from "node:fs";
import * as path from "node:path";

// ============================================================
// Local type definitions (no imports from Sowel source)
// ============================================================

interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  warn(msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  error(msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
  debug(msg: string): void;
}

interface EventBus {
  emit(event: unknown): void;
}

interface SettingsManager {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

interface DiscoveredDevice {
  friendlyName: string;
  manufacturer?: string;
  model?: string;
  data: { key: string; type: string; category: string; unit?: string }[];
  orders: {
    key: string;
    type: string;
    category?: string;
    dispatchConfig?: Record<string, unknown>;
    min?: number;
    max?: number;
    enumValues?: string[];
    unit?: string;
  }[];
}

interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: DiscoveredDevice): void;
  updateDeviceData(integrationId: string, sourceDeviceId: string, payload: Record<string, unknown>): void;
  removeStaleDevices(integrationId: string, activeIds: Set<string>): void;
  migrateIntegrationId(oldIntegrationId: string, newIntegrationId: string, models?: string[]): number;
}

interface Device {
  id: string;
  integrationId: string;
  sourceDeviceId: string;
  name: string;
}

interface PluginDeps {
  logger: Logger;
  eventBus: EventBus;
  settingsManager: SettingsManager;
  deviceManager: DeviceManager;
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
}

interface IntegrationPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly apiVersion?: number;
  getStatus(): IntegrationStatus;
  isConfigured(): boolean;
  getSettingsSchema(): IntegrationSettingDef[];
  start(options?: { pollOffset?: number }): Promise<void>;
  stop(): Promise<void>;
  executeOrder(device: Device, orderKeyOrDispatchConfig: string | Record<string, unknown>, value: unknown): Promise<void>;
  refresh?(): Promise<void>;
  getPollingInfo?(): { lastPollAt: string; intervalMs: number } | null;
}

// ============================================================
// Netatmo API types
// ============================================================

interface NetatmoTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface NetatmoHome {
  id: string;
  name: string;
  modules: NetatmoModule[];
}

interface NetatmoModule {
  id: string;
  type: string;
  name: string;
  bridge?: string;
}

interface NetatmoModuleStatus {
  id: string;
  type: string;
  on?: boolean;
  brightness?: number;
  current_position?: number;
  power?: number;
  wifi_strength?: number;
  reachable?: boolean;
}

interface NetatmoSetStateRequest {
  home: { id: string; modules: Array<Record<string, unknown>> };
}

// ============================================================
// Constants
// ============================================================

const INTEGRATION_ID = "legrand_control";
const LEGACY_INTEGRATION_ID = "netatmo_hc";
const SETTINGS_PREFIX = `integration.${INTEGRATION_ID}.`;
const BASE_URL = "https://api.netatmo.com";
const REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_MARGIN_S = 300;
const DEFAULT_POLL_INTERVAL_MS = 300_000;
const RAPID_POLL_FIRST_MS = 1_000;
const RAPID_POLL_INTERVAL_MS = 1_000;
const RAPID_POLL_DURATION_MS = 10_000;

// Module type sets
const SWITCHABLE_TYPES = new Set(["NLPT", "NLPO", "NLL", "NLIS", "NLP", "NLPM", "NLPD", "NLC"]);
const DIMMER_TYPES = new Set(["NLF", "NLFE", "NLFN"]);
const SHUTTER_TYPES = new Set(["NLV", "NLLV", "NLIV", "NBR"]);
const GATEWAY_TYPES = new Set(["NLG", "NLGS", "NBG"]);
const METER_TYPES = new Set(["NLPC", "NLE"]);

// All models this plugin handles (everything except NLPC energy meters)
const CONTROL_MODELS = [
  ...SWITCHABLE_TYPES, ...DIMMER_TYPES, ...SHUTTER_TYPES, ...GATEWAY_TYPES, "NLE",
];

/** Boolean params for Netatmo setstate API */
const BOOLEAN_PARAMS = new Set(["on"]);
/** Numeric params for Netatmo setstate API */
const NUMERIC_PARAMS = new Set(["brightness", "target_position"]);

function isSupportedModule(type: string): boolean {
  return SWITCHABLE_TYPES.has(type) || DIMMER_TYPES.has(type) || SHUTTER_TYPES.has(type) ||
    METER_TYPES.has(type) || GATEWAY_TYPES.has(type);
}

function isControlModule(type: string): boolean {
  return type !== "NLPC" && isSupportedModule(type);
}

function coerceValue(param: string, value: unknown): unknown {
  if (BOOLEAN_PARAMS.has(param)) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") return value.toUpperCase() === "ON" || value === "true";
    return Boolean(value);
  }
  if (NUMERIC_PARAMS.has(param)) {
    return typeof value === "number" ? value : Number(value);
  }
  return value;
}

// ============================================================
// Module → DiscoveredDevice mapping
// ============================================================

interface OrderMeta {
  homeId: string;
  moduleId: string;
  moduleType: string;
  param: string;
  bridge?: string;
}

function mapModuleToDiscovered(mod: NetatmoModule, homeId: string): { device: DiscoveredDevice; orderMetas: { key: string; meta: OrderMeta }[] } {
  const data: DiscoveredDevice["data"] = [];
  const orders: DiscoveredDevice["orders"] = [];
  const orderMetas: { key: string; meta: OrderMeta }[] = [];
  const meta = (param: string): OrderMeta => ({
    homeId,
    moduleId: mod.id,
    moduleType: mod.type,
    param,
    ...(mod.bridge ? { bridge: mod.bridge } : {}),
  });

  if (SWITCHABLE_TYPES.has(mod.type)) {
    data.push({ key: "on", type: "boolean", category: "light_state" });
    orders.push({ key: "on", type: "boolean", category: "light_toggle" });
    orderMetas.push({ key: "on", meta: meta("on") });
  } else if (DIMMER_TYPES.has(mod.type)) {
    data.push({ key: "on", type: "boolean", category: "light_state" });
    data.push({ key: "brightness", type: "number", category: "light_brightness", unit: "%" });
    orders.push({ key: "on", type: "boolean", category: "light_toggle" });
    orders.push({ key: "brightness", type: "number", category: "set_brightness", min: 0, max: 100, unit: "%" });
    orderMetas.push({ key: "on", meta: meta("on") });
    orderMetas.push({ key: "brightness", meta: meta("brightness") });
  } else if (SHUTTER_TYPES.has(mod.type)) {
    data.push({ key: "current_position", type: "number", category: "shutter_position", unit: "%" });
    orders.push({ key: "target_position", type: "number", category: "set_shutter_position", min: 0, max: 100, unit: "%" });
    orderMetas.push({ key: "target_position", meta: meta("target_position") });
    // Open/Close(/Stop) buttons — a synthetic order translated to
    // target_position in executeOrder(). Bubendorff/NBR shutters (via
    // iDiamant) only accept target_position 0/100, and confirmed live against
    // real hardware, mid-travel stop is not exposed through Home+Control for
    // them either (sending target_position=current just pauses briefly, then
    // the motor continues to its original target) — so Stop is omitted for
    // that module type. Other shutter types (NLV/NLLV/NLIV) keep it.
    orders.push({
      key: "state", type: "text", category: "shutter_move",
      enumValues: mod.type === "NBR" ? ["OPEN", "CLOSE"] : ["OPEN", "CLOSE", "STOP"],
    });
    orderMetas.push({ key: "state", meta: meta("state") });
  } else if (GATEWAY_TYPES.has(mod.type)) {
    data.push({ key: "wifi_strength", type: "number", category: "generic" });
  } else if (mod.type === "NLE") {
    data.push({ key: "power", type: "number", category: "power", unit: "W" });
  }

  const friendlyName = mod.name || mod.id;
  return {
    device: { friendlyName, manufacturer: "Legrand", model: mod.type, data, orders },
    orderMetas,
  };
}

function extractStatusPayload(mod: NetatmoModuleStatus): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (mod.on !== undefined) payload.on = mod.on;
  if (mod.brightness !== undefined) payload.brightness = mod.brightness;
  if (mod.current_position !== undefined) payload.current_position = mod.current_position;
  if (mod.power !== undefined) payload.power = mod.power;
  if (mod.wifi_strength !== undefined) payload.wifi_strength = mod.wifi_strength;
  return payload;
}

// ============================================================
// OAuth Bridge (self-contained)
// ============================================================

class NetatmoBridge {
  private logger: Logger;
  private clientId: string;
  private clientSecret: string;
  private accessToken: string | null = null;
  private refreshToken: string;
  private tokenExpiresAt = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenFilePath: string;
  private onRefreshTokenUpdated: ((newToken: string) => void) | null = null;

  constructor(
    clientId: string, clientSecret: string, refreshToken: string,
    logger: Logger, tokenFilePath: string,
    onRefreshTokenUpdated?: (newToken: string) => void,
  ) {
    this.logger = logger;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.refreshToken = refreshToken;
    this.tokenFilePath = tokenFilePath;
    this.onRefreshTokenUpdated = onRefreshTokenUpdated ?? null;
    this.loadTokensFromFile();
  }

  async authenticate(): Promise<void> {
    await this.doRefreshToken();
    this.scheduleRefresh();
  }

  disconnect(): void {
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    this.accessToken = null;
  }

  async getHomesData(): Promise<{ body: { homes: NetatmoHome[] }; status: string }> {
    return this.apiGet("/api/homesdata");
  }

  async getHomeStatus(homeId: string): Promise<{ body: { home: { id: string; modules: NetatmoModuleStatus[] } }; status: string }> {
    return this.apiGet(`/api/homestatus?home_id=${encodeURIComponent(homeId)}`);
  }

  async setState(request: NetatmoSetStateRequest): Promise<void> {
    const res = await this.apiFetch(`${BASE_URL}/api/setstate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.accessToken}` },
      body: JSON.stringify(request),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`setstate failed (${res.status}): ${text}`);
    }

    // Netatmo can return HTTP 200 while rejecting individual module commands
    // (e.g. an unsupported intermediate target_position on some Bubendorff/NBR
    // shutters — only 0/100 are accepted). A plain res.ok check misses this.
    let parsed: { body?: { errors?: { code: number; command: string; id: string }[] } } = {};
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      // Non-JSON success body — nothing to check further.
    }
    const errors = parsed.body?.errors;
    if (errors && errors.length > 0) {
      const summary = errors.map((e) => `${e.command} on ${e.id} (code ${e.code})`).join(", ");
      throw new Error(`setstate rejected: ${summary}`);
    }
  }

  private async doRefreshToken(): Promise<void> {
    const body = new URLSearchParams({
      grant_type: "refresh_token", refresh_token: this.refreshToken,
      client_id: this.clientId, client_secret: this.clientSecret,
    });
    const res = await this.rawFetch(`${BASE_URL}/oauth2/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) { const text = await res.text(); throw new Error(`Token refresh failed (${res.status}): ${text}`); }
    const data = (await res.json()) as NetatmoTokenResponse;
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token;
    this.tokenExpiresAt = Date.now() + data.expires_in * 1000;
    this.saveTokensToFile();
    if (this.onRefreshTokenUpdated) this.onRefreshTokenUpdated(data.refresh_token);
    this.logger.info({ expiresIn: data.expires_in }, "Access token refreshed");
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    const msUntilRefresh = Math.max(this.tokenExpiresAt - Date.now() - REFRESH_MARGIN_S * 1000, 60_000);
    this.refreshTimer = setTimeout(async () => {
      try { await this.doRefreshToken(); this.scheduleRefresh(); } catch (err) {
        this.logger.warn({ err } as Record<string, unknown>, "Token refresh failed, retrying in 30s");
        this.refreshTimer = setTimeout(async () => {
          try { await this.doRefreshToken(); this.scheduleRefresh(); } catch (e) {
            this.logger.error({ err: e } as Record<string, unknown>, "Token refresh retry failed");
          }
        }, 30_000);
      }
    }, msUntilRefresh);
  }

  private loadTokensFromFile(): void {
    try {
      if (fs.existsSync(this.tokenFilePath)) {
        const saved = JSON.parse(fs.readFileSync(this.tokenFilePath, "utf-8")) as { refreshToken?: string; accessToken?: string; expiresAt?: number };
        if (saved.refreshToken) this.refreshToken = saved.refreshToken;
        if (saved.accessToken && saved.expiresAt && saved.expiresAt > Date.now()) {
          this.accessToken = saved.accessToken;
          this.tokenExpiresAt = saved.expiresAt;
        }
      }
    } catch { /* no saved tokens */ }
  }

  private saveTokensToFile(): void {
    try {
      const dir = path.dirname(this.tokenFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.tokenFilePath, JSON.stringify({
        refreshToken: this.refreshToken, accessToken: this.accessToken, expiresAt: this.tokenExpiresAt,
      }));
    } catch (err) { this.logger.error({ err } as Record<string, unknown>, "Failed to persist tokens"); }
  }

  private async apiGet<T>(endpoint: string): Promise<T> {
    if (this.accessToken && this.tokenExpiresAt > 0 && Date.now() > this.tokenExpiresAt - 60_000) {
      await this.doRefreshToken();
    }
    const res = await this.rawFetch(`${BASE_URL}${endpoint}`, {
      method: "GET", headers: { Authorization: `Bearer ${this.accessToken}` },
    });
    if (!res.ok) { const text = await res.text(); throw new Error(`API ${endpoint} failed (${res.status}): ${text}`); }
    return (await res.json()) as T;
  }

  private async apiFetch(url: string, init: RequestInit): Promise<Response> {
    if (this.accessToken && this.tokenExpiresAt > 0 && Date.now() > this.tokenExpiresAt - 60_000) {
      await this.doRefreshToken();
      if (init.headers && typeof init.headers === "object" && "Authorization" in init.headers) {
        (init.headers as Record<string, string>).Authorization = `Bearer ${this.accessToken}`;
      }
    }
    return this.rawFetch(url, init);
  }

  private async rawFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try { return await fetch(url, { ...init, signal: controller.signal }); }
    finally { clearTimeout(timeout); }
  }
}

// ============================================================
// Plugin implementation
// ============================================================

class LegrandControlPlugin implements IntegrationPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Legrand Control";
  readonly description = "Legrand Home+Control — lights, shutters, plugs, contactors";
  readonly icon = "PlugZap";
  readonly apiVersion = 2;

  private logger: Logger;
  private eventBus: EventBus;
  private settingsManager: SettingsManager;
  private deviceManager: DeviceManager;
  private bridge: NetatmoBridge | null = null;
  private status: IntegrationStatus = "disconnected";
  private homeId = "";
  private pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private lastPollAt: string | null = null;
  private polling = false;
  private pollFailed = false;
  private retryTimeout: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;
  private migrationDone = false;
  private dataDir: string;

  // Module tracking
  private moduleNames = new Map<string, string>();
  // Order metadata: "sourceDeviceId:orderKey" → cloud API IDs
  private orderMetaMap = new Map<string, OrderMeta>();
  // Last known current_position per moduleId — used to implement the
  // synthetic shutter_move "STOP" command (send target_position = current)
  // for shutter types that genuinely support an arbitrary position (not
  // Bubendorff/NBR, see mapModuleToDiscovered).
  private lastPositions = new Map<string, number>();

  // Rapid poll state
  private rapidInterval: ReturnType<typeof setInterval> | null = null;
  private rapidTimeout: ReturnType<typeof setTimeout> | null = null;
  private rapidStopTimeout: ReturnType<typeof setTimeout> | null = null;
  private rapidPolling = false;

  constructor(deps: PluginDeps) {
    this.logger = deps.logger;
    this.eventBus = deps.eventBus;
    this.settingsManager = deps.settingsManager;
    this.deviceManager = deps.deviceManager;
    this.dataDir = path.resolve(deps.pluginDir, "..", "..", "data");
  }

  getStatus(): IntegrationStatus {
    if (!this.isConfigured()) return "not_configured";
    if (this.status === "connected" && this.pollFailed) return "error";
    return this.status;
  }

  isConfigured(): boolean {
    return (
      this.getSetting("client_id") !== undefined &&
      this.getSetting("client_secret") !== undefined &&
      this.getSetting("refresh_token") !== undefined
    );
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return [
      { key: "client_id", label: "Client ID", type: "text", required: true, placeholder: "From dev.netatmo.com" },
      { key: "client_secret", label: "Client Secret", type: "password", required: true },
      { key: "refresh_token", label: "Refresh Token", type: "password", required: true, placeholder: "From Netatmo Token Generator" },
      { key: "polling_interval", label: "Polling interval (seconds)", type: "number", required: false, defaultValue: "300", placeholder: "Min 60, default 300" },
    ];
  }

  async start(options?: { pollOffset?: number }): Promise<void> {
    this.stopPolling();
    if (this.bridge) { this.bridge.disconnect(); this.bridge = null; }

    if (!this.isConfigured()) { this.status = "not_configured"; return; }

    // Migrate devices BEFORE auth (DB-only)
    if (!this.migrationDone) {
      this.migrateFromLegacy();
      this.migrationDone = true;
    }

    const clientId = this.getSetting("client_id")!;
    const clientSecret = this.getSetting("client_secret")!;
    const refreshToken = this.getSetting("refresh_token")!;
    const pollingIntervalSec = parseInt(this.getSetting("polling_interval") ?? "300", 10);
    this.pollIntervalMs = (isNaN(pollingIntervalSec) ? 300 : Math.max(pollingIntervalSec, 60)) * 1000;

    try {
      this.bridge = new NetatmoBridge(
        clientId, clientSecret, refreshToken, this.logger,
        path.join(this.dataDir, "legrand-control-tokens.json"),
        (newToken) => { this.settingsManager.set(`${SETTINGS_PREFIX}refresh_token`, newToken); },
      );

      await this.bridge.authenticate();

      // Discover home ID
      const homesData = await this.bridge.getHomesData();
      const homes = homesData.body.homes;
      if (homes.length === 0) throw new Error("No homes found in Legrand H+C account");
      this.homeId = homes[0].id;
      this.logger.info({ homeId: this.homeId, homeName: homes[0].name }, "Using Legrand home");

      // First poll
      await this.poll();

      // Schedule periodic polling
      const offset = options?.pollOffset ?? 0;
      const startInterval = () => {
        this.pollInterval = setInterval(() => this.safePoll(), this.pollIntervalMs);
      };
      if (offset > 0) { setTimeout(startInterval, offset); } else { startInterval(); }

      this.status = "connected";
      this.retryCount = 0;
      this.eventBus.emit({ type: "system.integration.connected", integrationId: this.id });
      this.logger.info({ pollIntervalMs: this.pollIntervalMs }, "Legrand Control started");
    } catch (err) {
      this.status = "error";
      this.logger.error({ err } as Record<string, unknown>, "Failed to start Legrand Control");
      this.scheduleRetry();
    }
  }

  async stop(): Promise<void> {
    this.cancelRetry();
    this.stopPolling();
    this.stopRapidPoll();
    if (this.bridge) { this.bridge.disconnect(); this.bridge = null; }
    this.status = "disconnected";
    this.eventBus.emit({ type: "system.integration.disconnected", integrationId: this.id });
    this.logger.info("Legrand Control stopped");
  }

  async executeOrder(
    device: Device,
    orderKey: string,
    value: unknown,
  ): Promise<void> {
    if (!this.bridge || this.status !== "connected") {
      throw new Error("Legrand Control not connected");
    }

    const meta = this.orderMetaMap.get(`${device.sourceDeviceId}:${orderKey}`);
    if (!meta) {
      throw new Error(`Order metadata not found for ${device.sourceDeviceId}:${orderKey}`);
    }

    // The shutter "state" order (OPEN/CLOSE/STOP) is synthetic — Netatmo has
    // no such command, only target_position. Translate it before sending.
    let param = meta.param;
    let apiValue: unknown;
    if (meta.param === "state") {
      const command = String(value).toUpperCase();
      if (command === "OPEN") apiValue = 100;
      else if (command === "CLOSE") apiValue = 0;
      else if (command === "STOP") {
        // Confirmed against real Bubendorff/NBR hardware (via iDiamant):
        // sending target_position = current position does NOT stop the motor
        // — it briefly hesitates then continues to its original target. The
        // "state" order's enumValues omit STOP for NBR (see
        // mapModuleToDiscovered) so the UI never offers this button for it;
        // this guard only matters for a direct/manual order call.
        if (meta.moduleType === "NBR") {
          throw new Error("Stop is not supported for this shutter (Bubendorff/iDiamant does not expose mid-travel stop via Home+Control)");
        }
        const known = this.lastPositions.get(meta.moduleId);
        if (known === undefined) throw new Error("Cannot stop: current position unknown");
        apiValue = known;
      } else {
        throw new Error(`Unsupported shutter command: ${command}`);
      }
      param = "target_position";
    } else {
      apiValue = coerceValue(meta.param, value);
    }

    const modulePayload: Record<string, unknown> = { id: meta.moduleId, [param]: apiValue };
    if (meta.bridge) modulePayload.bridge = meta.bridge;

    await this.bridge.setState({ home: { id: meta.homeId, modules: [modulePayload] } });
    this.logger.info({ moduleId: meta.moduleId, param, value }, "Order executed");

    this.scheduleOnDemandPoll({ moduleId: meta.moduleId, param, value: apiValue });
  }

  async refresh(): Promise<void> {
    if (!this.bridge || this.status !== "connected") throw new Error("Not connected");
    await this.poll();
    this.logger.info("Manual refresh completed");
  }

  getPollingInfo(): { lastPollAt: string; intervalMs: number } | null {
    if (!this.lastPollAt) return null;
    return { lastPollAt: this.lastPollAt, intervalMs: this.pollIntervalMs };
  }

  // ============================================================
  // Polling
  // ============================================================

  private async poll(): Promise<void> {
    if (this.polling || !this.bridge) return;
    this.polling = true;

    try {
      this.lastPollAt = new Date().toISOString();

      // Phase 1: discover modules
      const activeIds = await this.discoverModules();
      this.deviceManager.removeStaleDevices(INTEGRATION_ID, activeIds);

      // Phase 2: poll status
      await this.pollStatus();

      if (this.pollFailed) {
        this.pollFailed = false;
        this.eventBus.emit({
          type: "system.alarm.resolved",
          alarmId: `poll-fail:${INTEGRATION_ID}`,
          source: "Legrand Control",
          message: "Communication rétablie",
        });
      }
    } catch (err) {
      this.logger.error({ err } as Record<string, unknown>, "Poll cycle failed");
      if (!this.pollFailed) {
        this.pollFailed = true;
        this.eventBus.emit({
          type: "system.alarm.raised",
          alarmId: `poll-fail:${INTEGRATION_ID}`,
          level: "error",
          source: "Legrand Control",
          message: `Poll en échec : ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } finally {
      this.polling = false;
    }
  }

  private async discoverModules(): Promise<Set<string>> {
    const homesData = await this.bridge!.getHomesData();
    const home = homesData.body.homes.find((h) => h.id === this.homeId);
    if (!home) throw new Error(`Home ${this.homeId} not found`);

    const modules = home.modules ?? [];
    if (modules.length === 0) throw new Error("Discovery returned 0 modules");

    const activeIds = new Set<string>();
    let supported = 0;

    for (const mod of modules) {
      if (!isControlModule(mod.type)) continue;

      const { device: discovered, orderMetas } = mapModuleToDiscovered(mod, this.homeId);
      this.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, discovered);
      supported++;

      const name = mod.name || mod.id;
      this.moduleNames.set(mod.id, name);
      for (const { key, meta } of orderMetas) {
        this.orderMetaMap.set(`${discovered.friendlyName}:${key}`, meta);
      }
      activeIds.add(name);
    }

    this.logger.info({ total: modules.length, supported }, "Discovery complete");
    return activeIds;
  }

  private async pollStatus(expected?: { moduleId: string; param: string; value: unknown }): Promise<boolean> {
    const status = await this.bridge!.getHomeStatus(this.homeId);
    const modules = status.body.home.modules;
    let updated = 0;
    let confirmed = false;

    for (const mod of modules) {
      const friendlyName = this.moduleNames.get(mod.id);
      if (!friendlyName) continue;

      const payload = extractStatusPayload(mod);
      this.deviceManager.updateDeviceData(INTEGRATION_ID, friendlyName, payload);
      if (typeof payload.current_position === "number") {
        this.lastPositions.set(mod.id, payload.current_position);
      }
      updated++;

      if (expected && mod.id === expected.moduleId && payload[expected.param] === expected.value) {
        confirmed = true;
      }
    }

    this.logger.debug({ updated, total: modules.length }, "Status poll complete");
    return confirmed;
  }

  private safePoll(): void {
    this.poll().catch((err) => this.logger.error({ err } as Record<string, unknown>, "Poll failed"));
  }

  // ============================================================
  // Rapid polling (after order)
  // ============================================================

  private scheduleOnDemandPoll(expected?: { moduleId: string; param: string; value: unknown }): void {
    this.stopRapidPoll();

    const doRapidPoll = () => {
      if (this.rapidPolling || this.polling) return;
      this.rapidPolling = true;
      this.pollStatus(expected)
        .then((confirmed) => {
          if (confirmed) { this.stopRapidPoll(); }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("429")) {
            this.logger.error({ err } as Record<string, unknown>, "Rapid poll failed");
          }
        })
        .finally(() => { this.rapidPolling = false; });
    };

    this.rapidTimeout = setTimeout(() => {
      doRapidPoll();
      this.rapidInterval = setInterval(doRapidPoll, RAPID_POLL_INTERVAL_MS);
    }, RAPID_POLL_FIRST_MS);

    this.rapidStopTimeout = setTimeout(() => { this.stopRapidPoll(); }, RAPID_POLL_DURATION_MS);
  }

  private stopRapidPoll(): void {
    if (this.rapidInterval) { clearInterval(this.rapidInterval); this.rapidInterval = null; }
    if (this.rapidTimeout) { clearTimeout(this.rapidTimeout); this.rapidTimeout = null; }
    if (this.rapidStopTimeout) { clearTimeout(this.rapidStopTimeout); this.rapidStopTimeout = null; }
  }

  // ============================================================
  // Legacy migration (netatmo_hc → legrand_control)
  // ============================================================

  private migrateFromLegacy(): void {
    try {
      const migrated = this.deviceManager.migrateIntegrationId(
        LEGACY_INTEGRATION_ID,
        INTEGRATION_ID,
        CONTROL_MODELS,
      );
      if (migrated > 0) {
        this.logger.info({ migrated }, "Migrated control devices from netatmo_hc to legrand_control");
      }
    } catch (err) {
      this.logger.warn({ err } as Record<string, unknown>, "Legacy migration failed (non-fatal)");
    }
  }

  // ============================================================
  // Retry + helpers
  // ============================================================

  private scheduleRetry(): void {
    this.cancelRetry();
    this.retryCount++;
    const delaySec = Math.min(30 * Math.pow(2, this.retryCount - 1), 600);
    this.logger.warn({ retryCount: this.retryCount, delaySec }, "Scheduling retry");
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = null;
      this.start().catch((err) => this.logger.error({ err } as Record<string, unknown>, "Retry failed"));
    }, delaySec * 1000);
  }

  private cancelRetry(): void {
    if (this.retryTimeout) { clearTimeout(this.retryTimeout); this.retryTimeout = null; }
  }

  private stopPolling(): void {
    if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null; }
  }

  private getSetting(key: string): string | undefined {
    return this.settingsManager.get(`${SETTINGS_PREFIX}${key}`);
  }
}

// ============================================================
// Plugin entry point
// ============================================================

export function createPlugin(deps: PluginDeps): IntegrationPlugin {
  return new LegrandControlPlugin(deps);
}
