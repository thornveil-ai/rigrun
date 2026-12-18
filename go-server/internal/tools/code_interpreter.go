// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package tools provides the agentic tool system for rigrun TUI.
// code_interpreter.go implements Python code execution for document generation.
package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// CODE INTERPRETER: Python code execution for document generation
//
// Executes Python code in a temp directory, captures output files (DOCX, PPTX,
// XLSX, PDF), and returns file metadata for storage via FileMetadataStore.
//
// Security: defense-in-depth (blocked imports, temp cleanup, timeout, size limits).
// No full sandbox yet (future: Docker/nsjail).

// CodeInterpreterExecutor runs Python code and captures output files.
type CodeInterpreterExecutor struct {
	// PythonPath is the path to the Python executable.
	// If empty, auto-detected from env/PATH/known locations.
	PythonPath string

	// DefaultTimeout for code execution (default: 60 seconds)
	DefaultTimeout time.Duration

	// MaxTimeout is the maximum allowed timeout (default: 5 minutes)
	MaxTimeout time.Duration

	// MaxOutputFileSize is the max size per output file in bytes (default: 50MB)
	MaxOutputFileSize int64

	// MaxOutputFiles is the max number of output files allowed (default: 10)
	MaxOutputFiles int

	// MaxStdoutSize is the max stdout/stderr capture in bytes (default: 100KB)
	MaxStdoutSize int
}

// SECURITY: Blocked Python imports and patterns

// whitelistedSubprocessCommands are the only executables allowed via subprocess.
// Used to permit LaTeX compilation while blocking arbitrary command execution.
//
// P1-29: being on this list is necessary but no longer sufficient. Every
// argument of the call is checked too (latex_subprocess.go), because the
// escapes that mattered were all in the arguments rather than the name.
//
// latexmk is deliberately absent. It is a Perl program: -e takes Perl source
// and -pdflatex= replaces the engine command line, so whitelisting its name
// whitelists an interpreter. Two pdflatex passes do what the product actually
// asks for, which is what the codegen system prompt already tells the model to
// write.
var whitelistedSubprocessCommands = []string{
	"pdflatex", "xelatex", "lualatex", "bibtex", "biber", "makeindex",
}

// blockedPythonImports are modules that must not be used in codegen scripts.

var blockedPythonImports = []string{
	// "subprocess" is NOT blocked — but subprocess calls are restricted to
	// whitelisted commands via blockedPythonPatterns (see below).
	"socket",
	"http.server",
	"http.client",
	"urllib.request",
	"urllib2",
	"ftplib",
	"smtplib",
	"telnetlib",
	"xmlrpc",
	"asyncio", // Can open network connections
	"ctypes",  // Can call arbitrary C code
	"multiprocessing",
	"threading", // Could fork-bomb
	"signal",
	"pty",
	"pdb",
	"code", // Interactive interpreter
	"codeop",
	"compileall",
	"importlib", // Dynamic imports bypass the blocklist
	"__import__",
	"builtins",
	"pickle", // Arbitrary code execution via deserialization
	"shelve",
	"marshal",
}

// blockedPythonPatterns are regex patterns that block dangerous code.
var blockedPythonPatterns = []*regexp.Regexp{
	// os.system, os.popen, os.exec*, os.spawn*
	regexp.MustCompile(`(?m)\bos\.(system|popen|exec[a-z]*|spawn[a-z]*|kill|remove|unlink|rmdir|removedirs)\s*\(`),
	// shutil destructive operations
	regexp.MustCompile(`(?m)\bshutil\.(rmtree|move)\s*\(`),
	// eval/exec on dynamic input
	regexp.MustCompile(`(?m)\b(eval|exec|compile)\s*\(`),
	// __import__ function
	regexp.MustCompile(`(?m)__import__\s*\(`),
	// open() with write to paths outside cwd
	regexp.MustCompile(`(?m)open\s*\([^)]*['"](/|\\\\|[A-Z]:)`),
	// Reverse shell patterns
	regexp.MustCompile(`(?i)reverse.?shell|bind.?shell|/dev/tcp`),
	// Base64 decode piped to exec
	regexp.MustCompile(`(?i)base64.*decode.*exec`),
	// Accessing sensitive files
	regexp.MustCompile(`(?m)['"](/etc/passwd|/etc/shadow|\.ssh/|\.aws/|\.env)`),
}

