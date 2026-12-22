"""Execution-scoped MiniMax attention protection. No ComfyUI or GPU required."""
import copy
import os
import sys
import threading
import unittest
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

import h3_attention as h3  # noqa: E402


def node(kind, **inputs):
    return {"class_type": kind, "inputs": inputs}


def fixture():
    return {
        "136": node("MiniMaxH3ReferenceToVideo", width=1344, height=768, length=192),
        "125": node("SamplerCustomAdvanced", latent_image=["136", 1]),
        "122": node("VAEDecode", samples=["125", 0]),
        "other": node("SamplerCustomAdvanced", latent_image=["short", 1]),
        "short": node("MiniMaxH3ReferenceToVideo", width=1344, height=768, length=124),
        "preview": node("VAEDecode", samples=["other", 0]),
    }


PANEL = {"cmcp_dispatch_id": "cmcp-d-test"}
MCP = {"client_id": "comfyui-mcp"}
Context = namedtuple("Context", "prompt_id node_id")


class ShapeTests(unittest.TestCase):
    def test_only_the_active_branch_on_agent_dispatches(self):
        graph = fixture()
        before = copy.deepcopy(graph)
        for extra in (PANEL, MCP):
            for node_id in graph:
                with self.subTest(extra=extra, node_id=node_id):
                    self.assertEqual(h3._at_risk(graph, node_id, extra), node_id in ("125", "122", "136"))
        self.assertEqual(graph, before)
        for extra in (None, {}, {"cmcp_dispatch_id": True}, {"cmcp_dispatch_id": "test"}, {"client_id": "browser"}):
            self.assertFalse(h3._at_risk(graph, "125", extra))

    def test_tiled_decode_and_denoised_slot(self):
        graph = fixture()
        graph["122"] = node("VAEDecodeTiled", samples=["125", 1])
        self.assertTrue(h3._at_risk(graph, "122", PANEL))

    def test_frame_grid_and_canvas(self):
        graph = fixture()
        ref = graph["136"]["inputs"]
        for length, expected in ((5, False), (175, False), (176, True), (192, True), (209, True)):
            ref["length"] = length
            self.assertEqual(h3._at_risk(graph, "125", MCP), expected)
        ref.update(width=768, height=1344)
        self.assertTrue(h3._at_risk(graph, "125", MCP))
        ref.update(width=768, height=768)
        self.assertFalse(h3._at_risk(graph, "125", MCP))

    def test_stock_template_controls_and_linked_primitives(self):
        graph = fixture()
        graph["136"]["inputs"].update(width=["115", 0], height=["115", 1], length=["131", 1])
        graph["115"] = node("ResolutionSelector", megapixels=1.0)
        graph["131"] = node("ComfyMathExpression",
                            expression="max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17",
                            **{"values.a": ["132", 0]})
        graph["132"] = node("PrimitiveFloat", value=8.0)
        self.assertTrue(h3._at_risk(graph, "125", PANEL))
        graph["132"]["inputs"]["value"] = 5.0
        self.assertFalse(h3._at_risk(graph, "125", PANEL))
        graph["131"]["inputs"]["expression"] = "192 + a"
        self.assertFalse(h3._at_risk(graph, "125", PANEL))
        graph["131"] = node("PrimitiveInt", value=192)
        graph["136"]["inputs"]["length"] = ["131", 0]
        self.assertTrue(h3._at_risk(graph, "125", PANEL))
        graph["115"]["inputs"]["megapixels"] = 0.4
        self.assertFalse(h3._at_risk(graph, "125", PANEL))

    def test_ignore_unrecognized_paths_and_malformed_entries(self):
        graph = fixture()
        for link in (["136", 0], ["136", True], ["125", 1], ["absent", 1], None, [], [{}], [[], 1]):
            graph["125"]["inputs"]["latent_image"] = link
            self.assertFalse(h3._at_risk(graph, "125", PANEL))
        for value in (None, "192", float("nan"), [], True, ["136", 1]):
            graph["136"]["inputs"]["length"] = value
            self.assertFalse(h3._at_risk(graph, "136", PANEL))
        graph["136"] = node("MiniMaxH3ImageToVideo", width=1344, height=768, length=192)
        self.assertFalse(h3._at_risk(graph, "136", MCP))


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.context = Context("job", "125")
        self.queue = Mock(return_value=([(0, "job", fixture(), PANEL, ["122"], {})], []))
        self.sage = Mock(return_value="sage")
        self.torch = Mock(return_value="pytorch")
        self.route = h3._route(lambda: self.context, self.queue, self.sage, self.torch)

    def test_switch_before_first_call_without_changing_arguments(self):
        tensor = object()
        for _ in range(52):
            self.assertEqual(self.route(tensor, skip_reshape=True), "pytorch")
        self.sage.assert_not_called()
        self.torch.assert_called_with(tensor, skip_reshape=True)
        self.queue.assert_called_once()
        self.context = Context("job", "122")
        self.assertEqual(self.route(tensor), "pytorch")
        self.context = Context("job", "other")
        self.assertEqual(self.route(tensor), "sage")
        self.context = Context("another-job", "125")
        self.assertEqual(self.route(tensor), "sage")

    def test_same_ids_do_not_carry_a_decision_to_the_next_node_invocation(self):
        self.assertEqual(self.route(), "pytorch")
        self.queue.return_value = ([(0, "job", fixture(), {})], [])
        self.context = Context("job", "125")
        self.assertEqual(self.route(), "sage")
        self.assertEqual(self.queue.call_count, 2)

    def test_concurrent_manual_and_agent_jobs_have_independent_backends(self):
        state = threading.local()
        barrier = threading.Barrier(2, timeout=5)
        jobs = [(0, "agent", fixture(), PANEL), (1, "manual", fixture(), {})]
        queue = Mock(return_value=(jobs, []))
        route = h3._route(lambda: state.ctx, queue, self.sage, self.torch)

        def execute(prompt_id):
            state.ctx = Context(prompt_id, "125")
            results = []
            for _ in range(8):
                barrier.wait()
                results.append(route())
            return results

        with ThreadPoolExecutor(max_workers=2) as pool:
            agent, manual = pool.map(execute, ["agent", "manual"])
        self.assertEqual(agent, ["pytorch"] * 8)
        self.assertEqual(manual, ["sage"] * 8)
        self.assertEqual(queue.call_count, 2)

    def test_does_not_use_pending_or_past_queue_entries_as_evidence(self):
        self.queue.return_value = ([(0, "past", fixture(), PANEL)], [(1, "job", fixture(), PANEL)])
        self.assertEqual(self.route(), "sage")
        self.torch.assert_not_called()

    def test_never_replay_a_backend_error(self):
        self.torch.side_effect = RuntimeError("backend failed")
        with self.assertRaisesRegex(RuntimeError, "backend failed"):
            self.route()
        self.torch.assert_called_once()
        self.sage.assert_not_called()
        self.context = None
        self.sage.side_effect = RuntimeError("failed Sage")
        with self.assertRaisesRegex(RuntimeError, "failed Sage"):
            self.route()
        self.sage.assert_called_once()
        self.torch.assert_called_once()

    def test_no_guessing_when_execution_identity_is_missing(self):
        self.context = None
        self.assertEqual(self.route(), "sage")
        self.queue.assert_not_called()
        self.context = Context("job", "125")
        self.queue.side_effect = RuntimeError("queue unavailable")
        with self.assertLogs("h3_attention", "WARNING") as logs:
            self.assertEqual(self.route(), "sage")
            self.assertEqual(self.route(), "sage")
        self.assertEqual(len(logs.output), 1)
        self.torch.assert_not_called()

    def test_registration_only_routes_minimax_local_sage_imports(self):
        shared = SimpleNamespace(attention_sage=self.sage, attention_pytorch=self.torch, optimized_attention=self.sage)
        model = SimpleNamespace(optimized_attention=self.sage)
        vae = SimpleNamespace(optimized_attention=self.sage)
        modules = {
            "comfy.ldm.modules.attention": shared,
            "comfy.ldm.minimax.model": model,
            "comfy.ldm.minimax.vae": vae,
            "comfy_execution.utils": SimpleNamespace(get_executing_context=lambda: self.context),
        }
        server = SimpleNamespace(prompt_queue=SimpleNamespace(get_current_queue_volatile=self.queue))
        with patch.dict(sys.modules, modules):
            h3.register(server)
            route = model.optimized_attention
            self.assertEqual(route(), "pytorch")
            self.assertIs(route, vae.optimized_attention)
            self.assertIs(shared.optimized_attention, self.sage)
            h3.register(server)
            self.assertIs(route, model.optimized_attention)
            vae.optimized_attention = custom = object()
            h3.register(server)
            self.assertIs(vae.optimized_attention, custom)
            model.optimized_attention = self.sage
            shared.optimized_attention = self.torch
            h3.register(server)
            self.assertIs(model.optimized_attention, self.sage)


if __name__ == "__main__":
    unittest.main()
