# Copyright (c) 2024-2026 Jesse Morgan
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# RigRun Sandbox: Minimal but capable container for code interpretation.
# Supports Python 3.12 and Node.js for code execution in isolated Docker
# containers. CUI sandboxes run with --network none for complete air-gapping.
#
# Build:  docker build -t rigrun-sandbox:latest -f sandbox/Dockerfile .
# Size:   ~400MB (Python + Node.js + data science packages)

FROM python:3.12-slim

# Install Node.js 20 LTS and minimal utilities
RUN apt-get update && apt-get install -y --no-install-recommends \
    nodejs \
    npm \
    && rm -rf /var/lib/apt/lists/*

# Install common data science and document generation packages
# These are the most commonly used packages for code interpretation tasks.
# Additional packages can be pip-installed at runtime in UNCLASSIFIED sandboxes.
RUN pip install --no-cache-dir \
    numpy \
    pandas \
    matplotlib \
    seaborn \
    scipy \
    scikit-learn \
    requests \
    beautifulsoup4 \
    pillow \
    sympy \
    python-docx \
    python-pptx \
    openpyxl \
    reportlab \
    fpdf2 \
    tabulate \
    pyyaml

# Create non-root sandbox user (UID/GID 1000)
# The container runs as this user; root access is not available.
RUN groupadd -g 1000 sandbox && \
    useradd -u 1000 -g sandbox -s /bin/bash -m sandbox

# Create workspace directories with proper ownership
# /workspace     - main working directory (mounted as tmpfs, writable)
# /workspace/output - output directory for generated files
RUN mkdir -p /workspace/output && \
    chown -R sandbox:sandbox /workspace

# Switch to non-root user
USER sandbox
WORKDIR /workspace

# Default command: sleep forever (container kept alive for exec commands)
CMD ["sleep", "infinity"]
