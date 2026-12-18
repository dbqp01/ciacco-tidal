import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_ORIGIN,
  ensureDataDir,
  loadOrCreateSidecarToken,
  pluginDataDir,
} from "./config.mjs";
import { StreamRegistry } from "./streams.mjs";
import { TidalClient, TidalError } from "./tidal.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

function methodNotAllowed(response, allowed) {
  response.setHeader("Allow", allowed);
  sendError(response, 405, "method_not_allowed", "Método no permitido");
}

function bearer(request) {
  const raw = request.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

function tokenMatches(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJsonBody(request) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new TidalError(415, "unsupported_media_type", "Se requiere application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new TidalError(413, "payload_too_large", "El cuerpo es demasiado grande");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new TidalError(400, "invalid_json", "El cuerpo JSON no es válido");
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new TidalError(400, "invalid_url", "Identificador de ruta inválido");
  }
}

function pageFrom(searchParams) {
  const raw = searchParams.get("page");
  return raw === null || raw === "" ? 0 : raw;
}

export function createPluginServer(options = {}) {
  const origin = options.origin || DEFAULT_ORIGIN;
  const dataDir = options.dataDir || ensureDataDir(pluginDataDir());
  const sidecarToken =
    options.sidecarToken || loadOrCreateSidecarToken(dataDir, origin);
  const client =
    options.client || new TidalClient({ dataDir, env: options.env });
  const registry =
    options.registry ||
    new StreamRegistry({
      client,
      origin,
      fetch: options.fetch,
      allowLocalAudio: options.allowLocalAudio,
    });
  const expectedHost = new URL(origin).host;

  return createHttpServer(async (request, response) => {
    try {
      if (request.headers.host !== expectedHost) {
        sendError(response, 403, "invalid_host", "Host no permitido");
        return;
      }
      const url = new URL(request.url || "/", origin);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeSegment);
      if (segments[0] !== "v1") {
        sendError(response, 404, "not_found", "Ruta no encontrada");
        return;
      }
      const method = request.method || "GET";
      const route = segments.slice(1);
      if (route.length === 1 && route[0] === "health") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const status = await client.authStatus();
        sendJson(response, 200, { status: status.authenticated ? "ok" : "degraded" });
        return;
      }
      if (!tokenMatches(bearer(request), sidecarToken)) {
        sendError(response, 401, "invalid_token", "Credencial del sidecar inválida");
        return;
      }

      if (route.length === 1 && route[0] === "home") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getHome());
        return;
      }
      if (route.length === 1 && route[0] === "search") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await client.search(
            url.searchParams.get("q"),
            url.searchParams.get("kind") || "all",
            pageFrom(url.searchParams),
          ),
        );
        return;
      }
      if (route.length === 2 && route[0] === "streams" && route[1] === "resolve") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        const body = await readJsonBody(request);
        const remoteId =
          typeof body.remoteId === "string" || typeof body.remoteId === "number"
            ? String(body.remoteId)
            : "";
        const quality = typeof body.quality === "string" ? body.quality : null;
        sendJson(response, 200, await registry.resolve(remoteId, quality));
        return;
      }
      if (route.length === 2 && route[0] === "albums") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getAlbum(route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "playlists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getPlaylist(route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "artists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getArtist(route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "related") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getRelated(route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "lyrics") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getLyrics(route[1]));
        return;
      }
      if (route.length === 3 && route[0] === "radio") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await client.getRadio(route[1], route[2], pageFrom(url.searchParams)),
        );
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "status") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.authStatus());
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "device") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        sendJson(response, 200, await client.beginDeviceAuth());
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "logout") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        sendJson(response, 200, await client.logoutAuth());
        return;
      }
      if (route.length === 2 && route[0] === "audio") {
        if (method !== "GET" && method !== "HEAD") {
          return methodNotAllowed(response, "GET, HEAD");
        }
        const record = registry.get(route[1], bearer(request) || "");
        if (!record) {
          sendError(response, 401, "invalid_stream", "Enlace de audio inválido o caducado");
          return;
        }
        try {
          await registry.serve(request, response, record);
        } catch (error) {
          if (!response.headersSent) {
            sendError(
              response,
              error.statusCode || 502,
              "audio_proxy_error",
              "No se pudo reproducir el audio de TIDAL",
            );
          } else {
            response.destroy();
          }
        }
        return;
      }
      sendError(response, 404, "not_found", "Ruta no encontrada");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof TidalError) {
        sendError(response, error.status, error.code, error.message);
        return;
      }
      sendError(response, 500, "internal_error", "No se pudo completar la operación en TIDAL");
    }
  });
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isEntryPoint()) {
  const origin = DEFAULT_ORIGIN;
  const dataDir = ensureDataDir(pluginDataDir());
  const sidecarToken = loadOrCreateSidecarToken(dataDir, origin);
  const server = createPluginServer({ origin, dataDir, sidecarToken });
  const port = new URL(origin).port;
  server.on("error", (error) => {
    console.error(`No se pudo iniciar el plugin TIDAL: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(Number(port), "127.0.0.1", () => {
    console.log(`Plugin TIDAL escuchando en ${origin}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