// ALLOWED MIME TYPES for output files

// allowedOutputMimeTypes maps file extensions to their expected MIME types.
var allowedOutputMimeTypes = map[string]string{
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pdf":  "application/pdf",
	".csv":  "text/csv",
	".txt":  "text/plain",
	".md":   "text/markdown",
	".html": "text/html",
	".json": "application/json",
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".svg":  "image/svg+xml",
	".tex":  "application/x-tex",
}

// GENERATED FILE METADATA (returned to caller)

// GeneratedFile describes an output file produced by code execution.
type GeneratedFile struct {
	// TempPath is the full path to the generated file in the temp directory.
	TempPath string `json:"temp_path"`

	// Filename is the base filename (e.g., "report.docx").
	Filename string `json:"filename"`

	// MimeType is the detected MIME type.
	MimeType string `json:"mime_type"`

	// SizeBytes is the file size in bytes.
	SizeBytes int64 `json:"size_bytes"`
}

// EXECUTION

// P0-80: the same self-mutating-singleton shape as BashExecutor, fixed the
// same way. CodeInterpreterTool.Executor is one package-level
// &CodeInterpreterExecutor{}, and Execute wrote its resource limits back into
// the receiver on every call while later code read them. The limits are
// constants; nothing was ever worth sharing. These resolve and never assign,
// so the shared value is immutable after construction.

// defaultTimeout is the effective per-call default. Never assigns.
func (e *CodeInterpreterExecutor) defaultTimeout() time.Duration {
	if e.DefaultTimeout == 0 {
		return 60 * time.Second
	}
	return e.DefaultTimeout
}

// maxTimeout is the effective ceiling. Never assigns.
func (e *CodeInterpreterExecutor) maxTimeout() time.Duration {
	if e.MaxTimeout == 0 {
		return 5 * time.Minute
	}
	return e.MaxTimeout
}

// maxOutputFileSize is the effective per-file cap in bytes. Never assigns.
func (e *CodeInterpreterExecutor) maxOutputFileSize() int64 {
	if e.MaxOutputFileSize == 0 {
		return 50 * 1024 * 1024 // 50MB
	}
	return e.MaxOutputFileSize
}

// maxOutputFiles is the effective file-count cap. Never assigns.
func (e *CodeInterpreterExecutor) maxOutputFiles() int {
	if e.MaxOutputFiles == 0 {
		return 10
	}
	return e.MaxOutputFiles
}

// maxStdoutSize is the effective stdout/stderr cap in bytes. Never assigns.
func (e *CodeInterpreterExecutor) maxStdoutSize() int {
	if e.MaxStdoutSize == 0 {
		return 100000 // 100KB
	}
	return e.MaxStdoutSize
}

// PythonNotebookRunner executes a Python script file while echoing the value of
// a bare final expression when it evaluates to non-None, matching notebook
// behaviour so models that omit print(...) on the final line still receive the
// real computed value instead of inventing one.
const PythonNotebookRunner = `import ast, os, sys
_p = sys.argv[1]
_d = os.path.dirname(os.path.abspath(_p))
if _d:
    sys.path[0] = _d
sys.argv = [_p]
with open(_p, 'rb') as _f:
    _src = _f.read()
_ns = {'__name__': '__main__', '__file__': _p, '__builtins__': __builtins__}
_mod = ast.parse(_src, filename=_p, mode='exec')
if _mod.body and isinstance(_mod.body[-1], ast.Expr):
    _last = ast.Expression(_mod.body.pop().value)
    ast.fix_missing_locations(_mod)
    ast.fix_missing_locations(_last)
    exec(compile(_mod, _p, 'exec'), _ns, _ns)
    _val = eval(compile(_last, _p, 'eval'), _ns, _ns)
    if _val is not None:
        print(_val if isinstance(_val, str) and _val != '' else repr(_val))
else:
    exec(compile(_mod, _p, 'exec'), _ns, _ns)
`

