"""Same-origin CivitAI proxy for the panel's browser UI.

A browser cannot call ``civitai.red`` directly: CORS blocks it and JS cannot set
the ``User-Agent`` / ``Referer`` bot-gate headers CivitAI requires. So the panel's
CivitAI modal talks to these ComfyUI-origin routes instead, and this module — which
runs in the ComfyUI process — makes the real, header-injected calls server-side.

Routes (all under ``/comfyui_mcp_panel/civitai``):
  POST     /api            JSON passthrough to an allow-listed CivitAI host.
  GET      /media          Stream CDN image/video bytes (for <img>/<video> src).
  GET      /download       Stream a model-version file (workflow .json/.zip);
                           follows civitai's 307 to the signed CDN URL here,
                           dropping the Authorization header on the hop.
  POST     /oauth/start    Begin PKCE sign-in with a single-use loopback callback.
  POST     /oauth/complete Finish sign-in from the return address, for a browser
                           that cannot reach the loopback callback. comfyui-mcp
                           on that computer supplies it, or the user pastes it.
  POST     /oauth/cancel   Retire a pending sign-in for this browser attempt.
  GET      /oauth/status   Whether a valid session exists.
  POST     /oauth/logout   Drop the stored session.

The CivitAI OAuth tokens never reach the browser — only this server-side module
reads them.

A CivitAI API token saved through comfyui-mcp (the panel's API Keys card) is NOT
read here and is never sent to this host: it stays with the orchestrator. When
/download answers 401 for a gated file, the panel asks the orchestrator to fetch
that file with the saved token instead (web/js/lib/civitai-saved-token-file.js).
"""

import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import tempfile
import time
from urllib.parse import parse_qs, urlencode, urlparse

try:
    from . import media_bytes as _media_bytes
except ImportError:  # loaded by file path in the unit tests
    import media_bytes as _media_bytes

_log = logging.getLogger("comfyui_mcp_panel.civitai")

# --- CivitAI contract (mirrors comfyui-mcp-mobile/lib/features/civitai) ---------
_API_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
    ),
    "Referer": "https://civitai.red/",
}
# CivitAI's public image location — the same base its own site publishes as
# NEXT_PUBLIC_IMAGE_LOCATION and that appears in every image URL it serves. The
# path segment is the image host's public account path, not a credential.
_CDN_BASE = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA"
# Model-version file download endpoint. A module constant (not an inline literal)
# so the aiohttp-level integration test can point it at a local mock server.
_DOWNLOAD_BASE = "https://civitai.red/api/download/models/"

# Upper bound on a single proxied JSON body (/api). /media and /download were
# both capped and /api was not, so an accidental or hostile multi-hundred-MB
# upstream body was buffered whole inside the ComfyUI process and then shipped to
# the browser. Generous for anything CivitAI really returns — a 100-item
# /v1/models page is a few hundred KB.
#
# An over-cap body is REFUSED, never truncated: half a JSON document would reach
# the panel as an unparseable body, i.e. a brand-new misleading error substituted
# for the one #705 removed. Module-level (like _DOWNLOAD_BASE) so the
# aiohttp-level test can shrink it instead of moving 16 MB through the loopback.
_API_CAP = 16 * 1024 * 1024

# Marker stamped on error bodies THIS MODULE generates, so the panel can tell
# them apart from a body CivitAI produced (#705). Without it the browser sees
# only "some JSON with an error field" and would quote our own guard rails back
# at the user as "CivitAI said: redirect target not allowed" — the same class of
# misattribution the issue is about, just pointed the other way. Bodies forwarded
# from upstream are NEVER stamped: an absent marker means CivitAI spoke.
_PROXY_SOURCE = "comfyui-mcp-panel"


def _proxy_error(web, message, status, retryable=False):
    """A JSON error THIS proxy authored, tagged so the panel attributes it to the
    panel rather than to CivitAI.

    ``retryable`` is declared here rather than inferred from the status, because
    the status belongs to US and says nothing about whether trying again helps: a
    502 from the "could not reach CivitAI" path is worth retrying, and a 502 from
    the redirect allow-list guard is a deterministic refusal that will fail
    identically forever. Guessing from the number would tell the user to retry a
    request that cannot succeed — the wrong-advice half of #705.
    """
    return web.json_response(
        {"error": message, "source": _PROXY_SOURCE, "retryable": bool(retryable)},
        status=status,
    )


# The JSON client uses this one API origin. CDN and OAuth requests have
# dedicated handlers and must never be selected by a browser-provided URL.
_API_ORIGIN = "civitai.red"
_SEARCH_PATH = "/api/trpc/semanticImageSearch.search"
_REACTION_PATH = "/api/trpc/reaction.toggle"
_COLLECTION_WRITES = {"/api/trpc/collection.saveItem", "/api/trpc/collection.upsert"}
_GENERATION_PATH = "/api/trpc/image.getGenerationData"
# The only calls the signed-in user's session is ever attached to: exactly what
# the panel's CivitAI view does for them. Everything else goes out signed out.
_SESSION_READS = {
    _SEARCH_PATH,
    _GENERATION_PATH,
    "/api/trpc/collection.getAllUser",
    "/api/trpc/image.getInfinite",
}
_SESSION_WRITES = _COLLECTION_WRITES | {_REACTION_PATH}
# Everything the panel's CivitAI view asks for. A request for any other path is
# refused, so the caller's address only chooses among these.
_API_PATHS = _SESSION_READS | _SESSION_WRITES | {
    "/api/trpc/leaderboard.getLeaderboard",
    "/api/v1/creators",
    "/api/v1/images",
    "/api/v1/models",
}
_MODEL_PATH = re.compile(r"/api/v1/models/[0-9]{1,20}")


