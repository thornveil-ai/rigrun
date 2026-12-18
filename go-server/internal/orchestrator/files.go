// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"regexp"
	"strings"
)

// GeneratedFile is one file a task produced.
//
// A build's output is files, not a transcript. Handing the UI a single blob of
// markdown forces it to render a wall of text the user has to scroll through to
// find anything; handing it named files lets the user see what was produced at
// a glance and open only what they care about.
type GeneratedFile struct {
	Path     string `json:"path"`
	Language string `json:"language,omitempty"`
	Content  string `json:"content"`
	Lines    int    `json:"lines"`
}

// fenceRE matches a fenced code block and captures the line before it, which is
// where models put the file path.
//
// The heading is optional so a response that opens directly with a fence — no
// preamble at all — still yields its code instead of matching nothing.
var fenceRE = regexp.MustCompile("(?s)(?:\\A|\n)(?:([^\n]*)\n)?```([a-zA-Z0-9+#._-]*)\n(.*?)\n?```")

// pathRE finds a plausible file path in a heading line.
var pathRE = regexp.MustCompile(`([\w./-]+\.[A-Za-z0-9]{1,10})`)

// extLanguage maps a fence tag or extension to a display language.
var extLanguage = map[string]string{
	"go": "go", "py": "python", "ts": "typescript", "tsx": "typescript",
	"js": "javascript", "jsx": "javascript", "rs": "rust", "java": "java",
	"c": "c", "h": "c", "cpp": "cpp", "hpp": "cpp", "cs": "csharp",
	"rb": "ruby", "sh": "bash", "bash": "bash", "sql": "sql",
	"yaml": "yaml", "yml": "yaml", "json": "json", "toml": "toml",
	"md": "markdown", "html": "html", "css": "css",
}

// ExtractFiles pulls named files out of a coder response.
//
// Models are asked to put the path on the line before each fence, and mostly
// do. When they do not, a name is synthesised from the task and the fence's
// language so the file is still addressable rather than being dropped —
// silently discarding generated code because it lacked a header would be worse
// than an imperfect name.
func ExtractFiles(taskID, response string) []GeneratedFile {
	matches := fenceRE.FindAllStringSubmatch(response, -1)
	if len(matches) == 0 {
		return nil
	}

	var files []GeneratedFile
	seen := make(map[string]int)
	unnamed := 0

	for _, m := range matches {
		heading, tag, content := m[1], strings.ToLower(strings.TrimSpace(m[2])), m[3]
		if strings.TrimSpace(content) == "" {
			continue
		}

		name := ""
		// Only trust a path from the heading if the heading is short. A whole
		// sentence that happens to contain "e.g. main.go" is prose, not a path.
		if h := strings.TrimSpace(strings.Trim(heading, "`*#:_ ")); h != "" && len(h) <= 120 {
			if p := pathRE.FindString(h); p != "" {
				// Keep the directories. Reducing this to a basename put an
				// architect-assigned internal/todo/store.go at the project
				// root, so every later task that correctly imported
				// .../internal/todo failed to resolve it.
				name = SafeRelPath(p)
			}
		}

		lang := extLanguage[tag]
		if name == "" {
			unnamed++
			ext := tag
			if ext == "" {
				ext = "txt"
			}
			name = fmt.Sprintf("%s_%d.%s", strings.ToLower(taskID), unnamed, ext)
		}
		if lang == "" {
			if dot := strings.LastIndex(name, "."); dot >= 0 {
				lang = extLanguage[strings.ToLower(name[dot+1:])]
			}
		}

		// Two blocks claiming the same name are usually a file and its revision
		// in one response. Keep both, disambiguated, rather than losing one.
		if n, dup := seen[name]; dup {
			seen[name] = n + 1
			base, ext := splitExt(name)
			name = fmt.Sprintf("%s_%d%s", base, n+1, ext)
		} else {
			seen[name] = 1
		}

		files = append(files, GeneratedFile{
			Path:     name,
			Language: lang,
			Content:  content,
			Lines:    strings.Count(content, "\n") + 1,
		})
	}
	return files
}

func splitExt(name string) (base, ext string) {
	if i := strings.LastIndex(name, "."); i > 0 {
		return name[:i], name[i:]
	}
	return name, ""
}