// Execute runs Python code and returns generated file metadata as JSON.
func (e *CodeInterpreterExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	start := time.Now()

	// Extract parameters
	code, _ := params["code"].(string)
	timeoutSec := getIntParam(params, "timeout", int(e.defaultTimeout().Seconds()))

	// Validate code is present
	if strings.TrimSpace(code) == "" {
		return Result{
			Success:  false,
			Error:    "code is required",
			Duration: time.Since(start),
		}, nil
	}

	// Security validation
	if err := e.validateCode(code); err != nil {
		return Result{
			Success:  false,
			Error:    fmt.Sprintf("security violation: %s", err.Error()),
			Duration: time.Since(start),
		}, nil
	}

	// Resolve Python path
	pythonPath, err := e.resolvePythonPath()
	if err != nil {
		return Result{
			Success:  false,
			Error:    fmt.Sprintf("python not found: %s", err.Error()),
			Duration: time.Since(start),
		}, nil
	}

	// Calculate timeout
	timeout := time.Duration(timeoutSec) * time.Second
	if maxT := e.maxTimeout(); timeout > maxT {
		timeout = maxT
	}
	if timeout < 5*time.Second {
		timeout = 5 * time.Second
	}

	// Create temp working directory
	tempDir, err := os.MkdirTemp("", "rigrun-codegen-*")
	if err != nil {
		return Result{
			Success:  false,
			Error:    fmt.Sprintf("failed to create temp directory: %s", err.Error()),
			Duration: time.Since(start),
		}, nil
	}
	// NOTE: caller is responsible for cleaning up tempDir via result.TempDir

	// Write the Python script
	scriptPath := filepath.Join(tempDir, "script.py")
	if err := os.WriteFile(scriptPath, []byte(code), 0644); err != nil {
		return Result{
			Success:  false,
			Error:    fmt.Sprintf("failed to write script: %s", err.Error()),
			Duration: time.Since(start),
			TempDir:  tempDir,
		}, nil
	}

	// Create context with timeout
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Execute Python (echoing a bare final expression like a notebook)
	cmd := exec.CommandContext(cmdCtx, pythonPath, "-c", PythonNotebookRunner, "script.py")
	cmd.Dir = tempDir
	cmd.Env = e.buildPythonEnv(tempDir)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	execErr := cmd.Run()
	duration := time.Since(start)

	// Capture stdout/stderr (truncated)
	stdoutStr := truncateOutput(stdout.String(), e.maxStdoutSize())
	stderrStr := truncateOutput(stderr.String(), e.maxStdoutSize())

	// Check for timeout
	if cmdCtx.Err() == context.DeadlineExceeded {
		return Result{
			Success:  false,
			Error:    fmt.Sprintf("execution timed out after %v\nstdout: %s\nstderr: %s", timeout, stdoutStr, stderrStr),
			Duration: duration,
			TempDir:  tempDir,
		}, nil
	}

	// Always scan temp directory for output files — tools like pdflatex often
	// return non-zero exit codes even when they successfully produce output.
	generatedFiles, collectErr := e.collectOutputFiles(tempDir)
	if collectErr != nil {
		generatedFiles = nil // safe fallback
	}

	// Check for execution error
	if execErr != nil {
		// If the script failed but still produced files (common with pdflatex),
		// report partial success so the files are still returned to the user.
		if len(generatedFiles) > 0 {
			exitCode := 1
			var exitErr *exec.ExitError
			if errors.As(execErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			}
			warn := fmt.Sprintf("script exited with error (%s) but produced %d file(s)", execErr.Error(), len(generatedFiles))
			return Result{
				Success:      true,
				Output:       codeRunReport(generatedFiles, stdoutStr, stderrStr, exitCode, warn),
				Duration:     duration,
				FilesMatched: len(generatedFiles),
				TempDir:      tempDir,
			}, nil
		}

		return Result{
			Success:  false,
			Error:    fmt.Sprintf("execution failed: %s\nstdout: %s\nstderr: %s", execErr.Error(), stdoutStr, stderrStr),
			Duration: duration,
			TempDir:  tempDir,
		}, nil
	}

	return Result{
		Success:      true,
		Output:       codeRunReport(generatedFiles, stdoutStr, stderrStr, 0, ""),
		Duration:     duration,
		FilesMatched: len(generatedFiles),
		TempDir:      tempDir,
	}, nil
}