def _search_scope_denied(text):
    """Only CivitAI's specific tRPC missing-scope response, not a generic 403."""
    if len(text) > 65536:
        return False
    try:
        error = json.loads(text)["error"]
        error = error.get("json", error)
        return (
            error.get("code") == -32003
            and error.get("data", {}).get("code") == "FORBIDDEN"
            and error.get("message", "").strip().rstrip(".")
            == "Your API key does not have the required scope for this action"
        )
    except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
        return False


# Request headers the BROWSER may contribute to a proxied /api call. Everything
# else in the spec's ``headers`` is dropped: the browser must never be able to
# supply a credential (Authorization, Cookie, an API-key header) or retarget the
# request (Host), and it must never override the bot-gate headers this module
# sets. The OAuth bearer is attached server-side by _authed_headers alone.
_BROWSER_HEADER_ALLOWLIST = frozenset({"accept", "accept-language", "content-type"})


def _browser_headers(extra):
    """The subset of browser-supplied headers that may be forwarded upstream."""
    if not isinstance(extra, dict):
        return {}
    return {
        k: v
        for k, v in extra.items()
        if isinstance(k, str)
        and isinstance(v, str)
        and k.lower() in _BROWSER_HEADER_ALLOWLIST
    }

_OAUTH_CLIENT_ID = "1913e640-a9f7-4a4e-ae14-844d3b347555"  # public native client, no secret
# UserRead(1) | MediaRead(32) | CollectionsRead(131072) | CollectionsWrite(262144)
# | SocialWrite(524288) — SocialWrite is what reaction.toggle needs; the original
# 262177 mislabeled 262144 as CollectionsRead, so likes/collections 403'd.
_OAUTH_SCOPE = "917537"
_OAUTH_AUTHORIZE = "https://auth.civitai.com/api/auth/oauth/authorize"
_OAUTH_EXCHANGE_URL = "https://auth.civitai.com/api/auth/oauth/token"
_OAUTH_USERINFO_URL = "https://auth.civitai.com/api/auth/oauth/userinfo"
_CALLBACK_PATH = "/comfyui_mcp_panel/civitai/oauth/callback"


def _token_path():
    """Server-side JSON file holding the OAuth session. Under the ComfyUI user dir
    when available, else the pack directory."""
    try:
        import folder_paths  # type: ignore

        base = folder_paths.get_user_directory()
    except Exception:
        base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    d = os.path.join(base, "comfyui-mcp-panel")
    try:
        os.makedirs(d, exist_ok=True)
    except Exception:
        _log.debug("civitai token-store op failed", exc_info=True)
    return os.path.join(d, "civitai-oauth.json")


