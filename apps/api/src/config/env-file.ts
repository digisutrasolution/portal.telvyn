import { config as loadDotenv } from "dotenv";

/**
 * Explicit, per-service environment file for LOCAL DEVELOPMENT only (ADR-0025
 * I2). Entry points no longer auto-load a shared `apps/api/.env`: a developer
 * opts in with `TELVYN_ENV_FILE=<path to that service's own file>`. Existing
 * variables are never overridden. Refused under NODE_ENV=production (containers
 * receive secrets as `<NAME>_FILE` mounts).
 */
export function loadServiceEnvFile(): void {
  const file = process.env.TELVYN_ENV_FILE;
  if (!file) return;
  if (process.env.NODE_ENV === "production") {
    throw new Error("TELVYN_ENV_FILE is a local-development option and is refused in production");
  }
  const result = loadDotenv({ path: file, override: false });
  if (result.error) throw new Error("TELVYN_ENV_FILE could not be read");
  // The file itself must not switch the process into production (checked again after loading).
  if (process.env.NODE_ENV === "production") {
    throw new Error("TELVYN_ENV_FILE is a local-development option and is refused in production");
  }
}
