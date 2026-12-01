#!/usr/bin/env node
/**
 * TB-RR-1 (ADR-0025 I2/I3/I4/I5) — generate LOCAL key material for
 * docker-compose.isolation.yml.
 *
 *   node scripts/dev/isolation-secrets.mjs            create missing key files
 *   node scripts/dev/isolation-secrets.mjs --rotate   replace the generated key files
 *
 * Writes, under .secrets/isolation/ (git-ignored, excluded from the image build
 * context), each file with mode 0600:
 *   api_caller_signing_key   Ed25519 PKCS#8 PEM  -> api only
 *   api_caller_public_key    Ed25519 SPKI PEM    -> authn, finance
 *   attestation_signing_key  Ed25519 PKCS#8 PEM  -> authn only
 *   attestation_public_key   Ed25519 SPKI PEM    -> finance
 *   mfa_encryption_key       32 random bytes, base64 -> authn only
 *
 * It NEVER prints key material (only file names), NEVER generates or writes a
 * database password or connection string, and never overwrites an existing file
 * unless --rotate is given. Rotating the TOTP key makes existing `m1:` TOTP
 * secrets undecryptable, so --rotate never touches mfa_encryption_key.
 * Not for production: production keys come from the secret manager (KMS).
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = path.join(root, ".secrets", "isolation");
const rotate = process.argv.includes("--rotate");

const unknown = process.argv.slice(2).filter((a) => a !== "--rotate");
if (unknown.length > 0) {
  console.error(`unknown argument(s): ${unknown.join(" ")}`);
  process.exit(2);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
try {
  chmodSync(dir, 0o700);
} catch {
  // Windows: POSIX modes are not enforced; the directory is user-profile scoped.
}

function writeSecretFile(name, content) {
  const file = path.join(dir, name);
  writeFileSync(file, content, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // See above.
  }
}

function ed25519Pair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    priv: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    pub: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

// Pairs are written together (a missing half regenerates both), so a mismatched
// or half-rotated pair cannot occur.
for (const prefix of ["api_caller", "attestation"]) {
  const privName = `${prefix}_signing_key`;
  const pubName = `${prefix}_public_key`;
  const havePair = existsSync(path.join(dir, privName)) && existsSync(path.join(dir, pubName));
  if (havePair && !rotate) {
    console.log(`kept      .secrets/isolation/${privName} + ${pubName}`);
    continue;
  }
  const { priv, pub } = ed25519Pair();
  writeSecretFile(privName, priv);
  writeSecretFile(pubName, pub);
  console.log(`${havePair ? "rotated " : "created "}  .secrets/isolation/${privName} + ${pubName}`);
}

// Never rotated by this script: existing `m1:` TOTP ciphertext depends on it.
if (existsSync(path.join(dir, "mfa_encryption_key"))) {
  console.log("kept      .secrets/isolation/mfa_encryption_key");
} else {
  writeSecretFile("mfa_encryption_key", randomBytes(32).toString("base64"));
  console.log("created   .secrets/isolation/mfa_encryption_key");
}

const ownerFiles = ["database_url", "authn_database_url", "finance_database_url", "redis_url", "jwt_access_secret", "app_encryption_key"];
const missing = ownerFiles.filter((n) => !existsSync(path.join(dir, n)));
if (missing.length > 0) {
  console.log("");
  console.log("Owner-supplied (not generated; one line each, mode 0600, non-protected data plane only):");
  for (const n of missing) console.log(`  .secrets/isolation/${n}`);
}
