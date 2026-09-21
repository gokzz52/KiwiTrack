# KiwiTrack Desktop Agent

Lightweight Electron app that monitors system-wide keyboard & mouse activity and sends 30-second heartbeats to the KiwiTrack backend.

## Privacy

Only **activity signals** are collected. The following are **never** captured:
- Actual keys typed
- Mouse coordinates or movement paths
- Passwords, clipboard, screenshots, or screen recordings
- Browser content, document content, window titles

What is collected (counts only):
- Number of keyboard events
- Number of mouse movement events
- Number of mouse click events
- Number of scroll events
- Active/Idle status
- Last activity timestamp

## Prerequisites

- Node.js 18+
- Windows / macOS / Linux

On **Windows**, iohook requires administrator privileges (configured in `package.json`).

## Setup

```bash
cd desktop-agent
npm install
```

## Development

```bash
npm start
```

## Build (distributable installer)

```bash
# Windows (.exe installer)
npm run build

# Linux (AppImage)
npm run build:linux

# macOS (.dmg)
npm run build:mac
```

Outputs go to `desktop-agent/dist/`.

## How it works

1. Employee signs in with their KiwiTrack credentials.
2. If already checked in, monitoring starts automatically.
3. System-wide input is detected via **iohook** (works across all apps — VS Code, Excel, Chrome, etc.).
4. Every **30 seconds**, a heartbeat is sent to `/api/activity/heartbeat` with aggregated counts.
5. **Idle detection**: if no input is detected for **5 minutes**, status changes to IDLE.
6. When the employee checks out or logs out, monitoring stops.
7. The app lives in the system tray and continues monitoring while minimised.

## Verification schedule

Verification checks are **not** configured here. The fixed server-side schedule is:
- 2 random checks between 10:00 AM – 1:00 PM
- 2 random checks between 2:30 PM – 6:30 PM

The desktop agent does not interact with the verification system.
