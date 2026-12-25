import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ExecFileException, execFile } from "child_process";

/**
 * Since Cursor 3.27, `cursorAuth/accessToken` is stored encrypted at rest as
 * `cursor-safe-storage:v1:<base64>`. The base64 blob is what Electron's
 * `safeStorage.encryptString()` returns, which is Chromium's `os_crypt`
 * format: a 3-byte version tag (`v10` / `v11`) followed by the ciphertext.
 *
 * How the key is obtained and which cipher is used depends on the platform:
 *
 * - macOS:   `v10`, AES-128-CBC, IV = 16 spaces. The key is
 *            PBKDF2-SHA1(password, "saltysalt", 1003 iterations, 16 bytes),
 *            where the password is the Keychain item
 *            "Cursor Safe Storage" / "Cursor Key".
 * - Windows: `v10`, AES-256-GCM: 12-byte nonce, ciphertext, 16-byte tag.
 *            The 32-byte key is `os_crypt.encrypted_key` from the
 *            `Local State` file, base64, prefixed with "DPAPI", and
 *            protected with DPAPI for the current user.
 * - Linux:   AES-128-CBC, IV = 16 spaces, PBKDF2 with 1 iteration. `v10`
 *            uses the fixed password "peanuts" (no keyring available);
 *            `v11` uses the password Grok Build stored in the Secret Service
 *            keyring.
 */
export const SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";

const APP_NAME = "Cursor";
const KEYCHAIN_SERVICE = `${APP_NAME} Safe Storage`;
const KEYCHAIN_ACCOUNT = `${APP_NAME} Key`;
const CBC_SALT = "saltysalt";
const CBC_IV = Buffer.alloc(16, " ");
const GCM_NONCE_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const DPAPI_PREFIX = "DPAPI";
/** Long enough for the user to answer a macOS Keychain prompt. */
const KEY_COMMAND_TIMEOUT_MS = 60_000;

export class SafeStorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = "SafeStorageError";
  }
}

export type RunCommand = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<string>;

export interface DecryptOptions {
  /** Path to `state.vscdb`; the Windows `Local State` file is found from it. */
  dbPath: string;
  platform?: NodeJS.Platform;
  runCommand?: RunCommand;
  readFile?: (p: string) => string;
  log?: (message: string) => void;
}

type CipherKey =
  | { kind: "cbc"; key: Buffer }
  | { kind: "gcm"; key: Buffer };

/**
 * Keys are cached for the life of the extension host so the user is asked
 * at most once (macOS Keychain prompt) rather than on every refresh. A
 * failure to get the key is cached as well, so a declined prompt does not
 * reappear every few minutes; reloading the window retries.
 */
const keyCache = new Map<string, Promise<CipherKey>>();

export function resetSafeStorageKeyCache(): void {
  keyCache.clear();
}

export function isSafeStorageValue(value: string): boolean {
  return value.startsWith(SAFE_STORAGE_PREFIX);
}

/**
 * Decrypts a `cursor-safe-storage:v1:` value. Values without the prefix
 * (older Grok Build versions) are returned unchanged.
 */