// codeRunReport formats the JSON payload returned to the model and callers when
// a code run completes. Every report carries exit_code, stdout, stderr, and a
// non-null files array ([] when empty); when stdout, stderr, and files are all
// empty, note states explicitly that nothing was printed so the model does not
// invent a value for a bare last expression.
func codeRunReport(files []GeneratedFile, stdout, stderr string, exitCode int, warning string) string {
	if files == nil {
		files = []GeneratedFile{}
	}
	var note string
	if stdout == "" && stderr == "" && len(files) == 0 {
		note = fmt.Sprintf(
			"The code ran (exit code %d) and printed nothing, so there is no output to report. "+
				"Call the tool again with print(...) around the value you need. "+
				"Do not state a result you have not seen.",
			exitCode,
		)
	}
	payload := struct {
		ExitCode int             `json:"exit_code"`
		Stdout   string          `json:"stdout"`
		Stderr   string          `json:"stderr"`
		Files    []GeneratedFile `json:"files"`
		Warning  string          `json:"warning,omitempty"`
		Note     string          `json:"note,omitempty"`
	}{
		ExitCode: exitCode,
		Stdout:   stdout,
		Stderr:   stderr,
		Files:    files,
		Warning:  warning,
		Note:     note,
	}
	raw, _ := json.Marshal(payload)
	return string(raw)
}

// FormatCodeRunReport formats a code execution report with exit_code, stdout,
// stderr, and a non-null files slice.
func FormatCodeRunReport(files []GeneratedFile, stdout, stderr string, exitCode int, warning string) string {
	return codeRunReport(files, stdout, stderr, exitCode, warning)
}

// SECURITY VALIDATION

// validateCode checks Python code for dangerous patterns.
func (e *CodeInterpreterExecutor) validateCode(code string) error {
	// Check blocked imports
	for _, imp := range blockedPythonImports {
		// Match "import X", "from X import", "import X as"
		patterns := []string{
			fmt.Sprintf(`(?m)^\s*import\s+%s\b`, regexp.QuoteMeta(imp)),
			fmt.Sprintf(`(?m)^\s*from\s+%s\b`, regexp.QuoteMeta(imp)),
		}
		for _, p := range patterns {
			re := regexp.MustCompile(p)
			if re.MatchString(code) {
				return fmt.Errorf("blocked import: %s", imp)
			}
		}
	}

	// Check blocked patterns
	for _, pattern := range blockedPythonPatterns {
		if pattern.MatchString(code) {
			return fmt.Errorf("blocked pattern: %s", pattern.String())
		}
	}

	// P1-29: shell escape, wherever it appears.
	//
	// This runs unconditionally rather than only when subprocess is imported.
	// The flag and the \write18 live in string literals — the .tex body is
	// just data to Python — and a script can write a .latexmkrc or a texmf.cnf
	// line without importing anything at all.
	if err := validateLatexShellEscape(code); err != nil {
		return err
	}

	// If subprocess is imported, validate that only whitelisted commands are
	// called, with arguments this validator can actually read.
	subprocessImported := regexp.MustCompile(`(?m)^\s*(import\s+subprocess|from\s+subprocess\s+import)`)
	if subprocessImported.MatchString(code) {
		if err := e.validateSubprocessCalls(code); err != nil {
			return err
		}
	}

	return nil
}

// PYTHON PATH RESOLUTION

// resolvePythonPath finds the Python executable.
func (e *CodeInterpreterExecutor) resolvePythonPath() (string, error) {
	// Explicit configuration
	if e.PythonPath != "" {
		if _, err := os.Stat(e.PythonPath); err == nil {
			return e.PythonPath, nil
		}
	}

	// Environment variable
	if envPath := os.Getenv("RIGRUN_PYTHON_PATH"); envPath != "" {
		if _, err := os.Stat(envPath); err == nil {
			return envPath, nil
		}
	}

	// Try PATH
	candidates := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		candidates = []string{"python", "python3"}
	}

	for _, name := range candidates {
		path, err := exec.LookPath(name)
		if err == nil {
			return path, nil
		}
	}

	// Known locations
	knownPaths := []string{
		`C:\Python311\python.exe`,
		`C:\Python312\python.exe`,
		`C:\Python310\python.exe`,
		`/usr/bin/python3`,
		`/usr/local/bin/python3`,
	}
	for _, path := range knownPaths {
		if _, err := os.Stat(path); err == nil {
			return path, nil
		}
	}

	return "", fmt.Errorf("python not found in PATH, env, or known locations")
}

