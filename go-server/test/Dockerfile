# RigRun Integration Test Environment
# Simulates a restricted Army developer workstation for TRL 5 validation
FROM golang:1.24-alpine

# Install minimal tools (restricted workstation simulation)
# Note: Ollama runs as a separate container in docker-compose.yml
RUN apk add --no-cache curl ca-certificates

# Create restricted non-root user (simulates Army workstation)
RUN adduser -D -s /bin/sh soldier && \
    mkdir -p /home/soldier/.rigrun/sessions \
    /home/soldier/.rigrun/logs \
    /home/soldier/.rigrun/costs && \
    chown -R soldier:soldier /home/soldier

# Restricted PATH (no sudo, no package managers)
ENV PATH="/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin"

# Copy Go module files first for layer caching
WORKDIR /app
COPY go.mod go.sum ./
COPY vendor/ vendor/
RUN go mod verify

# Copy full source
COPY . .

# Build the binary
RUN CGO_ENABLED=0 go build -o /usr/local/bin/rigrun .

# Switch to non-root user
USER soldier
WORKDIR /home/soldier

# Default: run integration tests
CMD ["go", "test", "-v", "-tags", "integration", "-timeout", "10m", "./..."]