def _load_tokens():
    try:
        with open(_token_path(), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _save_tokens(tok):
    """Private creation and atomic replacement, including on token rotation."""
    tmp = None
    try:
        path = _token_path()
        fd, tmp = tempfile.mkstemp(prefix=".civitai-", dir=os.path.dirname(path))
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(tok, f)
        os.replace(tmp, path)
        return True
    except OSError:
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass
        return False


def _clear_tokens():
    try:
        os.remove(_token_path())
    except FileNotFoundError:
        pass
    except OSError:
        return False
    return True


def _session_tokens(data):
    """Keep the minimum session data. Never display or log exchange replies."""
    if not isinstance(data, dict):
        return None
    access = data.get("access_token")
    refresh = data.get("refresh_token")
    if not isinstance(access, str) or not access.strip():
        return None
    try:
        lifetime = int(data.get("expires_in", 3600))
    except (TypeError, ValueError, OverflowError):
        return None
    if lifetime <= 0:
        return None
    return {
        "access": access,
        "refresh": refresh if isinstance(refresh, str) and refresh else None,
        "exp": time.time() + min(lifetime, 86400),
    }


def _pkce_pair():
    verifier = base64.urlsafe_b64encode(os.urandom(48)).rstrip(b"=").decode("ascii")
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _host_ok(url):
    try:
        target = urlparse(url)
        return (
            target.scheme == "https"
            and target.netloc.lower() == _API_ORIGIN
            and (target.path in _API_PATHS or _MODEL_PATH.fullmatch(target.path) is not None)
        )
    except Exception:
        return False


# --- /download redirect SSRF guard -------------------------------------------
# civitai's signed download URLs live on a few CDN hosts. Live-verified 2026-07:
#   * signed-OUT / older files  → b2.civitai.com (Backblaze B2)
#   * signed-IN / newer files   → civitai's Cloudflare R2 delivery worker,
#       civitai-delivery-worker-prod.<civitai-account>.r2.cloudflarestorage.com
# A /download redirect may ONLY land on these — a compromised upstream must not
# be able to steer this server-side fetch at loopback/RFC1918/link-local/
# metadata targets (and _resolves_public() re-checks every resolved address).
_DL_REDIRECT_HOSTS = ("civitai.com", "civitai.red", "backblazeb2.com")
# civitai's own Cloudflare R2 delivery worker: the worker-name prefix pins it to
# civitai's delivery service (an attacker can't publish under this exact worker
# name on civitai's account), and the r2.cloudflarestorage.com suffix keeps it
# on Cloudflare's public object store. _resolves_public still blocks internal IPs.
_R2_DELIVERY_PREFIX = "civitai-delivery-worker-prod."
_R2_DELIVERY_SUFFIX = ".r2.cloudflarestorage.com"


def _redirect_host_ok(host):
    """True when a redirect host is a civitai download CDN — civitai/B2 (exact
    or subdomain) or civitai's signed Cloudflare R2 delivery worker."""
    if not isinstance(host, str) or not host:
        return False
    h = host.lower().rstrip(".")
    if any(h == base or h.endswith("." + base) for base in _DL_REDIRECT_HOSTS):
        return True
    return h.startswith(_R2_DELIVERY_PREFIX) and h.endswith(_R2_DELIVERY_SUFFIX)


# What /media accepts from the browser and serves back.
_MEDIA_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_MEDIA_TRANSFORM = re.compile(r"[A-Za-z0-9_=,-]{1,200}")
_MEDIA_EXTS = frozenset({"jpeg", "jpg", "png", "webp", "gif", "mp4", "webm"})


# Served from ComfyUI's own origin, so only plain picture and video types: never a
# page, a script or a vector image that can carry one.
_MEDIA_TYPES = frozenset({
    "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif",
    "video/mp4", "video/webm", "application/octet-stream",
})


# An IPv6-only network reaches an IPv4 site at this prefix plus the site's IPv4 address.
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def _ip_public(ip_str):
    """True when the address is a plain public one — not private, loopback,
    link-local, shared (100.64.0.0/10: carrier NAT, Tailscale, some cloud metadata
    services), reserved, multicast, or unspecified. IPv4-mapped and NAT64 addresses
    are judged by the IPv4 address inside, so ::ffff:127.0.0.1 can't smuggle
    loopback through."""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip in _NAT64:
            ip = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        elif ip.sixtofour is not None or ip.teredo is not None or ip.is_site_local:
            # Tunnels that carry an IPv4 address inside, and the old private range.
            return False
    return ip.is_global and not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


def _is_auth_redirect(path, query):
    """True when a download redirect points at civitai's sign-in wall — live:
    307 → ``/login?returnUrl=…&reason=download-auth``. Such a file is gated;
    the proxy returns 401 instead of chasing the login page and handing its
    HTML back as if it were the download."""
    return (path or "").startswith("/login") or "reason=download-auth" in (query or "")


async def _resolves_public(host):
    """Resolve ``host`` and require EVERY answer to be public — a DNS name
    with any private/loopback record is rejected outright (DNS-rebinding to
    internal ranges)."""
    import asyncio

    try:
        infos = await asyncio.get_running_loop().getaddrinfo(
            host, 443, type=socket.SOCK_STREAM
        )
    except Exception:
        return False
    ips = {info[4][0] for info in infos}
    return bool(ips) and all(_ip_public(ip) for ip in ips)


def _public_only_resolver(is_public=None):
    """An aiohttp resolver that refuses to hand over a non-public address.

    ``_resolves_public`` checks a name before a hop, but the connection then
    resolves the name AGAIN, and a hostile DNS server can answer the two lookups
    differently. Filtering inside the resolver the connector itself uses closes
    that gap: the address that was checked is the address that is dialed.
    """
    from aiohttp.abc import AbstractResolver
    from aiohttp.resolver import ThreadedResolver

    check = is_public or _ip_public

    class _PublicOnlyResolver(AbstractResolver):
        def __init__(self):
            self._inner = ThreadedResolver()

        async def resolve(self, host, port=0, family=socket.AF_INET):
            infos = await self._inner.resolve(host, port, family)
            for info in infos:
                if not check(info["host"]):
                    raise OSError(
                        "refusing to reach {}: it resolves to a non-public address".format(host)
                    )
            return infos

        async def close(self):
            await self._inner.close()

    return _PublicOnlyResolver()


def _failure_kind(error):
    """Why a request to CivitAI failed, in fixed words. The exception's own text
    can name local addresses and files, so it only goes to ComfyUI's log."""
    import aiohttp

    if isinstance(error, (asyncio.TimeoutError, TimeoutError)):
        return "the request timed out"
    if isinstance(error, (aiohttp.ClientConnectorCertificateError, aiohttp.ClientSSLError)):
        return "the secure connection could not be verified"
    if isinstance(error, aiohttp.ClientConnectorError):
        return "the connection could not be opened (network, DNS or firewall)"
    if isinstance(error, (aiohttp.ClientError, OSError)):
        return "the connection was interrupted"
    return "unexpected error"


def _grant_marker(header):
    """Compare grants across requests without holding on to their credentials."""
    return hashlib.sha256(header.encode("utf-8")).digest()


def _saved_grant():
    tok = _load_tokens()
    access = tok.get("access") if isinstance(tok, dict) else None
    return _grant_marker("Bearer " + access) if isinstance(access, str) and access else None


async def _issuer_rejected_access(session, access):
    """An endpoint denial alone does not prove the grant was revoked (#2377)."""
    from aiohttp import ClientError, ClientTimeout

    try:
        async with session.get(
            _OAUTH_USERINFO_URL,
            headers={"Authorization": "Bearer " + access},
            allow_redirects=False,
            timeout=ClientTimeout(total=3),
        ) as response:
            # Leave profile data unread. Only an explicit invalid_token from
            # the issuer is evidence against the locally stored expiration.
            if response.status != 401 or response.content_type != "application/json":
                return False
            data = bytearray()
            async for chunk in response.content.iter_chunked(4096):
                data += chunk
                if len(data) > 4096:
                    return False
            error = json.loads(data)
            return isinstance(error, dict) and error.get("error") == "invalid_token"
    except (ClientError, asyncio.TimeoutError, OSError, ValueError):
        return False


async def _valid_access_token(session, *, verify_access=False):
    """Called under the session lock. A rotating refresh token is single use."""
    from aiohttp import ClientError

    tok = _load_tokens()
    if not isinstance(tok, dict) or not isinstance(tok.get("access"), str) or not tok["access"]:
        return None
    expires = tok.get("exp")
    if not isinstance(expires, (float, int)):
        return None
    if verify_access and expires > time.time() and await _issuer_rejected_access(session, tok["access"]):
        # Keep this grant expired even if the one-use rotation loses its reply.
        expires = 0
        if not tok.get("refresh"):
            _clear_tokens()
            return None
    if expires > time.time() + 60:
        return tok["access"]
    refresh = tok.get("refresh")
    # Retire the previous refresh token before sending it. Even a disconnected
    # request can have succeeded at the issuer, so replay could revoke the chain.
    if not isinstance(refresh, str) or not refresh or not _save_tokens({**tok, "refresh": None, "exp": expires}):
        return tok["access"] if expires > time.time() else None
    try:
        async with session.post(
            _OAUTH_EXCHANGE_URL,
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh,
                "client_id": _OAUTH_CLIENT_ID,
            },
            allow_redirects=False,
        ) as resp:
            if resp.status == 200:
                new = _session_tokens(await resp.json())
                if new and _save_tokens(new):
                    return new["access"]
            elif resp.status in (400, 401):
                _clear_tokens()
                return None
    except (ClientError, asyncio.TimeoutError, OSError, ValueError):
        # The issuer may have rotated it. Only the unexpired access grant is usable.
        return tok["access"] if expires > time.time() else None
    return tok["access"] if expires > time.time() else None


