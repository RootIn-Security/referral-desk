import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, pbkdf2Sync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify<string, Buffer, number, Buffer>(scrypt);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt, 64)).toString("hex")}`;
}

// Checked when the email is unknown, so both cases take the same time.
const dummy = `${"00".repeat(16)}:${"00".repeat(64)}`;

export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const [salt = "", hash = ""] = (stored ?? dummy).split(":");
  const actual = await derive(password, Buffer.from(salt, "hex"), 64);
  return timingSafeEqual(actual, Buffer.from(hash, "hex")) && stored !== undefined;
}

export const newToken = () => randomBytes(32).toString("base64url");
/** Tokens are long and random, so a plain hash is enough. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Encrypts small secrets for the database. "context" ties each one to its owner, so it can't be moved to another row. */
export function createVault(appKey: string) {
  const key = Buffer.from(hkdfSync("sha256", appKey, "", "referral-desk/mfa", 32));
  return {
    seal(secret: Buffer, context: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(context));
      return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]).toString("base64");
    },
    open(sealed: string, context: string): Buffer {
      const data = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 })
        .setAAD(Buffer.from(context)).setAuthTag(data.subarray(-16));
      return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
    },
  };
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** For lengths that are a multiple of 5 bytes, which need no padding. */
export function base32(data: Buffer): string {
  const bits = [...data].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return bits.match(/.{5}/g)!.map((five) => BASE32[parseInt(five, 2)]).join("");
}

export const TOTP_SECONDS = 30;
/** The authenticator app's code for a 30-second step (RFC 6238). */
export function totp(secret: Buffer, step: number, digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac("sha1", secret).update(counter).digest();
  const offset = hash.at(-1)! & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}

/** The step a code belongs to, or null. Allows one step either way for clocks that are slightly off. */
export function totpStep(secret: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 1000 / TOTP_SECONDS);
  return [current, current - 1, current + 1].find((step) => timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) ?? null;
}

/** What PostgreSQL stores for a password. Sending this instead of the password keeps it out of the
 *  database's logs, where the golden path's regulated profile records every CREATE and ALTER. */
export function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const storedKey = createHash("sha256").update(hmac("Client Key")).digest("base64");
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${storedKey}:${hmac("Server Key").toString("base64")}`;
}
