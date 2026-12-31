import { formatFallback, HttpError, httpsRequest, type HttpResult, type HttpsRequestFn } from "./http-client";
import {
  GOVEE_APP_BASE_URL,
  buildGoveeAppHeaders,
  deriveGoveeClientId,
  getAppVersion,
  goveeUserAgent,
} from "./govee-constants";

/**
 * The App API's paths — ONE list: the client calls them, and the diagnostics
 * report names them (until 3.0.1 the report's labels named three paths the
 * client never called).
 */
export const APP_API_PATHS = {
  deviceList: "/device/rest/devices/v1/list",
  sceneLibrary: "/appsku/v1/light-effect-libraries",
  musicLibrary: "/appsku/v1/music-effect-libraries",
  diyLibrary: "/appsku/v1/diy-light-effect-libraries",
  skuFeatures: "/appsku/v1/sku-supported-feature",
  snapshots: "/bff-app/v1/devices/snapshots",
  groupMembers: "/bff-app/v1/exec-plat/home",
} as const;

/**
 * Full URL of an App API path.
 *
 * @param path One of {@link APP_API_PATHS}
 * @param query Query parameters, in order
 */
function appUrl(path: string, query: Record<string, string> = {}): string {
  const qs = Object.entries(query)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return `${GOVEE_APP_BASE_URL}${path}${qs ? `?${qs}` : ""}`;
}

/**
 * Govee answers a request whose bearer it does not accept with HTTP 200 and a
 * body-level `status` (`{"status":401,"message":"please login"}` — every token
 * endpoint, ptreal-ble-research.md §4.2). Read as data it became "empty": the
 * report booked a success, the log said "Govee returned no data for this SKU",
 * and nobody asked for a fresh token. Thrown as HttpError with that status as
 * its code, so classifyError reads a 401 as AUTH.
 *
 * @param what What was asked, for the message
 * @param body The parsed body
 * @param hasPayload The body carries the data the endpoint delivers
 */
function throwIfBodyRejected(what: string, body: unknown, hasPayload: boolean): void {
  const b = body as { status?: unknown; message?: unknown } | null | undefined;
  if (hasPayload || !b || typeof b !== "object" || typeof b.status !== "number" || b.status === 200) {
    return;
  }
  const message = typeof b.message === "string" && b.message ? ` — ${b.message}` : "";
  throw new HttpError(`Govee rejected ${what}: status=${b.status}${message}`, b.status, {}, "");
}

/**
 * The code of a library entry — the effect's own, else the scene's; only a
 * positive number counts (the App API is undocumented, a string is no code).
 *
 * @param effect The entry's first light effect, if any
 * @param effect.sceneCode The effect's own code
 * @param scene The scene entry
 * @param scene.sceneCode The scene's code
 */
function libraryCode(effect: { sceneCode?: unknown } | undefined, scene: { sceneCode?: unknown }): number {
  const own = effect?.sceneCode;
  const code = own !== undefined && own !== null ? own : scene.sceneCode;
  return typeof code === "number" && Number.isFinite(code) && code > 0 ? code : 0;
}

/**
 * The BLE parameter of a library effect — a non-empty string or nothing
 * (it goes into `Buffer.from(…, "base64")`, which throws on anything else).
 *
 * @param effect The light effect
 * @param effect.scenceParam Govee's (sic) parameter field
 */
function libraryParam(effect: { scenceParam?: unknown } | undefined): string | undefined {
  return typeof effect?.scenceParam === "string" && effect.scenceParam ? effect.scenceParam : undefined;
}

/**
 * Govee's `sceneType` of a library effect — a whole number, else `null`
 * (Govee named none). It picks the command byte of the scene's data frames.
 *
 * @param effect The light effect
 * @param effect.sceneType Govee's scene type
 */
function librarySceneType(effect: { sceneType?: unknown }): number | null {
  const t = effect.sceneType;
  return typeof t === "number" && Number.isInteger(t) && t >= 0 ? t : null;
}

/**
 * Parsed `lastDeviceData` field from the undocumented device-list response.
 * Govee serializes this as a JSON string inside the outer JSON. Temperature
 * and humidity are integer hundredths (`tem: 2370` → 23.70 °C).
 */