# One callback listener per ComfyUI instance. Civitai's redirectUriMatches
# accepts a free loopback port with the registered scheme and path (RFC 8252
# §7.3). ComfyUI's origin middleware stays in force on every ComfyUI route.
_LOGIN_TTL = 240
# A remote browser also has to copy the return address back into the panel.
_REMOTE_LOGIN_TTL = 600
_LOGIN_HOST = "127.0.0.1"


def _local_login_request(request):
    """Whether the browser and ComfyUI share a machine, so loopback reaches both."""
    try:
        remote = ipaddress.ip_address(request.remote)
        mapped = getattr(remote, "ipv4_mapped", None)
        if not (remote.is_loopback or (mapped and mapped.is_loopback)):
            return False
        origin = request.headers.get("Origin", "")
        target = urlparse(origin)
        return (
            request.headers.get("Sec-Fetch-Site", "same-origin") == "same-origin"
            and target.scheme in ("http", "https")
            and target.hostname in ("127.0.0.1", "localhost", "::1")
            and target.username is None and target.password is None
            and origin.lower() == (request.scheme + "://" + request.host).lower()
        )
    except (TypeError, ValueError):
        return False


def _login_request(request):
    """Start, complete, cancel and logout come from a page this ComfyUI served.

    The page may be open on another computer (LAN address, hostname, TLS proxy).
    Browsers omit Sec-Fetch-Site on plain-HTTP LAN origins but always send Origin
    on a POST, so Origin is required and must name the host that was contacted.
    The scheme is not compared: behind a TLS proxy ComfyUI itself sees http."""
    if _local_login_request(request):
        return True
    try:
        origin = request.headers.get("Origin", "")
        target = urlparse(origin)
        return (
            request.headers.get("Sec-Fetch-Site", "same-origin") == "same-origin"
            and target.scheme in ("http", "https")
            and bool(target.hostname)
            and target.username is None and target.password is None
            and origin.lower() == (target.scheme + "://" + request.host).lower()
        )
    except (TypeError, ValueError):
        return False


def _login_page(web, status):
    """Only static copy reaches the popup. Never echo codes or provider responses."""
    ok = status == 200
    title = "Signed in to CivitAI" if ok else "CivitAI sign-in did not complete"
    detail = "Return to ComfyUI." if ok else "Close this window and try signing in again from ComfyUI."
    nonce = secrets.token_urlsafe(20)
    return web.Response(
        status=status, content_type="text/html",
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-" + nonce + "'",
        },
        text=(
            "<!doctype html><meta charset=utf-8><title>" + title + "</title>"
            "<h2>" + title + "</h2><p>" + detail + "</p>"
            "<script nonce='" + nonce + "'>history.replaceState(null,'',location.pathname);"
            + ("window.close();" if ok else "") + "</script>"
        ),
    )


