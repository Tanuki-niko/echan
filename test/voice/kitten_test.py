"""Run with python -I -B test/voice/kitten_test.py. Requires NumPy, no weights or GPU."""
import contextlib
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock


worker = runpy.run_path(str(Path(__file__).resolve().parents[2] / "src/voice/kitten.py"))


class KittenTest(unittest.TestCase):
    def test_manual_retry_and_disabled_use_default_decoder(self):
        model = Mock(generate=Mock(return_value=[0.5]))
        synth = worker["synthesizer"](model, None)
        synth({"text": "Hello", "seed": 13, "fast": True})
        model.generate.assert_called_once()
        self.assertEqual(model.generate.call_args.kwargs["preset"], "stable")
        self.assertEqual(model.generate.call_args.kwargs["advanced"], {"seed": 13})

    def test_graph_failure_restores_original_and_retries_once(self):
        model = Mock()
        model.generate.side_effect = [RuntimeError("unsupported capture"), [0.5], [0.25]]
        accelerated = Mock(return_value=contextlib.nullcontext())
        synth = worker["synthesizer"](model, accelerated)
        request = {"text": "[joyful] Good news!", "seed": 13, "expressive": True, "fast": True}
        self.assertEqual(list(synth(request)), [0.5])
        self.assertEqual(list(synth(request)), [0.25])
        self.assertEqual(model.generate.call_count, 3)
        self.assertEqual(model.generate.call_args_list[0], model.generate.call_args_list[1])
        self.assertEqual(model.generate.call_args.kwargs["preset"], "expressive")
        accelerated.assert_called_once()

    def test_no_graph_for_an_explicit_line(self):
        model = Mock(generate=Mock(return_value=[0.5]))
        accelerated = Mock(return_value=contextlib.nullcontext())
        synth = worker["synthesizer"](model, accelerated)
        synth({"text": "Manual", "seed": 13})
        accelerated.assert_not_called()
        synth({"text": "Progress", "seed": 13, "fast": True})
        accelerated.assert_called_once()

    def test_invalid_samples_also_restore_the_ordinary_decoder(self):
        for invalid in ([], [float("nan")], [float("inf")]):
            with self.subTest(samples=invalid):
                model = Mock()
                model.generate.side_effect = [invalid, [0.5]]
                accelerated = Mock(return_value=contextlib.nullcontext())
                synth = worker["synthesizer"](model, accelerated)
                samples = synth({"text": "Hello", "seed": 13, "fast": True})
                self.assertEqual(list(samples), [0.5])
                self.assertEqual(model.generate.call_count, 2)

    def test_ordinary_decoder_still_rejects_invalid_audio(self):
        synth = worker["synthesizer"](Mock(generate=Mock(return_value=[])), None)
        with self.assertRaises(ValueError):
            synth({"text": "Hello", "seed": 13})

    def test_sync_failure_still_restores_original_decoder(self):
        class Decoder:
            def forward(self):
                return "original"

        torch = Mock()
        torch.cuda.stream.return_value = contextlib.nullcontext()
        torch.cuda.current_stream.return_value.wait_stream.side_effect = RuntimeError("sync")
        lm = Mock()
        lm.model = Decoder()
        config = lm.generation_config
        config.cache_implementation, config.disable_compile = None, False
        with self.assertRaisesRegex(RuntimeError, "sync"):
            with worker["fast_decode"](torch, lm):
                self.assertEqual(config.cache_implementation, "static")
                self.assertTrue(config.disable_compile)
        self.assertNotIn("forward", vars(lm.model))
        self.assertIsNone(config.cache_implementation)
        self.assertFalse(config.disable_compile)

    def test_decode_reuses_only_the_current_cache_and_updates_each_input(self):
        torch = Mock()
        forward = Mock()
        decode = worker["graph_decoder"](torch, forward)
        cache = object()

        def step(active_cache):
            x, position, mask = Mock(), Mock(), Mock()
            x.shape = (1, 1, 2048)
            decode(inputs_embeds=x, position_ids=position, attention_mask={"full_attention": mask},
                   cache=active_cache)
            return x, position, mask

        for _ in range(3):
            step(cache)
        torch.cuda.CUDAGraph.assert_not_called()
        captured = step(cache)
        following = step(cache)
        for initial, update in zip(captured, following):
            initial.clone.return_value.copy_.assert_called_once_with(update)
        self.assertEqual(forward.call_count, 4)
        self.assertEqual(torch.cuda.CUDAGraph.return_value.replay.call_count, 2)
        step(object())
        self.assertEqual(forward.call_count, 5)
        self.assertEqual(torch.cuda.CUDAGraph.return_value.replay.call_count, 2)


if __name__ == "__main__":
    unittest.main()
