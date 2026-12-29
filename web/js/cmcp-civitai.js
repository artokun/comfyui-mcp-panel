// CivitAI data client for the panel's CivitAI modal — a JS port of the mobile
// app's civitai_service.dart + civitai_models.dart. Public reads, pictures, videos and
// workflow files go straight to CivitAI, through a frame that does not name this page
// (lib/civitai-direct.js). Search in pictures, favorites, likes and generation data go
// through comfyui-mcp, which keeps the sign-in (lib/civitai-bridge.js).
//
// NOTE (parity, no NSFW gate): all browsing levels are freely selectable; there
// is no sign-in clamp.

import { coerceMessageText } from "./lib/chat-serialize.js";
import { tr } from "./lib/i18n.js";
import { CivitaiBridgeError } from "./lib/civitai-bridge.js";
import { civitaiDirect, civitaiPicture } from "./lib/civitai-direct.js";
import { fetchMedia } from "./lib/civitai-media.js";

/** #417 — budget for one public CivitAI read with all its tries, so _loadMore's
 *  catch/finally always runs. */
export const CIVITAI_REQUEST_TIMEOUT_MS = 15000;
const DOWNLOAD_MS = 120000;
const CIVITAI_READ_TRIES = 3;
const CIVITAI_RETRY_MS = 350;

// ── constants (mirror civitai_models.dart) ─────────────────────────────────
export const LEVELS = [
  { label: "PG", level: 1 },
  { label: "PG-13", level: 2 },
  { label: "R", level: 4 },
  { label: "X", level: 8 },
  { label: "XXX", level: 16 },
];

/** Human rating label for an image's `nsfwLevel` bit (1=PG … 16=XXX). An
 *  nsfwLevel is normally a single bit, but tolerate a combined mask by
 *  labelling with the HIGHEST rating present (so nothing under-reports). Used
 *  by the gated-favorite placeholder cards, which show the rating in place of
 *  the (withheld) media. */
export function levelLabel(n) {
  const lvl = Number(n) || 0;
  const exact = LEVELS.find((l) => l.level === lvl);
  if (exact) return exact.label;
  for (let i = LEVELS.length - 1; i >= 0; i--) {
    if (lvl & LEVELS[i].level) return LEVELS[i].label;
  }
  return "?";
}
export const PERIODS = ["Day", "Week", "Month", "Year", "AllTime"];
export const IMAGE_SORTS = ["Most Reactions", "Most Comments", "Most Collected", "Newest", "Oldest"];
export const MODEL_SORTS = ["Most Downloaded", "Highest Rated", "Most Liked", "Newest", "Oldest"];

// #459: CivitAI's REST list endpoints (/v1/models, /v1/images) ZodError-reject
// ANY `sort`/`period` value outside their enum with a hard `400 Bad Request`
// that dead-ends the docked browser with "No data". A stale, renamed, or
// CROSS-TAB value — most notably an IMAGE sort such as "Most Reactions" reaching
// the /v1/models endpoint (which only accepts MODEL sorts) — must be clamped to
// a supported value BEFORE dispatch instead of surfacing as an opaque 400. These
// clamp against the panel's own offered sets (the only values its UI produces),
// falling back to the default at index 0, so the request is always well-formed.
// NOTE: an agent-supplied sort that is API-valid but NOT in the panel's offered
// subset (e.g. "Most Collected" for models) is normalized to the default too —
// a deliberate tradeoff: the docked browser only ever dispatches sorts it also
// exposes in its dropdown, so the dispatched request and the visible UI agree.
export const normalizeModelSort = (s) => (MODEL_SORTS.includes(s) ? s : MODEL_SORTS[0]);
export const normalizeImageSort = (s) => (IMAGE_SORTS.includes(s) ? s : IMAGE_SORTS[0]);
export const normalizePeriod = (p) => (PERIODS.includes(p) ? p : "Week");
/**
 * Civitai's full `BaseModel` enum. The site accepts ONLY these strings for
 * `baseModels=` — anything else silently returns nothing, so this list is the
 * filter's entire vocabulary and an omission is invisible: the model just
 * "doesn't exist" to the browser.
 *
 * It is hardcoded because Civitai publishes no endpoint for it. There is no
 * paginated enum route to walk (`system.getBaseModels` 404s on the tRPC API);
 * the values live in the site's own bundle. So this must be refreshed by hand
 * when Civitai adds a family — see ACTIVE_BASE_MODELS below for the subset
 * currently accepting uploads, which is what changes.
 */
export const BASE_MODELS = [
  "Anima", "AuraFlow", "Chroma", "CogVideoX", "Ernie",
  "Flux.1 S", "Flux.1 D", "Flux.1 Krea", "Flux.1 Kontext",
  "Flux.2 D", "Flux.2 Klein 9B", "Flux.2 Klein 9B-base",
  "Flux.2 Klein 4B", "Flux.2 Klein 4B-base",
  "Grok", "HappyHorse", "HiDream", "HiDream-O1", "Hunyuan 1", "Hunyuan Video",
  "Hunyuan3D", "Ideogram 4.0", "Boogu", "Illustrious", "Imagen4", "Kolors",
  "Krea 2", "LTXV", "LTXV2", "LTXV 2.3", "Lens", "Lumina", "MAI", "Mochi",
  "Nano Banana", "NoobAI", "ODOR", "OpenAI", "Upscaler", "Other",
  "PixArt a", "PixArt E", "Playground v2", "PolyGen", "Pony", "Pony V7",
  "Qwen", "Qwen 2", "Reve", "Seedance", "Seedream", "Sora 2",
  "Stable Cascade", "SVD", "SVD XT",
  "SD 1.4", "SD 1.5", "SD 1.5 LCM", "SD 1.5 Hyper",
  "SD 2.0", "SD 2.0 768", "SD 2.1", "SD 2.1 768", "SD 2.1 Unclip",
  "SD 3", "SD 3.5", "SD 3.5 Medium", "SD 3.5 Large", "SD 3.5 Large Turbo",
  "SDXL 0.9", "SDXL 1.0", "SDXL 1.0 LCM", "SDXL Distilled",
  "SDXL Turbo", "SDXL Lightning", "SDXL Hyper",
  "Tripo", "Veo 3", "Vidu Q1", "Hailuo by MiniMax", "Kling",
  "Wan Video", "Wan Video 1.3B t2v", "Wan Video 14B t2v",
  "Wan Video 14B i2v 480p", "Wan Video 14B i2v 720p",
  "Wan Video 2.2 TI2V-5B", "Wan Video 2.2 I2V-A14B", "Wan Video 2.2 T2V-A14B",
  "Wan Video 2.5 T2V", "Wan Video 2.5 I2V", "Wan Image 2.7", "Wan Video 2.7",
  "ZImageTurbo", "ZImageBase", "ACE Audio",
];

/**
 * The subset Civitai still accepts new uploads for. Surfaced FIRST in the
 * filter dropdown: the full list is 90+ entries and the retired half (SD 2.x,
 * SVD, Playground) buries what people actually search for today under names
 * that will return almost nothing.
 */
