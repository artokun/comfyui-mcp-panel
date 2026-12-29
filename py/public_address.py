"""Which addresses on the internet a model download may reach.

A download goes to an address that somebody gave, and is then redirected to others.
``model_download`` asks here whether a name leads to public addresses only, before each
hop and again while connecting, and takes from here the name of CivitAI's storage.
"""

import ipaddress
import socket

# CivitAI sends a download on to a signed address at its storage. Live-verified 2026-07:
#   * signed-OUT / older files  → b2.civitai.com (Backblaze B2)
#   * signed-IN / newer files   → civitai's Cloudflare R2 delivery worker,
#       civitai-delivery-worker-prod.<civitai-account>.r2.cloudflarestorage.com
# The first is one of CivitAI's own names. These two are the start and the end of the
# second. _resolves_public still blocks internal IPs.
_R2_DELIVERY_PREFIX = "civitai-delivery-worker-prod."
_R2_DELIVERY_SUFFIX = ".r2.cloudflarestorage.com"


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
