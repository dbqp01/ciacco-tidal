import {
  clearAuth,
  clientCredentials,
  loadAuth,
  saveAuth,
} from "./config.mjs";

const AUTH_BASE = "https://auth.tidal.com/v1/oauth2";
const API_BASE = "https://api.tidal.com/v1";
const SCOPE = "r_usr+w_usr+w_sub";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const PAGE_SIZE = 25;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

export class TidalError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "TidalError";
    this.status = status;
    this.code = code;
  }
}

function invalid(message) {
  return new TidalError(400, "invalid_argument", message);
}

function authRequired(
  message = "Conecta una cuenta TIDAL con suscripción activa para reproducir; FLAC requiere un plan lossless.",
) {
  return new TidalError(401, "auth_required", message);
}

function requireId(value, kind = "recurso") {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw invalid(`El identificador de ${kind} no es válido`);
  }
  return id;
}

function normalizePage(value) {
  const page = Number(value ?? 0);
  if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) {
    throw invalid("La página debe ser un entero no negativo");
  }
  return page;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function unwrapItem(value) {
  return value && typeof value === "object" && value.item && typeof value.item === "object"
    ? value.item
    : value;
}

function imageUrl(value) {
  const id = text(value);
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return undefined;
  return `https://resources.tidal.com/images/${id.replaceAll("-", "/")}/640x640.jpg`;
}

function artistsOf(item) {
  const source = Array.isArray(item?.artists)
    ? item.artists
    : [item?.artist];
  return [
    ...new Set(
      source
        .map((artist) => text(artist?.name))
        .filter(Boolean),
    ),
  ];
}

function yearOf(value) {
  const match = /^(\d{4})/.exec(text(value));
  return match ? Number(match[1]) : undefined;
}

export function mapTrack(track, albumContext) {
  const id = String(track?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const album = track.album || albumContext;
  const mapped = {
    kind: "track",
    remoteId: id,
    title: text(track.title),
    artists: artistsOf(track),
    album: text(album?.title),
    durationMs: Math.max(0, Number(track.duration || 0) * 1000),
    lossless: /LOSSLESS/.test(text(track.audioQuality)),
  };
  const artwork = imageUrl(album?.cover) || imageUrl(track.cover);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapAlbum(album) {
  const id = String(album?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const mapped = {
    kind: "album",
    remoteId: id,
    title: text(album.title),
    artists: artistsOf(album),
  };
  const year = yearOf(album.releaseDate);
  if (year) mapped.year = year;
  const artwork = imageUrl(album.cover);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapArtist(artist) {
  const id = String(artist?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const mapped = {
    kind: "artist",
    remoteId: id,
    name: text(artist.name),
  };
  const artwork = imageUrl(artist.picture);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapPlaylist(playlist) {
  const id = String(playlist?.uuid ?? playlist?.id ?? "").trim();
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return null;
  const mapped = {
    kind: "playlist",
    remoteId: id,
    title: text(playlist.title),
  };
  const count = Number(playlist.numberOfTracks);
  if (Number.isFinite(count) && count >= 0) mapped.trackCount = count;
  const artwork = imageUrl(playlist.image) || imageUrl(playlist.squareImage);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

function requireTidalUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TidalError(502, "invalid_upstream", "TIDAL devolvió una URL inválida");
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !(
      host.endsWith(".tidal.com") ||
      host === "tidal.com" ||
      host.endsWith(".tidalcdn.com")
    )
  ) {
    throw new TidalError(502, "invalid_upstream", "TIDAL devolvió una URL no permitida");
  }
  return url;
}

function parseDashManifest(xml) {
  const template = /<SegmentTemplate\b([^>]+)>/i.exec(xml);
  if (!template) throw new Error("SegmentTemplate ausente");
  const attributes = template[1];
  const initialization = /\binitialization="([^"]+)"/i.exec(attributes)?.[1];
  const media = /\bmedia="([^"]+)"/i.exec(attributes)?.[1];
  if (!media) throw new Error("SegmentTemplate.media ausente");
  let segments = 0;
  for (const match of xml.matchAll(/<S\b([^>]*)\/?>/gi)) {
    segments += 1;
    const repeat = /\br="(\d+)"/i.exec(match[1])?.[1];
    if (repeat) segments += Number(repeat);
  }
  if (!Number.isSafeInteger(segments) || segments <= 0) {
    throw new Error("SegmentTimeline vacío");
  }
  const parts = [];
  if (initialization) parts.push(initialization);
  for (let number = 1; number <= segments; number += 1) {
    parts.push(media.replaceAll("$Number$", String(number)));
  }
  return parts;
}

function bitrateForQuality(quality) {
  if (quality === "LOSSLESS" || quality === "HI_RES_LOSSLESS") return 1411;
  if (quality === "HIGH") return 320;
  return 96;
}

function formBody(values) {
  return new URLSearchParams(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null),
  );
}

