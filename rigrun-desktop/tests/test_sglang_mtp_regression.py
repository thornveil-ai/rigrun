"""
Regression tests for SGLang MTP (Multi-Token Prediction) inference pipeline.
Focuses on edge cases introduced by the 'elite stack' update.
"""
import pytest
import torch
from unittest.mock import MagicMock, patch, mock_open
import json
import os

# Mocking SGLang dependencies if not installed in test environment
try:
    from rigrun.inference.sglang_mtp import SGLangMTPEngine, MTPConfig
except ImportError:
    import sys
    import os
    sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
    from rigrun.inference.sglang_mtp import SGLangMTPEngine, MTPConfig


class TestSGLangMTPEngine:
    """Tests for the SGLang MTP Engine core functionality."""

    def test_mtp_token_generation_basic(self):
        """Verify basic multi-token generation capability."""
        engine = SGLangMTPEngine(model_path="dummy_model")
        
        # Mock the underlying SGLang runtime
        mock_response = MagicMock()
        mock_response.token_ids = [101, 102, 103]
        mock_response.confidence_scores = [0.9, 0.85, 0.88]
        
        with patch.object(engine, '_run_sglang_inference', return_value=mock_response):
            result = engine.generate("test prompt", num_tokens=3)
            
            assert len(result.token_ids) == 3
            assert len(result.confidence_scores) == 3

    def test_elite_stack_mtp_integration(self):
        """
        Regression test: Ensure MTP respects the new 'elite stack' confidence thresholds.
        The elite stack should reject MTP predictions if confidence is too low.
        """
        engine = SGLangMTPEngine(model_path="dummy_model")
        
        # Simulate MTP output with one low-confidence token
        mock_response = MagicMock()
        mock_response.token_ids = [101, 102, 103]
        mock_response.confidence_scores = [0.95, 0.40, 0.90] # 0.40 is below elite threshold
        
        with patch.object(engine, '_run_sglang_inference', return_value=mock_response):
            # The engine should truncate or reject the sequence
            result = engine.generate("test prompt", num_tokens=3, use_elite_stack=True)
            
            # Expected behavior: Stop at the first low-confidence token or reject the batch
            # Assuming it truncates to the valid prefix
            assert len(result.token_ids) < 3
            assert all(s > 0.85 for s in result.confidence_scores) # Assuming 0.85 is threshold

    def test_mtp_edge_case_zero_tokens(self):
        """Handle request for zero tokens gracefully."""
        engine = SGLangMTPEngine(model_path="dummy_model")
        
        with patch.object(engine, '_run_sglang_inference', return_value=MagicMock(token_ids=[], confidence_scores=[])):
            result = engine.generate("test prompt", num_tokens=0)
            assert len(result.token_ids) == 0

    def test_mtp_edge_case_max_sequence_length(self):
        """Ensure MTP does not exceed max sequence length."""
        engine = SGLangMTPEngine(model_path="dummy_model")
        engine.config.max_seq_len = 10
        
        # Mock response that tries to return 20 tokens
        mock_response = MagicMock()
        mock_response.token_ids = list(range(20))
        mock_response.confidence_scores = [0.9] * 20
        
        with patch.object(engine, '_run_sglang_inference', return_value=mock_response):
            result = engine.generate("test prompt", num_tokens=20)
            
            assert len(result.token_ids) <= 10

    def test_mtp_concurrent_requests(self):
        """Test thread safety of MTP engine under concurrent load."""
        engine = SGLangMTPEngine(model_path="dummy_model")
        
        def mock_inference(*args, **kwargs):
            return MagicMock(token_ids=[1], confidence_scores=[0.9])
        
        with patch.object(engine, '_run_sglang_inference', side_effect=mock_inference):
            import concurrent.futures
            with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
                futures = [executor.submit(engine.generate, "prompt", 1) for _ in range(5)]
                results = [f.result() for f in futures]
                
                assert len(results) == 5
                assert all(len(r.token_ids) == 1 for r in results)


class TestMTPConfigValidation:
    """Tests for configuration validation in MTP pipeline."""

    def test_elite_stack_config_validation(self):
        """Ensure MTPConfig validates elite stack parameters correctly."""
        with pytest.raises(ValueError):
            MTPConfig(elite_threshold=1.5) # Invalid threshold > 1.0
        
        with pytest.raises(ValueError):
            MTPConfig(elite_threshold=-0.1) # Invalid threshold < 0.0

    def test_mtp_depth_validation(self):
        """Validate MTP depth constraints."""
        # Valid depth
        config = MTPConfig(mtp_depth=5)
        assert config.mtp_depth == 5
        
        # Invalid depth (too high)
        with pytest.raises(ValueError):
            MTPConfig(mtp_depth=100) # Assuming max is 10 or similar