class _LoopbackLogin:
    """A single-use PKCE exchange. The state never appears in a status reply."""

    def __init__(self, web, session_factory, token_lock):
        self.web = web
        self.session_factory = session_factory
        self.token_lock = token_lock
        self.lock = asyncio.Lock()
        self.current = None
        self.retiring = set()

    def _retire(self, flow):
        if self.current is not flow:
            return
        self.current = None
        flow["timer"].cancel()
        flow.pop("verifier", None)
        flow.pop("state", None)
        # cleanup() drains in-flight handlers. Calling it inline from the
        # callback itself would wait for the response we have yet to send.
        if flow["runner"]:
            task = asyncio.create_task(flow["runner"].cleanup())
            self.retiring.add(task)
            task.add_done_callback(self.retiring.discard)

    async def cancel(self, attempt=None):
        async with self.lock:
            flow = self.current
            if flow and (attempt is None or attempt == flow["attempt"]):
                self._retire(flow)

    async def shutdown(self, _app):
        await self.cancel()
        if self.retiring:
            await asyncio.gather(*self.retiring, return_exceptions=True)

    async def begin(self, stay_signed_in, ttl=None, browser_port=None):
        """``browser_port`` is a listener on the browser's own computer, held by
        comfyui-mcp there. ComfyUI then opens none and waits for complete()."""
        async with self.lock:
            if self.current:
                self._retire(self.current)
            verifier, challenge = _pkce_pair()
            flow = {
                "state": secrets.token_urlsafe(32), "attempt": secrets.token_urlsafe(16),
                "verifier": verifier, "claimed": False, "stay": stay_signed_in,
            }
            runner = None
            try:
                if browser_port is None:
                    app = self.web.Application(client_max_size=1024)

                    async def callback(request):
                        return await self._callback(flow, request)

                    app.router.add_get(_CALLBACK_PATH, callback, allow_head=False)
                    # A callback URL may contain a short-lived authorization code.
                    runner = self.web.AppRunner(app, access_log=None, shutdown_timeout=2)
                    await runner.setup()
                    site = self.web.TCPSite(runner, _LOGIN_HOST, 0)
                    await site.start()
                    address, port = runner.addresses[0][:2]
                    if address != _LOGIN_HOST or not port:
                        raise OSError("could not open local callback")
                else:
                    port = browser_port
                flow["authority"] = "{}:{}".format(_LOGIN_HOST, port)
                flow["redirect"] = "http://" + flow["authority"] + _CALLBACK_PATH
                flow["runner"] = runner
                loop = asyncio.get_running_loop()
                flow["expires"] = loop.time() + (_LOGIN_TTL if ttl is None else ttl)
                flow["timer"] = loop.call_at(flow["expires"], self._retire, flow)
                self.current = flow
            except BaseException:
                if runner:
                    await runner.cleanup()
                raise

            params = {
                "response_type": "code",
                "client_id": _OAUTH_CLIENT_ID,
                "redirect_uri": flow["redirect"],
                "scope": _OAUTH_SCOPE + (" offline_access" if stay_signed_in else ""),
                "state": flow["state"],
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }
            return {"authorize_url": _OAUTH_AUTHORIZE + "?" + urlencode(params), "attempt": flow["attempt"]}

    def _active(self, flow):
        return self.current is flow and asyncio.get_running_loop().time() < flow["expires"]

    async def _callback(self, flow, request):
        # Only this origin's exact GET route exists on the listener.
        if request.host != flow["authority"]:
            return _login_page(self.web, 400)
        query = {key: request.query.getall(key) for key in request.query}
        return _login_page(self.web, await self._redeem(flow, query) or 400)

    async def complete(self, attempt, address):
        """Redeem a return address the panel sent. None means it is not this
        attempt's address, which leaves the attempt open for another try."""
        flow = self.current
        if (not flow or not isinstance(attempt, str) or not isinstance(address, str)
                or not secrets.compare_digest(attempt.encode(), flow["attempt"].encode())):
            return None
        address = address.strip()
        if "://" not in address:  # some browsers hide the scheme when copying
            address = "http://" + address
        try:
            target = urlparse(address)
            query = parse_qs(target.query, keep_blank_values=True)
        except ValueError:
            return None
        if (target.scheme, target.netloc, target.path) != ("http", flow["authority"], _CALLBACK_PATH):
            return None
        return await self._redeem(flow, query)

    async def _redeem(self, flow, query):
        # Wrong states cannot consume the pending attempt or cause a token request.
        states = query.get("state", [])
        if (not self._active(flow) or flow["claimed"] or len(states) != 1
                or not secrets.compare_digest(states[0].encode(), flow["state"].encode())):
            return None
        flow["claimed"] = True
        try:
            codes = query.get("code", [])
            if "error" in query or len(codes) != 1 or not codes[0]:
                return 400
            async with self.session_factory() as session:
                async with session.post(
                    _OAUTH_EXCHANGE_URL,
                    data={
                        "grant_type": "authorization_code",
                        "code": codes[0],
                        "redirect_uri": flow["redirect"],
                        "client_id": _OAUTH_CLIENT_ID,
                        "code_verifier": flow["verifier"],
                    },
                    allow_redirects=False,
                ) as resp:
                    if resp.status != 200:
                        return 400
                    tokens = _session_tokens(await resp.json())
            if tokens and not flow["stay"]:
                tokens["refresh"] = None
            async with self.token_lock:
                if not tokens or not self._active(flow) or not _save_tokens(tokens):
                    return 400
            return 200
        except Exception:
            return 502
        finally:
            self._retire(flow)


