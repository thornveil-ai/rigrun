; RigRun Custom Installer Branding
; Copyright (c) 2024-2026 Jesse Morgan
;
; WHERE MUI DEFINES ACTUALLY HAVE TO GO (FINISH.md P5-23)
; ------------------------------------------------------
; This file used to carry the note "ALL MUI defines must go in customHeader
; since they must be set before MUI pages are declared". That is exactly
; backwards, and it is why none of the text in this file had ever appeared on
; screen. electron-builder's templates/nsis/installer.nsi does:
;
;     !include "assistedInstaller.nsh"     <- every MUI page is declared HERE
;     ...
;     !ifmacrodef customHeader
;       !insertmacro customHeader          <- ...and customHeader expands HERE
;
; so customHeader runs AFTER the pages exist. Defines placed there are inert:
; MUI has already read (and MUI_UNSET) the ones it cares about. That is why the
; finish page showed stock "Completing RigRun Setup" / "Run RigRun" no matter
; what this file said.
;
; The real hook is customWelcomePage. assistedInstaller.nsh expands it at the
; TOP of the page list:
;
;     !ifmacrodef customWelcomePage
;       !insertmacro customWelcomePage
;     !ifmacrodef licensePage ...
;     ... MUI_PAGE_DIRECTORY ... MUI_PAGE_INSTFILES ... MUI_PAGE_FINISH
;
; This file is included in electron-builder's generated script HEADER, before
; installer.nsi, so a macro defined here is visible by the time that
; !ifmacrodef is evaluated. Everything below therefore renders. If you add a
; string here, put it inside customWelcomePage and CHECK IT IN A BUILT
; INSTALLER — a string that renders nowhere is how the "Pyros Engine" claim
; below survived for months.
;
; Package-deal note: the installer bundles the desktop app and the RigRun
; server. Component selection is done in-app during onboarding and can be
; changed later from Settings. This keeps the installer a single-button flow
; and makes opt-in/out reversible without reinstall.
;
; This file used to name a third component, "Pyros Engine", on the Welcome
; page. No pyros binary has ever been committed to this repo or staged by any
; build script, and resources/pyros/ has been removed from electron-builder.yml
; extraResources (FINISH.md P5-17). Do not re-add the claim without re-adding
; the payload and a gate that proves it is there.
;
; The wording below is also narrower than what was here before. The dead text
; asserted "IL5-compliant" and "No data leaves your machine"; RigRun ships
; optional cloud routing (OpenRouter) and Remote/Shared backend modes, and an
; accreditation is not something an installer can assert on its own behalf.
; Shipping either sentence would have repeated the Pyros mistake in a new place,
; on a page users would now actually read.

!macro customWelcomePage
  ; --- Welcome page ---
  ; MUI renders MUI_WELCOMEPAGE_TEXT into a 195u x 130u label; keep it short
  ; enough not to clip.
  !define MUI_WELCOMEPAGE_TITLE "Welcome to RigRun Setup"
  !define MUI_WELCOMEPAGE_TEXT "This installs RigRun: the desktop app, and the RigRun server it talks to.$\r$\n$\r$\nBoth are installed together. The local server can be turned off later from Settings without reinstalling.$\r$\n$\r$\nRigRun runs models on your own hardware by default. Connecting it to a cloud provider is optional, and off until you set one up.$\r$\n$\r$\nClick Next to continue."
  !insertmacro MUI_PAGE_WELCOME

  ; --- Finish page ---
  ; Set here rather than in a customFinishPage macro ON PURPOSE. Replacing the
  ; finish page means owning electron-builder's StartApp, which launches the
  ; app DE-ELEVATED via ${StdUtils.ExecShellAsUser} and passes --updated on an
  ; upgrade; forking those eight lines to change three strings would silently
  ; diverge the day electron-builder changes them. MUI reads these defines when
  ; MUI_PAGE_FINISH is declared, which is after this macro expands, so setting
  ; them here is sufficient and leaves the launch behaviour alone.
  ;
  ; MUI_FINISHPAGE_RUN is deliberately NOT set: assistedInstaller.nsh defines it
  ; itself, and a second !define of a live symbol is a compile error.
  !define MUI_FINISHPAGE_TITLE "RigRun Installation Complete"
  ; The MUI finish page draws MUI_FINISHPAGE_RUN_TEXT checkbox OVER the bottom of
  ; this label. A third paragraph was here and was covered by it in the built
  ; installer -- i.e. configured, and still rendering nowhere. Keep this to two
  ; short paragraphs and re-check any addition against a real build.
  !define MUI_FINISHPAGE_TEXT "RigRun has been installed.$\r$\n$\r$\nOn first launch, a short setup wizard covers the local server, your first model, and where the app should point."
  !define MUI_FINISHPAGE_RUN_TEXT "Launch RigRun"
