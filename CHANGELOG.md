# Changelog

User-facing changes follow semantic versioning. This file is generated from `releases/history.json`; edit that source and run `npm run release:notes`.

## [1.2.6] - 2026-12-04

Add an informative batch completion summary dialog with failed-file listing and separate amber warning styling from errors.

### Added

- Batch completion summary dialog showing saved, skipped, note, and failed counts, input-to-output JPEG size totals, grouped notes, and Open folder output / Close actions.
- Dedicated Failed files list inside the summary dialog with Copy failed list, Save report, Review in Issues tab, and expandable view when more than 5 files fail.

### Changed

- Style informational warnings (such as HDR to SDR, Check metadata, Copied unchanged, and Original kept) in amber instead of red error styling.
- Only display the footer Retry errors button when real failed photos exist, and label warning-only runs as notes.

### Important notes

- Windows builds remain unsigned.

## [1.2.5] - 2026-12-04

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

## [1.2.4] - 2026-10-27

Keep the Windows taskbar associated with the correct HEIC2JPG icon.

### Added

- Windows packaging verifies every embedded executable icon size against the canonical application logo.

### Changed

- Main and compact windows explicitly identify their taskbar icon and relaunch target.
- Application windows use the multi-resolution ICO on Windows.

### Fixed

- Development and QA runs no longer share the installed application's Windows identity, preventing Electron shortcuts from representing HEIC2JPG on the taskbar.

### Important notes

- Windows builds remain unsigned.

## [1.2.3] - 2026-10-27

Fix saving JPG output on Google Drive shared drives.

### Fixed

- Google Drive for desktop can report EISDIR when creating a hard link between regular files. Saving now falls back to an exclusive file copy.
- Skip and rename modes continue to protect existing files when the cloud filesystem does not support hard links.

### Security

- Permission errors are still reported rather than bypassed. Existing JPGs and original photos remain protected.

### Important notes

- Windows builds remain unsigned.

## [1.2.2] - 2026-10-27

Save JPG copies even when a HEIC-named photo already contains JPEG data.

### Added

- JPEG data in HEIC/HEIF-named files can be saved as verified .jpg copies from the GUI or Explorer menu, without recompression.

### Changed

- Existing JPEG pixels, metadata and orientation are retained. Naming, destination, conflict and timestamp settings still apply.
- The queue and compact window explain whether JPEG copies are ready or saved.

### Fixed

- Already-JPEG inputs are ready to process instead of being blocked by a format-mismatch error.

### Security

- Original JPEGs are always retained, even when recycling is enabled for HEIC conversion.
- Corrupt and oversized JPEG data is rejected without leaving partial output. Metadata-disabled settings produce an explicit retention warning for unchanged JPEG copies.

### Important notes

- Quality and metadata-removal settings apply to HEIC/HEIF conversion; existing JPEGs are copied unchanged.
- Windows builds remain unsigned.

## [1.2.1] - 2026-10-27

Clear diagnostics for photos whose contents do not match their filename extension.

### Added

- Input diagnostics identify JPEG, PNG, WebP, GIF, TIFF, PDF, and AVIF data in HEIC/HEIF-named files.
- Conversion reports include detected formats, diagnostic codes, short file signatures, and recommended actions.

### Changed

- The main queue and compact Explorer window explain when HEIC-named files are already JPEGs and do not require conversion.

### Fixed

- Rescanning an Explorer selection clears obsolete format diagnostics when the input has changed.

### Security

- Diagnostics leave originals unchanged and do not upload photo data or reports. Exported reports identify their private path/signature contents.

### Important notes

- This update diagnoses filename/format mismatches. It does not rename or re-encode mismatched files automatically.
- Windows builds remain unsigned.

## [1.2.0] - 2026-10-26

Release-ready desktop experience, support, and GitHub update delivery.

### Added

- About panel with developer details, license information, and manual update checks.
- Automatic GitHub update checks with explicit download and restart controls.
- In-app problem report form with reviewed email/GitHub drafts and optional basic diagnostics.
- Release history, release validation, GitHub issue templates, CI, and tag-based publishing.
- Screenshot-based setup and right-click conversion guide.

### Changed

- Professional English copy throughout the application and installer.
- One shared brand icon across the interface, taskbar, notifications, installer, and uninstaller.
- Installer displays the installation stage and expanded activity details.
- Application licensing changes to personal, non-commercial use with unmodified redistribution, subject to third-party rights and earlier grants.

### Fixed

- Closing the main window no longer discards an Explorer selection that is waiting to start.

### Security

- Updater installs are blocked during conversion; automatic checks never trigger unattended installation.
- Reports do not collect photos, EXIF, file paths, preferences, or logs automatically.

### Important notes

- Windows builds are currently unsigned. Use the official GitHub Releases page.
- The new application license applies from 1.2.0; earlier MIT grants remain unaffected.

## [1.1.0] - 2026-10-26

Compact progress for practical Explorer conversion.

### Added

- Animated compact window with file counts, stages, elapsed time, taskbar progress, and safe Stop.
- Version label in advanced settings and a documented installer update procedure.

### Changed

- Explorer selections convert automatically even with the main window open.
- Successful compact sessions dismiss after eight seconds; errors stay available for review.

### Fixed

- Repeated selections requeue existing records while honoring conflict settings.
- Upgrade installation restores an existing right-click preference.

## [1.0.0] - 2026-10-26

Initial Windows desktop release.

### Added

- Local HEIC/HEIF decoding and full-resolution JPEG 4:4:4 encoding.
- Drag/drop, native dialogs, virtualized queue, search, filters, retries, and safe cancellation.
- Metadata and timestamp preservation, configurable outputs, dark/light themes, and keyboard controls.
- Opt-in Explorer integration, tray notifications, and Windows installer/uninstaller.

[1.2.6]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.6
[1.2.5]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.5
[1.2.4]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.4
[1.2.3]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.3
[1.2.2]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.2
[1.2.1]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.1
[1.2.0]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.2.0
[1.1.0]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.1.0
[1.0.0]: https://github.com/jackingpanda/heic2jpg/releases/tag/v1.0.0
