# Clarion

**Real-time group voice chat in the browser, with live Dutch transcription and an automatic "focus mode".**

When one participant says another participant's name out loud, the two of them enter a private *focus mode*: everyone else is automatically turned down, so the pair can have a side conversation without leaving the room. No clicks, no menus — it is driven entirely by speech.

![React](https://img.shields.io/badge/React-19-149ECA)
![Vite](https://img.shields.io/badge/Vite-8-646CFF)
![LiveKit](https://img.shields.io/badge/LiveKit-WebRTC-FF5A2D)
![Deepgram](https://img.shields.io/badge/Deepgram-STT-13EF93)
![License](https://img.shields.io/badge/license-MIT-blue)

----

## Table of contents

- [Features](#features)
- [How focus mode works](#how-focus-mode-works)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Environment variables](#environment-variables)
- [Running locally](#running-locally)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Design decisions](#design-decisions)
- [Known limitations & roadmap](#known-limitations--roadmap)
- [Privacy & data](#privacy--data)
- [License](#license)

---

## Features

- **Group voice rooms** — join by room name and display name; hear everyone in real time over WebRTC.
- **Live transcription (Dutch)** — every participant's speech is streamed to Deepgram and shown in a live transcript panel, shared across the room.
- **Automatic focus mode** — saying someone's name lowers everyone else's volume for both of you, privately and asymmetrically.
- **Per-participant volume** — each remote participant is routed through its own Web Audio gain node, so one person's volume can change without affecting anyone else.
- **Mute / unmute**, live speaking indicators, and a dismissible focus banner.
- **Transcript persistence** — final lines are saved per room on the server.

## How focus mode works

Focus mode is the standout feature and is fully speech-driven:

1. Each client streams its own microphone to Deepgram and receives **final transcripts**.
2. Every final transcript is checked against the current participant names using a **whole-word, case-insensitive** match (so "Sam" matches *"hey Sam"* but never *"Samantha"*, and you can't focus yourself).
3. On a match, the speaker enters focus with the named person and **notifies them over the LiveKit data channel**, including who the speaker is.
4. Volume is applied **asymmetrically and locally**: the speaker keeps only the named person loud; the named person keeps only the speaker loud; everyone else in the room hears no change.
5. Focus ends automatically after **30 seconds of silence** between the pair, immediately when either leaves, or when either presses **Cancel** on the banner.

The lowered volume level and the timeout are defined as constants at the top of the room component so they are easy to tune.

## Architecture

```
                 ┌──────────────────────────┐
                 │      Browser (React)     │
                 │                          │
   mic ─────────▶│  getUserMedia ──▶ WS ───┼───────▶  Deepgram (streaming STT, nl)
                 │                          │
                 │  livekit-client  ◀───────┼──────▶  LiveKit Cloud (WebRTC SFU)
                 │   audio + data channel    │            • audio transport
                 │                           │            • focus / transcript messages
                 │  Web Audio API            │
                 │   per-participant gain    │
                 └─────────────┬─────────────┘
                               │  POST /token, POST /transcript
                               ▼
                 ┌──────────────────────────┐
                 │   Token server (Express) │
                 │   • mints LiveKit JWTs   │ 
                 └──────────────────────────┘
```

The app deliberately uses **no LiveKit Agents, Inference, recording, or telephony** — only WebRTC audio transport and the data channel. Speech-to-text is called directly from the browser. The token server exists because LiveKit access tokens must be signed with a secret that may never reach the client.

## Tech stack

| Layer | Technology |
|------|------------|
| Frontend | React 19, Vite, `livekit-client` |
| Audio routing | Web Audio API (`GainNode` per participant) |
| Speech-to-text | Deepgram streaming (`nova-2`, `language=nl`) |
| Real-time transport | LiveKit Cloud (WebRTC SFU) + data channel |
| Backend | Node.js, Express, `livekit-server-sdk` |
| Tooling | ESLint, dotenv |

## Project structure

```
.
├── voicechat-frontend/        # React + Vite single-page app
│   ├── src/
│   │   ├── Room.jsx            # room logic: connection, transcription, focus mode
│   │   ├── ParticipantTile.jsx # per-participant audio + gain node + UI
│   │   └── ...
│   ├── index.html
│   └── vite.config.js
│
└── voicechat-server/          # Express token + transcript server
    ├── server.js
    └── transcripts/           # generated per-room .txt files
```

## Getting started

### Prerequisites

- **Node.js 18+**
- A **LiveKit Cloud** project (API key, secret, and `wss://` URL)
- A **Deepgram** API key

### Install

```bash
# Backend
cd voicechat-server
npm install

# Frontend
cd ../voicechat-frontend
npm install
```

## Environment variables

Create a `.env` file in **each** package.

**`voicechat-server/.env`**

| Variable | Description |
|----------|-------------|
| `LIVEKIT_API_KEY` | LiveKit Cloud API key |
| `LIVEKIT_API_SECRET` | LiveKit Cloud API secret |
| `PORT` | Port for the token server (default `3001`) |

**`voicechat-frontend/.env`**

| Variable | Description |
|----------|-------------|
| `VITE_LIVEKIT_URL` | Your LiveKit Cloud `wss://…` URL |
| `VITE_TOKEN_SERVER_URL` | Token server URL (default `http://localhost:3001`) |
| `VITE_DEEPGRAM_API_KEY` | Deepgram API key — see [security note](#known-limitations--roadmap) |

> Variable names for the frontend may differ slightly depending on your join flow; check how `livekitUrl` is read before deploying.

## Running locally

Start the two services in separate terminals:

```bash
# Terminal 1 — token server
cd voicechat-server
node server.js          # → http://localhost:3001

# Terminal 2 — frontend
cd voicechat-frontend
npm run dev             # → http://localhost:5173
```

Open the printed URL, enter a room name and your name, and join. Open a second tab (or device) with the same room name to test a call.

> **Microphone access requires a secure context.** It works on `localhost`, but on a LAN IP the browser blocks the microphone. For testing across devices, serve over HTTPS or use a tunnel.

### Server endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/token` | Returns a LiveKit JWT for `{ roomName, participantName }` |
| `POST` | `/transcript` | Appends `{ roomName, line }` to `<room>.txt` |
| `GET` | `/health` | Health check |

## Configuration

Focus mode is tuned with two constants at the top of `Room.jsx`:

```js
const FOCUS_VOLUME = 0.15;          // volume (0–1) for everyone outside the focused pair
const FOCUS_TIMEOUT_MS = 30000;    // end focus after this much silence between the pair
```

## Deployment

For a quick public demo (e.g. so people can join from their phones), the simplest path is a tunnel:

```bash
# expose the token server
cloudflared tunnel --url http://localhost:3001
# set VITE_TOKEN_SERVER_URL to that URL, then build and serve the frontend:
npm run build
npx serve -s dist -l 4173
cloudflared tunnel --url http://localhost:4173   # share this URL
```

Because LiveKit Cloud is a public service, audio works regardless of network — a public URL also sidesteps school/office Wi-Fi client isolation. For a stable deployment, host the static `dist/` (Netlify/Vercel/Cloudflare Pages) and the token server (Render/Railway/Fly).

## Design decisions

A few choices that affect maintainability and were made deliberately:

- **Frontend and token server are separate.** The browser must never hold the LiveKit secret, so a tiny server signs tokens. It also keeps the static frontend trivially hostable.
- **No self-hosted media server.** LiveKit Cloud handles WebRTC transport, which removes a large amount of infrastructure and configuration.
- **Audio is routed through the Web Audio API rather than the `<audio>` element.** Per-participant volume needs a `GainNode`. The track's `MediaStream` feeds the gain node and the `<audio>` element is kept attached but muted as a keep-alive, because feeding Web Audio from a WebRTC stream is otherwise unreliable in Chromium.
- **Focus logic reads participants and focus state via refs**, so the Deepgram WebSocket effect does not restart whenever the participant list changes.
- **Core logic is written as pure functions** (name detection, volume calculation) so it is unit-testable without a browser.
- **Tunable behaviour lives in named constants** at the top of the file rather than being scattered as magic numbers.

## Known limitations & roadmap

This started as a student project. Known limitations and planned improvements:

- **Deepgram key is currently client-side.** `VITE_DEEPGRAM_API_KEY` ships in the browser bundle, so anyone with the app URL can read it. **Planned:** proxy Deepgram through the server and set a spend cap. Until then, rotate the key after public demos.
- **Transcription runs continuously.** Each participant streams audio to Deepgram even while muted (mute only disables the LiveKit track). **Planned:** stop the stream on mute and gate it on actual speech, which would cut transcription cost substantially.
- **Echo/feedback** in a shared room with many open mics — use headphones or selective unmuting.
- **Name detection accuracy** depends on Deepgram transcribing the spoken name correctly; very short or non-Dutch names are less reliable.
- **Simultaneous focus triggers** between two people are resolved eventually (by the next message or the timeout), not transactionally.

## Privacy & data

Clarion records and transcribes speech, which is processing of personal data. If you run it with real users:

- Inform participants and obtain consent before recording/transcribing.
- Store names and transcripts minimally and make them deletable.
- Note that Deepgram may process audio outside the EU — a consideration under the GDPR.

## License

Released under the **MIT License**. See `LICENSE` for details.

## Acknowledgements

Built with [LiveKit](https://livekit.io) for real-time transport and [Deepgram](https://deepgram.com) for streaming speech-to-text.
