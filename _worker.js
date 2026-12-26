const ALLOWED_CATEGORIES = new Set(["补充团综", "链接异常", "界面建议", "其他"]);
const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_MAX = 15;
const RATE_LIMIT_TTL_SECONDS = 600;
const ALLOW_METHODS = "GET, POST, DELETE, OPTIONS";
const ALLOW_HEADERS = "Content-Type, Authorization";

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return {};
  }

  if (parsed.origin !== origin) return {};

  const host = parsed.hostname.toLowerCase();
  const isHttpsAllowed =
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    (host === "idol-club-5hn.pages.dev" ||
      host === "idolclub.love" ||
      host === "www.idolclub.love" ||
      /^[a-z0-9-]+\.idol-club-5hn\.pages\.dev$/.test(host));

  const isLocalAllowed =
    parsed.protocol === "http:" &&
    (host === "localhost" || host === "127.0.0.1");

  if (!isHttpsAllowed && !isLocalAllowed) {
    return {};
  }

  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
  };
}

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...BASE_HEADERS,
      ...extraHeaders,
    },
  });
}

async function readBodyWithLimit(request, maxBytes) {
  if (!request.body) {
    return { bytes: new Uint8Array(0), tooLarge: false };
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { bytes: null, tooLarge: true };
    }
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          return { bytes: null, tooLarge: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release error
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, tooLarge: false };
}

