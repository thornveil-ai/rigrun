"""
Pytest configuration and fixtures for the Confidence Module and SGLang MTP tests.
"""
import pytest
import numpy as np
import torch
from unittest.mock import MagicMock

# Global fixtures for test isolation

@pytest.fixture
def mock_sglang_runtime():
    """Fixture to mock the SGLang runtime environment."""
    mock_runtime = MagicMock()
    mock_runtime.server_ready = True
    mock_runtime.model_name = "test-model"
    return mock_runtime

@pytest.fixture
def elite_stack_config():
    """Fixture providing a standard Elite Stack configuration."""
    return {
        "elite_threshold": 0.85,
        "mtp_depth": 3,
        "fallback_enabled": True,
        "max_sequence_length": 2048
    }

@pytest.fixture
def sample_logits():
    """Fixture providing sample logits for confidence testing."""
    return np.array([
        [1.0, 2.0, 3.0],
        [0.5, 0.5, 0.5],
        [10.0, 0.0, 0.0]
    ])

@pytest.fixture
def sample_mtp_response():
    """Fixture providing a mock MTP response object."""
    response = MagicMock()
    response.token_ids = [101, 102, 103]
    response.confidence_scores = [0.95, 0.92, 0.88]
    response.log_probs = [-0.05, -0.08, -0.12]
    return response

@pytest.fixture(autouse=True)
def setup_test_environment(monkeypatch):
    """
    Autouse fixture to ensure a clean environment for every test.
    Prevents side effects from previous tests.
    """
    # Mock any heavy dependencies if necessary
    # e.g., monkeypatch.setattr("rigrun.inference.sglang_mtp.torch", MagicMock())
    pass