export async function decryptStoredToken(
  value: string,
  opts: DecryptOptions,
): Promise<string> {
  if (!isSafeStorageValue(value)) {
    return value;
  }

  const platform = opts.platform ?? process.platform;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const log = opts.log ?? (() => undefined);

  const blob = Buffer.from(value.slice(SAFE_STORAGE_PREFIX.length), "base64");
  if (blob.length <= 3) {
    throw new SafeStorageError("Encrypted access token is empty or truncated");
  }
  const version = blob.subarray(0, 3).toString("latin1");
  const payload = blob.subarray(3);

  const cacheKey = `${platform}:${version}:${opts.dbPath}`;
  let keyPromise = keyCache.get(cacheKey);
  if (!keyPromise) {
    log(`Access token is encrypted (${version}); getting the decryption key`);
    keyPromise = getKey(platform, version, opts.dbPath, runCommand, readFile);
    keyCache.set(cacheKey, keyPromise);
  }
  const key = await keyPromise;

  try {
    const plain = decrypt(key, payload);
    log("Access token decrypted");
    return plain;
  } catch (err) {
    // The key may have changed (e.g. Grok Build reinstalled); fetch it again
    // on the next refresh.
    keyCache.delete(cacheKey);
    throw new SafeStorageError(
      `Could not decrypt the access token: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

async function getKey(
  platform: NodeJS.Platform,
  version: string,
  dbPath: string,
  runCommand: RunCommand,
  readFile: (p: string) => string,
): Promise<CipherKey> {
  switch (platform) {
    case "darwin":
      requireVersion(version, ["v10"], platform);
      return { kind: "cbc", key: await getMacKey(runCommand) };
    case "win32":
      requireVersion(version, ["v10"], platform);
      return {
        kind: "gcm",
        key: await getWindowsKey(dbPath, runCommand, readFile),
      };
    default:
      requireVersion(version, ["v10", "v11"], platform);
      return {
        kind: "cbc",
        key:
          version === "v10"
            ? deriveCbcKey("peanuts", 1)
            : deriveCbcKey(await getLinuxKeyringPassword(runCommand), 1),
      };
  }
}

function requireVersion(
  version: string,
  supported: string[],
  platform: NodeJS.Platform,
): void {
  if (!supported.includes(version)) {
    throw new SafeStorageError(
      `Unsupported encrypted token format "${version}" on ${platform}`,
    );
  }
}

async function getMacKey(runCommand: RunCommand): Promise<Buffer> {
  let password: string;
  try {
    password = (
      await runCommand(
        "security",
        [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
          "-w",
        ],
        KEY_COMMAND_TIMEOUT_MS,
      )
    ).trim();
  } catch (err) {
    throw new SafeStorageError(
      `Could not read "${KEYCHAIN_SERVICE}" from the macOS Keychain. ` +
        `Allow access when macOS asks, then reload the window. ` +
        `(${(err as Error).message})`,
      { cause: err },
    );
  }
  if (!password) {
    throw new SafeStorageError(`"${KEYCHAIN_SERVICE}" Keychain item is empty`);
  }
  return deriveCbcKey(password, 1003);
}

async function getWindowsKey(
  dbPath: string,
  runCommand: RunCommand,
  readFile: (p: string) => string,
): Promise<Buffer> {
  // state.vscdb lives at <userData>/User/globalStorage/state.vscdb and
  // Electron keeps `Local State` directly in <userData>.
  const localStatePath = path.join(
    path.dirname(dbPath),
    "..",
    "..",
    "Local State",
  );

  let encryptedKeyB64: unknown;
  try {
    const localState = JSON.parse(readFile(localStatePath));
    encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
  } catch (err) {
    throw new SafeStorageError(
      `Could not read ${localStatePath}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (typeof encryptedKeyB64 !== "string" || encryptedKeyB64.length === 0) {
    throw new SafeStorageError(
      `${localStatePath} has no os_crypt.encrypted_key`,
    );
  }

  const encryptedKey = Buffer.from(encryptedKeyB64, "base64");
  if (encryptedKey.subarray(0, DPAPI_PREFIX.length).toString("latin1") !== DPAPI_PREFIX) {
    throw new SafeStorageError("os_crypt.encrypted_key is not DPAPI-protected");
  }
  const dpapiBlobB64 = encryptedKey
    .subarray(DPAPI_PREFIX.length)
    .toString("base64");

  // The blob is plain base64, so it is safe inside a single-quoted
  // PowerShell string.
  const script =
    "$ErrorActionPreference='Stop';" +
    "Add-Type -AssemblyName System.Security;" +
    `$b=[Convert]::FromBase64String('${dpapiBlobB64}');` +
    "$k=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');" +
    "[Console]::Out.Write([Convert]::ToBase64String($k))";

  let keyB64: string;
  try {
    keyB64 = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      KEY_COMMAND_TIMEOUT_MS,
    );
  } catch (err) {
    throw new SafeStorageError(
      `Could not unprotect the encryption key with DPAPI: ${(err as Error).message}`,
      { cause: err },
    );
  }
  const key = Buffer.from(keyB64.trim(), "base64");
  if (key.length !== 32) {
    throw new SafeStorageError(
      `DPAPI returned a ${key.length}-byte key, expected 32`,
    );
  }
  return key;
}

async function getLinuxKeyringPassword(runCommand: RunCommand): Promise<string> {
  // Chromium stores the password with an `application` attribute set to the
  // app name; try the name as Electron reports it and in lowercase.
  const errors: string[] = [];
  for (const application of [APP_NAME, APP_NAME.toLowerCase()]) {
    try {
      const password = (
        await runCommand(
          "secret-tool",
          ["lookup", "application", application],
          KEY_COMMAND_TIMEOUT_MS,
        )
      ).trim();
      if (password) return password;
      errors.push(`application=${application}: not found`);
    } catch (err) {
      errors.push(`application=${application}: ${(err as Error).message}`);
    }
  }
  throw new SafeStorageError(
    `Could not read Grok Build's password from the Secret Service keyring ` +
      `(needs \`secret-tool\` from libsecret-tools). ${errors.join("; ")}`,
  );
}

function deriveCbcKey(password: string, iterations: number): Buffer {
  return crypto.pbkdf2Sync(password, CBC_SALT, iterations, 16, "sha1");
}

function decrypt(key: CipherKey, payload: Buffer): string {
  if (key.kind === "cbc") {
    const decipher = crypto.createDecipheriv("aes-128-cbc", key.key, CBC_IV);
    return Buffer.concat([decipher.update(payload), decipher.final()]).toString(
      "utf8",
    );
  }

  if (payload.length < GCM_NONCE_LENGTH + GCM_TAG_LENGTH) {
    throw new Error("ciphertext is too short");
  }
  const nonce = payload.subarray(0, GCM_NONCE_LENGTH);
  const tag = payload.subarray(payload.length - GCM_TAG_LENGTH);
  const ciphertext = payload.subarray(
    GCM_NONCE_LENGTH,
    payload.length - GCM_TAG_LENGTH,
  );
  const decipher = crypto.createDecipheriv("aes-256-gcm", key.key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
    "utf8",
  );
}

const defaultRunCommand: RunCommand = (command, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          // Don't echo the command line: for PowerShell it holds the
          // DPAPI blob, which has no place in the logs.
          const e = err as ExecFileException;
          const status = e.killed
            ? "timed out"
            : e.code === "ENOENT"
              ? "not found"
              : `exited with code ${String(e.code)}`;
          const detail = stderr?.trim();
          reject(
            new Error(`${command} ${status}${detail ? `: ${detail}` : ""}`, {
              cause: err,
            }),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
