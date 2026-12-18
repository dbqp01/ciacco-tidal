import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "tidal";
export const DEFAULT_ORIGIN = "http://127.0.0.1:7398";
const MAX_CONFIG_BYTES = 32 * 1024;
const DEFAULT_AUTH_B64 =
  "NE4zbjZRMXg5NUxMNUs3cDtvS09YZkpXMzcxY1g2eGFaMFB5aGdHTkJkTkxsQlpkNEFLS1lvdWdNamlrPQ==";

export function pluginDataDir(env = process.env, platform = process.platform) {
  const tokenRoot = env.CIACCO_PLUGIN_TOKEN_DIR?.trim();
  if (tokenRoot) return path.join(tokenRoot, PLUGIN_ID);
  const pluginData = env.CIACCO_PLUGIN_DATA_DIR?.trim();
  if (pluginData) return pluginData;
  if (platform === "win32") {
    const roaming = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim();
    if (!roaming) throw new Error("APPDATA no está definido");
    return path.join(roaming, "Ciacco", "plugins", PLUGIN_ID);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".local", "share");
  return path.join(base, "ciacco", "plugins", PLUGIN_ID);
}

export function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return dataDir;
}

function writePrivateAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, filePath);
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function readSmallJson(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function validCredential(value, origin) {
  return (
    value &&
    value.pluginId === PLUGIN_ID &&
    value.origin === origin &&
    typeof value.token === "string" &&
    /^tdp_[a-f0-9]{64}$/.test(value.token)
  );
}

export function loadOrCreateSidecarToken(dataDir, origin) {
  const filePath = path.join(dataDir, "sidecar.json");
  const existing = readSmallJson(filePath);
  if (validCredential(existing, origin)) return existing.token;
  const token = `tdp_${randomBytes(32).toString("hex")}`;
  ensureDataDir(dataDir);
  writePrivateAtomic(
    filePath,
    `${JSON.stringify({ pluginId: PLUGIN_ID, origin, token }, null, 2)}\n`,
  );
  return token;
}

export function loadAuth(dataDir) {
  const stored = readSmallJson(path.join(dataDir, "auth.json"));
  if (!stored || typeof stored !== "object") return {};
  return {
    token: typeof stored.token === "string" ? stored.token : "",
    refreshToken:
      typeof stored.refreshToken === "string" ? stored.refreshToken : "",
    expiresAt: Number.isFinite(stored.expiresAt) ? stored.expiresAt : 0,
    userId: typeof stored.userId === "string" ? stored.userId : "",
    countryCode:
      typeof stored.countryCode === "string" && /^[A-Z]{2}$/.test(stored.countryCode)
        ? stored.countryCode
        : "",
  };
}

export function saveAuth(dataDir, auth) {
  ensureDataDir(dataDir);
  writePrivateAtomic(
    path.join(dataDir, "auth.json"),
    `${JSON.stringify(auth, null, 2)}\n`,
  );
}

export function clearAuth(dataDir) {
  const filePath = path.join(dataDir, "auth.json");
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

export function clientCredentials(env = process.env) {
  if (env.TIDAL_CLIENT_ID && env.TIDAL_CLIENT_SECRET) {
    return {
      clientId: env.TIDAL_CLIENT_ID.trim(),
      clientSecret: env.TIDAL_CLIENT_SECRET.trim(),
    };
  }
  const override = env.TIDDL_AUTH?.trim();
  if (override && override.includes(";")) {
    const [clientId, clientSecret] = override.split(";", 2);
    if (clientId && clientSecret) return { clientId, clientSecret };
  }
  const [clientId, clientSecret] = Buffer.from(DEFAULT_AUTH_B64, "base64")
    .toString("utf8")
    .split(";", 2);
  return { clientId, clientSecret };
}
