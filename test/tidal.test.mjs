import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureDataDir, saveAuth } from "../src/config.mjs";
import { StreamRegistry } from "../src/streams.mjs";
import { TidalClient, mapAlbum, mapPlaylist, mapTrack } from "../src/tidal.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function pattern(length, seed) {
  const out = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index * 17 + seed) & 0xff;
  }
  return out;
}

test("maps TIDAL catalog objects to Ciacco items", () => {
  assert.deepEqual(
    mapTrack(
      {
        id: 1550546,
        title: "One More Time",
        duration: 320,
        audioQuality: "LOSSLESS",
        artists: [{ name: "Daft Punk" }],
        album: { title: "Discovery", cover: "a-b-c-d-e" },
      },
    ),
    {
      kind: "track",
      remoteId: "1550546",
      title: "One More Time",
      artists: ["Daft Punk"],
      album: "Discovery",
      durationMs: 320000,
      lossless: true,
      artworkUrl: "https://resources.tidal.com/images/a/b/c/d/e/640x640.jpg",
    },
  );
  assert.equal(
    mapAlbum({
      id: 20115556,
      title: "Random Access Memories",
      artists: [{ name: "Daft Punk" }],
      releaseDate: "2013-05-17",
    }).year,
    2013,
  );
  assert.equal(
    mapPlaylist({
      uuid: "edf3b7d2-cb42-41d7-93c0-afa2a395521b",
      title: "Top Hits",
      numberOfTracks: 100,
    }).trackCount,
    100,
  );
});

test("device OAuth saves tokens and reports connected after polling", async (context) => {
  let clock = 1_700_000_000_000;
  const dataDir = ensureDataDir(
    fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-tidal-auth-")),
  );
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const client = new TidalClient({
    dataDir,
    now: () => clock,
    credentials: { clientId: "client", clientSecret: "secret" },
    fetch: async (input, init = {}) => {
      calls.push({ url: String(input), method: init.method, body: String(init.body || "") });
      if (String(input).includes("device_authorization")) {
        return json({
          deviceCode: "device-code",
          userCode: "ABCD-EFGH",
          verificationUriComplete: "link.tidal.com/ABCD-EFGH",
          expiresIn: 300,
          interval: 5,
        });
      }
      if (String(input).includes("oauth2/token")) {
        return json({
          access_token: "user-access",
          refresh_token: "user-refresh",
          expires_in: 3600,
          user_id: 42,
          user: { countryCode: "PE" },
        });
      }
      throw new Error(`URL inesperada: ${input}`);
    },
  });
  const started = await client.beginDeviceAuth();
  assert.equal(started.state, "pending");
  assert.equal(started.userCode, "ABCD-EFGH");
  assert.equal(started.verificationUrl, "https://link.tidal.com/ABCD-EFGH");
  assert.equal((await client.authStatus()).state, "pending");
  clock += 6_000;
  const connected = await client.authStatus();
  assert.equal(connected.authenticated, true);
  assert.equal(connected.state, "connected");
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8"));
  assert.equal(saved.token, "user-access");
  assert.equal(saved.countryCode, "PE");
  assert.equal(saved.userId, "42");
});

test("resolveTrack parses a BTS FLAC manifest and uses the user token", async (context) => {
  const dataDir = ensureDataDir(
    fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-tidal-resolve-")),
  );
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  saveAuth(dataDir, {
    token: "user-token",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
    userId: "42",
    countryCode: "US",
  });
  const manifest = Buffer.from(
    JSON.stringify({
      mimeType: "audio/flac",
      codecs: "flac",
      encryptionType: "NONE",
      urls: ["https://sp.example.tidal.com/track.flac"],
    }),
  ).toString("base64");
  const client = new TidalClient({
    dataDir,
    credentials: { clientId: "client", clientSecret: "secret" },
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/playbackinfopostpaywall")) {
        assert.equal(init.headers.Authorization, "Bearer user-token");
        assert.equal(url.searchParams.get("audioquality"), "LOSSLESS");
        return json({
          manifestMimeType: "application/vnd.tidal.bts",
          manifest,
          audioQuality: "LOSSLESS",
        });
      }
      throw new Error(`URL inesperada: ${input}`);
    },
  });
  const resolved = await client.resolveTrack("1550546", "lossless");
  assert.equal(resolved.mime, "audio/flac");
  assert.equal(resolved.bitrate, 1411);
  assert.deepEqual(resolved.parts, ["https://sp.example.tidal.com/track.flac"]);
});

test("multi-part TIDAL stream supports range seeks across segment boundaries", async (context) => {
  const firstPart = pattern(6144, 3);
  const secondPart = pattern(5000, 11);
  const full = Buffer.concat([firstPart, secondPart]);
  const upstream = http.createServer((request, response) => {
    const part = request.url === "/part2" ? secondPart : firstPart;
    const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || "");
    let start = 0;
    let end = part.length - 1;
    if (match) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), end) : end;
    }
    const headers = {
      "Content-Type": "audio/flac",
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
    };
    if (match) headers["Content-Range"] = `bytes ${start}-${end}/${part.length}`;
    response.writeHead(match ? 206 : 200, headers);
    response.end(part.subarray(start, end + 1));
  });
  await listen(upstream);
  context.after(() => close(upstream));
  const { port } = upstream.address();
  const client = {
    async resolveTrack() {
      return {
        trackId: "1550546",
        parts: [
          `http://127.0.0.1:${port}/part1`,
          `http://127.0.0.1:${port}/part2`,
        ],
        mime: "audio/flac",
        bitrate: 1411,
      };
    },
  };
  const origin = "http://127.0.0.1:7398";
  const registry = new StreamRegistry({
    client,
    origin,
    allowLocalAudio: true,
  });
  const resolved = await registry.resolve("1550546", "lossless");
  assert.equal(resolved.mime, "audio/flac");
  const record = registry.get(
    new URL(resolved.url).pathname.split("/").at(-1),
    resolved.headers.Authorization.slice("Bearer ".length),
  );
  assert.equal(record.parts.reduce((total, part) => total + part.length, 0), full.length);

  async function requestAudio(headers = {}) {
    const server = http.createServer(async (request, response) => {
      const rawUrl = new URL(request.url, origin);
      if (rawUrl.pathname.startsWith("/v1/audio/")) {
        const id = rawUrl.pathname.split("/").at(-1);
        const selected = registry.get(
          id,
          String(request.headers.authorization || "").replace(/^Bearer\s+/i, ""),
        );
        await registry.serve(request, response, selected);
      }
    });
    await listen(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(
      resolved.url.replace(origin, base),
      { headers: { Authorization: resolved.headers.Authorization, ...headers } },
    );
    const body = Buffer.from(await response.arrayBuffer());
    await close(server);
    return { status: response.status, headers: response.headers, body };
  }

  const crossing = await requestAudio({ Range: "bytes=6000-7000" });
  assert.equal(crossing.status, 206);
  assert.equal(crossing.headers.get("content-range"), `bytes 6000-7000/${full.length}`);
  assert.deepEqual(crossing.body, full.subarray(6000, 7001));

  const head = await requestAudio({ Range: "bytes=0-" });
  assert.equal(head.status, 206);
  assert.deepEqual(head.body, full);
});