// ENVIRONMENT

// buildPythonEnv creates a minimal, safe environment for Python execution.
func (e *CodeInterpreterExecutor) buildPythonEnv(workDir string) []string {
	env := []string{
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUNBUFFERED=1",
		"PYTHONIOENCODING=utf-8",
	}

	// Inherit PATH and add known tool locations (LaTeX, etc.)
	pathVal := os.Getenv("PATH")
	extraPaths := findExtraToolPaths()
	if extraPaths != "" {
		pathVal = extraPaths + string(os.PathListSeparator) + pathVal
	}
	if pathVal != "" {
		env = append(env, "PATH="+pathVal)
	}

	// Inherit PYTHONPATH if set (for custom package locations)
	if pyPath := os.Getenv("PYTHONPATH"); pyPath != "" {
		env = append(env, "PYTHONPATH="+pyPath)
	}

	// Windows needs SystemRoot and APPDATA for proper operation
	if runtime.GOOS == "windows" {
		if sr := os.Getenv("SystemRoot"); sr != "" {
			env = append(env, "SystemRoot="+sr)
		}
		if ad := os.Getenv("APPDATA"); ad != "" {
			env = append(env, "APPDATA="+ad)
		}
		if lad := os.Getenv("LOCALAPPDATA"); lad != "" {
			env = append(env, "LOCALAPPDATA="+lad)
		}
		if tmp := os.Getenv("TMP"); tmp != "" {
			env = append(env, "TMP="+tmp)
		}
		if temp := os.Getenv("TEMP"); temp != "" {
			env = append(env, "TEMP="+temp)
		}
		if userProfile := os.Getenv("USERPROFILE"); userProfile != "" {
			env = append(env, "USERPROFILE="+userProfile)
		}
	} else {
		if home := os.Getenv("HOME"); home != "" {
			env = append(env, "HOME="+home)
		}
		if tmp := os.Getenv("TMPDIR"); tmp != "" {
			env = append(env, "TMPDIR="+tmp)
		}
	}

	return env
}

// findExtraToolPaths returns PATH additions for known tool locations (LaTeX, etc.).
func findExtraToolPaths() string {
	var paths []string

	// Known LaTeX installation paths
	latexPaths := []string{
		// MiKTeX (Windows user install)
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "MiKTeX", "miktex", "bin", "x64"),
		// MiKTeX (Windows system install)
		`C:\Program Files\MiKTeX\miktex\bin\x64`,
		// TeX Live (Windows)
		`C:\texlive\2024\bin\windows`,
		`C:\texlive\2025\bin\windows`,
		// TeX Live (Linux/Mac)
		"/usr/local/texlive/2024/bin/x86_64-linux",
		"/usr/local/texlive/2025/bin/x86_64-linux",
		"/usr/bin",
	}

	for _, p := range latexPaths {
		if p == "" {
			continue
		}
		if _, err := os.Stat(filepath.Join(p, "pdflatex.exe")); err == nil {
			paths = append(paths, p)
			break // Found one, that's enough
		}
		if _, err := os.Stat(filepath.Join(p, "pdflatex")); err == nil {
			paths = append(paths, p)
			break
		}
	}

	return strings.Join(paths, string(os.PathListSeparator))
}

// OUTPUT FILE COLLECTION

