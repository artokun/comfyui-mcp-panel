"""Avoid SageAttention on long MiniMax H3 R2V runs from the agent (#2497).

ModelAttentionBackend alone cannot do this. H3's text refiner runs without
transformer_options, and the video decoder has its own attention import.
Route only those two H3 modules, before kernel entry. CUDA errors here can
poison the process, so never retry an attention call.
"""
import functools
import logging
import sys
import threading


_LOG = logging.getLogger(__name__)
# The stock R2V template rounds seconds up to a valid frame count (17k + 5).
# Compare its literal formula only. Never interpret a workflow expression.
_DURATION = "max(5,round(a*24))+(5-(max(5,round(a*24))%17))%17"


def _linked(graph, value, port=0):
    if (isinstance(value, list) and len(value) == 2 and isinstance(value[0], str)
            and type(value[1]) is int and value[1] == port):
        node = graph.get(value[0])
        if isinstance(node, dict):
            return node
    return {}


def _inputs(node):
    values = node.get("inputs")
    return values if isinstance(values, dict) else {}


def _primitive(graph, value):
    source = _linked(graph, value)
    if source.get("class_type") in ("PrimitiveInt", "PrimitiveFloat"):
        value = _inputs(source).get("value")
    return value if type(value) in (float, int) else 0


def _long_clip(graph, value):
    length = _primitive(graph, value)
    expression = _linked(graph, value, 1)
    if expression.get("class_type") == "ComfyMathExpression":
        parts = _inputs(expression)
        formula = parts.get("expression")
        if not isinstance(formula, str) or "".join(formula.split()) != _DURATION:
            return False
        seconds = _primitive(graph, parts.get("values.a"))
        if 0 < seconds <= 150:
            length = round(seconds * 24)
    # 175 is the preceding valid length. 176..192 all encode as 192.
    return 175 < length <= 3600


def _large_canvas(graph, inputs):
    w, h = inputs.get("width"), inputs.get("height")
    width, height = _primitive(graph, w), _primitive(graph, h)
    if width > 0 and height > 0:
        return width * height >= 1344 * 768
    selector = _linked(graph, w)
    return (selector.get("class_type") == "ResolutionSelector"
            and _linked(graph, h, 1) is selector
            and _primitive(graph, _inputs(selector).get("megapixels")) >= 1)


def _at_risk(graph, node_id, extra):
    if not isinstance(graph, dict) or not isinstance(extra, dict):
        return False
    # These are the existing panel run and headless MCP dispatch markers.
    mark = extra.get("cmcp_dispatch_id")
    if extra.get("client_id") != "comfyui-mcp" and not (isinstance(mark, str) and mark.startswith("cmcp-d-")):
        return False
    node = graph.get(node_id)
    if not isinstance(node, dict):
        return False
    if node.get("class_type") in ("VAEDecode", "VAEDecodeTiled"):
        samples = _inputs(node).get("samples")
        node = _linked(graph, samples) or _linked(graph, samples, 1)
    if node.get("class_type") == "SamplerCustomAdvanced":
        node = _linked(graph, _inputs(node).get("latent_image"), 1)
    if node.get("class_type") != "MiniMaxH3ReferenceToVideo":
        return False
    ref = _inputs(node)
    return _long_clip(graph, ref.get("length")) and _large_canvas(graph, ref)


def _route(get_context, current_queue, sage, pytorch):
    # Each node invocation gets a distinct context, even for repeated queue
    # ids. Retain only that identity and the decision, never a graph or model.
    local = threading.local()

    @functools.wraps(sage)
    def attention(*args, **kwargs):
        target = sage
        try:
            ctx = get_context()
            if ctx is not None:
                if ctx is not getattr(local, "ctx", None):
                    running, _ = current_queue()
                    use_torch = any(
                        item[1] == ctx.prompt_id and _at_risk(item[2], ctx.node_id, item[3])
                        for item in running if isinstance(item, (list, tuple)) and len(item) >= 4
                    )
                    local.use_torch = use_torch
                    local.ctx = ctx
                    if use_torch:
                        _LOG.info("ComfyUI MCP: routing long MiniMax H3 reference video through PyTorch attention (#2497)")
                if local.use_torch:
                    target = pytorch
        except Exception:
            # Host APIs may change. Keep the original backend when the
            # executing node cannot be identified, and log once per thread.
            if not getattr(local, "warned", False):
                local.warned = True
                _LOG.warning("ComfyUI MCP could not identify the running H3 node. Attention routing is unavailable.")
        return target(*args, **kwargs)

    return attention


def register(server):
    """Leave other backends and other extensions' overrides alone."""
    attention = sys.modules.get("comfy.ldm.modules.attention")
    sage = getattr(attention, "attention_sage", None)
    pytorch = getattr(attention, "attention_pytorch", None)
    if not callable(sage) or getattr(attention, "optimized_attention", None) is not sage or not callable(pytorch):
        return
    from comfy_execution.utils import get_executing_context

    current_queue = getattr(getattr(server, "prompt_queue", None), "get_current_queue_volatile", None)
    if not callable(current_queue):
        return
    route = _route(get_executing_context, current_queue, sage, pytorch)
    for name in ("comfy.ldm.minimax.model", "comfy.ldm.minimax.vae"):
        module = sys.modules.get(name)
        if getattr(module, "optimized_attention", None) is sage:
            module.optimized_attention = route
