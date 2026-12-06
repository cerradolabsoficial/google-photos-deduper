---
name: google-photos-deduper
description: Scan, visually review, and safely remove duplicate photos and videos from Google Photos without Google Takeout using local perceptual hashing (128-bit dHash + RGB color signatures) and Playwright over a real Chrome session. Use when the user asks to find, deduplicate, clean up, or free space in Google Photos without downloading Takeout.
---

# Google Photos Deduper Skill

Safely identify, visually review, and remove duplicate photos and videos in Google Photos **without Google Takeout** and without relying on deprecated Google Photos Library API scopes.

All image hashing and thumbnail analysis runs **100% locally** using Node.js (`playwright-core` + `sharp`) inside a dedicated Chrome profile.

## Prerequisites

- Node.js >= 20
- Google Chrome installed locally (macOS, Linux, or Windows)
- Project dependencies installed once inside this skill/repo directory:

```bash
npm install
```

## Safety Rules (Mandatory)

1. **Always start with `scan` + visual `review`** before moving anything to Trash.
2. **Always run a small `--dry-run` (`--limit 5`)** before executing a real cleanup batch.
3. **Never pass `--confirm-permanent` to `empty-trash`** unless the user has explicitly authorized permanently emptying their Google Photos Trash.
4. **Never commit `data/` or `.chrome-profile/`** to Git (contains personal photo thumbnails, media keys, and Chrome session cookies).

## Step-by-Step Workflow

### 1. Scan the Google Photos Library

```bash
# Test first on a subset (optional):
node deduper.js scan --max 200

# Full library scan (resumable with Ctrl+C, checkpoints every 25 items):
node deduper.js scan
```

- Opens real Google Chrome with a persistent local profile (`.chrome-profile/`).
- If logged out, redirects straight to Google Photos sign-in (`accounts.google.com/ServiceLogin?service=lh2&...`) and automatically resumes once the timeline appears.
- Saves local thumbnails to `data/thumbs/` and perceptual fingerprints (`128-bit dHash` + `4x4 RGB color signature` + metadata) to `data/index.json`.

### 2. Visual Side-by-Side Review

```bash
node deduper.js review
```

- Starts a local review server at `http://127.0.0.1:3456` with pagination, live threshold presets (**Strict**, **Balanced**, **Aggressive**), and confidence filters (`>= 97%`, `3+ items`).
- Ask the user to review the duplicate groups in the browser and click **"Salvar Fila para Lixeira"** (writes `data/delete-queue.json`).

### 3. Dry-Run Verification

```bash
node deduper.js clean --dry-run --limit 5
```

- Opens 5 queued items and verifies the Trash button is detected without modifying anything.

### 4. Move Approved Duplicates to Trash (Safe & Reversible)

```bash
# Small real test first (recommended):
node deduper.js clean --limit 5

# Large libraries — run in repeating batches with cooldown pauses, oldest first:
node deduper.js clean --order oldest --batch-size 1000 --batch-pause 90 --delay 900
```

- Rotates tabs every 150 items and restarts Chrome between batches to prevent renderer memory crashes.
- Logs every item immediately to `data/deleted-log.json` (resumable if interrupted).
- Handles both Portuguese (`Mover para a lixeira`, `Entendi, continuar`) and English (`Move to trash`, `Got it`) UI labels while blocking irreversible permanent-delete dialogs.

### 5. Optional: Empty Trash & Generate Efficacy Report

**Only run this step after explicit user authorization:**

```bash
node deduper.js empty-trash --confirm-permanent --wait 120
```

- Measures Google Photos storage **before** emptying Trash (items in Trash still count toward storage quota).
- Empties the Google Photos Trash and re-measures storage **after** emptying.
- Writes Markdown and JSON efficacy logs to `logs/cleanup-report-<timestamp>.md` and `.json` with total items deleted, elapsed time, space freed (GB), and % storage gained.

To regenerate a report without touching Trash:

```bash
node deduper.js report
```

## Checking Progress Anytime

```bash
node deduper.js status
```

## Troubleshooting

- **Google blocks sign-in in Playwright Chrome:** Start your regular Chrome with `--remote-debugging-port=9222` and pass `--cdp http://127.0.0.1:9222` to `scan`, `clean`, or `empty-trash`.
- **Re-running after interruption:** Both `scan` and `clean` are idempotent and automatically resume from `data/index.json` and `data/deleted-log.json`.
