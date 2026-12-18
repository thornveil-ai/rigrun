Place rigrun-server.exe (the Go backend binary) here before running
`npm run dist:win`. The NSIS installer bundles this directory under
the "RigRun Server" component (checked by default in the component
selector).

Build from source:
  cd /path/to/rigrun-server
  go build -o rigrun-server.exe ./cmd/serve

Copy the resulting rigrun-server.exe into this directory, then
rebuild the RigRun installer.

When present, the app spawns the server automatically in Local mode.
When absent (user opted out at install time or never copied the
binary), the app remains in Remote/Shared mode only.
