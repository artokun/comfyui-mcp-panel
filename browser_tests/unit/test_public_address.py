"""Which addresses a model download may connect to: py/public_address.py.

Dev-only (browser_tests/ never ships with the pack). Run from the repo root:

    python browser_tests/unit/test_public_address.py
"""

import asyncio
import os
import socket
import sys
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

import public_address as pa  # noqa: E402

PUBLIC, PRIVATE = "1.1.1.1", "10.0.0.5"


class PublicIpCheck(unittest.TestCase):
    def test_public_addresses_pass(self):
        for ip in ("142.250.72.14", "1.1.1.1", "2606:4700:4700::1111",
                   "64:ff9b::6810:1a", "64:ff9b::104.16.0.26"):  # NAT64 around 104.16.0.26
            self.assertTrue(pa._ip_public(ip), ip)

    def test_internal_special_and_garbage_rejected(self):
        for ip in (
            "127.0.0.1",            # loopback
            "10.1.2.3",             # RFC1918
            "172.16.0.1",           # RFC1918
            "192.168.1.1",          # RFC1918
            "169.254.169.254",      # link-local / metadata
            "0.0.0.0",              # unspecified  # nosec B104 — test FIXTURE of addresses a download must BLOCK, nothing binds here
            "224.0.0.1",            # multicast
            "::1",                  # v6 loopback
            "fe80::1",              # v6 link-local
            "fd00::1",              # v6 ULA (private)
            "::ffff:127.0.0.1",     # v4-mapped loopback smuggle
            "::ffff:10.0.0.1",      # v4-mapped RFC1918 smuggle
            "100.64.0.1",           # shared range: carrier NAT, Tailscale
            "100.100.100.200",      # shared range: a cloud metadata service
            "198.18.0.1",           # benchmarking
            "2002:7f00:1::",        # 6to4 around 127.0.0.1
            "2001:0:7f00:1::",      # Teredo
            "2002:6810:1a::",       # 6to4, even around a public address
            "64:ff9b::7f00:1",      # NAT64 around 127.0.0.1
            "64:ff9b::a00:1",       # NAT64 around 10.0.0.1
            "64:ff9b::a9fe:a9fe",   # NAT64 around 169.254.169.254
            "64:ff9b::6440:1",      # NAT64 around 100.64.0.1
            "64:ff9b::",            # NAT64 around 0.0.0.0
            "64:ff9b:1::6810:1a",   # local-use NAT64 prefix
            "fec0::1",              # v6 site-local, the old private range
            "not-an-ip",
            "",
        ):
            self.assertFalse(pa._ip_public(ip), ip)


class NameLookup(unittest.IsolatedAsyncioTestCase):
    """Both lookups: the one before a hop, and the one of the connection itself."""

    async def test_every_answer_must_be_public(self):
        for answers, expected in (
            ([PUBLIC], True),
            ([PUBLIC, "2606:4700:4700::1111"], True),
            ([PRIVATE], False),
            ([PUBLIC, PRIVATE], False),
            ([PUBLIC, "::1"], False),
            ([], False),
        ):
            infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in answers]
            with patch.object(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(return_value=infos)):
                self.assertIs(await pa._resolves_public("host.example"), expected, answers)

    async def test_a_name_that_cannot_be_looked_up_is_not_public(self):
        failed = AsyncMock(side_effect=socket.gaierror(8, "unknown"))
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", failed):
            self.assertIs(await pa._resolves_public("host.example"), False)

    async def test_the_connection_gets_no_address_unless_all_are_public(self):
        async def resolve(answers, **options):
            infos = [{"hostname": "host.example", "host": ip, "port": 443,
                      "family": socket.AF_INET, "proto": 0, "flags": 0} for ip in answers]
            resolver = pa._public_only_resolver(**options)
            with patch("aiohttp.resolver.ThreadedResolver.resolve", AsyncMock(return_value=infos)):
                try:
                    return [info["host"] for info in await resolver.resolve("host.example", 443)]
                finally:
                    await resolver.close()

        self.assertEqual(await resolve([PUBLIC]), [PUBLIC])
        for answers in ([PRIVATE], [PUBLIC, PRIVATE], ["127.0.0.1"]):
            with self.assertRaises(OSError, msg=answers):
                await resolve(answers)
        # The caller's own check is the one that is asked.
        self.assertEqual(await resolve([PRIVATE], is_public=lambda _ip: True), [PRIVATE])


if __name__ == "__main__":
    unittest.main()
