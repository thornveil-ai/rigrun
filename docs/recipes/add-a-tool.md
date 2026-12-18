# Recipe: Add a Tool

How to add a tool (`WordCount`) that local and cloud models can call during an agentic turn.

## 1. Implement `ToolExecutor` and declare `*Tool`

Create `go-server/internal/tools/word_count.go`:

```go
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"fmt"
	"strings"
	"time"
)

type WordCountExecutor struct{}

func (e *WordCountExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	start := time.Now()
	text, _ := params["text"].(string)
	words := len(strings.Fields(text))
	lines := 0
	if text != "" {
		lines = strings.Count(text, "\n") + 1
	}
	return Result{
		Success:    true,
		Output:     fmt.Sprintf("words=%d lines=%d chars=%d", words, lines, len(text)),
		Duration:   time.Since(start),
		LinesCount: lines,
	}, nil
}

var WordCountTool = &Tool{
	Name:             "WordCount",
	Description:      "Count words, lines, and characters in a text snippet.",
	ShortDescription: "Count words, lines, and characters in text",
	Schema: Schema{
		Parameters: []Parameter{
			{Name: "text", Type: "string", Required: true, Description: "Text to measure"},
		},
	},
	RiskLevel:      RiskLow,
	Permission:     PermissionAuto, // Use PermissionAsk if the tool mutates files or runs commands
	Executor:       &WordCountExecutor{},
	RunsCodeOnHost: false, // If true, also set Isolation explicitly (IsolationContainer or IsolationNone)
	NetworkEgress:  false, // Set true if the tool sends arguments over the network
}
```

> **Boundary flags (`go-server/internal/tools/definitions.go` & `classification.go`):**
> - If your tool spawns a process running caller-supplied content (`RunsCodeOnHost: true`), you **must** also set `Isolation` (`IsolationContainer` or `IsolationNone`) — `TestEveryHostExecutingToolDeclaresItsIsolation` refuses `IsolationUnknown`.
> - If your tool reaches the network (`NetworkEgress: true`), add its name to `networkEgressTools` in `go-server/internal/tools/classification.go` so Air-gapped and CUI turns withhold it.

## 2. Register the tool in `RegisterBuiltins`

Edit `go-server/internal/tools/definitions.go` inside `(r *Registry) RegisterBuiltins()`:

```go
	r.registerLocked(CodeInterpreterTool)
	r.registerLocked(WordCountTool)
```

## 3. Add a unit test and run the package suite

Create `go-server/internal/tools/word_count_test.go` (note `exec.Execute` takes `ToolCall` by value and returns a single `Result`):

```go
package tools

import (
	"context"
	"testing"
)

func TestWordCountToolExecutesThroughRegistry(t *testing.T) {
	exec := NewExecutor(NewRegistry())
	res := exec.Execute(context.Background(), ToolCall{
		Name:   "WordCount",
		Params: map[string]interface{}{"text": "hello local world"},
	})
	if !res.Success || res.Output != "words=3 lines=1 chars=17" {
		t.Fatalf("unexpected result: %+v", res)
	}
}
```

Verify from `go-server/`:

```bash
go test ./internal/tools
```