def register(routes, web, app=None, cross_origin_denial=None, private_denial=None):
    """Register the CivitAI proxy routes on ``PromptServer.instance.routes``.

    Both checks are the pack's own (callables taking the request; ``None`` lets it
    through). ``cross_origin_denial`` refuses another site's page.
    ``private_denial`` also refuses a caller on another computer that names no page;
    it guards the user's CivitAI session. Neither is a login."""
    import aiohttp  # ComfyUI ships aiohttp
    from yarl import URL  # aiohttp's own URL type (for manual redirect joins)

    def _session(timeout=30):
        """For CivitAI's own fixed addresses. Some VPNs and proxies answer every name
        with a non-public address, so these must not go through _public_session."""
        return aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout), cookie_jar=aiohttp.DummyCookieJar())

    def _public_session(timeout):
        """For addresses a redirect names: it can only connect to public ones, checked
        as it dials."""
        return aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=timeout),
            cookie_jar=aiohttp.DummyCookieJar(),
            connector=aiohttp.TCPConnector(resolver=_public_only_resolver()),
        )

    def _refused(request):
        if cross_origin_denial is not None and cross_origin_denial(request) is not None:
            return _proxy_error(web, "this route only answers the ComfyUI page it was served from. "
                                "Behind a reverse proxy, pass the Host header through "
                                "(nginx: proxy_set_header Host $http_host;)", 403)
        return None

    def _may_use_session(request):
        return private_denial is None or private_denial(request) is None

    token_lock = asyncio.Lock()
    login_flow = _LoopbackLogin(web, _session, token_lock)
    if app is not None and not app.on_cleanup.frozen:
        app.on_cleanup.append(login_flow.shutdown)

    last_media_rotation = None
    rejected_write = None

    async def _renew_metadata(session, denied):
        """Retry only with a proven successor of the rejected grant."""
        nonlocal last_media_rotation
        old = _grant_marker(denied)
        async with token_lock:
            current = _saved_grant()
            # Another metadata read may have rotated the grant. Never use
            # a new login to finish an old account's request.
            if not current or (current != old and last_media_rotation != (old, current)):
                return None
            access = await _valid_access_token(session, verify_access=current == old)
            if not access or "Bearer " + access == denied:
                return None
            renewed = "Bearer " + access
            last_media_rotation = (old, _grant_marker(renewed))
            return renewed

    async def _authed_headers(session, want_auth, *, verify_reaction=False):
        headers = dict(_API_HEADERS)
        if want_auth:
            async with token_lock:
                access = await _valid_access_token(session, verify_access=verify_reaction)
            if access:
                headers["Authorization"] = "Bearer " + access
        return headers

    @routes.post("/comfyui_mcp_panel/civitai/api")
    async def _civitai_api(request):
        nonlocal rejected_write
        # Body: {url, method?, headers?, body?, auth?}. `url` must be an allow-listed
        # CivitAI API URL. Only reads can be retried. A second toggle undoes the first.
        refused = _refused(request)
        if refused is not None:
            return refused
        try:
            spec = await request.json()
        except Exception:
            return _proxy_error(web, "the panel sent an invalid JSON request spec", 400)
        if not isinstance(spec, dict):
            return _proxy_error(web, "invalid request spec", 400)
        url = spec.get("url")
        if not isinstance(url, str) or not _host_ok(url):
            return _proxy_error(web, "that URL host is not on the CivitAI allow-list", 400)
        method = spec.get("method", "GET")
        if not isinstance(method, str) or method.upper() not in ("GET", "POST"):
            return _proxy_error(web, "unsupported request method", 400)
        method = method.upper()
        extra = _browser_headers(spec.get("headers"))
        body = spec.get("body")

        async with _session() as session:
            path = urlparse(url).path
            reaction = method == "POST" and path == _REACTION_PATH
            collection_write = method == "POST" and path in _COLLECTION_WRITES
            use_session = bool(spec.get("auth")) and path in (_SESSION_READS if method == "GET" else _SESSION_WRITES)
            if use_session and not _may_use_session(request):
                return _proxy_error(web, "the CivitAI session is only used for the page this ComfyUI serves", 403)
            headers = await _authed_headers(session, use_session, verify_reaction=reaction)
            if reaction and "Authorization" not in headers:
                return _proxy_error(web, "Sign in to CivitAI before reacting.", 401)
            if collection_write and "Authorization" not in headers:
                return _proxy_error(web, "Sign in to CivitAI before updating a collection.", 401)
            headers.update(extra)
            data = None
            if body is not None:
                data = body if isinstance(body, str) else json.dumps(body)
                headers.setdefault("content-type", "application/json")
            read = method == "GET"
            final_read = False
            # At most three normal reads plus one public search or renewed
            # metadata read. Never replay writes after an uncertain result.
            for attempt in range(4):
                retry = read and not final_read and attempt < 2
                try:
                    async with session.request(
                        method, url, data=data, headers=headers, allow_redirects=False
                    ) as resp:
                        if 300 <= resp.status < 400:
                            return _proxy_error(web, "unexpected CivitAI API redirect", 502)
                        if resp.status in (429, 503) and retry:
                            await asyncio.sleep(0.35 * (2**attempt))
                            continue
                        # Read in bounded chunks rather than resp.text(): the
                        # body is untrusted and, on an error, is exactly what
                        # the panel now quotes back to the user (#705), so it
                        # must not be able to grow without limit on the way.
                        buf = bytearray()
                        over = False
                        async for chunk in resp.content.iter_chunked(1 << 16):
                            buf += chunk
                            if len(buf) > _API_CAP:
                                over = True
                                break
                        if over:
                            return _proxy_error(
                                web,
                                "CivitAI's response exceeded the {} MB proxy limit and was "
                                "discarded rather than truncated".format(_API_CAP // (1024 * 1024)),
                                502,
                            )
                        try:
                            text = buf.decode(resp.charset or "utf-8", errors="replace")
                        except LookupError:
                            # Upstream named a charset this Python doesn't know;
                            # decode permissively rather than 500 on the panel.
                            text = buf.decode("utf-8", errors="replace")
                        if resp.status == 401 and "Authorization" in headers:
                            if reaction or collection_write:
                                # Verify the grant on the next status check. Repeating
                                # a write could undo a Like or create a duplicate folder.
                                marker = _grant_marker(headers["Authorization"])
                                if marker == _saved_grant():
                                    rejected_write = marker
                            elif read and not final_read and path == _GENERATION_PATH:
                                renewed = await _renew_metadata(session, headers["Authorization"])
                                if renewed:
                                    headers["Authorization"] = renewed
                                    final_read = True
                                    continue
                        if (
                            read
                            and resp.status == 403
                            and "Authorization" in headers
                            and path == _SEARCH_PATH
                            and _search_scope_denied(text)
                        ):
                            del headers["Authorization"]
                            final_read = True
                            continue
                        # NOTE: the body is forwarded VERBATIM with the upstream
                        # status — the panel's client is what turns it into a
                        # user-facing sentence (bounded, credential-redacted,
                        # attributed; see describeUpstreamFailure). content_type
                        # is stamped json even when CivitAI answered with HTML,
                        # so the client sniffs the body and never trusts this.
                        return web.Response(
                            body=text,
                            status=resp.status,
                            content_type="application/json",
                        )
                except Exception as e:  # network flake
                    if not retry:
                        if not read:
                            return _proxy_error(web, "CivitAI did not confirm the change. Check its status before trying again.", 502)
                        _log.warning("civitai api failed: %s (%s)", _failure_kind(e), type(e).__name__)
                        return _proxy_error(web, "could not reach CivitAI: " + _failure_kind(e), 502, retryable=True)
        return _proxy_error(web, "could not reach CivitAI", 502, retryable=True)

    # Upper bound on a single proxied media body (thumbs + full images). Generous
    # for any real CivitAI asset; caps memory for a hostile/oversize upstream.
    _MEDIA_CAP = 32 * 1024 * 1024

    @routes.get("/comfyui_mcp_panel/civitai/media")
    async def _civitai_media(request):
        # ?uuid=&transform=&ext=  → stream the CDN bytes with bot-gate headers.
        # Each value is one plain path segment, so it cannot change the URL's path.
        refused = _refused(request)
        if refused is not None:
            return refused
        uuid = request.query.get("uuid", "")
        transform = request.query.get("transform", "width=450")
        ext = request.query.get("ext", "jpeg")
        if not _MEDIA_ID.fullmatch(uuid) or not _MEDIA_TRANSFORM.fullmatch(transform) or ext not in _MEDIA_EXTS:
            return web.Response(status=400, text="uuid, transform or ext is not valid")
        url = "{}/{}/{}/x.{}".format(_CDN_BASE, uuid, transform, ext)
        async with _session() as session, _public_session(30) as redirected:
            try:
                for _ in range(4):
                    async with session.get(url, headers=_API_HEADERS, allow_redirects=False) as resp:
                        if resp.status in _REDIRECTS:
                            # The CDN sends most images on to CivitAI's storage. Follow
                            # only there, by the same rule as /download.
                            target = resp.url.join(URL(resp.headers.get("Location", "")))
                            if (
                                target.scheme != "https"
                                or not _redirect_host_ok(target.host)
                                or not await _resolves_public(target.host)
                            ):
                                return web.Response(status=502, text="CivitAI redirected the image to a host this proxy will not follow")
                            url = target
                            session = redirected
                            continue
                        if resp.status != 200:
                            return web.Response(status=resp.status)
                        ctype = resp.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip().lower()
                        if ctype not in _MEDIA_TYPES:
                            return web.Response(status=502, text="CivitAI did not return an image or video")
                        # Bound memory: refuse an over-cap body up front, and read in
                        # chunks so a length-less/lying upstream can't stream past the
                        # cap into an unbounded buffer. Media (thumbs + full images) is
                        # comfortably under _MEDIA_CAP; abuse is truncated to a 413.
                        if (resp.content_length or 0) > _MEDIA_CAP:
                            return web.Response(status=413, text="media too large")
                        chunks = []
                        total = 0
                        async for chunk in resp.content.iter_chunked(1 << 16):
                            total += len(chunk)
                            if total > _MEDIA_CAP:
                                return web.Response(status=413, text="media too large")
                            chunks.append(chunk)
                        body = b"".join(chunks)
                        # The header above is only CivitAI's claim; the bytes decide.
                        head = body[:_media_bytes.HEAD_BYTES]
                        kind = _media_bytes.image_type(head) or _media_bytes.video_type(head)
                        if kind is None:
                            return web.Response(status=502, text="CivitAI did not return an image or video")
                        return web.Response(
                            body=body,
                            content_type=kind,
                            headers={"Cache-Control": "public, max-age=86400", **_media_bytes.NOSNIFF},
                        )
                return web.Response(status=502, text="CivitAI redirected the image too many times")
            except Exception as e:
                _log.warning("civitai media failed: %s (%s)", _failure_kind(e), type(e).__name__)
                return web.Response(status=502, text="could not load the image from CivitAI")

    # Model-version file download (the Workflows tab's "load onto canvas").
    # The /api JSON passthrough is text-only, so binary zips need a byte route.
    # Live behavior (2026-07): GET /api/download/models/{id} 307s to a
    # pre-SIGNED b2.civitai.com URL — redirects are followed HERE, manually,
    # so the OAuth Authorization header is dropped on the cross-host hop
    # (B2 rejects requests carrying both its query signature and a foreign
    # Authorization header). Many workflow files download signed-out; gated
    # ones (early access etc.) surface their 401/403 to the panel as-is.
    _ERROR_CAP = 64 * 1024
    _DL_CAP = 100 * 1024 * 1024  # workflow archives are KB-sized; 100MB is generous
    _REDIRECTS = (301, 302, 303, 307, 308)

    @routes.get("/comfyui_mcp_panel/civitai/download")
    async def _civitai_download(request):
        refused = _refused(request)
        if refused is not None:
            return refused
        version_id = request.query.get("versionId", "")
        if not (version_id.isascii() and version_id.isdigit()):
            return _proxy_error(web, "a numeric versionId is required", 400)
        q = {k: request.query[k] for k in ("type", "format") if request.query.get(k)}
        url = _DOWNLOAD_BASE + version_id
        if q:
            url += "?" + urlencode(q)
        async with _session(300) as session, _public_session(300) as redirected:
            # OAuth when signed in, and only for our own page or a local program.
            headers = await _authed_headers(session, _may_use_session(request))
            streaming = False  # once True, headers are sent — no 502 fallback
            try:
                for _ in range(5):
                    async with session.get(
                        url, headers=headers, allow_redirects=False
                    ) as resp:
                        if resp.status in _REDIRECTS:
                            loc = resp.headers.get("Location")
                            if not loc:
                                return _proxy_error(web, "CivitAI sent a redirect with no Location header", 502, retryable=True)
                            u = resp.url.join(URL(loc))
                            # A redirect to civitai's own /login (live: 307 →
                            # /login?returnUrl=…&reason=download-auth) means the
                            # file is gated — the signed-out (or under-scoped)
                            # session can't fetch it. Return a clean 401 so the
                            # panel shows its "sign in via the account button"
                            # hint deterministically, instead of chasing the
                            # login page and handing back its HTML as the file.
                            if _is_auth_redirect(u.path, u.query_string):
                                return _proxy_error(web, "sign-in required to download this file", 401)
                            # SSRF guard: only follow to https on a civitai/B2
                            # host, and only when EVERY address it resolves to
                            # is public — never loopback/RFC1918/link-local/
                            # metadata, even via a rebinding DNS answer.
                            if u.scheme != "https" or not _redirect_host_ok(u.host):
                                return _proxy_error(web, "CivitAI redirected the download to a host this proxy will not follow", 502)
                            if not await _resolves_public(u.host):
                                return _proxy_error(web, "CivitAI redirected the download to a host this proxy will not follow", 502)
                            url = str(u)
                            headers = dict(_API_HEADERS)  # drop Authorization on the hop
                            session = redirected
                            continue
                        if resp.status != 200:
                            # CivitAI's own explanation, bounded, and never as a page.
                            reason = bytearray()
                            async for chunk in resp.content.iter_chunked(1 << 14):
                                reason += chunk
                                if len(reason) > _ERROR_CAP:
                                    break
                            return web.Response(
                                status=resp.status,
                                text=reason[:_ERROR_CAP].decode("utf-8", errors="replace"),
                                headers={"X-Content-Type-Options": "nosniff"},
                            )
                        # A 200 that is an HTML page (not a file) is a rendered
                        # login/interstitial — treat it as auth-required rather
                        # than handing the panel an HTML "workflow" to choke on.
                        ctype = (resp.headers.get("Content-Type") or "").lower()
                        if ctype.startswith("text/html"):
                            return _proxy_error(web, "sign-in required to download this file", 401)
                        if (resp.content_length or 0) > _DL_CAP:
                            return _proxy_error(web, "the file is larger than the {} MB download limit".format(_DL_CAP // (1024 * 1024)), 413)
                        # This route exists for workflow files: a zip or JSON, by its
                        # first bytes, and nothing else.
                        head = b""
                        while len(head) < _media_bytes.HEAD_BYTES:
                            chunk = await resp.content.read(_media_bytes.HEAD_BYTES - len(head))
                            if not chunk:
                                break
                            head += chunk
                        if not _media_bytes.is_workflow_file(head):
                            return _proxy_error(web, "CivitAI did not return a workflow file (.json or .zip)", 502)
                        # Stream through — no 100MB buffer. Past the cap the
                        # headers are already gone, so abort the connection:
                        # the browser sees a failed fetch, never a silently
                        # truncated file.
                        out = web.StreamResponse(status=200, headers=_media_bytes.NOSNIFF)
                        out.content_type = "application/octet-stream"
                        # A compressed answer is unpacked here, so its length is not ours.
                        if resp.content_length and "Content-Encoding" not in resp.headers:
                            out.content_length = resp.content_length
                        await out.prepare(request)
                        streaming = True
                        await out.write(head)
                        total = len(head)
                        async for chunk in resp.content.iter_chunked(1 << 16):
                            total += len(chunk)
                            if total > _DL_CAP:
                                if request.transport is not None:
                                    request.transport.close()
                                return out
                            await out.write(chunk)
                        await out.write_eof()
                        return out
                return _proxy_error(web, "CivitAI redirected the download too many times", 502, retryable=True)
            except Exception as e:
                # A network failure gets one line without its own text, which can
                # hold a signed address. Anything unexpected gets a traceback.
                _log.warning(
                    "civitai download failed: %s (%s)", _failure_kind(e), type(e).__name__,
                    exc_info=not isinstance(e, (aiohttp.ClientError, asyncio.TimeoutError, OSError)),
                )
                if streaming:
                    # mid-stream failure: headers are gone — abort the
                    # connection so the client's fetch fails loudly
                    if request.transport is not None:
                        request.transport.close()
                    raise
                return _proxy_error(web, "the download failed: " + _failure_kind(e), 502, retryable=True)

    @routes.post("/comfyui_mcp_panel/civitai/oauth/start")
    async def _oauth_start(request):
        if not _login_request(request):
            return _proxy_error(web, "sign in from the page this ComfyUI serves", 403)
        browser_port = request.query.get("callback_port")
        if browser_port is not None:
            if not (browser_port.isascii() and browser_port.isdigit() and 1024 <= int(browser_port[:6]) <= 65535):
                return _proxy_error(web, "invalid callback port", 400)
            browser_port = int(browser_port)
        try:
            login = await login_flow.begin(
                request.query.get("stay_signed_in") == "1",
                None if _local_login_request(request) else _REMOTE_LOGIN_TTL,
                browser_port,
            )
        except Exception:
            return _proxy_error(web, "could not start the local CivitAI callback", 503)
        return web.json_response(login, headers={"Cache-Control": "no-store"})

    @routes.post("/comfyui_mcp_panel/civitai/oauth/complete")
    async def _oauth_complete(request):
        if not _login_request(request):
            return _proxy_error(web, "sign in from the page this ComfyUI serves", 403)
        if request.content_length is None or request.content_length > 8192:
            return _proxy_error(web, "invalid return address", 422)
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            return _proxy_error(web, "invalid return address", 422)
        status = await login_flow.complete(body.get("attempt"), body.get("address"))
        if status is None:
            return _proxy_error(web, "that address does not belong to this sign-in", 422)
        if status != 200:
            return _proxy_error(web, "CivitAI did not complete the sign-in", status)
        return web.json_response({"ok": True}, headers={"Cache-Control": "no-store"})

    @routes.post("/comfyui_mcp_panel/civitai/oauth/cancel")
    async def _oauth_cancel(request):
        if not _login_request(request):
            return _proxy_error(web, "sign in from the page this ComfyUI serves", 403)
        await login_flow.cancel(request.query.get("attempt", ""))
        return web.json_response({"ok": True})

    @routes.get("/comfyui_mcp_panel/civitai/oauth/status")
    async def _oauth_status(request):
        nonlocal rejected_write
        # Whether somebody is signed in is as private as the session itself.
        if not _may_use_session(request):
            return _proxy_error(web, "the CivitAI session is only shown to the page this ComfyUI serves", 403)
        async with _session() as session:
            async with token_lock:
                denied, rejected_write = rejected_write, None
                verify = denied is not None and denied == _saved_grant()
                access = await _valid_access_token(session, verify_access=verify)
                saved = _load_tokens() if access else None
        result = {"signed_in": bool(access), "refreshable": bool(saved and saved.get("refresh"))}
        if "attempt" in request.query:
            current = login_flow.current
            result["pending"] = bool(current and request.query["attempt"] == current["attempt"])
        return web.json_response(result, headers={"Cache-Control": "no-store"})

    @routes.post("/comfyui_mcp_panel/civitai/oauth/logout")
    async def _oauth_logout(request):
        nonlocal last_media_rotation, rejected_write
        if not _login_request(request):
            return _proxy_error(web, "sign out from the page this ComfyUI serves", 403)
        await login_flow.cancel()
        async with token_lock:
            if not _clear_tokens():
                return _proxy_error(web, "could not clear the local CivitAI session", 500)
            last_media_rotation = rejected_write = None
        return web.json_response({"ok": True})