export interface AppDeviceLastData {
  /** Online flag as reported by the cloud */
  online?: boolean;
  /**
   * What the list says at a device about the GATEWAY it hangs off (`gwonline`). The Govee app and homebridge-govee
   * read it; none of our seven recorded entries with a gateway carries it.
   */
  gatewayOnline?: boolean;
  /** Last temperature in hundredths of a degree (`tem/100` = °C) */
  tem?: number;
  /** Last humidity in hundredths of a percent (`hum/100` = % RH) */
  hum?: number;
  /** Battery percentage — only some devices report it here */
  battery?: number;
  /** UNIX ms of the last data point */
  lastTime?: number;
}

/**
 * Parsed `deviceSettings` field. Fields are a union across SKUs — most are
 * optional, vendor may add more.
 */
export interface AppDeviceSettings {
  /** Upload interval in minutes */
  uploadRate?: number;
  /** Battery percentage (some firmware reports it here, others in lastData) */
  battery?: number;
  /** Currently associated WiFi SSID */
  wifiName?: string;
  /** Device WiFi MAC address */
  wifiMac?: string;
  /** WiFi firmware version */
  wifiSoftVersion?: string;
  /** WiFi hardware revision */
  wifiHardVersion?: string;
  /** BLE advertising name */
  bleName?: string;
  /** Temperature calibration offset (hundredths of °C) — the app adds it to `lastData.tem` */
  temCali?: number;
  /** Humidity calibration offset (hundredths of percent) */
  humCali?: number;
  /** Lower temperature alarm threshold (hundredths of degree) */
  temMin?: number;
  /** Upper temperature alarm threshold (hundredths of degree) */
  temMax?: number;
  /** Lower humidity alarm threshold (hundredths of percent) */
  humMin?: number;
  /** Upper humidity alarm threshold (hundredths of percent) */
  humMax?: number;
  /** The device is set to Fahrenheit in the app — its readings in this list stay °C */
  fahOpen?: boolean;
  /** The same setting on the dehumidifiers: 1 = °F, 0 = °C */
  thermometerUnit?: number;
  /**
   * Present when the device reaches the cloud via a Govee gateway (BLE→gateway
   * sensors, e.g. an H5109 behind an H5042). Only `sku` + `bleName` are used
   * (see {@link formatGatewayLabel}); `secretCode`/`topic` are auth secrets and
   * are never surfaced.
   */
  gatewayInfo?: { sku?: string; bleName?: string; device?: string; address?: string };
  /** Vendor-defined extras */
  [key: string]: unknown;
}

/** One entry in the undocumented device-list response. */
export interface AppDeviceEntry {
  /** Govee SKU (e.g. "H5179") */
  sku: string;
  /** Device identifier (colon-separated MAC form) */
  device: string;
  /** Display name set in the Govee Home app */
  deviceName: string;
  /** Parsed `lastDeviceData` payload */
  lastData?: AppDeviceLastData;
  /** Parsed `deviceSettings` payload */
  settings?: AppDeviceSettings;
  /** Internal numeric device id (unused) */
  deviceId?: number;
  /** Hardware firmware version */
  versionHard?: string;
  /** Software firmware version */
  versionSoft?: string;
  /**
   * Govee's entry as it came, for the diagnostics report — with the nested
   * `deviceExt` strings parsed into objects, so the report's key-based
   * redaction reaches `secretCode`/`topic` inside them (a JSON string would
   * carry them through untouched).
   */
  raw?: Record<string, unknown>;
}

/**
 * Govee undocumented API client.
 *
 * Combines two roles that the v1.x adapter split across two clients:
 *   - Light-side: scene library, music library, DIY library, snapshot
 *     packets, SKU features, group members. Most endpoints are public
 *     (no auth) and only need the AppVersion + User-Agent headers.
 *   - Sensor-side: `POST /device/rest/devices/v1/list` for sensors like
 *     H5179 where OpenAPI v2 `/device/state` returns empty. Needs a
 *     bearer token from the MQTT login.
 *
 * Both roles share the same `app2.govee.com` host, the same auth
 * identity (when needed), and the same `setBearerToken()` lifecycle —
 * so they live in one class.
 */
export class GoveeApiClient {
  private bearerToken: string | null = null;
  /** Account-derived client ID. Defaults to anonymous fallback until setEmail() is called. */
  private clientId: string = deriveGoveeClientId(undefined);

