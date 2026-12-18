"""
Test suite for the Confidence Module.
Focuses on edge cases introduced by the 'elite stack' update.
"""
import pytest
import numpy as np
from unittest.mock import MagicMock, patch

# Assuming the module structure based on standard project layouts
# Adjust imports if the actual path differs
try:
    from rigrun.modules.confidence import ConfidenceScorer, EliteStackConfig
except ImportError:
    # Fallback for standalone execution without full package install
    import sys
    import os
    sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
    from rigrun.modules.confidence import ConfidenceScorer, EliteStackConfig


class TestConfidenceScorer:
    """Tests for the core Confidence Scorer logic."""

    def test_standard_confidence_calculation(self):
        """Verify standard softmax-based confidence calculation."""
        scorer = ConfidenceScorer()
        logits = np.array([[1.0, 2.0, 3.0]])
        expected_confidence = np.exp(3.0) / np.sum(np.exp(logits))
        
        result = scorer.calculate_confidence(logits)
        assert np.isclose(result, expected_confidence, atol=1e-6)

    def test_elite_stack_threshold_enforcement(self):
        """
        Regression test for 'elite stack' update.
        Ensures that confidence scores below the elite threshold are capped or flagged.
        """
        # Mock the EliteStackConfig to ensure we are testing the new logic
        with patch.object(EliteStackConfig, 'ELITE_THRESHOLD', 0.85):
            scorer = ConfidenceScorer()
            # Logits resulting in ~0.80 confidence (below threshold)
            logits = np.array([[0.0, 0.0, 0.0]]) # Softmax(0) = 0.33, need specific values for 0.80
            # Let's construct logits for ~0.80 confidence
            # exp(x) / (exp(x) + 2*exp(0)) = 0.8 => x approx 1.4
            logits = np.array([[1.4, 0.0, 0.0]])
            
            raw_conf = scorer.calculate_confidence(logits)
            assert raw_conf < 0.85
            
            # The elite stack logic should adjust the final output or raise a flag
            # Assuming the method returns a tuple (confidence, is_elite) or similar
            # If the implementation returns a capped value:
            final_conf = scorer.get_elite_confidence(logits)
            
            # Depending on implementation, this might be capped at threshold or returned as is with a flag
            # Here we assume the method enforces the threshold for 'elite' classification
            assert final_conf >= 0.85 or scorer.is_elite_valid(logits) is False

    def test_edge_case_nan_logits(self):
        """Handle NaN values in logits gracefully."""
        scorer = ConfidenceScorer()
        logits = np.array([[np.nan, 1.0, 2.0]])
        
        with pytest.raises(ValueError) as exc_info:
            scorer.calculate_confidence(logits)
        
        assert "NaN" in str(exc_info.value)

    def test_edge_case_empty_logits(self):
        """Handle empty input arrays."""
        scorer = ConfidenceScorer()
        logits = np.array([])
        
        with pytest.raises(ValueError):
            scorer.calculate_confidence(logits)

    def test_elite_stack_multi_token_aggregation(self):
        """
        Test aggregation of confidence scores across multiple tokens
        as required by the new elite stack inference path.
        """
        scorer = ConfidenceScorer()
        # Simulate a sequence of 5 tokens
        logits_batch = np.random.rand(5, 100) * 10
        
        # Calculate per-token confidence
        confidences = [scorer.calculate_confidence(logits) for logits in logits_batch]
        
        # Aggregate (e.g., geometric mean or min)
        aggregated = scorer.aggregate_sequence_confidence(confidences)
        
        assert 0.0 <= aggregated <= 1.0
        assert len(confidences) == 5


class TestEliteStackIntegration:
    """Integration tests for the Confidence Module within the Elite Stack context."""

    def test_elite_stack_fallback_mechanism(self):
        """
        Verify that if confidence drops below threshold, the system falls back
        to standard decoding or raises a specific error.
        """
        scorer = ConfidenceScorer()
        low_conf_logits = np.array([[0.0, 0.0, 0.0]]) # Low confidence
        
        # Mock the fallback handler
        with patch.object(scorer, 'trigger_fallback') as mock_fallback:
            scorer.process_with_elite_check(low_conf_logits)
            mock_fallback.assert_called_once()

    def test_elite_stack_high_confidence_path(self):
        """
        Verify that high confidence scores proceed through the optimized elite path.
        """
        scorer = ConfidenceScorer()
        high_conf_logits = np.array([[10.0, 0.0, 0.0]]) # High confidence
        
        with patch.object(scorer, 'execute_elite_path') as mock_elite:
            scorer.process_with_elite_check(high_conf_logits)
            mock_elite.assert_called_once()
