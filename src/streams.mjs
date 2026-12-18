import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const STREAM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_STREAMS = 256;
const HEADER_TIMEOUT_MS = 20_000;
const MEASURE_CONCURRENCY = 8;

function audioUrl(raw, allowLocalAudio = false) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("URL de audio inválida");
  }
  const host = url.hostname.toLowerCase();
  const local =
    allowLocalAudio && url.protocol === "http:" && host === "127.0.0.1";
  if (
    (!local && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    !(
      local ||
      host === "tidal.com" ||
      host.endsWith(".tidal.com") ||
      host.endsWith(".tidalcdn.com")
    )
  ) {
    throw new Error("Dominio de audio TIDAL no permitido");
  }
  return url.toString();
}

function secretMatches(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

function parseRangeHeader(value) {
  if (value === undefined) return null;
  const raw = String(value).trim();
  if (!raw || raw.includes(",")) {
    const error = new Error("Rango no admitido");
    error.statusCode = 416;
    throw error;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match || (!match[1] && !match[2])) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  if (!match[1]) {
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length <= 0) {
      const error = new Error("Rango sufijo no válido");
      error.statusCode = 416;
      throw error;
    }
    return { kind: "suffix", length };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (
    !Number.isSafeInteger(start) ||
    (end !== null && (!Number.isSafeInteger(end) || end < start))
  ) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  return { kind: "bounded", start, end };
}

class SkipTransform extends Transform {
  constructor(skip) {
    super();
    this.skip = skip;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    this.push(chunk);
    callback();
  }
}

class SliceTransform extends Transform {
  constructor(skip, take) {
    super();
    this.skip = skip;
    this.take = take;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    if (this.take > 0 && chunk.length > 0) {
      const output = chunk.subarray(0, Math.min(this.take, chunk.length));
      this.take -= output.length;
      this.push(output);
    }
    callback();
  }
}

export class StreamRegistry {
  constructor(options) {
    this.client = options.client;
    this.origin = options.origin;
    this.fetch = options.fetch || globalThis.fetch;
    this.now = options.now || Date.now;
    this.ttlMs = options.ttlMs || STREAM_TTL_MS;
    this.maxEntries = options.maxEntries || MAX_STREAMS;
    this.allowLocalAudio = options.allowLocalAudio === true;
    this.records = new Map();
  }

  prune() {
    const now = this.now();
    for (const [id, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(id);
    }
    while (this.records.size >= this.maxEntries) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  async fetchUpstream(url, rangeHeader, signal) {
    let target = audioUrl(url, this.allowLocalAudio);
    for (let redirects = 0; redirects < 4; redirects += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
      let response;
      try {
        response = await this.fetch(target, {
          method: "GET",
          redirect: "manual",
          signal: signal || controller.signal,
          headers: {
            "User-Agent": USER_AGENT,
            "Accept-Encoding": "identity",
            ...(rangeHeader ? { Range: rangeHeader } : {}),
          },
        });
      } finally {
        clearTimeout(timer);
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("Redirección TIDAL sin destino");
      target = audioUrl(new URL(location, target).toString(), this.allowLocalAudio);
    }
    throw new Error("Demasiadas redirecciones TIDAL");
  }

  async measurePart(part) {
    const response = await this.fetchUpstream(part.url, "bytes=0-0");
    let length = 0;
    if (response.status === 206) {
      length = parseContentRange(response.headers.get("content-range"))?.total || 0;
    } else if (response.status === 200) {
      length = Number(response.headers.get("content-length")) || 0;
    }
    await response.body?.cancel().catch(() => {});
    if (!Number.isSafeInteger(length) || length <= 0) {
      throw new Error("No se pudo medir un segmento TIDAL");
    }
    return length;
  }

  async measureParts(parts) {
    const lengths = new Array(parts.length);
    let next = 0;
    const workers = Array.from(
      { length: Math.min(MEASURE_CONCURRENCY, parts.length) },
      async () => {
        while (next < parts.length) {
          const index = next;
          next += 1;
          lengths[index] = await this.measurePart(parts[index]);
        }
      },
    );
    await Promise.all(workers);
    for (let index = 0; index < parts.length; index += 1) {
      parts[index].length = lengths[index];
    }
  }

  async resolve(remoteId, quality) {
    const resolved = await this.client.resolveTrack(remoteId, quality);
    this.prune();
    const parts = (resolved.parts || []).map((url) => ({ url, length: null }));
    if (parts.length === 0) throw new Error("TIDAL no devolvió audio");
    if (parts.length > 1) await this.measureParts(parts);
    const streamId = randomBytes(18).toString("hex");
    const secret = randomBytes(24).toString("hex");
    const record = {
      streamId,
      secret,
      remoteId: String(remoteId),
      trackId: resolved.trackId || String(remoteId),
      quality: quality || null,
      parts,
      mime: resolved.mime,
      bitrate: resolved.bitrate,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
    };
    this.records.set(streamId, record);
    return {
      url: `${this.origin}/v1/audio/${streamId}`,
      headers: { Authorization: `Bearer ${secret}` },
      mime: record.mime,
      bitrate: record.bitrate,
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  get(id, secret) {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.expiresAt <= this.now()) {
      this.records.delete(id);
      return null;
    }
    return secretMatches(secret, record.secret) ? record : null;
  }

  async refresh(record) {
    const refreshed = await this.client.resolveTrack(record.remoteId, record.quality);
    const parts = (refreshed.parts || []).map((url) => ({ url, length: null }));
    if (parts.length === 0) throw new Error("TIDAL no devolvió audio");
    if (parts.length > 1) await this.measureParts(parts);
    record.parts = parts;
    record.mime = refreshed.mime;
    record.bitrate = refreshed.bitrate;
    record.expiresAt = this.now() + this.ttlMs;
  }

  totalForParts(parts) {
    let total = 0;
    for (const part of parts) {
      if (!Number.isSafeInteger(part.length) || part.length <= 0) return 0;
      total += part.length;
    }
    return total;
  }

  async fetchPlayable(record, rangeHeader) {
    const part = record.parts[0];
    let response = await this.fetchUpstream(part.url, rangeHeader);
    if ([401, 403, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      await this.refresh(record);
      response = await this.fetchUpstream(record.parts[0].url, rangeHeader);
    }
    return response;
  }

  async serveSingle(request, response, record) {
    let requested;
    try {
      requested = parseRangeHeader(request.headers.range);
    } catch (error) {
      response.writeHead(error.statusCode || 416, { "Accept-Ranges": "bytes" });
      response.end(error.message);
      return;
    }

    if (request.method === "HEAD") {
      const probe = await this.fetchPlayable(record, "bytes=0-0");
      const total =
        parseContentRange(probe.headers.get("content-range"))?.total ||
        Number(probe.headers.get("content-length")) ||
        0;
      await probe.body?.cancel().catch(() => {});
      if (!Number.isSafeInteger(total) || total <= 0) {
        throw new Error("TIDAL no informó el tamaño");
      }
      response.writeHead(200, {
        "Content-Type": record.mime || "application/octet-stream",
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      });
      response.end();
      return;
    }

    let upstream;
    let total = 0;
    let start = 0;
    let end = 0;
    let upstreamStart = 0;

    if (requested?.kind === "suffix") {
      const probe = await this.fetchPlayable(record, "bytes=0-0");
      total =
        parseContentRange(probe.headers.get("content-range"))?.total ||
        Number(probe.headers.get("content-length")) ||
        0;
      await probe.body?.cancel().catch(() => {});
      if (!Number.isSafeInteger(total) || total <= 0) {
        throw new Error("TIDAL no informó el tamaño");
      }
      start = Math.max(0, total - requested.length);
      end = total - 1;
      upstream = await this.fetchPlayable(record, `bytes=${start}-${end}`);
    } else if (requested?.kind === "bounded") {
      start = requested.start;
      upstream = await this.fetchPlayable(
        record,
        requested.end === null
          ? `bytes=${start}-`
          : `bytes=${start}-${requested.end}`,
      );
    } else {
      upstream = await this.fetchPlayable(record, null);
    }

    if (![200, 206].includes(upstream.status)) {
      await upstream.body?.cancel().catch(() => {});
      throw new Error(`TIDAL CDN respondió ${upstream.status}`);
    }
    const contentRange = parseContentRange(upstream.headers.get("content-range"));
    if (upstream.status === 206) {
      if (!contentRange || contentRange.start > start) {
        await upstream.body?.cancel().catch(() => {});
        throw new Error("TIDAL devolvió un rango inválido");
      }
      total = contentRange.total;
      upstreamStart = contentRange.start;
    } else {
      total = Number(upstream.headers.get("content-length")) || 0;
      upstreamStart = 0;
    }
    if (!Number.isSafeInteger(total) || total <= 0) {
      await upstream.body?.cancel().catch(() => {});
      throw new Error("TIDAL no informó el tamaño");
    }

    if (requested) {
      if (requested.kind === "bounded" && start >= total) {
        await upstream.body?.cancel().catch(() => {});
        response.writeHead(416, { "Content-Range": `bytes */${total}` });
        response.end();
        return;
      }
      if (requested.kind === "bounded") {
        end = requested.end === null ? total - 1 : Math.min(requested.end, total - 1);
      }
    } else {
      start = 0;
      end = total - 1;
    }
    if (end < start) {
      await upstream.body?.cancel().catch(() => {});
      response.writeHead(416, { "Content-Range": `bytes */${total}` });
      response.end();
      return;
    }

    const headers = {
      "Content-Type": record.mime || "application/octet-stream",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (requested) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    response.writeHead(requested ? 206 : 200, headers);
    if (!upstream.body) {
      response.end();
      return;
    }
    let stream = Readable.fromWeb(upstream.body);
    if (start > upstreamStart) stream = stream.pipe(new SkipTransform(start - upstreamStart));
    stream = stream.pipe(new SliceTransform(0, end - start + 1));
    await pipeline(stream, response);
  }

  async fetchPartRange(record, index, start, end) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const part = record.parts[index];
      const response = await this.fetchUpstream(part.url, `bytes=${start}-${end}`);
      if (response.status === 206) return response;
      if ([401, 403, 410].includes(response.status) && attempt === 0) {
        await response.body?.cancel().catch(() => {});
        const previousLength = record.parts.length;
        await this.refresh(record);
        if (record.parts.length !== previousLength) {
          throw new Error("Los segmentos TIDAL cambiaron durante la reproducción");
        }
        continue;
      }
      return response;
    }
    throw new Error("No se pudo obtener el segmento TIDAL");
  }

  async serveMulti(request, response, record) {
    const total = this.totalForParts(record.parts);
    if (total <= 0) throw new Error("Segmentos TIDAL sin tamaño");
    let requested;
    try {
      requested = parseRangeHeader(request.headers.range);
    } catch (error) {
      response.writeHead(error.statusCode || 416, { "Accept-Ranges": "bytes" });
      response.end(error.message);
      return;
    }
    let start = 0;
    let end = total - 1;
    if (requested?.kind === "suffix") {
      start = Math.max(0, total - requested.length);
    } else if (requested?.kind === "bounded") {
      start = requested.start;
      end = requested.end === null ? total - 1 : Math.min(requested.end, total - 1);
    }
    if (!Number.isSafeInteger(start) || start < 0 || start >= total || end < start) {
      response.writeHead(416, { "Content-Range": `bytes */${total}` });
      response.end();
      return;
    }
    const headers = {
      "Content-Type": record.mime || "application/octet-stream",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (requested) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    response.writeHead(requested ? 206 : 200, headers);
    if (request.method === "HEAD") {
      response.end();
      return;
    }

    let offset = 0;
    for (let index = 0; index < record.parts.length; index += 1) {
      const part = record.parts[index];
      const partStart = offset;
      const partEnd = offset + part.length - 1;
      offset += part.length;
      if (partEnd < start || partStart > end) continue;
      const from = Math.max(start, partStart) - partStart;
      const to = Math.min(end, partEnd) - partStart;
      const upstream = await this.fetchPartRange(record, index, from, to);
      if (upstream.status !== 206 || !upstream.body) {
        await upstream.body?.cancel().catch(() => {});
        throw new Error(`TIDAL devolvió HTTP ${upstream.status}`);
      }
      for await (const chunk of Readable.fromWeb(upstream.body)) {
        if (!response.write(chunk)) await once(response, "drain");
      }
    }
    response.end();
  }

  async serve(request, response, record) {
    if (record.parts.length === 1) {
      await this.serveSingle(request, response, record);
      return;
    }
    await this.serveMulti(request, response, record);
  }
}

export const tidalStreamHelpers = {
  parseContentRange,
  parseRangeHeader,
};