async function sha256Bytes(text) {
  const encoded = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

async function sha256Hex(text) {
  const bytes = await sha256Bytes(text);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function constantTimeTokenEqual(provided, expected) {
  const [a, b] = await Promise.all([
    sha256Bytes(String(provided)),
    sha256Bytes(String(expected)),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = a.length ^ b.length;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function authorizeAdmin(request, env, corsHeaders) {
  if (!env || !env.FEEDBACK_ADMIN_TOKEN || !env.FEEDBACK_KV) {
    return jsonResponse(
      503,
      { ok: false, error: "feedback_admin_unavailable" },
      corsHeaders
    );
  }

  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1].trim()) {
    return jsonResponse(
      401,
      { ok: false, error: "unauthorized" },
      { ...corsHeaders, "WWW-Authenticate": "Bearer" }
    );
  }

  const providedToken = match[1].trim();
  const isValid = await constantTimeTokenEqual(
    providedToken,
    env.FEEDBACK_ADMIN_TOKEN
  );
  if (!isValid) {
    return jsonResponse(403, { ok: false, error: "forbidden" }, corsHeaders);
  }

  return null;
}

async function handlePostFeedback(request, env, corsHeaders) {
  const contentType = (request.headers.get("Content-Type") || "")
    .trim()
    .toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return jsonResponse(
      415,
      { ok: false, error: "unsupported_media_type" },
      corsHeaders
    );
  }

  const { bytes, tooLarge } = await readBodyWithLimit(request, MAX_BODY_BYTES);
  if (tooLarge) {
    return jsonResponse(
      413,
      { ok: false, error: "payload_too_large" },
      corsHeaders
    );
  }

  let bodyText;
  try {
    bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid_utf8" }, corsHeaders);
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid_json" }, corsHeaders);
  }

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return jsonResponse(400, { ok: false, error: "invalid_payload" }, corsHeaders);
  }

  if (typeof payload.message !== "string") {
    return jsonResponse(400, { ok: false, error: "invalid_message" }, corsHeaders);
  }
  const message = payload.message.trim();
  if (message.length < 2 || message.length > 500) {
    return jsonResponse(400, { ok: false, error: "invalid_message" }, corsHeaders);
  }

  const rawCategory =
    typeof payload.category === "string" ? payload.category.trim() : "";
  const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : "其他";

  let contact = "";
  if (payload.contact !== undefined && payload.contact !== null) {
    if (typeof payload.contact !== "string") {
      return jsonResponse(
        400,
        { ok: false, error: "invalid_contact" },
        corsHeaders
      );
    }
    contact = payload.contact.trim();
    if (contact.length > 80) {
      return jsonResponse(
        400,
        { ok: false, error: "invalid_contact" },
        corsHeaders
      );
    }
  }

  let pageRoute = "";
  if (payload.pageRoute !== undefined && payload.pageRoute !== null) {
    if (typeof payload.pageRoute !== "string") {
      return jsonResponse(
        400,
        { ok: false, error: "invalid_page_route" },
        corsHeaders
      );
    }
    pageRoute = payload.pageRoute.trim();
    if (pageRoute.length > 32) {
      return jsonResponse(
        400,
        { ok: false, error: "invalid_page_route" },
        corsHeaders
      );
    }
  }

  if (!env || !env.FEEDBACK_KV) {
    return jsonResponse(
      503,
      { ok: false, error: "storage_unavailable" },
      corsHeaders
    );
  }

  // Rate limit per hashed client IP (fail-open if KV read/write throws)
  try {
    const clientIp =
      request.headers.get("CF-Connecting-IP") ||
      (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
      "unknown";
    const ipHash = await sha256Hex(clientIp);
    const rlKey = `rl:${ipHash}`;
    const currentRaw = await env.FEEDBACK_KV.get(rlKey);
    const currentCount = Number.parseInt(currentRaw || "0", 10) || 0;
    if (currentCount >= RATE_LIMIT_MAX) {
      return jsonResponse(
        429,
        { ok: false, error: "rate_limited" },
        { ...corsHeaders, "Retry-After": String(RATE_LIMIT_TTL_SECONDS) }
      );
    }
    await env.FEEDBACK_KV.put(rlKey, String(currentCount + 1), {
      expirationTtl: RATE_LIMIT_TTL_SECONDS,
    });
  } catch {
    // Fail-open on rate limit KV error per spec
  }

  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const reverseTs = String(9999999999999 - now).padStart(13, "0");
  const key = `fb:${reverseTs}_${crypto.randomUUID().slice(0, 8)}`;
  const ua = (request.headers.get("User-Agent") || "").slice(0, 120);

  const entry = {
    id: key,
    category,
    message,
    contact,
    pageRoute,
    createdAt,
    ua,
  };

  await env.FEEDBACK_KV.put(key, JSON.stringify(entry));

  return jsonResponse(
    201,
    { ok: true, id: key, createdAt },
    corsHeaders
  );
}

async function handleGetFeedback(request, url, env, corsHeaders) {
  const authError = await authorizeAdmin(request, env, corsHeaders);
  if (authError) return authError;

  const limitParam = url.searchParams.get("limit");
  let limit = 20;
  if (limitParam !== null && limitParam !== "") {
    const parsed = Number.parseInt(limitParam, 10);
    if (Number.isFinite(parsed)) {
      limit = Math.min(40, Math.max(1, parsed));
    }
  }

  const cursorParam = url.searchParams.get("cursor") || undefined;
  const listOpts = { prefix: "fb:", limit };
  if (cursorParam) {
    listOpts.cursor = cursorParam;
  }

  const listResult = await env.FEEDBACK_KV.list(listOpts);
  const keys = Array.isArray(listResult.keys) ? listResult.keys : [];

  const fetched = await Promise.all(
    keys.map(async (k) => {
      const raw = await env.FEEDBACK_KV.get(k.name);
      if (raw === null) {
        return null;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { ...parsed, key: k.name };
        }
        return { key: k.name, raw };
      } catch {
        return { key: k.name, raw };
      }
    })
  );
  const entries = fetched.filter(Boolean);

  const nextCursor = listResult.list_complete
    ? null
    : listResult.cursor || null;

  return jsonResponse(
    200,
    {
      ok: true,
      count: entries.length,
      cursor: nextCursor,
      entries,
    },
    corsHeaders
  );
}

async function handleDeleteFeedback(request, url, env, corsHeaders) {
  const authError = await authorizeAdmin(request, env, corsHeaders);
  if (authError) return authError;

  const id = (url.searchParams.get("id") || "").trim();
  if (!id || !id.startsWith("fb:") || id.length <= 3 || id.length > 128 || /\s/.test(id)) {
    return jsonResponse(400, { ok: false, error: "invalid_id" }, corsHeaders);
  }

  await env.FEEDBACK_KV.delete(id);

  return jsonResponse(200, { ok: true, deleted: id }, corsHeaders);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/feedback" || url.pathname === "/api/feedback/") {
      const corsHeaders = getCorsHeaders(request);
      const method = request.method.toUpperCase();

      if (method === "OPTIONS") {
        const headers = {
          "Allow": ALLOW_METHODS,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders,
        };
        if (corsHeaders["Access-Control-Allow-Origin"]) {
          headers["Access-Control-Allow-Methods"] = ALLOW_METHODS;
          headers["Access-Control-Allow-Headers"] = ALLOW_HEADERS;
          headers["Access-Control-Max-Age"] = "86400";
        }
        return new Response(null, { status: 204, headers });
      }

      if (method === "POST") {
        return handlePostFeedback(request, env, corsHeaders);
      }
      if (method === "GET") {
        return handleGetFeedback(request, url, env, corsHeaders);
      }
      if (method === "DELETE") {
        return handleDeleteFeedback(request, url, env, corsHeaders);
      }

      return jsonResponse(
        405,
        { ok: false, error: "method_not_allowed" },
        { ...corsHeaders, Allow: ALLOW_METHODS }
      );
    }

    if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};