!macroend

; ---------------------------------------------------------------------------
; Uninstaller — offer to remove all user data and the bundled component dirs.
; Package-deal components were installed under resources/ — electron-builder
; cleans those automatically when uninstalling $INSTDIR. We only need to
; handle the per-user data dirs.
; ---------------------------------------------------------------------------
; WHAT UNINSTALL LEAVES BEHIND, AND WHY IT SAYS SO RATHER THAN REMOVING IT
; -----------------------------------------------------------------------
; FINISH.md P0-2643. Measured by lane 67A on a real install/uninstall cycle:
; the app took a sandbox lease, warmed its pool, and created two containers
; labelled `dev.rigrun.sandbox-owner=<lease>`. The uninstaller then ran to
; completion -- install directory gone, both shortcuts gone, registry key gone,
; zero RigRun processes -- and both containers still read `Up 5 minutes`, beside
; `rigrun-sandbox:latest` at 1.35 GB and three dangling layers of the same size.
; About 5.4 GB of container-engine state outliving a product that is no longer
; on the machine.
;
; P0-2583 establishes that the packaged shape self-heals ACROSS A CRASH, because
; the NEXT launch reaps the previous owner's orphans from the durable lease in
; `~/.rigrun\sandbox\owners\`. Uninstall is the one event after which there is
; no next launch, so that mechanism is exactly inapplicable here.
;
; THIS DOES NOT SHELL OUT TO `docker`, deliberately. An uninstaller that runs a
; third-party CLI inherits its failure modes: the binary may be absent, the
; engine may be stopped, the named pipe may not answer, and `docker` waiting on
; an unreachable daemon has no timeout the installer controls. A hung
; uninstaller is a worse defect than the one it would fix, and it would hang on
; exactly the machines where there is nothing to clean up.
;
; So it is named instead. `rigrun-sandbox` and the `dev.rigrun.sandbox-owner`
; label are both stable identifiers a user can find in Docker Desktop's own UI,
; which is a place they already have if they have any of this state at all.
!macro customUnInstall
  ; THE UPDATER CACHE GOES UNCONDITIONALLY, AND IT IS NOT USER DATA.
  ;
  ; FINISH.md P0-2640. `include/installer.nsh` in electron-builder's own NSIS
  ; template copies the whole installer to
  ; `$LOCALAPPDATA\<name>-updater\installer.exe` on every install, so a 117 MB
  ; copy of the setup executable is left on disk when RigRun is removed. That
  ; alone would be reason enough to delete it here -- nobody's conversations
  ; are in it, and it survives an uninstall that the user believes removed the
  ; product.
  ;
  ; It is also the PRECONDITION FOR A CRASH, measured on this machine as a
  ; two-arm experiment with one variable:
  ;
  ;   no install present + cached installer present  ->  exit 0xC0000005,
  ;                                                      nothing installed
  ;   no install present + cached installer removed  ->  exit 0, installed
  ;
  ; Windows filed both faults under one WER bucket with module `System.dll`,
  ; the NSIS System plugin -- so the fault is in the installer's own scripting
  ; layer, upstream of this repository, and not in the payload. 67A read the
  ; pattern as "a clean machine crashes and an upgrade succeeds"; that is not
  ; it. The first silent install on a machine that has never had RigRun
  ; succeeds. It is the SECOND one, after an uninstall, that dies -- which is
  ; precisely the sequence an MDM, winget or CI lane performs, and the one a
  ; person never performs by double-clicking.
  ;
  ; Removing the cache here cannot make the upstream fault go away, but it
  ; removes the only state in RigRun's own lifecycle that produces it.
  ;
  ; NOT inside the data prompt below: that prompt defaults to No under /SD, so
  ; a silent uninstall would never reach it -- and a silent uninstall is
  ; exactly the half of the sequence that sets the trap.
  ;
  ; AND IT GOES AT THE TOP OF THIS MACRO, AHEAD OF BOTH MESSAGE BOXES. It was
  ; first written below them, which reads as "unconditional" and is DEAD CODE:
  ; `MessageBox MB_YESNO ... IDYES removeData IDNO skipRemove` always jumps, so
  ; nothing after it is ever reached by fall-through. Measured rather than
  ; reviewed -- a build with the line in the lower position uninstalled with
  ; exit 0 and left the cache exactly where it was.
  RMDir /r "$LOCALAPPDATA\rigrun-desktop-updater"

  MessageBox MB_OK|MB_ICONINFORMATION "One thing this uninstaller cannot remove.$\r$\n$\r$\nIf you used code execution, RigRun built a Docker image called rigrun-sandbox (about 1.4 GB) and may have left containers labelled dev.rigrun.sandbox-owner. Those belong to Docker, not to RigRun, and removing them here would mean running Docker commands this uninstaller cannot do safely.$\r$\n$\r$\nYou can delete them from Docker Desktop. If you never used code execution, there is nothing there." /SD IDOK

  MessageBox MB_YESNO "Also remove all RigRun data (conversations, settings, logs, server state)?$\r$\n$\r$\nYour data is stored in:$\r$\n  - $PROFILE\.rigrun$\r$\n  - $APPDATA\RigRun$\r$\n$\r$\nChoose No to keep your chats and settings on disk in those folders, or Yes to delete them permanently (this cannot be undone)." /SD IDNO IDYES removeData IDNO skipRemove

  removeData:
    ; FINISH.md P3-2645. THIS LIST IS DERIVED FROM WHERE THE PRODUCT
    ; ACTUALLY WRITES, AND THE DERIVATION IS GATED.
    ;
    ; It used to carry a fourth entry, `$LOCALAPPDATA\rigrun-desktop`,
    ; labelled "electron-store config". electron-store writes inside
    ; `app.getPath('userData')`, which on Windows is under %APPDATA% and
    ; never under %LOCALAPPDATA%. Nothing in electron/ or scripts/ names
    ; that path, and it was absent from this machine's profile before an
    ; install, after an install and after an uninstall. A removal list
    ; that deletes directories the product has never created is not
    ; harmless: it reads as coverage, which is why the one artefact that
    ; IS 117 MB went missing from this list for so long.
    ;
    ; THE OTHER "DEAD" ENTRY IS NOW LIVE, and that reversal is the reason
    ; this is derived rather than pruned by inspection. P3-2645 also read
    ; `$APPDATA\RigRun` as a path the product never creates. It was right
    ; when it was written and is wrong now: `extraMetadata.productName:
    ; RigRun` (P0-2763) gives the PACKAGED build its own %APPDATA%\RigRun,
    ; while a dev run keeps %APPDATA%\rigrun-desktop. Both are real, they
    ; belong to different builds of the same product, and an uninstaller
    ; that removed only one would leave the other behind.
    ;
    ; scripts/__tests__/p3-2645-* derives all four from package.json and
    ; electron-builder.yml and fails when this list and those files
    ; disagree in either direction.
    ;
    ; Electron userData -- packaged build (extraMetadata.productName).
    RMDir /r "$APPDATA\RigRun"
    ; Electron userData -- unpackaged/dev build (package.json name).
    RMDir /r "$APPDATA\rigrun-desktop"
    ; Shared data dir used by the backend (~/.rigrun)
    RMDir /r "$PROFILE\.rigrun"

  skipRemove:
!macroend