export const ACTIVE_BASE_MODELS = new Set([
  "Anima", "AuraFlow", "Chroma", "CogVideoX", "Ernie",
  "Flux.1 S", "Flux.1 D", "Flux.1 Krea", "Flux.1 Kontext",
  "Flux.2 D", "Flux.2 Klein 9B", "Flux.2 Klein 9B-base",
  "Flux.2 Klein 4B", "Flux.2 Klein 4B-base",
  "Grok", "HappyHorse", "HiDream", "HiDream-O1", "Hunyuan 1", "Hunyuan Video",
  "Ideogram 4.0", "Boogu", "Illustrious", "Kolors", "Krea 2",
  "LTXV", "LTXV2", "LTXV 2.3", "Lens", "Lumina", "MAI", "Mochi", "NoobAI",
  "Upscaler", "Other", "PixArt a", "PixArt E", "Pony", "Pony V7",
  "Qwen", "Qwen 2", "Reve",
  "SD 1.4", "SD 1.5", "SD 1.5 LCM", "SD 1.5 Hyper", "SD 2.0", "SD 2.1",
  "SDXL 1.0", "SDXL Lightning", "SDXL Hyper",
  "Wan Video 1.3B t2v", "Wan Video 14B t2v",
  "Wan Video 14B i2v 480p", "Wan Video 14B i2v 720p",
  "Wan Video 2.2 TI2V-5B", "Wan Video 2.2 I2V-A14B", "Wan Video 2.2 T2V-A14B",
  "Wan Video 2.5 T2V", "Wan Video 2.5 I2V", "Wan Image 2.7", "Wan Video 2.7",
  "ZImageTurbo", "ZImageBase", "ACE Audio",
]);

/**
 * Match a base-model name against a typed query.
 *
 * Plain substring matching is wrong here, and fails on the most obvious
 * searches there are: Civitai writes the families as "Flux.2 D" and
 * "Wan Video 2.5 T2V", so `"flux 2"` and `"wan 2.5"` — what a person actually
 * types — both find NOTHING, because of a dot in one and an interposed word in
 * the other. A zero-result list reads as "this model isn't supported", which is
 * exactly the wrong conclusion.
 *
 * So: split both sides on punctuation and require every query token to appear,
 * IN ORDER, as the prefix of some later name token. "flux 2" reaches "Flux.2 D"
 * and "wan 2.5" reaches "Wan Video 2.5 T2V", while "flux 2" still does not
 * reach "Flux.1 D". Order matters — without it "d flux" would match too, and
 * ranking suffers when every token floats free.
 */
/**
 * Split into words, keeping a version number whole: "wan 2.5" -&gt; ["wan","2.5"],
 * "Flux.2 D" -&gt; ["flux","2","d"]. The dot survives only BETWEEN DIGITS, which
 * is what separates a version from ordinary punctuation — and it is what keeps
 * "wan 2.5" off "Wan Video 2.2 TI2V-5B", where a naive split into ["wan","2","5"]
 * happily matches the "2" of 2.2 and the "5" of 5B and offers the wrong model.
 */
export function tokenizeQuery(q) {
  return String(q ?? "").toLowerCase().match(/[0-9]+(?:\.[0-9]+)+|[a-z0-9]+/g) || [];
}

/** Everything that isn't alphanumeric, dropped — "z-image" and "Z Image" both
 *  collapse onto "zimage", which is how they reach "ZImageTurbo". */
