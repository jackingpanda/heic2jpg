# HEIC2JPG 1.2.5

Fix >100-file Explorer selection via COM DropTarget, primary HEIF & Display P3 decoding, persistent ExifTool metadata handling, UI contrast/layout clarity, and batch reliability.

### Added

- COM LocalServer32 DropTarget helper (HEIC2JPG-Shell.exe) and --convert-list batch handling so right-clicking Convert to JPG on more than 100 selected HEIC/HEIF files processes the full selection.
- Windows Explorer folder and folder-background verbs (Convert all HEIC in this folder), enabled by default on fresh installs while preserving existing user opt-out on upgrades.
- Display P3 ICC color profile attachment for nclx Display P3 HEIC photos without an embedded ICC profile, plus explicit HDR transfer warnings.
- Dedicated Skipped filter tab and metadata/HDR warning labels in the main conversion queue.

### Changed

- Decode primary HEIF image items directly via libheif-js with compatible-brand detection instead of reading index 0 blindly.
- Reuse a persistent ExifTool stay-open session across photos with synchronized error handling and automatic stale EXIF thumbnail removal when pixels are rotated.
- Recycle conversion workers periodically with explicit shutdown and throttled IPC queue updates during large batches.
- Streamline the desktop header, dropzone, and QuickProgress layout to give more vertical space to the photo queue and meet WCAG AA contrast across dark and light themes.
- Improve Shift-Click range selection, idle settings unlocking, batch elapsed timers, and compact QuickProgress completion stability.

### Fixed

- Prevent Explorer quick-convert session races, bare or relative CLI path drops, and premature auto-quit during folder queueing or cancellation.
- Fall back to exclusive copyFile when overwrite rename encounters persistent locks (EBUSY/EPERM) on synced folders.
- Remove system-wide Windows 11 classic context menu registry overrides and validate all 7 Explorer verbs cleanly.

### Security

- Keep all Explorer verbs and COM DropTarget registration scoped to HKCU using an out-of-process LocalServer32 executable instead of DLL injection.
- Restrict --convert-list inputs to regular files up to 20 MB and only delete generated temporary batch files matching the helper pattern inside the system temp directory.

### Important notes

- Windows builds remain unsigned.

Download the Windows installer below. Update an existing installation by closing HEIC2JPG (including the tray icon) and running the new installer in the same location.

Personal, non-commercial use only. See LICENSE and THIRD_PARTY_NOTICES.md.
