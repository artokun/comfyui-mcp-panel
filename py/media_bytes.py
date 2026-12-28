"""What a file really is, judged by its first bytes.

The panel serves some files from ComfyUI's own origin, where a web page or an SVG
could run script as ComfyUI. So a file is served only when its bytes are one of
the types below, and always as that type: a name or a Content-Type header alone
proves nothing. No SVG, HTML, XML, BMP or TIFF.
"""

# Enough of a file for every check here.
HEAD_BYTES = 512

# Sent with every checked file, so a browser does not guess another type.
NOSNIFF = {"X-Content-Type-Options": "nosniff"}

IMAGE_NAMES = "PNG, JPEG, WebP, GIF or AVIF"

_AVIF_BRANDS = {b"avif", b"avis"}
# Generic image brands. The list of compatible brands says whether it is AVIF.
_GENERIC_IMAGE_BRANDS = {b"mif1", b"msf1", b"miaf"}


def _brand(head):
    """The major brand of an ISO media file (MP4 and AVIF share the container)."""
    return head[8:12] if head[4:8] == b"ftyp" else None


def _is_avif(head):
    brand = _brand(head)
    if brand in _GENERIC_IMAGE_BRANDS:
        end = min(int.from_bytes(head[:4], "big"), len(head))
        return any(head[at:at + 4] in _AVIF_BRANDS for at in range(16, end - 3, 4))
    return brand in _AVIF_BRANDS


def image_type(head):
    """The image type these first bytes are, or None."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "image/webp"
    if _is_avif(head):
        return "image/avif"
    return None