  /**
   * @param log Adapter logger. Each fetch method emits a debug-line for the
   *   request and a debug-line summarising the result — this is what made
   *   Issue #13 v2.8.2 hard to triage from the log alone (the App-API path
   *   was completely silent before v2.8.3).
   */
  /**
   * @param log ioBroker logger
   * @param httpsRequestImpl The request function — the adapter passes its call gate's (api-limits.json); tests the plain one
   */
  constructor(
    private readonly log: ioBroker.Logger,
    private readonly httpsRequestImpl: HttpsRequestFn = httpsRequest,
  ) {}

  /**
   * Update the bearer token (obtained from MQTT login).
   *
   * @param token Bearer token string
   */
  setBearerToken(token: string): void {
    this.bearerToken = token;
  }

  /**
   * Update the account email so subsequent requests use the matching
   * UUIDv5-derived client ID. Public endpoints (scene/music/DIY libraries)
   * still work with the anonymous fallback, but the bearer-token endpoints
   * (sensor /device/rest/devices/v1/list) match better when the clientId
   * mirrors the one used during the MQTT login.
   *
   * @param email Govee account email
   */
  setEmail(email: string | undefined): void {
    this.clientId = deriveGoveeClientId(email);
  }

  /** Check if bearer token is available (set after MQTT login) */
  hasBearerToken(): boolean {
    return !!this.bearerToken;
  }

  /**
   * Auth headers for the bearer-token-protected sensor endpoints.
   * Caller-side guard: check hasBearerToken() before calling.
   */
  private authHeaders(): Record<string, string> {
    if (!this.bearerToken) {
      throw new Error("Bearer token required — call hasBearerToken() first");
    }
    return buildGoveeAppHeaders(this.clientId, { bearer: this.bearerToken });
  }

  /**
   * Log a non-JSON fallback (empty / plain-text-status body) for an App-API
   * endpoint on debug — shared by every fetch method so the "why is this null?"
   * trace reads the same everywhere.
   *
   * @param endpoint Endpoint label for the log line (e.g. "/devices/snapshots sku=H61BE")
   * @param result HttpResult envelope from httpsRequest
   */
  private logFallback(endpoint: string, result: HttpResult<unknown>): void {
    if (result.fallback) {
      this.log.debug(`App API ${endpoint}: ${formatFallback(result)}`);
    }
  }

  /**
   * Guard for bearer-token endpoints: returns true when a token is present,
   * otherwise logs a uniform "no bearer token" skip line and returns false.
   * Callers do `if (!this.requireBearer(endpoint)) return [];` (or `null`).
   *
   * @param endpoint Endpoint label for the skip log line
   */
  private requireBearer(endpoint: string): boolean {
    if (this.bearerToken) {
      return true;
    }
    this.log.debug(`App API skip ${endpoint}: no bearer token`);
    return false;
  }

