import { createHash } from "node:crypto";
import { errText, type PersistedMqttCredentials } from "../types";
import { readDataFile, writeDataFile, type DataFileSecrets } from "../data-file";
import { deriveGoveeClientId } from "../govee-constants";
import { removeObject, type RemovalAdapter } from "../object-removal";

/**
 * Adapter surface required by the cloud-creds handler — only the ioBroker
 * built-ins it actually touches, so the handler is testable without the
 * full GoveeAdapter class. Method signatures are intentionally loose so
 * the structural-typing match against utils.Adapter holds across types
 * versions.
 */
export interface CloudCredsAdapter extends RemovalAdapter {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The instance namespace, e.g. `govee-smart.0`. */
  readonly namespace: string;
  /** Read one own state. */
  getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
  /** Read a file from a meta.user object — one-shot legacy migration; rejects when the file is absent. */
  readFileAsync(meta: string, name: string): Promise<{ file: Buffer | string; mimeType?: string }>;
  /** Delete a file from a meta.user object — one-shot legacy migration cleanup. */
  delFileAsync(meta: string, name: string): Promise<void>;
  /** Encrypt a value with the instance's secret. */
  encrypt(value: string): string;
  /** Decrypt a value encrypted with the instance's secret. */
  decrypt(value: string): string;
}

/**
 * File in the instance data directory that remembers the last verification code Govee consumed or rejected. The
 * settings field keeps what the user typed — `native` belongs to the settings page, which writes back on save what
 * it loaded on opening, and every write to it restarts the instance (CLAUDE_PATTERNS.md) — so the adapter notes
 * outside it that the code is spent.
 */
const USED_CODE_FILE = "verification-code.json";

/**
 * The stored mark of a code: its hash, never the code itself.
 *
 * @param code The trimmed code
 */