// collectOutputFiles scans the temp directory for generated files.
func (e *CodeInterpreterExecutor) collectOutputFiles(tempDir string) ([]GeneratedFile, error) {
	var files []GeneratedFile

	err := filepath.WalkDir(tempDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}

		// Skip directories and the script itself
		if d.IsDir() {
			return nil
		}
		baseName := filepath.Base(path)
		if baseName == "script.py" || baseName == "__pycache__" {
			return nil
		}
		// Skip Python bytecode
		if strings.HasSuffix(baseName, ".pyc") || strings.HasSuffix(baseName, ".pyo") {
			return nil
		}
		// Skip LaTeX build artifacts
		fileExt := strings.ToLower(filepath.Ext(baseName))
		if fileExt == ".aux" || fileExt == ".log" || fileExt == ".out" || fileExt == ".toc" ||
			fileExt == ".lof" || fileExt == ".lot" || fileExt == ".fls" || fileExt == ".fdb_latexmk" ||
			fileExt == ".synctex.gz" || fileExt == ".nav" || fileExt == ".snm" || fileExt == ".vrb" {
			return nil
		}

		// Check file count limit
		if len(files) >= e.maxOutputFiles() {
			return fmt.Errorf("too many output files (max %d)", e.maxOutputFiles())
		}

		// Get file info
		info, err := d.Info()
		if err != nil {
			return nil // Skip files we can't stat
		}

		// Check file size
		if info.Size() > e.maxOutputFileSize() {
			return fmt.Errorf("file %s exceeds size limit (%d bytes > %d max)", baseName, info.Size(), e.maxOutputFileSize())
		}
		if info.Size() == 0 {
			return nil // Skip empty files
		}

		// Determine MIME type from extension
		ext := strings.ToLower(filepath.Ext(baseName))
		mimeType, known := allowedOutputMimeTypes[ext]
		if !known {
			mimeType = "application/octet-stream"
		}

		files = append(files, GeneratedFile{
			TempPath:  path,
			Filename:  baseName,
			MimeType:  mimeType,
			SizeBytes: info.Size(),
		})

		return nil
	})

	if err != nil {
		return files, err
	}

	return files, nil
}

// HELPERS

// truncateOutput truncates a string to maxLen bytes.
func truncateOutput(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "\n... (truncated)"
}

// TOOL DEFINITION