  /**
   * Fetch the per-account device list from the undocumented sensor
   * endpoint. One call returns every device the Govee Home app sees for
   * this account, with `lastDeviceData` + `deviceSettings` embedded as
   * stringified JSON. Cheap and safe to poll on a conservative schedule.
   *
   * Endpoint: `POST /device/rest/devices/v1/list` (empty body).
   * Auth: bearer token only.
   *
   * Used primarily for SKUs where OpenAPI v2 `/device/state` returns
   * empty (H5179 et al.). Returns `[]` when no token is set.
   *
   * @returns Parsed entries; never throws on a single malformed entry.
   */
  async fetchDeviceList(): Promise<AppDeviceEntry[]> {
    if (!this.requireBearer(APP_API_PATHS.deviceList)) {
      return [];
    }
    this.log.debug(`App API POST ${APP_API_PATHS.deviceList} bearer=yes`);
    const result = await this.httpsRequestImpl<{
      status?: number;
      message?: string;
      devices?: Array<{
        sku?: string;
        device?: string;
        deviceName?: string;
        deviceId?: number;
        versionHard?: string;
        versionSoft?: string;
        deviceExt?: {
          lastDeviceData?: string;
          deviceSettings?: string;
        };
      }>;
    }>({
      method: "POST",
      url: appUrl(APP_API_PATHS.deviceList),
      headers: this.authHeaders(),
      body: {},
    });
    this.logFallback(APP_API_PATHS.deviceList, result);
    const resp = result.value;

    // Until 2.35.0 a rejected token became an empty list: nothing warned, the
    // sensor values simply stopped. The caller warns once, records it and asks
    // for a fresh bearer (device-manager.ts pollAppApi, audit 2026-09-24 M1).
    throwIfBodyRejected("the device list", resp, Array.isArray(resp?.devices));

    const out: AppDeviceEntry[] = [];
    const list = Array.isArray(resp?.devices) ? resp.devices : [];
    for (const d of list) {
      if (!d || typeof d.sku !== "string" || typeof d.device !== "string") {
        continue;
      }
      const entry: AppDeviceEntry = {
        sku: d.sku,
        device: d.device,
        deviceName: typeof d.deviceName === "string" ? d.deviceName : d.sku,
        deviceId: typeof d.deviceId === "number" ? d.deviceId : undefined,
        versionHard: typeof d.versionHard === "string" ? d.versionHard : undefined,
        versionSoft: typeof d.versionSoft === "string" ? d.versionSoft : undefined,
        raw: rawAppEntry(d),
      };
      const ext = d.deviceExt;
      if (ext && typeof ext === "object") {
        entry.lastData = parseLastData(ext.lastDeviceData);
        entry.settings = parseSettings(ext.deviceSettings);
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Iterate every valid scene across all categories of an app-library response.
   * Shared by the scene / music / DIY library walkers — invokes `perScene` for
   * each scene whose `sceneName` is a non-empty string; the per-walker effect
   * extraction stays in the callback. Defensive against missing / non-array
   * categories and scenes.
   *
   * @param categories The `data.categories` array from the library response
   * @param perScene Callback invoked with each scene that has a string sceneName
   */
  private walkCategories<S extends { sceneName?: string }>(
    categories: Array<{ scenes?: S[] }> | undefined,
    perScene: (scene: S & { sceneName: string }) => void,
  ): void {
    const cats = Array.isArray(categories) ? categories : [];
    for (const cat of cats) {
      const scenes = Array.isArray(cat?.scenes) ? cat.scenes : [];
      for (const s of scenes) {
        if (!s || typeof s.sceneName !== "string" || !s.sceneName) {
          continue;
        }
        perScene(s as S & { sceneName: string });
      }
    }
  }

  /**
   * Fetch scene library for a specific SKU from undocumented API.
   * Public endpoint — no authentication required, only AppVersion header.
   *
   * @param sku Product model (e.g. "H61BE")
   */
  async fetchSceneLibrary(sku: string): Promise<
    {
      name: string;
      sceneCode: number;
      scenceParam?: string;
      sceneType?: number | null;
      speedInfo?: {
        supSpeed: boolean;
        speedIndex: number;
        config: string;
      };
    }[]
  > {
    this.log.debug(`App API GET ${APP_API_PATHS.sceneLibrary} sku=${sku} bearer=no (public endpoint)`);
    const url = appUrl(APP_API_PATHS.sceneLibrary, { sku });
    const result = await this.httpsRequestImpl<{
      data?: {
        categories?: Array<{
          scenes?: Array<{
            sceneName?: string;
            sceneCode?: number;
            lightEffects?: Array<{
              sceneCode?: number;
              scenceName?: string;
              scenceParam?: string;
              sceneType?: number;
              speedInfo?: {
                supSpeed?: boolean;
                speedIndex?: number;
                config?: string;
              };
            }>;
          }>;
        }>;
      };
    }>({
      method: "GET",
      url,
      headers: {
        appVersion: getAppVersion(),
        "User-Agent": goveeUserAgent(),
      },
    });
    this.logFallback(`${APP_API_PATHS.sceneLibrary} sku=${sku}`, result);
    const resp = result.value;

    const scenes: {
      name: string;
      sceneCode: number;
      scenceParam?: string;
      sceneType?: number | null;
      speedInfo?: { supSpeed: boolean; speedIndex: number; config: string };
    }[] = [];
    this.walkCategories(resp?.data?.categories, s => {
      const listed = Array.isArray(s.lightEffects) ? s.lightEffects : [];
      const effects = listed.filter(effect => effect !== null && typeof effect === "object");
      if (effects.length === 0) {
        // No effects — use scene-level code
        const code = libraryCode(undefined, s);
        if (code > 0) {
          scenes.push({ name: s.sceneName, sceneCode: code });
        }
        return;
      }
      const multiVariant = effects.length > 1;
      for (const effect of effects) {
        const code = libraryCode(effect, s);
        if (code <= 0) {
          continue;
        }
        const name = multiVariant && effect.scenceName ? `${s.sceneName}-${effect.scenceName}` : s.sceneName;
        const si = effect.speedInfo;
        scenes.push({
          name,
          sceneCode: code,
          scenceParam: libraryParam(effect),
          sceneType: librarySceneType(effect),
          speedInfo: si?.supSpeed
            ? {
                supSpeed: true,
                speedIndex: typeof si.speedIndex === "number" ? si.speedIndex : 0,
                config: typeof si.config === "string" ? si.config : "",
              }
            : undefined,
        });
      }
    });

    return scenes;
  }

  /**
   * Fetch music effect library for a specific SKU (requires auth).
   * Returns music modes with BLE data for ptReal local control.
   *
   * @param sku Product model (e.g. "H61BE")
   */
  async fetchMusicLibrary(
    sku: string,
  ): Promise<{ name: string; musicCode: number; scenceParam?: string; mode?: number }[]> {
    if (!this.requireBearer(`${APP_API_PATHS.musicLibrary} sku=${sku}`)) {
      return [];
    }
    this.log.debug(`App API GET ${APP_API_PATHS.musicLibrary} sku=${sku} bearer=yes`);
    const url = appUrl(APP_API_PATHS.musicLibrary, { sku });
    const result = await this.httpsRequestImpl<{
      data?: {
        categories?: Array<{
          categoryName?: string;
          scenes?: Array<{
            sceneName?: string;
            sceneCode?: number;
            lightEffects?: Array<{
              sceneCode?: number;
              scenceParam?: string;
            }>;
          }>;
        }>;
      };
    }>({ method: "GET", url, headers: this.authHeaders() });
    this.logFallback(`${APP_API_PATHS.musicLibrary} sku=${sku}`, result);
    const resp = result.value;
    throwIfBodyRejected(`the music library of ${sku}`, resp, !!resp?.data);

    const modes: {
      name: string;
      musicCode: number;
      scenceParam?: string;
      mode?: number;
    }[] = [];
    let modeIdx = 0;
    this.walkCategories(resp?.data?.categories, s => {
      const effect = Array.isArray(s.lightEffects) ? s.lightEffects[0] : undefined;
      const code = libraryCode(effect, s);
      if (code > 0) {
        modes.push({
          name: s.sceneName,
          musicCode: code,
          scenceParam: libraryParam(effect),
          mode: modeIdx,
        });
      }
      modeIdx++;
    });
    return modes;
  }

  /**
   * Fetch DIY light effect library for a specific SKU (requires auth).
   * Returns DIY scene definitions with BLE data for ptReal local control.
   *
   * @param sku Product model (e.g. "H61BE")
   */
  async fetchDiyLibrary(sku: string): Promise<{ name: string; diyCode: number; scenceParam?: string }[]> {
    if (!this.requireBearer(`${APP_API_PATHS.diyLibrary} sku=${sku}`)) {
      return [];
    }
    this.log.debug(`App API GET ${APP_API_PATHS.diyLibrary} sku=${sku} bearer=yes`);
    const url = appUrl(APP_API_PATHS.diyLibrary, { sku });
    const result = await this.httpsRequestImpl<{
      data?: {
        categories?: Array<{
          scenes?: Array<{
            sceneName?: string;
            sceneCode?: number;
            lightEffects?: Array<{
              sceneCode?: number;
              scenceParam?: string;
            }>;
          }>;
        }>;
      };
    }>({ method: "GET", url, headers: this.authHeaders() });
    this.logFallback(`${APP_API_PATHS.diyLibrary} sku=${sku}`, result);
    const resp = result.value;
    throwIfBodyRejected(`the DIY library of ${sku}`, resp, !!resp?.data);

    const diys: { name: string; diyCode: number; scenceParam?: string }[] = [];
    this.walkCategories(resp?.data?.categories, s => {
      const effect = Array.isArray(s.lightEffects) ? s.lightEffects[0] : undefined;
      const code = libraryCode(effect, s);
      if (code > 0) {
        diys.push({
          name: s.sceneName,
          diyCode: code,
          scenceParam: libraryParam(effect),
        });
      }
    });
    return diys;
  }

  /**
   * Fetch supported features for a specific SKU (requires auth).
   * Returns feature flags indicating what the device supports.
   *
   * @param sku Product model (e.g. "H61BE")
   */
  async fetchSkuFeatures(sku: string): Promise<Record<string, unknown> | null> {
    if (!this.requireBearer(`${APP_API_PATHS.skuFeatures} sku=${sku}`)) {
      return null;
    }
    this.log.debug(`App API GET ${APP_API_PATHS.skuFeatures} sku=${sku} bearer=yes`);
    const url = appUrl(APP_API_PATHS.skuFeatures, { sku });
    const result = await this.httpsRequestImpl<{
      data?: Record<string, unknown>;
    } | null>({ method: "GET", url, headers: this.authHeaders() });
    this.logFallback(`${APP_API_PATHS.skuFeatures} sku=${sku}`, result);
    const resp = result.value;
    throwIfBodyRejected(`the features of ${sku}`, resp, !!resp?.data);
    // Defensive: API can return literal `null` body on edge cases (Govee
    // response wrapped as JSON-null on some unknown SKUs). Without this
    // guard `resp.data` would throw on null-resp.
    if (!resp || typeof resp !== "object") {
      return null;
    }
    return resp.data ?? null;
  }

  /**
   * Fetch snapshot BLE commands for local activation via ptReal.
   * Each snapshot contains one or more cmds with Base64 BLE packets.
   *
   * @param sku Product model
   * @param deviceId Device identifier (colon-separated)
   */
  async fetchSnapshots(sku: string, deviceId: string): Promise<{ name: string; bleCmds: string[][] }[]> {
    if (!this.requireBearer(`${APP_API_PATHS.snapshots} sku=${sku}`)) {
      return [];
    }
    this.log.debug(`App API GET ${APP_API_PATHS.snapshots} sku=${sku} device=${deviceId} bearer=yes`);
    const url = appUrl(APP_API_PATHS.snapshots, { sku, device: deviceId, snapshotId: "-1" });
    const result = await this.httpsRequestImpl<{
      data?: {
        snapshots?: Array<{
          name?: string;
          cmds?: Array<{
            bleCmds?: string;
          }>;
        }>;
      };
    }>({ method: "GET", url, headers: this.authHeaders() });
    this.logFallback(`${APP_API_PATHS.snapshots} sku=${sku}`, result);
    const resp = result.value;
    throwIfBodyRejected(`the snapshots of ${sku}`, resp, !!resp?.data);

    const results: { name: string; bleCmds: string[][] }[] = [];
    const snaps = Array.isArray(resp?.data?.snapshots) ? resp.data.snapshots : [];
    for (const snap of snaps) {
      if (!snap || typeof snap.name !== "string" || !snap.name) {
        continue;
      }
      const allCmdPackets: string[][] = [];
      const cmds = Array.isArray(snap.cmds) ? snap.cmds : [];
      for (const cmd of cmds) {
        if (!cmd || typeof cmd.bleCmds !== "string" || !cmd.bleCmds) {
          continue;
        }
        try {
          const parsed = JSON.parse(cmd.bleCmds) as { bleCmd?: string };
          if (typeof parsed?.bleCmd === "string" && parsed.bleCmd.length > 0) {
            allCmdPackets.push(parsed.bleCmd.split(","));
          }
        } catch {
          // skip malformed bleCmds JSON
        }
      }
      if (allCmdPackets.length > 0) {
        results.push({ name: snap.name, bleCmds: allCmdPackets });
      }
    }
    return results;
  }

  /**
   * Fetch group membership from undocumented exec-plat/home endpoint.
   * Returns groups with their member device references.
   */
  async fetchGroupMembers(): Promise<
    {
      groupId: number;
      name: string;
      devices: { sku: string; deviceId: string }[];
    }[]
  > {
    if (!this.requireBearer(APP_API_PATHS.groupMembers)) {
      return [];
    }
    this.log.debug(`App API GET ${APP_API_PATHS.groupMembers} bearer=yes`);
    const url = appUrl(APP_API_PATHS.groupMembers);
    const result = await this.httpsRequestImpl<{
      data?: {
        components?: Array<{
          groups?: Array<{
            gId?: number;
            name?: string;
            devices?: Array<{
              sku?: string;
              device?: string;
            }>;
          }>;
        }>;
      };
    }>({ method: "GET", url, headers: this.authHeaders() });
    this.logFallback(APP_API_PATHS.groupMembers, result);
    const resp = result.value;
    throwIfBodyRejected("the group members", resp, !!resp?.data);

    const groups: {
      groupId: number;
      name: string;
      devices: { sku: string; deviceId: string }[];
    }[] = [];
    const components = Array.isArray(resp?.data?.components) ? resp.data.components : [];
    for (const comp of components) {
      const compGroups = Array.isArray(comp?.groups) ? comp.groups : [];
      for (const g of compGroups) {
        if (!g || typeof g.gId !== "number") {
          continue;
        }
        const devices: { sku: string; deviceId: string }[] = [];
        const gDevices = Array.isArray(g.devices) ? g.devices : [];
        for (const d of gDevices) {
          if (d && typeof d.sku === "string" && typeof d.device === "string" && d.sku && d.device) {
            devices.push({ sku: d.sku, deviceId: d.device });
          }
        }
        if (devices.length > 0) {
          groups.push({
            groupId: g.gId,
            name: typeof g.name === "string" ? g.name : "",
            devices,
          });
        }
      }
    }
    return groups;
  }
}

/**
 * A string that holds a JSON object or array, parsed — nested strings included
 * (`deviceSettings.wifiFuncList` is JSON inside JSON). Anything else, and
 * anything that does not parse, comes back as it was. Depth-bounded.
 *
 * @param value Any value from a Govee response
 * @param depth Remaining nesting budget
 */
function parseJsonStrings(value: unknown, depth: number): unknown {
  if (depth <= 0) {
    return value;
  }
  if (typeof value === "string") {
    const head = value.trimStart()[0];
    if (head !== "{" && head !== "[") {
      return value;
    }
    try {
      return parseJsonStrings(JSON.parse(value) as unknown, depth - 1);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map(v => parseJsonStrings(v, depth - 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = parseJsonStrings(v, depth - 1);
    }
    return out;
  }
  return value;
}

/**
 * A copy of one device-list entry for the diagnostics report. Every string
 * that holds JSON (`deviceExt.deviceSettings`, `lastDeviceData`,
 * `extResources`, and JSON nested inside those) is parsed into an object: the
 * report redacts secrets by key, and a key inside a JSON string is invisible to
 * it. A value that does not parse stays a string.
 *
 * @param entry One element of the response's `devices` array
 */
export function rawAppEntry(entry: object): Record<string, unknown> {
  return parseJsonStrings(entry, 8) as Record<string, unknown>;
}

/**
 * Decode the per-device `lastDeviceData` field. Govee serializes it as a
 * JSON string nested inside the outer JSON. Malformed or missing input
 * yields `undefined` rather than throwing — caller treats it as no data.
 *
 * @param raw Stringified JSON payload from `deviceExt.lastDeviceData`
 */
export function parseLastData(raw: string | undefined): AppDeviceLastData | undefined {
  if (typeof raw !== "string" || !raw) {
    return undefined;
  }
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const out: AppDeviceLastData = {};
    if (typeof obj.online === "boolean") {
      out.online = obj.online;
    } else if (obj.online === 1 || obj.online === 0) {
      out.online = obj.online === 1;
    }
    if (typeof obj.gwonline === "boolean") {
      out.gatewayOnline = obj.gwonline;
    } else if (obj.gwonline === 1 || obj.gwonline === 0) {
      out.gatewayOnline = obj.gwonline === 1;
    }
    if (typeof obj.tem === "number" && Number.isFinite(obj.tem)) {
      out.tem = obj.tem;
    }
    if (typeof obj.hum === "number" && Number.isFinite(obj.hum)) {
      out.hum = obj.hum;
    }
    if (typeof obj.battery === "number" && Number.isFinite(obj.battery)) {
      out.battery = obj.battery;
    }
    if (typeof obj.lastTime === "number" && Number.isFinite(obj.lastTime)) {
      out.lastTime = obj.lastTime;
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Decode the per-device `deviceSettings` field. Returns a plain object —
 * downstream consumers must treat every property as optional. Malformed
 * or missing input yields `undefined`.
 *
 * @param raw Stringified JSON payload from `deviceExt.deviceSettings`
 */
export function parseSettings(raw: string | undefined): AppDeviceSettings | undefined {
  if (typeof raw !== "string" || !raw) {
    return undefined;
  }
  try {
    const obj = JSON.parse(raw) as AppDeviceSettings;
    return obj && typeof obj === "object" ? obj : undefined;
  } catch {
    return undefined;
  }
}