function codeMark(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * The fields of a parsed data file. A file that holds `null` (or nothing was read) has none; a number or a text has
 * none of the names read here either, so only null and undefined need the empty stand-in.
 *
 * @param value The parsed content
 */
function fieldsOf(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

/**
 * The verification code a login sends: the one from the settings (or the card), or "" once Govee consumed or
 * rejected exactly this code — a spent code is skipped instead of being replayed on every login.
 *
 * @param dataDir Adapter instance data directory
 * @param code The code from the settings or the card
 */
export function usableVerificationCode(dataDir: string, code: string): string {
  const trimmed = code.trim();
  if (!trimmed) {
    return "";
  }
  // no mark yet, or an unusable one, carries no hash: the code was never spent
  return fieldsOf(readDataFile(dataDir, USED_CODE_FILE).value).used === codeMark(trimmed) ? "" : trimmed;
}

/**
 * Remember that Govee consumed or rejected this code, so no later login sends it again. The write itself is
 * synchronous; the promise only carries a failed write to the callers' `.catch` instead of throwing into the MQTT
 * callback that reports the code.
 *
 * @param dataDir Adapter instance data directory
 * @param code The code that went out
 */
export function markVerificationCodeUsed(dataDir: string, code: string): Promise<void> {
  return new Promise<void>(resolve => {
    const trimmed = code.trim();
    if (trimmed) {
      writeDataFile(dataDir, USED_CODE_FILE, { used: codeMark(trimmed) });
    }
    resolve();
  });
}

/** File name the encrypted MQTT credentials live in, inside the instance data directory. */
const CREDENTIALS_FILE = "mqtt-credentials.json";

/**
 * The legacy `<namespace>.credentials` meta.user object id (v2.18.0–v2.18.2).
 *
 * @param adapter The adapter surface
 */
function legacyCredentialsMeta(adapter: CloudCredsAdapter): string {
  return `${adapter.namespace}.credentials`;
}

/**
 * Whether a usable credentials file is there — then a legacy blob has nothing to add. A file that cannot be used holds
 * nothing either, so the blob replaces it; a data folder that cannot be read fails the write as well and keeps the
 * legacy source for the next start.
 *
 * @param dataDir Adapter instance data directory
 */
function usableCredentialsFile(dataDir: string): boolean {
  return readDataFile(dataDir, CREDENTIALS_FILE).value !== undefined;
}

/**
 * The parsed content of a legacy credentials blob (the JSON text the `info.mqttCredentials` state of v2.1.3–v2.17.x
 * and the meta file of v2.18.x held), or undefined when the text is no JSON — such a blob holds nothing to carry over.
 * JSON never parses to undefined, so the two cannot be mixed up.
 *
 * @param raw The stored text
 */
function legacyBlobValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** The fields of the credentials file that hold a secret — the fleet master seals each with the installation secret. */
const CREDENTIAL_SECRETS: readonly string[] = ["bearerToken", "p12Cert", "p12Pass"];

/**
 * The secrets of the credentials file as the fleet master (`data-file.ts`) takes them: the adapter encrypts and
 * decrypts, the master stores each secret sealed and gives it back in clear.
 *
 * @param adapter ioBroker adapter surface
 */
function credentialSecrets(adapter: CloudCredsAdapter): DataFileSecrets {
  return { cipher: adapter, fields: CREDENTIAL_SECRETS };
}

/**
 * Whether a stored blob has the form from before 3.3.0: a secret is a text the adapter encrypted itself
 * (`adapter.encrypt`) — the master's form holds an object there. Such a blob is opened ({@link openedLegacyBlob}) and
 * written again through the master.
 *
 * @param value The parsed blob
 */
function inLegacyForm(value: unknown): boolean {
  const fields = fieldsOf(value);
  return CREDENTIAL_SECRETS.some(name => typeof fields[name] === "string");
}

/**
 * A blob in the form from before 3.3.0 (the file up to 3.2.1, the `info.mqttCredentials` state of v2.1.3–v2.17.x, the
 * meta file of v2.18.x) with its secrets decrypted — what the master seals on the next write. Undefined when a secret
 * cannot be decrypted.
 *
 * @param adapter ioBroker adapter surface (for decrypt)
 * @param value The parsed blob
 */
function openedLegacyBlob(adapter: CloudCredsAdapter, value: unknown): Record<string, unknown> | undefined {
  const fields = { ...fieldsOf(value) };
  try {
    for (const name of CREDENTIAL_SECRETS) {
      const sealed = fields[name];
      if (typeof sealed === "string") {
        fields[name] = adapter.decrypt(sealed);
      }
    }
  } catch {
    return undefined;
  }
  return fields;
}

/**
 * The credentials of a blob whose secrets are in clear. Returns null when the blob is missing, no object or incomplete.
 *
 * @param value The blob, undefined when there is none
 */
function credsOf(value: unknown): PersistedMqttCredentials | null {
  const obj = fieldsOf(value);
  // Defensive: a tampered blob with wrong types reads as empty fields and is rejected.
  const safeStr = (v: unknown): string => (typeof v === "string" ? v : "");
  const bearerToken = safeStr(obj.bearerToken);
  const p12Cert = safeStr(obj.p12Cert);
  const p12Pass = safeStr(obj.p12Pass);
  const iotEndpoint = safeStr(obj.iotEndpoint);
  const accountId = safeStr(obj.accountId);
  const accountTopic = safeStr(obj.accountTopic);
  const tokenExpiresAt = typeof obj.tokenExpiresAt === "number" ? obj.tokenExpiresAt : 0;
  if (!bearerToken || !iotEndpoint || !p12Cert || !accountId || !accountTopic || !tokenExpiresAt) {
    return null;
  }
  return { bearerToken, iotEndpoint, p12Cert, p12Pass, accountId, accountTopic, tokenExpiresAt };
}

/**
 * Write a blob from before 3.3.0 into the credentials file through the master — its secrets sealed. A blob whose
 * secrets cannot be decrypted holds nothing to carry over and writes nothing.
 *
 * @param adapter ioBroker adapter surface
 * @param dataDir Adapter instance data directory
 * @param blob The parsed legacy blob
 */
function storeLegacyBlob(adapter: CloudCredsAdapter, dataDir: string, blob: unknown): void {
  const opened = openedLegacyBlob(adapter, blob);
  if (opened) {
    writeDataFile(dataDir, CREDENTIALS_FILE, opened, credentialSecrets(adapter));
  }
}

/**
 * The account key a stored blob was bound to, or "" for a blob written before
 * the binding existed.
 *
 * @param value The parsed blob
 */
function readAccountKey(value: unknown): string {
  const { accountKey } = fieldsOf(value);
  return typeof accountKey === "string" ? accountKey : "";
}

/**
 * Load persisted MQTT credentials from the file in the instance data directory,
 * its secrets sealed by the fleet master (see {@link persistCreds}). A file in
 * the form up to 3.2.1 — each secret encrypted by the adapter itself — is opened
 * and written again through the master at once. Returns null when nothing is
 * stored.
 *
 * Stored as a plain FILE (not a state, not a meta object) so the encrypted
 * credentials are neither a visible datapoint nor a visible object-tree node,
 * and saving does NOT trigger an adapter restart (a native write would loop
 * login → save → restart → login). This is a re-derivable cache — the source
 * of truth (account e-mail/password) lives in the encrypted adapter config.
 * One-shot migration: an earlier `info.mqttCredentials` state (v2.1.3–v2.17.x)
 * is copied into the file and the state object removed on first load; the
 * v2.18.x meta-object file is handled by {@link migrateCredentialsMetaOnce}.
 *
 * @param adapter ioBroker adapter surface
 * @param dataDir Adapter instance data directory
 * @param accountEmail The account email the credentials belong to
 */
export async function loadPersistedCreds(
  adapter: CloudCredsAdapter,
  dataDir: string,
  accountEmail?: string,
): Promise<PersistedMqttCredentials | null> {
  // 1. Preferred: the file in the instance data directory. No file, an unusable
  // one (unreadable, no JSON, empty, a seal that does not open) and an
  // incomplete one all fall through to the one-shot state migration. The first
  // read takes the file as it is stored — a read through the master would take
  // a secret the adapter encrypted itself for a clear one and seal it as such.
  const stored = readDataFile(dataDir, CREDENTIALS_FILE).value;
  let fileCreds: PersistedMqttCredentials | null;
  if (inLegacyForm(stored)) {
    const opened = openedLegacyBlob(adapter, stored);
    fileCreds = credsOf(opened);
    if (fileCreds) {
      try {
        writeDataFile(dataDir, CREDENTIALS_FILE, opened, credentialSecrets(adapter));
      } catch (e) {
        // the credentials in hand still serve this session; the next start opens the file again
        adapter.log.debug(`Credentials file could not be sealed — opened again on the next start: ${errText(e)}`);
      }
    }
  } else {
    fileCreds =
      stored === undefined ? null : credsOf(readDataFile(dataDir, CREDENTIALS_FILE, credentialSecrets(adapter)).value);
  }
  if (fileCreds) {
    // The session belongs to the account it was issued for. After the user
    // switched to another Govee account the stored bundle would subscribe the
    // OLD account's topic and read the OLD account's lists until its token
    // expires — and the new account's sensors, missing from that list, would
    // be reaped after two polls. A blob written before 2.40.0 carries no
    // account key: it is accepted once and bound on the next save (refusing
    // it would send every upgraded installation a verification mail).
    const storedKey = readAccountKey(stored);
    if (storedKey && accountEmail !== undefined && storedKey !== deriveGoveeClientId(accountEmail)) {
      adapter.log.debug("Stored MQTT session belongs to another Govee account — fresh login");
      return null;
    }
    return fileCreds;
  }
  // 2. One-shot migration from the legacy info.mqttCredentials state.
  try {
    const s = await adapter.getStateAsync("info.mqttCredentials");
    const raw = typeof s?.val === "string" ? s.val : "";
    if (!raw) {
      return null;
    }
    // Parse FIRST: the blob in hand is valid credentials for this session
    // even if the file write below fails (read-only FS, full disk). The old
    // order threw them away on a write error → fresh login + potential 2FA
    // mail on every start — the exact storm this persistence exists to
    // prevent.
    const blob = legacyBlobValue(raw);
    const creds = credsOf(openedLegacyBlob(adapter, blob));
    try {
      // The state blob holds secrets the adapter encrypted itself — opened, they
      // go into the file sealed by the master, then the old state object is
      // dropped so the credentials stop being a datapoint. Only remove the
      // legacy state once the file carry-over actually succeeded; otherwise
      // keep it as the migration source for the next start. A blob that is no
      // JSON holds nothing to carry over (up to 3.2.1 it was copied as it was
      // and the next start found an unusable file): it is dropped without a file.
      if (blob !== undefined) {
        storeLegacyBlob(adapter, dataDir, blob);
      }
      await removeObject(adapter, "info.mqttCredentials").catch(() => undefined);
      adapter.log.debug("Migrated persisted MQTT credentials from state to the credentials store");
    } catch (e) {
      adapter.log.debug(`Credentials file write failed — keeping legacy state for next start: ${errText(e)}`);
    }
    return creds;
  } catch (e) {
    adapter.log.debug(`Legacy credentials migration failed: ${errText(e)}`);
    return null;
  }
}

/**
 * Persist freshly-issued MQTT credentials into the file in the instance data
 * directory. The fleet master seals the sensitive fields (bearer, cert, pass)
 * with the system secret, so the file is useless without it. Writing a file
 * does NOT trigger an adapter restart (unlike a native write).
 *
 * The fleet master writes synchronously through a temporary file renamed over
 * the old one, readable for the owner only: a torn file would cost a fresh
 * login (and possibly a verification mail) on the next start, and a login and
 * a token refresh can no longer interleave inside one write. The promise only
 * carries a failed write (or encryption) to the caller's `.catch`.
 *
 * @param adapter ioBroker adapter surface
 * @param dataDir Adapter instance data directory
 * @param creds   The freshly-issued MQTT bundle from a successful login
 * @param accountEmail The account email the credentials belong to
 */
export function persistCreds(
  adapter: CloudCredsAdapter,
  dataDir: string,
  creds: PersistedMqttCredentials,
  accountEmail?: string,
): Promise<void> {
  return new Promise<void>(resolve => {
    writeDataFile(
      dataDir,
      CREDENTIALS_FILE,
      {
        // Binds the session to its account (see loadPersistedCreds) — the derived
        // client id, not the address itself.
        ...(accountEmail !== undefined ? { accountKey: deriveGoveeClientId(accountEmail) } : {}),
        bearerToken: creds.bearerToken,
        iotEndpoint: creds.iotEndpoint,
        p12Cert: creds.p12Cert,
        p12Pass: creds.p12Pass,
        accountId: creds.accountId,
        accountTopic: creds.accountTopic,
        tokenExpiresAt: creds.tokenExpiresAt,
      },
      credentialSecrets(adapter),
    );
    resolve();
  });
}

/**
 * One-shot migration + cleanup of the legacy `<namespace>.credentials`
 * meta.user object (v2.18.0–v2.18.2). The credentials cache now lives as a
 * file in the instance data directory: it is re-derivable from the configured
 * account (which IS part of every backup), so it does not need the meta
 * object's backup inclusion — and the visible `credentials` node disappears
 * from the object tree. Copies a stored blob — its secrets opened and sealed
 * again by the fleet master — into the new file (unless a usable one already exists),
 * then drops the meta file and the meta object; a blob that is no JSON holds
 * nothing to carry over and is dropped without a file. Idempotent,
 * best-effort — runs on every start and no-ops once everything is gone.
 *
 * @param adapter ioBroker adapter surface
 * @param dataDir Adapter instance data directory
 */
export async function migrateCredentialsMetaOnce(adapter: CloudCredsAdapter, dataDir: string): Promise<void> {
  let carryOverOk = true;
  try {
    const { file } = await adapter.readFileAsync(legacyCredentialsMeta(adapter), "mqtt.json");
    const blob = legacyBlobValue(typeof file === "string" ? file : file.toString("utf-8"));
    if (blob !== undefined && !usableCredentialsFile(dataDir)) {
      try {
        storeLegacyBlob(adapter, dataDir, blob);
        adapter.log.debug("Migrated persisted MQTT credentials into the instance data directory");
      } catch (e) {
        // Write failure (read-only FS, full disk) is NOT "no blob": keep the
        // legacy meta file as the migration source for the next start —
        // deleting it here would throw away a valid token cache and trigger
        // the fresh-login/2FA path this cache exists to avoid.
        carryOverOk = false;
        adapter.log.debug(`Credentials carry-over failed — keeping legacy meta for next start: ${errText(e)}`);
      }
    }
  } catch {
    // no stored blob (fresh install or already migrated) — still drop the meta object below
  }
  if (carryOverOk) {
    try {
      await adapter.delFileAsync(legacyCredentialsMeta(adapter), "mqtt.json");
    } catch {
      // file already gone
    }
    await removeObject(adapter, "credentials").catch(() => undefined);
  }
}