// CodeInterpreterTool is the tool definition for Python code execution.
var CodeInterpreterTool = &Tool{
	Name:             "CodeInterpreter",
	ShortDescription: "Run Python DIRECTLY ON THIS MACHINE to generate documents and files. Not sandboxed.",
	Description: `Run Python DIRECTLY ON THIS MACHINE to generate documents and files.

ISOLATION: NONE. This tool starts a Python interpreter as the same operating
system user as the rigrun server. There is no container and no VM; the header of
this file says so in its own words ("No full sandbox yet"). A separate container
sandbox exists in internal/sandbox, and this tool is NOT it -- this executor is
what /v1/codegen/execute falls back to when that container is unavailable.

What follows under SECURITY RESTRICTIONS is INPUT FILTERING: blocked imports,
pattern checks on the source, and a subprocess allowlist. Filtering reduces the
chance of a mistake being executed. It is not a boundary, and it must not be
read as one when deciding whether to approve a call.

USE THIS TOOL FOR:
- Creating Word documents (.docx) using python-docx
- Creating PowerPoint presentations (.pptx) using python-pptx
- Creating Excel spreadsheets (.xlsx) using openpyxl
- Creating PDF files using reportlab
- Generating charts/graphs using matplotlib
- Data processing and file generation

INSTRUCTIONS:
- Write Python code that generates files in the CURRENT DIRECTORY (do not use absolute paths)
- Available libraries: python-docx, python-pptx, openpyxl, reportlab, Pillow, matplotlib
- All generated files in the working directory will be collected and returned
- Use descriptive filenames (e.g., "quarterly_report.docx", "briefing.pptx")

SECURITY RESTRICTIONS (input filtering, not isolation):
- Network modules are blocked at import (socket, http, urllib). This is a source
  check, not a severed network -- the host's network stack is still there.
- No os.system/os.popen/os.exec*, no eval/exec on dynamic input
- subprocess is permitted ONLY to run pdflatex, xelatex, lualatex, bibtex,
  biber or makeindex, and ONLY with string-literal arguments. An argument list
  built at runtime is refused, as is any keyword argument other than check,
  capture_output, text, timeout, stdout, stderr, stdin, encoding, errors and
  universal_newlines.
- Shell escape is refused: -shell-escape, -enable-write18 and -cnf-line in the
  command line, and \write18, \ShellEscape, \directlua and \input{|...} in
  the document. Do not use packages that require shell escape (minted).
- No access to system files
- Execution timeout: 60 seconds (max 5 minutes)
- Output file size limit: 50MB per file, 10 files max`,
	Schema: Schema{
		Parameters: []Parameter{
			{
				Name:        "code",
				Type:        "string",
				Required:    true,
				Description: "Python code to execute. Use print() or end with the expression you want returned. Files written to the current directory are returned.",
			},
			{
				Name:        "timeout",
				Type:        "number",
				Required:    false,
				Description: "Execution timeout in seconds (default: 60, max: 300)",
				Default:     60,
			},
		},
	},
	RiskLevel: RiskCritical,
	// P1-35: this was PermissionAuto, commented "Auto-approve: LLM generates
	// code, not user input". The argument does not survive being written out.
	//
	// It is a claim about AUTHORSHIP being used as a claim about TRUST, and the
	// two are not the same thing. The code is generated by a model whose context
	// is the user's messages, the contents of files Read and Grep put in front of
	// it, and whatever WebFetch pulled off the internet — so "not user input" is
	// true in the narrow sense that nobody typed the Python, and false in the
	// only sense that matters, which is that the Python is a function of input
	// nobody controls. The blocked-import list and the pattern regexes above are
	// worth having and are not a sandbox; this file says so itself, in the header:
	// "No full sandbox yet".
	//
	// The tool's own RiskLevel is the repo's verdict on it, and PermissionAuto
	// made that verdict unreachable: checkPermission returns true for Auto before
	// DenyHighRiskCallback — the executor's IL5 default, whose entire job is to
	// refuse RiskCritical — is ever consulted. Bash sits ten lines from here at
	// PermissionAsk with a comment describing itself as "the same environment as
	// arbitrary python only more so". Two tools, one host, opposite answers.
	//
	// The remaining gate was not a substitute either. RunsCodeOnHost is enforced
	// by two HTTP handlers — handleExecuteTool and the codegen route — and the
	// agentic loop and Code Mode reach this same executor through neither of
	// them. On exactly the paths where the "an LLM wrote it" argument was being
	// made, there was no classification gate at all: a CUI payload the tool route
	// refuses would have run here.
	//
	// So it asks, and what that means per route is:
	//
	//   - the agentic loop asks a HUMAN. NeedsPermissionWithParams is now true,
	//     which emits tool_pending_approval, blocks on POST /v1/tools/approve and
	//     carries the answer back through ExecuteApproved. The approval UI for
	//     this already exists and is already used by Write, Edit and Bash.
	//   - Code Mode and the TUI have nobody to ask, so DenyHighRiskCallback
	//     refuses and the step fails loudly. That is the posture Code Mode's own
	//     wiring comment asks for — "nothing that would need asking" — and it
	//     closes ungated host execution on both.
	//   - POST /v1/tools/CodeInterpreter/execute is refused, exactly as
	//     POST /v1/tools/Bash/execute already is, for the same reason: that
	//     handler calls Execute directly and has no approval flow to route to.
	//
	// Document generation, the product feature this tool exists for, is
	// unaffected: /v1/codegen/execute constructs CodeInterpreterExecutor directly
	// and never reads this field. Verified over HTTP by
	// TestCodeInterpreterOverHTTPIsRefusedWithoutApproval, and at the predicate
	// the agentic loop actually branches on by
	// TestCodeInterpreterAsksBeforeRunningPythonOnTheHost.
	Permission: PermissionAsk,
	Executor:   &CodeInterpreterExecutor{},
	// P0-25: this executor IS the host fallback that /v1/codegen/execute
	// reaches when Docker is missing. Marked so POST /v1/tools/{name}/execute
	// applies the same classification gate rather than its own, older one.
	//
	// Independent of the permission level above and must stay so — see the same
	// note on BashTool. The gate is about the execution ENVIRONMENT; a permission
	// answer is about this call. Neither is entitled to assume the other.
	RunsCodeOnHost: true,
	// P0-81: stated. This executor is the HOST fallback -- it is reached
	// precisely when the container sandbox is not available -- so its boundary
	// is the host's, which is to say none.
	Isolation: IsolationNone,
}
