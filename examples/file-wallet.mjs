// Example signer. It reads one local key file and exposes only `publicKey` and `signTransaction`.
// The kit never receives the private key. Reserve this wallet for the league: never point this at a wallet that holds anything else.
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encode58(bytes) {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")), out = "";
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; out = "1" + out; }
  return out;
}
function decode58(text) {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(alphabet.indexOf(c));
  const bytes = Buffer.from(n.toString(16).padStart(128, "0"), "hex");
  if (bytes.length !== 64 || encode58(bytes) !== text) throw new Error("WALLET_FILE_INVALID");
  return bytes;
}

/** Windows: only this account, SYSTEM and Administrators may appear. The last two can read any file on the machine anyway.
 *  `icacls` writes the built-in Administrator account as "LA", never by its identifier, which ends in 500. It passes only when it is this account. */
export function privateAccessList(sddl, user) {
  // `icacls /save` writes security identifiers, never names that change with the language of Windows.
  if (!/^D:[A-Z]*(\([^()]*\))+$/.test(sddl)) return false;
  const self = /^S-1-5-21-\d+-\d+-\d+-500$/.test(user) ? [user, "LA"] : [user];
  return [...sddl.matchAll(/\(([^()]*)\)/g)].every(([, entry]) => {
    const parts = entry.split(";");
    return parts[0] === "D" || (parts[0] === "A" && parts.length === 6 && [...self, "SY", "BA", "S-1-5-18", "S-1-5-32-544"].includes(parts[5]));
  });
}
async function privateOnWindows(path) {
  const system = name => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name), quiet = { stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, windowsHide: true };
  const user = /S-1-[0-9-]+/.exec(execFileSync(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { ...quiet, encoding: "utf8" }))?.[0];
  const scratch = await mkdtemp(join(tmpdir(), "audacefi-acl-"));
  try {
    execFileSync(system("icacls.exe"), [path, "/save", join(scratch, "acl"), "/q"], quiet);
    const lines = (await readFile(join(scratch, "acl"), "utf16le")).split(/\r?\n/).filter(Boolean);
    return user !== undefined && lines.length === 2 && privateAccessList(lines[1].trim(), user);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function readKeyFile(path) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { throw new Error("WALLET_FILE_UNREADABLE"); }
  try {
    const info = await handle.stat({ bigint: true }), entry = await lstat(path, { bigint: true });
    if (!info.isFile() || entry.isSymbolicLink() || entry.ino !== info.ino || info.nlink !== 1n || info.size > 4096n) throw new Error("WALLET_FILE_UNSAFE");
    let alone;
    if (process.platform === "win32") {
      try { alone = await privateOnWindows(path); } catch { throw new Error("WALLET_FILE_CHECK_FAILED"); }
    } else alone = (info.mode & 0o077n) === 0n && info.uid === BigInt(process.geteuid());
    if (!alone) throw new Error("WALLET_FILE_SHARED");
    return (await handle.readFile("utf8")).trim();
  } finally { await handle.close(); }
}

/** `path` holds a 64-byte secret key, as a JSON array of numbers (Solana CLI) or in base58 (wallet export). */
export async function openFileWallet(path) {
  const text = await readKeyFile(path);
  let key, address;
  try {
    const bytes = text.startsWith("[") ? JSON.parse(text) : [...decode58(text)];
    if (bytes.length !== 64 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) throw new Error("WALLET_FILE_INVALID");
    const secret = Buffer.from(bytes);
    key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), secret.subarray(0, 32)]), format: "der", type: "pkcs8" });
    const own = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
    if (!own.equals(secret.subarray(32))) throw new Error("WALLET_FILE_INVALID");
    address = encode58(own);
    secret.fill(0);
  } catch { throw new Error("WALLET_FILE_INVALID"); }
  return Object.freeze({
    publicKey: () => address,
    /** The kit has already checked the plan. This only accepts its exact layout: two empty signatures, this wallet as fee payer. */
    async signTransaction(unsigned) {
      const bytes = Buffer.from(unsigned, "base64");
      if (bytes[0] !== 2 || bytes.length < 200 || bytes.subarray(1, 129).some(byte => byte !== 0) || encode58(bytes.subarray(133, 165)) !== address) {
        throw new Error("UNEXPECTED_TRANSACTION");
      }
      sign(null, bytes.subarray(129), key).copy(bytes, 1);
      return bytes.toString("base64");
    },
  });
}
