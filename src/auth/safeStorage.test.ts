import * as crypto from "crypto";
import * as path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SAFE_STORAGE_PREFIX,
  SafeStorageError,
  decryptStoredToken,
  isSafeStorageValue,
  resetSafeStorageKeyCache,
} from "./safeStorage";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhdXRoMHx1c2VyXzEyMyJ9.sig";
const DB_PATH = path.join("/data", "Cursor", "User", "globalStorage", "state.vscdb");
const LOCAL_STATE_PATH = path.join("/data", "Cursor", "Local State");

function cbcKey(password: string, iterations: number): Buffer {
  return crypto.pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
}

function encryptCbc(version: string, key: Buffer, plain: string): string {
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const blob = Buffer.concat([
    Buffer.from(version),
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  return SAFE_STORAGE_PREFIX + blob.toString("base64");
}

function encryptGcm(key: Buffer, plain: string): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const blob = Buffer.concat([
    Buffer.from("v10"),
    nonce,
    ciphertext,
    cipher.getAuthTag(),
  ]);
  return SAFE_STORAGE_PREFIX + blob.toString("base64");
}

beforeEach(() => {
  resetSafeStorageKeyCache();
});

describe("isSafeStorageValue", () => {
  it("detects the Grok Build safe-storage prefix", () => {
    expect(isSafeStorageValue(`${SAFE_STORAGE_PREFIX}djEw`)).toBe(true);
    expect(isSafeStorageValue(JWT)).toBe(false);
  });
});

describe("decryptStoredToken", () => {
  it("returns plain (legacy) tokens unchanged without touching any key store", async () => {
    const runCommand = vi.fn();
    await expect(
      decryptStoredToken(JWT, { dbPath: DB_PATH, platform: "darwin", runCommand }),
    ).resolves.toBe(JWT);
    expect(runCommand).not.toHaveBeenCalled();
  });

  describe("macOS", () => {
    it("decrypts with the Keychain password (AES-128-CBC, 1003 iterations)", async () => {
      const value = encryptCbc("v10", cbcKey("keychain-pw", 1003), JWT);
      const runCommand = vi.fn().mockResolvedValue("keychain-pw\n");

      await expect(
        decryptStoredToken(value, { dbPath: DB_PATH, platform: "darwin", runCommand }),
      ).resolves.toBe(JWT);

      expect(runCommand).toHaveBeenCalledWith(
        "security",
        [
          "find-generic-password",
          "-s",
          "Cursor Safe Storage",
          "-a",
          "Cursor Key",
          "-w",
        ],
        expect.any(Number),
      );
    });

    it("asks the Keychain only once across refreshes", async () => {
      const value = encryptCbc("v10", cbcKey("keychain-pw", 1003), JWT);
      const runCommand = vi.fn().mockResolvedValue("keychain-pw");
      const opts = { dbPath: DB_PATH, platform: "darwin" as const, runCommand };

      await decryptStoredToken(value, opts);
      await decryptStoredToken(value, opts);

      expect(runCommand).toHaveBeenCalledTimes(1);
    });

    it("does not re-prompt after the Keychain read fails", async () => {
      const value = encryptCbc("v10", cbcKey("keychain-pw", 1003), JWT);
      const runCommand = vi
        .fn()
        .mockRejectedValue(new Error("security exited with code 128"));
      const opts = { dbPath: DB_PATH, platform: "darwin" as const, runCommand };

      await expect(decryptStoredToken(value, opts)).rejects.toThrow(
        /Cursor Safe Storage.*Keychain/,
      );
      await expect(decryptStoredToken(value, opts)).rejects.toBeInstanceOf(
        SafeStorageError,
      );
      expect(runCommand).toHaveBeenCalledTimes(1);
    });

    it("fetches the key again after a decrypt failure with a cached key", async () => {
      const value = encryptCbc("v10", cbcKey("new-pw", 1003), JWT);
      const runCommand = vi
        .fn()
        .mockResolvedValueOnce("old-pw")
        .mockResolvedValueOnce("new-pw");
      const opts = { dbPath: DB_PATH, platform: "darwin" as const, runCommand };

      await expect(decryptStoredToken(value, opts)).rejects.toThrow(
        /Could not decrypt/,
      );
      await expect(decryptStoredToken(value, opts)).resolves.toBe(JWT);
      expect(runCommand).toHaveBeenCalledTimes(2);
    });
  });

  describe("Windows", () => {
    const aesKey = crypto.randomBytes(32);
    const dpapiBlob = Buffer.from("opaque-dpapi-blob");
    const localState = JSON.stringify({
      os_crypt: {
        encrypted_key: Buffer.concat([Buffer.from("DPAPI"), dpapiBlob]).toString(
          "base64",
        ),
      },
    });

    it("unwraps the Local State key with DPAPI and decrypts AES-256-GCM", async () => {
      const value = encryptGcm(aesKey, JWT);
      const readFile = vi.fn().mockReturnValue(localState);
      const runCommand = vi.fn().mockResolvedValue(aesKey.toString("base64"));

      await expect(
        decryptStoredToken(value, {
          dbPath: DB_PATH,
          platform: "win32",
          runCommand,
          readFile,
        }),
      ).resolves.toBe(JWT);

      expect(readFile).toHaveBeenCalledWith(LOCAL_STATE_PATH);
      const [command, args] = runCommand.mock.calls[0];
      expect(command).toBe("powershell.exe");
      // Only the DPAPI blob (without the "DPAPI" prefix) is handed over.
      expect(args.join(" ")).toContain(dpapiBlob.toString("base64"));
      expect(args.join(" ")).toContain("'CurrentUser'");
    });

    it("rejects a tampered ciphertext (GCM auth tag)", async () => {
      const value = encryptGcm(aesKey, JWT);
      const blob = Buffer.from(value.slice(SAFE_STORAGE_PREFIX.length), "base64");
      blob[20] ^= 0xff;
      const tampered = SAFE_STORAGE_PREFIX + blob.toString("base64");

      await expect(
        decryptStoredToken(tampered, {
          dbPath: DB_PATH,
          platform: "win32",
          runCommand: vi.fn().mockResolvedValue(aesKey.toString("base64")),
          readFile: () => localState,
        }),
      ).rejects.toThrow(/Could not decrypt/);
    });

    it("explains a missing os_crypt key", async () => {
      await expect(
        decryptStoredToken(encryptGcm(aesKey, JWT), {
          dbPath: DB_PATH,
          platform: "win32",
          runCommand: vi.fn(),
          readFile: () => "{}",
        }),
      ).rejects.toThrow(/os_crypt\.encrypted_key/);
    });
  });

  describe("Linux", () => {
    it("decrypts v10 with the built-in password", async () => {
      const value = encryptCbc("v10", cbcKey("peanuts", 1), JWT);
      const runCommand = vi.fn();

      await expect(
        decryptStoredToken(value, { dbPath: DB_PATH, platform: "linux", runCommand }),
      ).resolves.toBe(JWT);
      expect(runCommand).not.toHaveBeenCalled();
    });

    it("decrypts v11 with the Secret Service password", async () => {
      const value = encryptCbc("v11", cbcKey("keyring-pw", 1), JWT);
      const runCommand = vi
        .fn()
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("keyring-pw\n");

      await expect(
        decryptStoredToken(value, { dbPath: DB_PATH, platform: "linux", runCommand }),
      ).resolves.toBe(JWT);
      expect(runCommand).toHaveBeenNthCalledWith(
        2,
        "secret-tool",
        ["lookup", "application", "cursor"],
        expect.any(Number),
      );
    });

    it("explains when the keyring password cannot be found", async () => {
      const value = encryptCbc("v11", cbcKey("keyring-pw", 1), JWT);
      const runCommand = vi.fn().mockRejectedValue(new Error("secret-tool not found"));

      await expect(
        decryptStoredToken(value, { dbPath: DB_PATH, platform: "linux", runCommand }),
      ).rejects.toThrow(/secret-tool/);
    });
  });

  it("rejects unknown format versions", async () => {
    const value = encryptCbc("v99", cbcKey("x", 1003), JWT);
    await expect(
      decryptStoredToken(value, {
        dbPath: DB_PATH,
        platform: "darwin",
        runCommand: vi.fn(),
      }),
    ).rejects.toThrow(/Unsupported encrypted token format "v99"/);
  });
});