export class TidalClient {
  constructor(options = {}) {
    this.fetch = options.fetch || globalThis.fetch;
    this.now = options.now || Date.now;
    this.dataDir = options.dataDir;
    this.env = options.env || process.env;
    this.credentials = options.credentials || clientCredentials(this.env);
    this.appTokenCache = null;
    this.pendingAuth = null;
    this.userRefresh = null;
  }

  basicAuth() {
    return `Basic ${Buffer.from(
      `${this.credentials.clientId}:${this.credentials.clientSecret}`,
    ).toString("base64")}`;
  }

  async readJson(response, maxBytes = MAX_JSON_BYTES) {
    const rawLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(rawLength) && rawLength > maxBytes) {
      await response.body?.cancel();
      throw new TidalError(502, "response_too_large", "Respuesta de TIDAL demasiado grande");
    }
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new TidalError(502, "response_too_large", "Respuesta de TIDAL demasiado grande");
    }
    try {
      return body ? JSON.parse(body) : {};
    } catch {
      throw new TidalError(502, "invalid_json", "TIDAL devolvió JSON inválido");
    }
  }

  async requestToken(values) {
    const response = await this.fetch(`${AUTH_BASE}/token`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: this.basicAuth(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: formBody({
        client_id: this.credentials.clientId,
        scope: SCOPE,
        ...values,
      }),
    });
    const payload = await this.readJson(response, 512 * 1024);
    return { status: response.status, ok: response.ok, payload };
  }

  async appToken() {
    if (this.appTokenCache && this.appTokenCache.expiresAt > this.now() + 60_000) {
      return this.appTokenCache.token;
    }
    const result = await this.requestToken({ grant_type: "client_credentials" });
    if (!result.ok || !result.payload?.access_token) {
      throw new TidalError(502, "auth_failed", "No se pudo obtener el token de catálogo TIDAL");
    }
    this.appTokenCache = {
      token: result.payload.access_token,
      expiresAt: this.now() + Number(result.payload.expires_in || 3600) * 1000,
    };
    return this.appTokenCache.token;
  }

  countryCode() {
    return (
      loadAuth(this.dataDir).countryCode ||
      text(this.env.TIDAL_COUNTRY_CODE).toUpperCase() ||
      "US"
    );
  }

  async refreshUserAuth(force = false) {
    if (this.userRefresh) return this.userRefresh;
    const auth = loadAuth(this.dataDir);
    if (!auth.token) return null;
    if (!force && auth.expiresAt > this.now() + 60_000) return auth;
    if (!auth.refreshToken) {
      if (auth.expiresAt <= this.now()) {
        throw authRequired("La sesión TIDAL caducó. Vuelve a conectar la cuenta.");
      }
      return auth;
    }
    this.userRefresh = (async () => {
      const result = await this.requestToken({
        grant_type: "refresh_token",
        refresh_token: auth.refreshToken,
      });
      if (!result.ok || !result.payload?.access_token) {
        throw authRequired("La sesión TIDAL caducó. Vuelve a conectar la cuenta.");
      }
      const next = {
        token: result.payload.access_token,
        refreshToken: result.payload.refresh_token || auth.refreshToken,
        expiresAt: this.now() + Number(result.payload.expires_in || 3600) * 1000,
        userId: String(
          result.payload.user_id ??
            result.payload.userId ??
            result.payload.user?.id ??
            auth.userId ??
            "",
        ),
        countryCode:
          text(result.payload.user?.countryCode ?? result.payload.countryCode).toUpperCase() ||
          auth.countryCode ||
          this.countryCode(),
      };
      saveAuth(this.dataDir, next);
      return next;
    })().finally(() => {
      this.userRefresh = null;
    });
    return this.userRefresh;
  }

  async requireUserAuth() {
    const auth = await this.refreshUserAuth(false);
    if (!auth?.token) throw authRequired();
    return auth;
  }

  async apiRequest(path, options = {}) {
    const authKind = options.auth || "app";
    let token =
      authKind === "user"
        ? (await this.requireUserAuth()).token
        : await this.appToken();
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.params || {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    if (!params.has("countryCode")) params.set("countryCode", this.countryCode());

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const url = `${API_BASE}/${String(path).replace(/^\/+/, "")}?${params}`;
      const response = await this.fetch(url, {
        method: options.method || "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        if (authKind === "user") {
          token = (await this.refreshUserAuth(true)).token;
        } else {
          this.appTokenCache = null;
          token = await this.appToken();
        }
        continue;
      }
      const payload = await this.readJson(response);
      if (response.status === 429) {
        throw new TidalError(429, "rate_limited", "TIDAL limitó las peticiones");
      }
      if (response.status === 404) {
        throw new TidalError(404, "not_available", "El recurso no está disponible en TIDAL");
      }
      if (!response.ok) {
        throw new TidalError(
          502,
          "upstream_error",
          `TIDAL respondió HTTP ${response.status}`,
        );
      }
      return payload;
    }
    throw authRequired();
  }

  async beginDeviceAuth() {
    const response = await this.fetch(`${AUTH_BASE}/device_authorization`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: formBody({ client_id: this.credentials.clientId, scope: SCOPE }),
    });
    const payload = await this.readJson(response, 512 * 1024);
    if (!response.ok || !payload?.deviceCode) {
      throw new TidalError(502, "auth_failed", "TIDAL no inició el flujo de dispositivo");
    }
    const verificationRaw =
      payload.verificationUriComplete ||
      payload.verificationUri ||
      payload.verification_url ||
      "";
    const verificationUrl = /^https:\/\//i.test(verificationRaw)
      ? verificationRaw
      : `https://${verificationRaw}`;
    const expiresIn = Number(payload.expiresIn ?? payload.expires_in ?? 300);
    const interval = Math.max(2, Number(payload.interval ?? 5));
    this.pendingAuth = {
      deviceCode: payload.deviceCode,
      userCode: payload.userCode,
      verificationUrl,
      expiresAt: this.now() + expiresIn * 1000,
      nextPollAt: this.now() + interval * 1000,
      interval,
    };
    return {
      authenticated: false,
      libraryImportAvailable: false,
      method: "oauth",
      state: "pending",
      verificationUrl,
      userCode: payload.userCode,
      expiresIn,
    };
  }

  async pollDeviceAuth() {
    const pending = this.pendingAuth;
    if (!pending) return null;
    if (pending.expiresAt <= this.now()) {
      this.pendingAuth = null;
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "oauth",
        state: "failed",
        error: "El código de acceso TIDAL caducó. Pulsa Conectar cuenta de nuevo.",
      };
    }
    if (pending.nextPollAt > this.now()) {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "oauth",
        state: "pending",
        verificationUrl: pending.verificationUrl,
        userCode: pending.userCode,
        expiresIn: Math.max(0, Math.ceil((pending.expiresAt - this.now()) / 1000)),
      };
    }
    pending.nextPollAt = this.now() + pending.interval * 1000;
    const result = await this.requestToken({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: pending.deviceCode,
    });
    if (result.ok && result.payload?.access_token) {
      const auth = {
        token: result.payload.access_token,
        refreshToken: result.payload.refresh_token || "",
        expiresAt: this.now() + Number(result.payload.expires_in || 3600) * 1000,
        userId: String(
          result.payload.user_id ??
            result.payload.userId ??
            result.payload.user?.id ??
            "",
        ),
        countryCode: (
          result.payload.user?.countryCode ||
          result.payload.countryCode ||
          this.countryCode()
        ).toUpperCase(),
      };
      saveAuth(this.dataDir, auth);
      this.pendingAuth = null;
      return {
        authenticated: true,
        libraryImportAvailable: false,
        method: "oauth",
        state: "connected",
      };
    }
    const code = text(result.payload?.error);
    if (code === "authorization_pending" || code === "slow_down") {
      if (code === "slow_down") pending.interval = Math.min(30, pending.interval + 5);
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "oauth",
        state: "pending",
        verificationUrl: pending.verificationUrl,
        userCode: pending.userCode,
        expiresIn: Math.max(0, Math.ceil((pending.expiresAt - this.now()) / 1000)),
      };
    }
    this.pendingAuth = null;
    return {
      authenticated: false,
      libraryImportAvailable: false,
      method: "oauth",
      state: "failed",
      error: "TIDAL rechazó la autorización. Inténtalo de nuevo.",
    };
  }

  async authStatus() {
    const auth = loadAuth(this.dataDir);
    if (!auth.token && !this.pendingAuth) {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "oauth",
        state: "idle",
        error: "Conecta una cuenta TIDAL con suscripción activa para reproducir; FLAC requiere un plan HiFi/Plus o equivalente.",
      };
    }
    if (!auth.token && this.pendingAuth) {
      try {
        return await this.pollDeviceAuth();
      } catch {
        return {
          authenticated: false,
          libraryImportAvailable: false,
          method: "oauth",
          state: "failed",
          error: "No se pudo comprobar la autorización TIDAL.",
        };
      }
    }
    try {
      await this.refreshUserAuth(false);
      return {
        authenticated: true,
        libraryImportAvailable: false,
        method: "oauth",
        state: "connected",
      };
    } catch {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "oauth",
        state: "failed",
        error: "La sesión TIDAL caducó. Vuelve a conectar la cuenta.",
      };
    }
  }

  async logoutAuth() {
    const auth = loadAuth(this.dataDir);
    if (auth.token) {
      try {
        await this.fetch(`${API_BASE}/logout`, {
          method: "POST",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${auth.token}`, "User-Agent": USER_AGENT },
        });
      } catch {}
    }
    this.pendingAuth = null;
    clearAuth(this.dataDir);
    return {
      authenticated: false,
      libraryImportAvailable: false,
      method: "oauth",
      state: "idle",
    };
  }

  async search(queryValue, kindValue, pageValue) {
    const query = String(queryValue || "").trim();
    if (!query) throw invalid("La consulta no puede estar vacía");
    if (query.length > 256) throw invalid("La consulta es demasiado larga");
    const kind = String(kindValue || "all").toLowerCase();
    if (!["all", "track", "album", "artist", "playlist"].includes(kind)) {
      throw invalid("Tipo de búsqueda TIDAL no válido");
    }
    const page = normalizePage(pageValue);
    const offset = page * PAGE_SIZE;
    const data = await this.apiRequest("search", {
      params: {
        query,
        limit: PAGE_SIZE,
        offset,
        types: "tracks,albums,artists,playlists",
      },
    });
    const items = [];
    let hasMore = false;
    const groups = [
      ["track", data?.tracks, mapTrack],
      ["album", data?.albums, mapAlbum],
      ["artist", data?.artists, mapArtist],
      ["playlist", data?.playlists, mapPlaylist],
    ];
    for (const [groupKind, group, mapper] of groups) {
      if (kind !== "all" && kind !== groupKind) continue;
      const rows = Array.isArray(group?.items) ? group.items : [];
      items.push(...rows.map((row) => mapper(row)).filter(Boolean));
      if (Number(group?.totalNumberOfItems || 0) > offset + PAGE_SIZE) hasMore = true;
    }
    return hasMore ? { items, nextPage: page + 1 } : { items };
  }

  async getHome() {
    const data = await this.apiRequest("pages/home", {
      params: { deviceType: "DESKTOP" },
    });
    const shelves = [];
    for (const row of Array.isArray(data?.rows) ? data.rows : []) {
      for (const module of Array.isArray(row?.modules) ? row.modules : []) {
        const rows = Array.isArray(module?.pagedList?.items)
          ? module.pagedList.items
          : [];
        let items = [];
        if (module.type === "TRACK_LIST") {
          items = rows.map((item) => mapTrack(item)).filter(Boolean);
        } else if (module.type === "ALBUM_LIST") {
          items = rows.map((item) => mapAlbum(item)).filter(Boolean);
        } else if (module.type === "PLAYLIST_LIST") {
          items = rows.map((item) => mapPlaylist(item)).filter(Boolean);
        } else if (module.type === "ARTIST_LIST") {
          items = rows.map((item) => mapArtist(item)).filter(Boolean);
        }
        if (items.length === 0) continue;
        shelves.push({
          id: `tidal-${module.id || shelves.length}`,
          title: text(module.title) || "TIDAL",
          subtitle: text(module.description),
          items: items.slice(0, 24),
        });
      }
    }
    return { shelves };
  }

  async fetchPages(path, params, maxPages, maxItems) {
    const items = [];
    let offset = 0;
    let incomplete = false;
    for (let page = 0; page < maxPages && items.length < maxItems; page += 1) {
      const data = await this.apiRequest(path, {
        params: { ...params, limit: 100, offset },
      });
      const rows = Array.isArray(data?.items)
        ? data.items.map(unwrapItem)
        : [];
      items.push(...rows);
      offset += rows.length;
      const total = Number(data?.totalNumberOfItems ?? items.length);
      if (rows.length === 0 || offset >= total) break;
      if (page + 1 >= maxPages) incomplete = true;
    }
    return { items: items.slice(0, maxItems), incomplete };
  }

  async getAlbum(remoteId) {
    const id = requireId(remoteId, "álbum");
    const album = await this.apiRequest(`albums/${id}`);
    const result = await this.fetchPages(`albums/${id}/items`, {}, 10, 1000);
    return {
      album: mapAlbum(album),
      tracks: result.items.map((track) => mapTrack(track, album)).filter(Boolean),
    };
  }

  async getPlaylist(remoteId) {
    const id = requireId(remoteId, "lista");
    const playlist = await this.apiRequest(`playlists/${id}`);
    const result = await this.fetchPages(`playlists/${id}/items`, {}, 20, 2000);
    return {
      playlist: mapPlaylist(playlist),
      tracks: result.items.map((track) => mapTrack(track)).filter(Boolean),
      incomplete: result.incomplete,
    };
  }

  async getArtist(remoteId) {
    const id = requireId(remoteId, "artista");
    const [artistResult, topResult, albumsResult] = await Promise.allSettled([
      this.apiRequest(`artists/${id}`),
      this.apiRequest(`artists/${id}/toptracks`, { params: { limit: 100 } }),
      this.apiRequest(`artists/${id}/albums`, { params: { limit: 100 } }),
    ]);
    if (artistResult.status === "rejected") throw artistResult.reason;
    return {
      artist: mapArtist(artistResult.value),
      tracks:
        topResult.status === "fulfilled"
          ? (topResult.value.items || []).map((track) => mapTrack(track)).filter(Boolean)
          : [],
      albums:
        albumsResult.status === "fulfilled"
          ? (albumsResult.value.items || []).map((album) => mapAlbum(album)).filter(Boolean)
          : [],
      playlists: [],
      similarArtists: [],
      radioId: id,
    };
  }

  async getRadio(kindValue, remoteId, pageValue) {
    const kind = String(kindValue || "").toLowerCase();
    if (!["track", "artist", "playlist"].includes(kind)) {
      throw invalid("Radio TIDAL sólo admite track, artist o playlist");
    }
    const id = requireId(remoteId, "radio");
    const page = normalizePage(pageValue);
    const offset = page * PAGE_SIZE;
    let endpoint;
    if (kind === "track") {
      endpoint = `tracks/${id}/radio`;
    } else if (kind === "artist") {
      endpoint = `artists/${id}/radio`;
    } else {
      const playlist = await this.apiRequest(`playlists/${id}/items`, {
        params: { limit: 1, offset: 0 },
      });
      const first = unwrapItem(playlist?.items?.[0]);
      if (!first?.id) return { tracks: [] };
      endpoint = `tracks/${first.id}/radio`;
    }
    const data = await this.apiRequest(endpoint, {
      params: { limit: PAGE_SIZE, offset },
    });
    const response = {
      tracks: (data.items || []).map((track) => mapTrack(track)).filter(Boolean),
    };
    if (Number(data.totalNumberOfItems || 0) > offset + PAGE_SIZE) {
      response.nextPage = page + 1;
    }
    return response;
  }

  async getRelated(remoteId) {
    const id = requireId(remoteId, "pista");
    const track = await this.apiRequest(`tracks/${id}`);
    const artistId = String(track.artist?.id ?? track.artists?.[0]?.id ?? "");
    if (!/^\d+$/.test(artistId)) {
      return { tracks: [], otherVersions: [], albums: [], artists: [], playlists: [] };
    }
    const [topResult, albumsResult] = await Promise.allSettled([
      this.apiRequest(`artists/${artistId}/toptracks`, { params: { limit: 50 } }),
      this.apiRequest(`artists/${artistId}/albums`, { params: { limit: 25 } }),
    ]);
    return {
      tracks:
        topResult.status === "fulfilled"
          ? (topResult.value.items || []).map((item) => mapTrack(item)).filter(Boolean)
          : [],
      otherVersions: [],
      albums:
        albumsResult.status === "fulfilled"
          ? (albumsResult.value.items || []).map((item) => mapAlbum(item)).filter(Boolean)
          : [],
      artists: [],
      playlists: [],
    };
  }

  async getLyrics(remoteId) {
    const id = requireId(remoteId, "pista");
    try {
      const data = await this.apiRequest(`tracks/${id}/lyrics`, { auth: "user" });
      const lyrics = text(data?.lyrics);
      const subtitles = text(data?.subtitles);
      return {
        remoteId: id,
        body: lyrics,
        lrc: subtitles.startsWith("[") ? subtitles : null,
        footer: text(data?.lyricsProvider) || undefined,
      };
    } catch {
      return { remoteId: id, body: "", lrc: null };
    }
  }

  async resolveTrack(remoteId, quality) {
    const id = requireId(remoteId, "pista");
    const auth = await this.requireUserAuth();
    const qualities =
      String(quality || "").toLowerCase() === "lossless"
        ? ["LOSSLESS", "HIGH", "LOW"]
        : ["HIGH", "LOW"];
    let lastError = null;
    for (const audioQuality of qualities) {
      try {
        const stream = await this.apiRequest(
          `tracks/${id}/playbackinfopostpaywall`,
          {
            auth: "user",
            params: {
              audioquality: audioQuality,
              playbackmode: "STREAM",
              assetpresentation: "FULL",
              immersiveaudio: "false",
            },
          },
        );
        const manifestType = text(stream?.manifestMimeType);
        const encoded = text(stream?.manifest);
        if (!encoded) throw new Error("Manifest vacío");
        const decoded = Buffer.from(encoded, "base64").toString("utf8");
        let parts;
        let mime = "audio/mp4";
        if (manifestType === "application/vnd.tidal.bts") {
          const manifest = JSON.parse(decoded);
          parts = Array.isArray(manifest.urls) ? manifest.urls.filter(Boolean) : [];
          mime = text(manifest.mimeType) || (/flac/i.test(manifest.codecs || "") ? "audio/flac" : "audio/mp4");
        } else if (manifestType === "application/dash+xml") {
          parts = parseDashManifest(decoded);
          mime = "audio/mp4";
        } else {
          throw new Error("Manifest TIDAL no soportado");
        }
        if (parts.length === 0) throw new Error("Sin URLs de audio");
        parts = parts.map((part) => requireTidalUrl(part).toString());
        return {
          trackId: id,
          parts,
          mime,
          bitrate: bitrateForQuality(stream?.audioQuality || audioQuality),
          expiresAt: new Date(this.now() + 20 * 60 * 1000).toISOString(),
          authToken: auth.token,
        };
      } catch (error) {
        lastError = error;
        if (error instanceof TidalError && error.status === 401) throw error;
      }
    }
    throw new TidalError(
      lastError instanceof TidalError ? lastError.status : 404,
      "not_available",
      "TIDAL no ofreció una fuente para esta pista",
    );
  }
}