function compactify(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function prepareQuery(q) {
  const raw = String(q ?? "").trim();
  return { raw, tokens: tokenizeQuery(raw), compact: compactify(raw) };
}

/**
 * Match a base-model name against a typed query.
 *
 * Two matching strategies, because Civitai's names break each one alone:
 *
 * - **Ordered token prefixes** handle names with words in between. "wan 2.5"
 *   has to cross "Video" to reach "Wan Video 2.5 T2V".
 * - **Compacted substring** handles names that are jammed together. "z-image"
 *   and "aura flow" have to reach "ZImageTurbo" and "AuraFlow", which are one
 *   token each — no amount of token matching gets there, since the query has
 *   two tokens and the name has one.
 *
 * Either one hitting is a match. Both are ordered, so "flux 2" still cannot
 * reach "Flux.1 D" and "sd 3.5" cannot reach bare "SD 3" — matching the wrong
 * version is worse than matching nothing, because it sends someone off to
 * download a model that will not do what they asked.
 */
export function matchesBaseModel(name, query) {
  const q = query && typeof query === "object" && "raw" in query
    ? query
    : prepareQuery(Array.isArray(query) ? query.join(" ") : query);

  // An empty box means "no filter". But a query of "🔥" or "..." is NOT empty —
  // it tokenizes to nothing, and treating that as no-filter would answer a
  // nonsense search with all 96 models, which reads as if they all matched.
  if (!q.raw) return true;
  if (!q.tokens.length && !q.compact) return false;

  if (q.compact && compactify(name).includes(q.compact)) return true;

  const words = tokenizeQuery(name);
  let at = 0;
  for (const t of q.tokens) {
    const hit = words.findIndex((w, i) => i >= at && w.startsWith(t));
    if (hit < 0) return false;
    at = hit + 1;
  }
  return true;
}

export const DEFAULT_FILTERS = Object.freeze({
  period: "Week",
  baseModels: [],
  imageSort: "Most Reactions",
  modelSort: "Most Downloaded",
  browsingLevels: [1],
  favorited: false,
  username: null, // creator filter — null means everyone
});

/**
 * GitHub-style search qualifiers: an "@name" token anywhere in the input sets
 * the creator filter; every other token stays part of the ranked full-text
 * query. "@ba0zi cyberpunk city rain" -> { creator: "ba0zi", query:
 * "cyberpunk city rain" }. The terms deliberately remain the search `query`
 * (relevance-ranked) rather than exact tagNames filters, which would be
 * brittle. Only the FIRST @token is the creator; later ones are treated as
 * plain terms so a pasted sentence can't silently retarget the filter.
 */
export function parseCreatorQuery(raw) {
  const tokens = String(raw ?? "").trim().split(/\s+/).filter(Boolean);
  const atIdx = tokens.findIndex((t) => t.length > 1 && t.startsWith("@"));
  return {
    creator: atIdx >= 0 ? tokens[atIdx].slice(1) : null,
    // Remove only the FIRST qualifier occurrence — a later identical token is
    // a plain term per the documented rule ("@alice cats @alice").
    query: tokens.filter((_, i) => i !== atIdx).join(" "),
  };
}

export function filtersDirty(f) {
  return (
    f.period !== "Week" ||
    f.imageSort !== "Most Reactions" ||
    f.modelSort !== "Most Downloaded" ||
    f.baseModels.length > 0 ||
    f.favorited ||
    !!f.username ||
    !(f.browsingLevels.length === 1 && f.browsingLevels[0] === 1)
  );
}

export function bitmask(levels) {
  if (!levels || levels.length === 0) return 1;
  return levels.reduce((a, b) => a | b, 0);
}

// ── hosts (mirror civitai_service.dart) ──────────────────────────────────────
// Keyword media search uses CivitAI's own keyless tRPC endpoint
// (semanticImageSearch.search — what civitai.com's gallery search calls), so
// no search credential lives in this shipped file. It used to POST a
// hard-coded MeiliSearch bearer key straight from the browser; that key had
// been revoked upstream (every keyword search 401'd) and, as a literal, it got
// the pack flagged by the Comfy Registry scanner.

const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const _levelFromString = (s) =>
  ({ None: 1, Soft: 2, Mature: 4, X: 8, XXX: 16 }[s] || 1);

// CivitAI's tRPC responses switched from superjson ({json,meta}) to the devalue
// "flattened" form: result.data is a STRING that parses to a flat array where
// index 0 is the root and EVERY container value is an integer index into that
// array (negatives are special values). Our readers all expect result.data.json,
// so on a string result.data we unflatten and rewrap as { json: <root> }. This
// is what broke Favorites (the only tab on tRPC image.getInfinite) on prod while
// the REST-backed tabs kept working. No-op on already-normal / REST responses.
const _DEVALUE_SPECIAL = { "-1": undefined, "-2": null, "-3": NaN, "-4": Infinity, "-5": -Infinity, "-6": -0 };
export function unflattenDevalue(flat) {
  if (!Array.isArray(flat) || flat.length === 0) return flat;
  const seen = new Array(flat.length);
  const build = (i) => {
    if (typeof i === "number" && i < 0) return _DEVALUE_SPECIAL[i];
    if (typeof i !== "number") return i;
    if (i in seen) return seen[i];
    const v = flat[i];
    if (v === null || typeof v !== "object") { seen[i] = v; return v; }
    if (Array.isArray(v)) { const a = []; seen[i] = a; for (const e of v) a.push(build(e)); return a; }
    const o = {}; seen[i] = o; for (const k in v) o[k] = build(v[k]); return o;
  };
  return build(0);
}
export function normalizeTrpcResponse(data) {
  const d = data && data.result ? data.result.data : undefined;
  if (typeof d !== "string") return data; // already {json:…} or a REST/plain response
  try {
    const flat = JSON.parse(d);
    if (Array.isArray(flat)) data.result.data = { json: unflattenDevalue(flat) };
  } catch { /* not the devalue string form — leave untouched */ }
  return data;
}

// ── upstream failure description (#705) ─────────────────────────────────────
// A bare "CivitAI API 503: Service Unavailable" is a MISLEADING error, not just
// a terse one: it reads as QUERY-SPECIFIC ("my search for 'min' is broken") and
// sent the reporter of #705 hunting through our code, while the actual cause was
// sitting in the body of CivitAI's own answer —
//   {"error":"Model search is temporarily overloaded — please retry."}
// The user has to be able to tell an outage on CivitAI's side of the wire from a
// bug on ours, and the body is the only place that distinction exists.
//
// Three rules hold everything below together:
//   1. NEVER pretend to a cause. An empty body, an HTML edge-cache page and a
//      JSON blob with no message field each get a description of what ACTUALLY
//      came back; none of them get a fabricated reason. "503, no detail from
//      CivitAI" beats a bare status, and beats an invented explanation by more.
//   2. NEVER dump the body. It is untrusted, arbitrary-length text heading for a
//      UI string and the ComfyUI console: bounded, flattened to one line, control
//      bytes stripped, credential-shaped runs redacted, and always QUOTED and
//      ATTRIBUTED so CivitAI's words can never be mistaken for ours. (The error
//      card renders via textContent, so markup can't execute — but pasting a CDN
//      error page into a sentence is its own misleading-error bug.)
//   3. Advice follows the STATUS, not the body. "Retry shortly" is right for a
//      503 and actively wrong for a 400 that will never succeed however often
//      it is repeated.

/** Longest run of upstream text quoted into a user-facing message. Generous
 *  enough for a real API sentence, small enough that a hostile or accidental
 *  megabyte-long body cannot BECOME the error card. */
export const CIVITAI_DETAIL_MAX = 240;

// Credential-shaped runs, redacted before any upstream text is displayed or
// logged. comfyui-mcp puts the CivitAI sign-in into its requests; an upstream that
// echoes a request header back inside its error body must not turn our own error
// card into a token leak.
// Two rules: a LABELLED secret (Authorization: Bearer …, api_key=…), and a bare
// JWT, which is the shape of CivitAI's OAuth access tokens. The 20-char floor on
// the value keeps ordinary prose intact ("Invalid API key provided" survives).
// The optional scheme token matters: "Authorization: Basic <base64>" puts a word
// between the label and the secret, and without it the credential walks straight
// through (codex gate finding — Bearer and JWT were covered, Basic was not).
const _LABELLED_SECRET_RE =
  /\b(bearer|authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token)\b[\s:=]*(?:basic|bearer|digest|negotiate|token)?[\s:=]*["']?[A-Za-z0-9._~+/-]{20,}={0,2}["']?/gi;
const _JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;

// Redaction runs over a WINDOW, never the whole body. The patterns are cheap on a
// sentence and needlessly expensive on the megabytes /api will now carry, and
// everything past the window is discarded by the cap anyway.
const _REDACT_WINDOW = CIVITAI_DETAIL_MAX * 8;

/** Replace credential-shaped runs with a visible marker. Never silently drop:
 *  the reader should be able to tell that something was withheld. */
export function redactCredentials(text) {
  return String(text)
    .replace(_JWT_RE, "[redacted]")
    .replace(_LABELLED_SECRET_RE, (_m, label) => `${label} [redacted]`);
}

/** One-line, control-byte-free, credential-free, bounded rendering of untrusted
 *  upstream text. Truncation is MARKED (…), never silent — a message that was
 *  quietly cut in half is a new way to mislead. */
function _cleanUpstreamText(raw) {
  const flat = String(raw ?? "")
    // Newlines, tabs, ANSI escapes and stray NULs all become spaces: a one-line
    // error card must stay one line, and no control byte may ride an untrusted
    // body into the DOM or the console.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Narrow to the redaction window BEFORE running the credential patterns: those
  // have adjacent overlapping quantifiers (polynomial, not exponential, but
  // still wasted work on a multi-megabyte body), and nothing past the window can
  // reach the user anyway. Flattening above is a linear character-class pass, so
  // it is safe to do on the whole string.
  const windowed = flat.length > _REDACT_WINDOW ? flat.slice(0, _REDACT_WINDOW) : flat;
  const clipped = windowed.length < flat.length;
  const safe = redactCredentials(windowed).replace(/\s+/g, " ").trim();
  if (safe.length > CIVITAI_DETAIL_MAX) {
    return `${safe.slice(0, CIVITAI_DETAIL_MAX - 1).trimEnd()}…`;
  }
  // Redaction SHRINKS text, so a body that overflowed the window can come back
  // under the cap and skip the marker above — the reader would then see a
  // message that looks whole while the real cause sat past the window. If
  // anything was dropped, say so. (Codex gate: three long `token=…` runs
  // followed by the actual reason rendered as "token [redacted]" ×3, full stop.)
  return clipped ? `${safe}…` : safe;
}

const _firstString = (...vals) => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v;
  return "";
};

/** Pull the human sentence out of a parsed error body. The shapes are the ones
 *  CivitAI actually produces: REST {"error":"…"}, tRPC
 *  {"error":{"json":{"message":…}}}, and Zod's
 *  {"error":{"issues":[{"message":…}]}} (which is what a #459-class 400 looks
 *  like). A deliberately SHALLOW, ordered lookup — a generic deep search would
 *  happily surface some unrelated nested string as "the reason". */
function _messageFromJson(j) {
  if (typeof j === "string") return j;
  if (Array.isArray(j)) return j.length ? _messageFromJson(j[0]) : ""; // tRPC batch
  if (!j || typeof j !== "object") return "";
  const e = j.error;
  return _firstString(
    typeof e === "string" ? e : "",
    e?.message,
    e?.json?.message,
    j.message,
    j.detail,
    j.error_description,
    e?.issues?.[0]?.message,
    j.issues?.[0]?.message,
  );
}

/** Turn the body of CivitAI's answer into `{ text, shape }`. `text` is the quotable
 *  sentence — already flattened, redacted and bounded — or "" when there isn't one;
 *  `shape` says what actually came back so the caller can be honest instead of silent.
 *  The body is always CivitAI's: the panel's and comfyui-mcp's own failures are errors
 *  with a code, never a body. */
export function extractUpstreamDetail(bodyText) {
  const raw = typeof bodyText === "string" ? bodyText.trim() : "";
  if (!raw) return { text: "", shape: "empty" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A leading "<" is an HTML/XML error page (a CDN or edge 5xx): reporting its shape
    // is honest; pasting its markup into a sentence would be misleading noise.
    return raw.startsWith("<") ? { text: "", shape: "html" } : { text: _cleanUpstreamText(raw), shape: "text" };
  }
  const text = _cleanUpstreamText(_messageFromJson(parsed));
  return { text, shape: text ? "json" : "json-nomessage" };
}

/** How an upstream HTTP status should steer the user:
 *   transient — CivitAI failed the request on its own side; retrying may work.
 *   terminal  — CivitAI REJECTED the request; repeating it unchanged cannot work.
 *   auth      — it needs a signed-in account.
 *   unknown   — claim neither.
 *  Status-driven on purpose: the body says what went wrong, the status says
 *  whether doing the same thing again is worth the user's time. */
export function upstreamFailureClass(status) {
  const s = Number(status);
  if (s === 401 || s === 403) return "auth";
  if (s === 408 || s === 425 || s === 429) return "transient";
  // 501/505 are 5xx the server will never satisfy, however long you wait.
  if (s === 501 || s === 505) return "terminal";
  if (s >= 500 && s <= 599) return "transient";
  if (s >= 400 && s <= 499) return "terminal";
  return "unknown";
}

const _SHAPE_NOTE = {
  empty: "There was no detail in CivitAI's response body.",
  html:
    "CivitAI returned an HTML error page instead of JSON (typically a CDN or edge " +
    "failure in front of the API), so it gave no machine-readable reason.",
  "json-nomessage": "CivitAI's response body was JSON with no error message in it.",
};

const _ADVICE = {
  transient:
    "CivitAI failed this request on its own side rather than rejecting it, so " +
    "retrying shortly may succeed.",
  terminal: "CivitAI rejected the request itself, so repeating it unchanged will not help.",
  auth:
    "CivitAI wants a signed-in account for this — use the account button in the " +
    "CivitAI browser to sign in (or sign out and back in if you already are).",
};

/** Build the user-facing description of CivitAI's non-2xx answer.
 *  Returns `{ message, detail, retryable }`: `message` is the whole sentence for
 *  the error card, `detail` is the bounded upstream text ALONE (so the UI and the
 *  agent-facing error state can use it without re-parsing prose), and `retryable`
 *  is true / false / null. Exported for unit tests. Pure with respect to its
 *  ARGUMENTS; since `label` defaults through tr() it also reads the loaded
 *  translation catalog, so the same inputs render in the user's language. */
// `label` is a DEFAULT PARAMETER, which is why the string extractor missed it: it
// matches assignment contexts, not destructuring defaults. It heads the sentence
// on the error card ("CivitAI API 503: …") — "CivitAI" is the brand and stays,
// "API" is the translatable noun. Evaluated per call, so the catalog is loaded
// long before any request can fail.
//
// `message` has a SECOND audience: civitaiErrorState carries it into
// panel_civitai_results as `error`, so under a non-English locale the agent reads
// a partly-translated status line. That is accepted, not overlooked — the same is
// already true of the tr()'d download label below, the status code and the quoted
// upstream detail are untouched, and the user seeing their own language on the
// card is what #705 was about. Do not, however, ever compare this string.
export function describeUpstreamFailure({ status, statusText, bodyText, label = tr("civitai.civitai_api", "CivitAI API") }) {
  const { text, shape } = extractUpstreamDetail(bodyText);
  const cls = upstreamFailureClass(status);
  const head = `${label} ${status}: ${statusText || "request failed"}`;
  // Quote and attribute, always: the reader must be able to tell borrowed words
  // from ours. A trailing stop is added when the quote doesn't carry one, so the
  // advice that follows doesn't run into it.
  const said = text
    ? `CivitAI said: “${text}”${/[.!?…]$/.test(text) ? "" : "."}`
    : _SHAPE_NOTE[shape];
  return {
    message: [head, "—", said, _ADVICE[cls]].filter(Boolean).join(" "),
    detail: text,
    retryable: cls === "transient" ? true : cls === "unknown" ? null : false,
  };
}

const answered = (res) => res.status >= 200 && res.status < 300;
const textOf = (bytes) => new TextDecoder().decode(bytes);
const pause = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** CivitAI's refusal as an Error that carries its status (#190), its own words and
 *  whether repeating the request can help (#705). */
function refusal(res, bodyText, label) {
  const { message, detail, retryable } = describeUpstreamFailure({
    status: res.status, statusText: res.statusText, bodyText, label,
  });
  return Object.assign(new Error(message), { status: res.status, detail, retryable });
}

export class CivitaiClient {
  /** @param {object} [seams]
   *  `request(op, fields)` asks comfyui-mcp and rejects a CivitaiBridgeError;
   *  `direct(kind, values, { signal })` asks CivitAI through the private frame. */
  constructor({ request, direct = civitaiDirect } = {}) {
    this.request = request ?? (async () => { throw new CivitaiBridgeError("not_connected"); });
    this.direct = direct;
  }

  // ── requests ─────────────────────────────────────────────────────────────
  /** One read of CivitAI's public API. `kind` and `values` as in civitaiAddress(). */
  async _public(kind, values) {
    // #417: every read is bounded, or a request that never settles leaves the docked
    // browser at {loading:true, total:0, error:null} with no way to recover. All tries
    // and the pauses between them share the one budget.
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), CIVITAI_REQUEST_TIMEOUT_MS);
    // #599: the first failure is kept, so a later try can never destroy it. Every throw
    // below reports it and attaches it as `cause`.
    let first = null;
    let refused = null; // the last 429 or 503
    const withFirst = (error) => {
      if (!first || first === error) return error;
      error.message += ` (a first attempt had already failed with: ${first.detail || first.message})`;
      if (error.cause === undefined) error.cause = first; // an existing one is evidence itself
      return error;
    };
    let res;
    try {
      for (let tries = 1; ; tries++) {
        const again = tries < CIVITAI_READ_TRIES;
        try {
          res = await this.direct(kind, values, { signal });
        } catch (error) {
          // One status: CivitAI's last refusal says more than a later try without an answer.
          if (signal.aborted && refused) { res = refused; break; }
          if (signal.aborted) {
            throw withFirst(new Error(
              `CivitAI request timed out after ${Math.round(CIVITAI_REQUEST_TIMEOUT_MS / 1000)} seconds`));
          }
          if (error?.code !== "no_answer") throw withFirst(error);
          if (!again && refused) { res = refused; break; }
          if (!again) throw this._noAnswer(first ?? error, error);
          first ??= error;
          await pause(CIVITAI_RETRY_MS * 2 ** (tries - 1), signal);
          continue;
        }
        if (!(res.status === 429 || res.status === 503) || !again || signal.aborted) break;
        refused = res;
        await pause(CIVITAI_RETRY_MS * 2 ** (tries - 1), signal);
      }
    } finally {
      clearTimeout(timeout);
    }
    if (!answered(res)) throw withFirst(refusal(res, textOf(res.bytes)));
    try {
      return JSON.parse(textOf(res.bytes));
    } catch (error) {
      // Augmented in place, so it keeps its class and stack. No status: CivitAI sent none
      // that says "error".
      throw withFirst(error);
    }
  }

  /** #599: a fetch without an answer proves only that the browser got none. It does not say
   *  which part failed, so the text must not name one. `kind` tells it from CivitAI's own
   *  error, which always has a status, and from a true empty result, which is no error. */
  _noAnswer(first, last) {
    const said = (error) => coerceMessageText(error.detail || error.message);
    const trail = first === last
      ? `browser transport error: ${said(last)}`
      : `attempt 1 failed with: ${said(first)}; the last attempt then failed with: ${said(last)}`;
    return Object.assign(new Error(
      `The CivitAI request produced no HTTP response, so the failing part could NOT be determined ` +
      `(${trail}). A fetch without a status does not rule CivitAI out. Each of these looks the same: ` +
      `this computer is offline or cannot reach civitai.red; a browser extension, proxy or policy ` +
      `blocked the request; or CivitAI failed without an answer that the browser may read. This is ` +
      `not a confirmed empty result, because no result arrived at all. Check that civitai.red ` +
      `opens in this browser, then retry.`,
    ), { status: null, kind: "transport", cause: first });
  }

  /** One of CivitAI's internal calls, through comfyui-mcp. It repeats reads by itself and
   *  never a change, so this never repeats anything. */
  async _private(call, input) {
    const res = await this.request("api", { call, input });
    if (!answered(res)) throw refusal(res, res.body);
    return normalizeTrpcResponse(JSON.parse(res.body));
  }

  _thumb(uuid, isVideo) {
    return isVideo
      ? civitaiPicture(uuid, "anim=false,transcode=true,width=450,original=false,optimized=true", "jpeg")
      : civitaiPicture(uuid, "width=450", "jpeg");
  }
  _full(uuid, isVideo) {
    return isVideo
      ? civitaiPicture(uuid, "transcode=true,width=450,optimized=true", "mp4")
      : civitaiPicture(uuid, "original=true", "jpeg");
  }

  /** The bytes behind a thumbnailUrl or fullUrl, as a Blob. */
  mediaBlob(address, { signal } = {}) {
    return fetchMedia(address, { signal, direct: this.direct });
  }

  // Strip a full CDN url down to its uuid; search results already give a bare
  // uuid. CDN urls look like https://image.civitai.com/<account>/<uuid>/<transform>/<name>,
  // so prefer the first uuid-shaped path segment and fall back to the segment
  // before the file name for anything unexpected.
  _uuid(u) {
    if (typeof u !== "string" || !u.startsWith("http")) return u;
    const parts = u.split("/").filter(Boolean);
    const hit = parts.find((p) => _UUID_RE.test(p));
    return hit || parts[parts.length - 2] || u;
  }

  // primary downloadable file name for a model version (for "in library" matching)
  _primaryFile(v) {
    const files = (v && v.files) || [];
    const f = files.find((x) => x.primary) || files[0];
    return f && f.name ? f.name : null;
  }

  /** Parse the `list_local_models` markdown into a Set of normalized local
   *  filenames (lowercased full name AND stem) for "in library" matching. */
  static parseLocalNames(text) {
    const set = new Set();
    for (const line of (text || "").split("\n")) {
      const m = line.match(/^\s*-\s+(.+?)(?:\s+\(\d|\s*$)/);
      if (!m) continue;
      const name = m[1].trim().toLowerCase();
      if (!name || name.startsWith("trigger words") || name.startsWith("base:")) continue;
      set.add(name);
      set.add(name.replace(/\.[a-z0-9]+$/, "")); // stem, for extension mismatches
    }
    return set;
  }

  _reactions(m) {
    const k = (a, b) => (m[a] ?? m[b] ?? 0);
    return k("likeCount", "likeCountAllTime") + k("heartCount", "heartCountAllTime") +
      k("laughCount", "laughCountAllTime") + k("cryCount", "cryCountAllTime");
  }

  // ── parsers ────────────────────────────────────────────────────────────
  _fromRest(j) {
    const isVideo = (j.type || "image") === "video";
    const uuid = this._uuid(j.url);
    const nsfw = typeof j.nsfwLevel === "string" ? _levelFromString(j.nsfwLevel) : (j.nsfwLevel || 1);
    return {
      id: j.id, uuid, type: isVideo ? "video" : "image",
      thumbnailUrl: this._thumb(uuid, isVideo), fullUrl: this._full(uuid, isVideo),
      width: j.width || 0, height: j.height || 0, nsfwLevel: nsfw,
      prompt: j.meta?.prompt || null, modelName: j.meta?.Model || j.baseModel || null,
      author: j.username || null, reactions: this._reactions(j.stats || {}),
      meta: j.meta || null,
    };
  }

  _fromMeili(j) {
    const isVideo = (j.type || "image") === "video";
    const uuid = this._uuid(j.url);
    return {
      id: j.id, uuid, type: isVideo ? "video" : "image",
      thumbnailUrl: this._thumb(uuid, isVideo), fullUrl: this._full(uuid, isVideo),
      width: j.width || 0, height: j.height || 0, nsfwLevel: j.nsfwLevel || 1,
      prompt: j.meta?.prompt || null, modelName: j.meta?.Model || j.baseModel || null,
      author: j.user?.username || j.username || null, reactions: this._reactions(j.stats || j),
      meta: j.meta || null,
    };
  }

  // pick the highest-level cover image whose level is in the selected set (mask);
  // drop the model entirely if none qualify (no NSFW cover leaking into an SFW view)
  _modelFromJson(j, levels) {
    // #515: /v1/models gates nsfw=false loosely — entries explicitly flagged
    // nsfw:true still come back. When the selected levels are SFW-only
    // (mask ⊆ {PG, PG-13}), drop such models outright; cover-level filtering
    // below alone isn't enough because a PG cover can front an NSFW model.
    if (bitmask(levels) <= 3 && j.nsfw === true) return null;
    const mask = bitmask(levels);
    let best = null, bestLvl = -1;
    for (const v of j.modelVersions || []) {
      for (const img of v.images || []) {
        const lvl = img.nsfwLevel || 1;
        if ((lvl & mask) !== 0 && lvl > bestLvl) { best = img; bestLvl = lvl; }
      }
    }
    if (!best) return null;
    const uuid = this._uuid(best.url);
    const isVideo = (best.type || "image") === "video";
    return {
      id: j.id, name: j.name, type: j.type,
      coverUrl: this._thumb(uuid, isVideo), coverIsVideo: isVideo,
      nsfwLevel: bestLvl, baseModel: j.modelVersions?.[0]?.baseModel || null,
      creator: j.creator?.username || null,
      downloadCount: j.stats?.downloadCount, thumbsUp: j.stats?.thumbsUpCount,
      fileName: this._primaryFile(j.modelVersions?.[0]),
    };
  }

  _versionFromJson(v, levels) {
    const mask = bitmask(levels);
    const examples = (v.images || [])
      .filter((img) => (((img.nsfwLevel || 1) & mask) !== 0))
      .map((img) => this._fromRest({ ...img, url: img.url }));
    const cfg = v.earlyAccessConfig && typeof v.earlyAccessConfig === "object"
      ? v.earlyAccessConfig : null;
    return {
      id: v.id, name: v.name || null, baseModel: v.baseModel || null,
      descriptionHtml: v.description || null,
      trainedWords: v.trainedWords || [], examples,
      downloadCount: v.stats?.downloadCount,
      fileName: this._primaryFile(v),
      // Early Access / buzz wall — load-bearing for the lightbox read (#1964).
      // Kept from the pane's already-fetched model detail, not a second API call.
      availability: v.availability || null,
      earlyAccessEndsAt: v.earlyAccessEndsAt || null,
      earlyAccessConfig: cfg ? {
        timeframe: cfg.timeframe ?? null,
        chargeForDownload: cfg.chargeForDownload ?? null,
        downloadPrice: cfg.downloadPrice ?? null,
      } : null,
      // Downloadable files, kept for the Workflows "load onto canvas" path
      // and the lightbox read (name / size / format / scan / hashes).
      // `format` rides in metadata (live shape: type:"Archive", metadata:{format:"Other"}).
      files: (v.files || []).map((f) => ({
        id: f.id, name: f.name || "", sizeKB: f.sizeKB ?? null,
        type: f.type || null, format: f.metadata?.format ?? null,
        primary: f.primary === true,
        pickleScanResult: f.pickleScanResult || null,
        virusScanResult: f.virusScanResult || null,
        hashes: f.hashes && typeof f.hashes === "object" ? { ...f.hashes } : null,
      })),
    };
  }

  // ── public API ───────────────────────────────────────────────────────────
  async fetchFeed({ type = "image", period = "Week", sort = "Most Reactions", levels = [1], limit = 100, cursor, username } = {}) {
    const q = new URLSearchParams({
      limit: String(limit), browsingLevel: String(bitmask(levels)),
      period: normalizePeriod(period), type, sort: normalizeImageSort(sort), // #459: clamp to enum
    });
    if (username) q.set("username", username); // narrow to one creator's posts
    if (cursor) q.set("cursor", cursor);
    const data = await this._public("images", { query: [...q] });
    return {
      items: (data.items || []).map((x) => this._fromRest(x)),
      nextCursor: data.metadata?.nextCursor || null,
    };
  }

  async fetchModelImages(modelVersionId, { levels = [1], sort = "Most Reactions", limit = 30 } = {}) {
    const q = new URLSearchParams({
      limit: String(limit), modelVersionId: String(modelVersionId),
      browsingLevel: String(bitmask(levels)), sort: normalizeImageSort(sort), // #459: clamp to enum
      nsfw: bitmask(levels) > 2 ? "X" : "None",
    });
    const data = await this._public("images", { query: [...q] });
    return (data.items || []).map((x) => this._fromRest(x));
  }

  /** Keyword media search via CivitAI's keyless tRPC semanticImageSearch.search
   *  (the endpoint civitai.com's own gallery search uses). comfyui-mcp
   *  attaches the sign-in if there is one, so a signed-in user's browsing level applies;
   *  signed out CivitAI clamps the results to its SFW default. The cursor is opaque: pass back the
   *  `nextCursor` of the previous page; null means the results are exhausted. */
  async searchMedia(query, { type = "image", levels = [1], limit = 100, cursor, username } = {}) {
    const input = {
      json: {
        query, browsingLevel: bitmask(levels), types: [type], limit, direction: "forward",
        // Creator filter — matched server-side on the author's username.
        ...(username ? { usernames: [username] } : {}),
        ...(cursor != null ? { cursor } : {}),
      },
    };
    const data = await this._private("semanticImageSearch.search", input);
    const j = data.result?.data?.json || {};
    return {
      items: (j.items || []).map((x) => this._fromMeili(x)),
      nextCursor: j.nextCursor ?? null,
    };
  }

  /** Toggle the signed-in user's "Like" on an image (tRPC reaction.toggle —
   *  the same mutation the CivitAI site fires; calling it again un-likes).
   *  Needs a sign-in. Returns the raw tRPC result. */
  async toggleReaction(imageId, reaction = "Like") {
    return this._private("reaction.toggle", { json: { entityType: "image", entityId: imageId, reaction } });
  }

  // ── collections (the "likes folder") ────────────────────────────────────
  /** The signed-in user's image collections they can add to. */
  async getUserCollections() {
    const data = await this._private("collection.getAllUser", { json: { permissions: ["ADD"], type: "Image" } });
    const j = data.result?.data?.json;
    const list = Array.isArray(j) ? j : j?.collections || [];
    return list.map((c) => ({ id: c.id, name: c.name, type: c.type }));
  }

  /** Create a new (private) image collection and return {id, name}. */
  async createCollection(name) {
    const data = await this._private("collection.upsert",
      { json: { name, type: "Image", read: "Private", write: "Private" } });
    const j = data.result?.data?.json || {};
    return { id: j.id, name: j.name || name };
  }

  /** Add (or remove) an image in a collection — the like's "folder" side. */
  async setImageInCollection(imageId, collectionId, on = true) {
    return this._private("collection.saveItem", {
      json: on
        ? { imageId, collections: [{ collectionId }], type: "Image" }
        : { imageId, collections: [], removeFromCollectionIds: [collectionId], type: "Image" },
    });
  }

  /** The likes feed. When [collectionId] is set, reads that COLLECTION instead
   *  of the `reactions:['Like']` filter — this matters: the web's ❤ saves into
   *  the user's likes collection, while image REACTIONS only hold in-app hearts
   *  (live-verified on mobile: reactions had 17 items, the collection 700+).
   *
   *  CURSOR QUIRK (live-verified): `nextCursor` is the id of the FIRST item of
   *  the NEXT page, but the server's keyset WHERE is a STRICT `id < cursor` for
   *  the Newest sort — echoing it back silently drops one item per page
   *  boundary. We continue from the id of the LAST item we received and treat
   *  the server cursor purely as a has-more flag. */
  async fetchFavorites({ levels = [1, 2, 4, 8, 16], cursor, types, collectionId, sort = "Newest", period = "AllTime" } = {}) {
    const input = {
      json: {
        period, sort,
        ...(collectionId ? { collectionId } : { reactions: ["Like"] }),
        browsingLevel: bitmask(levels), cursor: cursor ?? null, authed: true,
        limit: 100,
        ...(Array.isArray(types) && types.length ? { types } : {}),
      },
    };
    if (cursor == null) input.meta = { values: { cursor: ["undefined"] } };
    const data = await this._private("image.getInfinite", input);
    const j = data.result?.data?.json || {};
    const raw = j.items || [];
    const items = raw.map((x) => this._fromMeili(x));
    const next = j.nextCursor ?? null;
    if (next == null) return { items, nextCursor: null };
    // The id-cursor workaround (continue from the last item's id, dodging the
    // boundary-skip) is only valid for the Newest sort's strict `id < cursor`
    // keyset. Other sorts key off a different column, so echo the server's own
    // nextCursor for them instead.
    const lastRawId = Number(raw[raw.length - 1]?.id) || 0;
    const useIdCursor = sort === "Newest" && lastRawId > 0;
    return { items, nextCursor: useIdCursor ? String(lastRawId) : String(next) };
  }

  async fetchModels({ type, sort = "Most Downloaded", period = null, baseModels = [], levels = [1], limit = 100, cursor, query, username } = {}) {
    const base = new URLSearchParams({
      limit: String(limit), types: type,
      // A keyword search must not silently narrow itself to the last week:
      // CivitAI intersects query with period, so use AllTime unless the caller
      // explicitly selected a period in the UI.
      sort: normalizeModelSort(sort), period: normalizePeriod(period || (query ? "AllTime" : "Week")), // #459: clamp to enum
      nsfw: bitmask(levels) > 2 ? "true" : "false",
    });
    for (const b of baseModels) base.append("baseModels", b);
    // API QUIRK (live-verified on mobile): /v1/models returns an EMPTY page
    // when BOTH `query` and `username` are sent — so with a creator picked,
    // send only `username` and match the keyword client-side below.
    const clientFilter = !!(query && username);
    if (query && !username) base.set("query", query);
    if (username) base.set("username", username);
    const kw = clientFilter ? String(query).toLowerCase() : null;
    let next = cursor || null;
    let models = [];
    // Accumulated across hops, so a search that chased several thin pages
    // reports everything the level filter removed, not just the last page's.
    let hiddenByLevel = 0;
    // An empty page with a cursor is not the end of a search: /v1/models can
    // thin pages server-side, and keyword×creator additionally filters them
    // client-side. Chase a bounded number of continuable empty pages.
    for (let hop = 0; ; hop++) {
      const q = new URLSearchParams(base);
      if (next) q.set("cursor", next);
      const data = await this._public("models", { query: [...q] });
      const raw = data.items || [];
      models = raw.map((x) => this._modelFromJson(x, levels)).filter(Boolean);
      // #712 — how many CivitAI returned that the BROWSING LEVEL removed.
      // Counted HERE, before the keyword filter below: a keyword miss is "no
      // match", not "hidden by your level", and conflating them would tell the
      // user to widen a filter that was never the reason.
      hiddenByLevel += raw.length - models.length;
      if (kw) models = models.filter((m) => (m.name || "").toLowerCase().includes(kw));
      next = data.metadata?.nextCursor || null;
      if (models.length || !next || hop >= 4) break;
    }
    // hiddenByLevel is what makes an empty grid ATTRIBUTABLE (#190/#375): the
    // favorites tab already distinguishes "filtered out" from "genuinely empty";
    // the model tabs reported neither, so a browsing level that removed every
    // result was indistinguishable from "nothing matched your search".
    return { models, nextCursor: next, hiddenByLevel };
  }

  async fetchModelDetail(modelId, { levels = [1] } = {}) {
    const j = await this._public("model", { id: modelId });
    return {
      id: j.id, name: j.name, type: j.type,
      versions: (j.modelVersions || []).map((v) => this._versionFromJson(v, levels)),
      creator: j.creator?.username || null, descriptionHtml: j.description || null,
      downloadCount: j.stats?.downloadCount, thumbsUp: j.stats?.thumbsUpCount,
      tags: j.tags || [],
    };
  }

  // ── creators (leaderboard tRPC + /v1/creators search) ────────────────────
  /** The site's creator leaderboard (civitai.com/leaderboard, "Creators"
   *  board) via tRPC — the public v1 API exposes NO leaderboard ordering
   *  (/v1/creators is join-date ordered), so this mirrors the website's own
   *  request. The endpoint intermittently answers 401, so callers must degrade gracefully
   *  (the picker shows "Top creators unavailable right now"). */
  async fetchTopCreators({ limit = 25 } = {}) {
    const data = await this._private("leaderboard.getLeaderboard", { json: { id: "overall" } });
    const entries = data.result?.data?.json;
    if (!Array.isArray(entries)) return [];
    const out = [];
    for (const e of entries) {
      const username = e?.user?.username;
      if (!username || e?.user?.deletedAt != null) continue;
      const metric = (t) =>
        Array.isArray(e.metrics) ? e.metrics.find((m) => m?.type === t)?.value ?? null : null;
      out.push({
        username, position: e.position ?? null, score: e.score ?? null,
        downloads: metric("downloadCount"), thumbsUp: metric("thumbsUpCount"),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Search creators by (partial) username via the public /v1/creators API.
   *  Unranked (join-date order) — for ranked names use fetchTopCreators. */
  async searchCreators(query, { limit = 20 } = {}) {
    const trimmed = String(query || "").trim();
    if (!trimmed) return [];
    const q = new URLSearchParams({ query: trimmed, limit: String(limit) });
    const data = await this._public("creators", { query: [...q] });
    return (data.items || [])
      .filter((j) => j && j.username)
      .map((j) => ({ username: j.username, modelCount: j.modelCount ?? 0 }));
  }

  async getGenerationData(imageId) {
    const data = await this._private("image.getGenerationData", { json: { id: imageId } });
    const j = data.result?.data?.json || {};
    return {
      meta: j.meta || {},
      hasComfyWorkflow: j.meta?.comfy != null,
      resourceCount: (j.resources || []).length,
    };
  }

  /** Classify a parsed graph object.
   *  "ui"  — litegraph/canvas format (top-level `nodes` array): loadable.
   *  "api" — prompt format (numeric keys, each with `class_type`): runnable by
   *          the backend but NOT loadable onto the canvas (same test the
   *          panel's graph_load uses; there is no client-side converter).
   *  "unknown" — neither (includes the empty `workflow: {}` civitai emits). */
  static workflowFormat(g) {
    if (!g || typeof g !== "object" || Array.isArray(g)) return "unknown";
    if (Array.isArray(g.nodes)) return "ui";
    const keys = Object.keys(g);
    if (
      keys.length > 0 &&
      keys.every((k) => /^\d+$/.test(k)) &&
      keys.some((k) => g[k] && typeof g[k] === "object" && "class_type" in g[k])
    ) return "api";
    return "unknown";
  }

  /** Best embedded ComfyUI graph from generation meta → {graph, format} | null.
   *  Live shapes (2026-07, tRPC image.getGenerationData):
   *    meta.comfy = { prompt: <api-format obj>, workflow: <ui obj with nodes[]> }
   *    meta.comfy = { prompt: <api-format obj>, workflow: {} }   ← EMPTY workflow
   *  plus the legacy shape where meta.comfy (or its fields) is a JSON string.
   *  Prefers a real UI graph; falls back to the API prompt (savable, not
   *  loadable); returns null when nothing parses — the old comfyGraph returned
   *  the truthy-but-empty `{}` here and lit the ✓ badge for nothing. */
  static comfyGraphInfo(meta) {
    if (!meta || meta.comfy == null) return null;
    const parse = (v) => {
      if (typeof v !== "string") return v;
      try { return JSON.parse(v); } catch { return null; }
    };
    const c = parse(meta.comfy);
    if (!c || typeof c !== "object") return null;
    const candidates = ("workflow" in c || "prompt" in c)
      ? [parse(c.workflow), parse(c.prompt)]
      : [c];
    let api = null;
    for (const g of candidates) {
      const format = CivitaiClient.workflowFormat(g);
      if (format === "ui") return { graph: g, format };
      if (format === "api" && !api) api = g;
    }
    return api ? { graph: api, format: "api" } : null;
  }

  /** Parse the embedded ComfyUI graph from generation meta (prefer UI-format). */
  static comfyGraph(meta) {
    return CivitaiClient.comfyGraphInfo(meta)?.graph ?? null;
  }

  // ── version-file workflows (Workflows tab "load onto canvas") ───────────
  /** Files of a model version worth offering as canvas workflows: raw .json
   *  always; .zip only on Workflows-type models (live sweep of 844 versions:
   *  780 zips / 77 raw .json — but a zip on a Checkpoint is training data).
   *  The download API addresses files by (type, format), NOT id — duplicates
   *  on that key are unreachable, so they're deduped away. */
  static workflowFiles(version, modelType) {
    const out = [];
    const seen = new Set();
    for (const f of version?.files || []) {
      const name = (f.name || "").toLowerCase();
      const isJson = name.endsWith(".json");
      const isZip = name.endsWith(".zip");
      if (!isJson && !(isZip && modelType === "Workflows")) continue;
      if (f.sizeKB != null && f.sizeKB > 100 * 1024) continue; // civitai-direct.js refuses more
      const key = `${f.type || ""}|${f.format || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    return out;
  }

  /** Download a model-version file's raw bytes. Throws a CivitaiDirectError, whose code
   *  `redirected` means that this browser may not read the file, or an Error with
   *  CivitAI's `.status`: 401 and 403 mean that the file needs an account. */
  async downloadVersionFile(versionId, { type, format } = {}) {
    const res = await this.direct("download", { id: versionId, type, format }, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    if (!answered(res)) throw refusal(res, textOf(res.bytes), tr("civitai.civitai_download", "CivitAI download"));
    return res.bytes;
  }

  // ── minimal zip reader (for workflow archives) ──────────────────────────
  // Civitai wraps workflow uploads in small zips whose local headers use data
  // descriptors (sizes = 0), so entries MUST be walked via the central
  // directory. No dependency: DEFLATE entries inflate through the browser's
  // native DecompressionStream("deflate-raw").
  //
  // Zip-bomb caps: workflow archives are KB-sized, so anything past these is
  // not a workflow zip. Cap violations throw errors tagged `.zipCap = true`
  // (they must surface to the user, unlike a single unparseable entry, which
  // is merely skipped). Tests inject smaller caps.
  static get ZIP_CAPS() {
    return {
      entries: 512,                  // central-directory records
      entryBytes: 32 * 1024 * 1024,  // uncompressed, per entry
      totalBytes: 96 * 1024 * 1024,  // uncompressed, whole archive
    };
  }
  static _zipCapError(msg) {
    return Object.assign(new Error(msg), { zipCap: true });
  }

  /** List entries: [{name, method, cSize, uSize, lfhOff}]. Throws if not a
   *  zip or past the entry-count cap. Records whose spans run past the buffer
   *  stop the walk; duplicates aimed at the same local header are dropped
   *  (a bomb trick: many directory records sharing one compressed blob). */
  static zipEntries(bytes, caps = CivitaiClient.ZIP_CAPS) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // EOCD signature scan from the tail (comment may pad up to 64KB).
    let eocd = -1;
    const min = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= min; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a zip file");
    const count = dv.getUint16(eocd + 10, true);
    if (count > caps.entries) {
      throw CivitaiClient._zipCapError(`zip has too many entries (${count} > ${caps.entries})`);
    }
    let off = dv.getUint32(eocd + 16, true);
    const entries = [];
    const seenOff = new Set();
    const td = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (off + 46 > bytes.length || dv.getUint32(off, true) !== 0x02014b50) break;
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const cmtLen = dv.getUint16(off + 32, true);
      const end = off + 46 + nameLen + extraLen + cmtLen;
      if (end > bytes.length) break; // record claims bytes past the buffer
      const lfhOff = dv.getUint32(off + 42, true);
      if (!seenOff.has(lfhOff)) {
        seenOff.add(lfhOff);
        entries.push({
          name: td.decode(bytes.subarray(off + 46, off + 46 + nameLen)),
          method: dv.getUint16(off + 10, true),
          cSize: dv.getUint32(off + 20, true),
          uSize: dv.getUint32(off + 24, true),
          lfhOff,
        });
      }
      off = end;
    }
    return entries;
  }

  /** Locate an entry's raw compressed bytes in the buffer. The read offset is
   *  the LOCAL header (the only place we actually seek to), and the span
   *  length is the central-directory `cSize` — but that length is
   *  bounds-checked against `bytes.length` here, so a lying cSize can't point
   *  the slice out of bounds (it throws "bad zip entry" instead). */
  static _entryData(bytes, entry) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const o = entry.lfhOff;
    if (o + 30 > bytes.length || dv.getUint32(o, true) !== 0x04034b50) {
      throw new Error("bad zip entry");
    }
    const nameLen = dv.getUint16(o + 26, true);
    const extraLen = dv.getUint16(o + 28, true);
    const start = o + 30 + nameLen + extraLen;
    if (start + entry.cSize > bytes.length) throw new Error("bad zip entry");
    return bytes.subarray(start, start + entry.cSize);
  }

  /** Inflate (or pass through) an entry to raw bytes, enforcing `cap` with a
   *  STREAMING byte counter — chunks are summed as they arrive and the stream
   *  is CANCELLED the instant the running total exceeds `cap`, so a falsified
   *  central-directory size can't make us materialize a giant buffer first.
   *  No declared size (uSize/cSize) is trusted for the limit; the counter is.
   *  Returns { bytes, byteLength } (byteLength counts ACTUAL decoded bytes). */
  static async _readEntryBytes(bytes, entry, cap) {
    const data = CivitaiClient._entryData(bytes, entry);
    if (entry.method === 0) {
      // STORE: compressed == uncompressed, already fully present in-buffer and
      // bounded by cSize ≤ buffer; still enforce the cap.
      if (data.byteLength > cap) throw CivitaiClient._zipCapError("zip entry too large to unpack");
      return { bytes: data, byteLength: data.byteLength };
    }
    if (entry.method !== 8) throw new Error(`unsupported zip compression (method ${entry.method})`);
    if (typeof DecompressionStream !== "function") {
      throw new Error("this browser can't inflate zip archives");
    }
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        // abort mid-stream — never accumulate past the cap
        try { await reader.cancel(); } catch { /* already torn down */ }
        throw CivitaiClient._zipCapError("zip entry too large to unpack");
      }
      chunks.push(value);
    }
    // Peak memory here is ~2× the cap: the retained `chunks` (bounded to ≤ cap,
    // since we abort the instant `total` crosses it) plus the single contiguous
    // `out` copy we assemble from them. Bounded either way — no unbounded
    // buffer, no full-archive materialization.
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return { bytes: out, byteLength: total };
  }

  /** Read one zipEntries() entry as text (stored or DEFLATE), enforcing the
   *  per-entry uncompressed cap with a streaming byte counter (see
   *  _readEntryBytes) — a lying header can't expand unbounded. */
  static async zipReadText(bytes, entry, caps = CivitaiClient.ZIP_CAPS) {
    const { bytes: raw } = await CivitaiClient._readEntryBytes(bytes, entry, caps.entryBytes);
    return new TextDecoder().decode(raw);
  }

  /** Extract every parseable .json graph from zip bytes →
   *  [{name, graph, format}] (format per workflowFormat, "ui" first).
   *  Cap breaches (entry count, per-entry size, aggregate size) THROW with a
   *  clear message; an individually unparseable entry is merely skipped. The
   *  aggregate counter sums ACTUAL decoded bytes (not UTF-16 string length, so
   *  multibyte UTF-8 can't slip past the byte cap) and the per-entry read
   *  aborts streaming past its own cap before this ever sees a giant buffer. */
  static async workflowsFromZip(bytes, caps = CivitaiClient.ZIP_CAPS) {
    const out = [];
    let total = 0;
    for (const e of CivitaiClient.zipEntries(bytes, caps)) {
      if (!/\.json$/i.test(e.name) || /\/$/.test(e.name)) continue;
      // Cap the per-entry read to whatever aggregate budget REMAINS, so the
      // streaming counter also enforces the aggregate mid-inflation — an entry
      // that alone fits its own cap but would blow the archive total aborts
      // without materializing. min() keeps the per-entry cap when budget > it.
      const remaining = caps.totalBytes - total;
      const perEntryCap = Math.min(caps.entryBytes, Math.max(0, remaining));
      let read;
      try {
        read = await CivitaiClient._readEntryBytes(bytes, e, perEntryCap);
      } catch (err) {
        if (err && err.zipCap) {
          // distinguish the aggregate breach for a clearer message
          throw remaining < caps.entryBytes
            ? CivitaiClient._zipCapError("archive unpacks too large")
            : err;
        }
        continue; // undecodable entry — skip, don't fail the zip
      }
      total += read.byteLength;
      let graph;
      try { graph = JSON.parse(new TextDecoder().decode(read.bytes)); }
      catch { continue; } // unparseable entry — skip
      const format = CivitaiClient.workflowFormat(graph);
      if (format === "unknown") continue;
      out.push({ name: e.name, graph, format });
    }
    out.sort((a, b) => (a.format === b.format ? 0 : a.format === "ui" ? -1 : 1));
    return out;
  }

  /** Ordered generation params for the info panel. */
  static params(meta) {
    if (!meta) return [];
    const val = (v) => (v && typeof v === "object" && v.inputs ? v.inputs.value ?? "" : v);
    const rows = [
      ["Model", meta.Model], ["sampler", meta.sampler], ["scheduler", meta.scheduler],
      ["steps", meta.steps], ["cfg", meta.cfgScale], ["seed", meta.seed],
      ["denoise", meta.denoise],
      ["size", meta.width && meta.height ? `${coerceMessageText(val(meta.width))}×${coerceMessageText(val(meta.height))}` : null],
    ];
    // coerceMessageText (not String) so a structured param value can never become
    // "[object Object]" in the info panel or the outbound share-with-agent caption (#276).
    return rows.filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, coerceMessageText(val(v))]);
  }
}
