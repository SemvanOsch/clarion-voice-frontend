import { useEffect, useRef, useState, useCallback } from "react";
import {
    Room as LiveKitRoom,
    RoomEvent,
} from "livekit-client";
import { ParticipantTile } from "./ParticipantTile.jsx";

/** Base URL of the backend that mints tokens and persists transcripts. */
const TOKEN_SERVER_URL = import.meta.env.VITE_TOKEN_SERVER_URL || "http://localhost:3001";
/** Deepgram API key used to authenticate the live-transcription WebSocket. */
const DEEPGRAM_API_KEY = import.meta.env.VITE_DEEPGRAM_API_KEY;

// --- Focus mode tuning -----------------------------------------------------
/** Volume (gain, 0..1) applied to everyone who is NOT in the focused pair. */
const FOCUS_VOLUME = 0.15;
/** Focus mode ends after this much silence between the two focused participants. */
const FOCUS_TIMEOUT_MS = 30_000;

/**
 * @typedef {Object} Focus
 * @property {string} speaker - Identity of the participant who triggered focus mode.
 * @property {string} target  - Identity of the participant who was named/addressed.
 */

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Persist a single transcript line to the token server. Failures are logged but
 * never thrown, so transcription keeps running even if the backend is down.
 *
 * @param {string} roomName - Room the line belongs to (used as the storage key).
 * @param {string} line     - Pre-formatted transcript line, e.g. `[ts] name: text`.
 * @returns {Promise<void>}
 */
async function saveTranscriptLine(roomName, line) {
    try {
        await fetch(`${TOKEN_SERVER_URL}/transcript`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ roomName, line }),
        });
    } catch (err) {
        console.warn("Failed to save transcript line:", err);
    }
}

/**
 * Encode a JSON-serialisable object into the `Uint8Array` expected by LiveKit's
 * data-channel API.
 *
 * @param {unknown} obj - Any JSON-serialisable value.
 * @returns {Uint8Array} UTF-8 encoded JSON bytes.
 */
function encodeData(obj) {
    return new TextEncoder().encode(JSON.stringify(obj));
}

/**
 * Whole-word, case-insensitive test for `name` appearing in `text`.
 * "Sam" matches "hey Sam" / "Sam!" but NOT "Samantha". The name is regex-escaped,
 * so identities containing special characters are matched literally.
 *
 * @param {string} text - Transcript text to search.
 * @param {string} name - Participant name/identity to look for.
 * @returns {boolean} True if the name occurs as a whole word.
 */
function transcriptMentions(text, name) {
    if (!text || !name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|\\W)${escaped}(\\W|$)`, "i").test(text);
}

/**
 * Compute the playback gain (0..1) for a participant, from `myIdentity`'s point
 * of view. Focus is asymmetric: each member of the focused pair keeps only the
 * OTHER member loud and dims everyone else; participants outside the pair are
 * completely unaffected.
 *
 * @param {string} identity   - Identity of the participant whose volume we want.
 * @param {Focus|null} focus   - The active focus pair, or null when focus mode is off.
 * @param {string} myIdentity  - Identity of the local listener.
 * @returns {number} Gain in the range 0..1.
 */
function volumeForParticipant(identity, focus, myIdentity) {
    if (!focus) return 1;
    if (myIdentity === focus.speaker) return identity === focus.target ? 1 : FOCUS_VOLUME;
    if (myIdentity === focus.target)  return identity === focus.speaker ? 1 : FOCUS_VOLUME;
    return 1; // bystanders are completely unaffected
}

// ---------------------------------------------------------------------------
// Hook: useLocalTranscription
// ---------------------------------------------------------------------------
/**
 * Stream the local microphone to Deepgram and surface final transcripts.
 *
 * While `active`, captures mic audio with a {@link MediaRecorder}, streams it to
 * Deepgram over a WebSocket, and for each final result: appends a formatted line
 * locally, broadcasts it to the room over the data channel, persists it to the
 * backend, and hands the raw text to `onFinalText`. The socket/recorder are torn
 * down cleanly on deactivation or unmount (including the mid-handshake case).
 *
 * @param {boolean} active                       - When true, transcription runs.
 * @param {import("livekit-client").Room|null} room - Connected LiveKit room (for broadcasting).
 * @param {string} participantName               - Local participant name (used in line prefix).
 * @param {string} roomName                      - Room name (used when persisting lines).
 * @param {(line: string) => void} onTranscript  - Called with each formatted transcript line.
 * @param {(text: string) => void} [onFinalText] - Called with each raw final transcript string.
 * @returns {void}
 */
function useLocalTranscription(active, room, participantName, roomName, onTranscript, onFinalText) {
    useEffect(() => {
        if (!active || !room || !participantName || !DEEPGRAM_API_KEY) return;

        let mediaStream = null;
        let mediaRecorder = null;
        let socket = null;
        let stopped = false;

        async function start() {
            try {
                mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            } catch (err) {
                console.error("Microphone access denied:", err);
                return;
            }

            if (stopped) {
                mediaStream.getTracks().forEach((t) => t.stop());
                return;
            }

            socket = new WebSocket(
                "wss://api.deepgram.com/v1/listen?model=nova-2&language=nl&smart_format=true&interim_results=false",
                ["token", DEEPGRAM_API_KEY]
            );

            socket.onopen = () => {
                if (stopped) { socket.close(); return; }
                mediaRecorder = new MediaRecorder(mediaStream, { mimeType: "audio/webm" });
                mediaRecorder.ondataavailable = (event) => {
                    if (socket.readyState === WebSocket.OPEN && event.data.size > 0) {
                        socket.send(event.data);
                    }
                };
                mediaRecorder.start(250);
            };

            socket.onmessage = (event) => {
                let response;
                try { response = JSON.parse(event.data); } catch { return; }

                const transcript = response?.channel?.alternatives?.[0]?.transcript;
                const isFinal = response?.is_final;
                if (!transcript || !isFinal) return;

                const timestamp = new Date().toISOString();
                const line = `[${timestamp}] ${participantName}: ${transcript}`;

                onTranscript(line);

                const payload = encodeData({ type: "transcript", line });
                room.localParticipant.publishData(payload, { reliable: true });
                saveTranscriptLine(roomName, line);

                // Feed the raw text to the caller for name-detection / activity.
                onFinalText?.(transcript);
            };

            socket.onerror = (err) => {
                if (!stopped) console.error("Deepgram WebSocket error:", err);
            };
            socket.onclose = (event) => {
                if (!stopped) console.warn("Deepgram WebSocket closed:", event.code, event.reason);
            };
        }

        start();

        return () => {
            stopped = true;
            if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
            if (socket) {
                if (socket.readyState === WebSocket.OPEN) {
                    socket.close();
                } else if (socket.readyState === WebSocket.CONNECTING) {
                    // Don't yank it mid-handshake (causes a 1006 "closed before
                    // established" error); close cleanly once it opens instead.
                    socket.addEventListener("open", () => socket.close(), { once: true });
                }
            }
            if (mediaStream) mediaStream.getTracks().forEach((track) => track.stop());
        };
    }, [active, room, participantName, roomName, onTranscript, onFinalText]);
}

// ---------------------------------------------------------------------------
// Hook: useDataChannel
// ---------------------------------------------------------------------------
/**
 * Generic LiveKit data-channel listener. Decodes each inbound payload as JSON
 * and forwards it to `onData`; malformed messages are silently ignored.
 *
 * @param {import("livekit-client").Room|null} room - Room whose data channel to listen on.
 * @param {(data: any, participant: import("livekit-client").RemoteParticipant) => void} onData
 *        Receives the decoded message and the sending participant.
 * @returns {void}
 */
function useDataChannel(room, onData) {
    useEffect(() => {
        if (!room) return;

        function handleData(payload, participant) {
            try {
                const data = JSON.parse(new TextDecoder().decode(payload));
                onData(data, participant);
            } catch { /* ignore malformed messages */ }
        }

        room.on(RoomEvent.DataReceived, handleData);
        return () => room.off(RoomEvent.DataReceived, handleData);
    }, [room, onData]);
}

// ---------------------------------------------------------------------------
// Main Room component
// ---------------------------------------------------------------------------
/**
 * The in-call screen: connects to LiveKit, renders the participant grid and
 * controls, runs live transcription, and orchestrates "focus mode".
 *
 * Focus mode automatically dims everyone except a chosen pair: when a speaker
 * mentions another participant's name in their transcript, that participant is
 * kept at full volume for the speaker while everyone else drops to
 * {@link FOCUS_VOLUME}. Both sides are coordinated over the data channel
 * (`focus` / `focus-end` messages) and the pair is released after
 * {@link FOCUS_TIMEOUT_MS} of mutual silence, on cancel, or when a member leaves.
 *
 * @param {Object} props
 * @param {import("./App.jsx").Session} props.session - Connection details for this call.
 * @param {() => void} props.onLeave - Called after disconnecting, to return to the lobby.
 * @returns {JSX.Element} The room screen.
 */
export function Room({ session, onLeave }) {
    const { token, roomName, participantName, livekitUrl } = session;

    const roomRef = useRef(null);
    const [liveRoom, setLiveRoom] = useState(null);
    const [connectionState, setConnectionState] = useState("connecting");
    const [participants, setParticipants] = useState([]);
    const [isMuted, setIsMuted] = useState(false);
    const [transcriptLines, setTranscriptLines] = useState([]);
    const [showTranscript, setShowTranscript] = useState(false);
    const transcriptEndRef = useRef(null);

    // --- Focus mode state ---------------------------------------------------
    // focus = { speaker, target } (LiveKit identities) or null.
    const [focus, setFocus] = useState(null);
    const focusRef = useRef(null);          // mirror of `focus` for stable callbacks
    const focusTimerRef = useRef(null);     // silence-timeout handle
    const participantsRef = useRef([]);     // current participants, read in callbacks

    // --- Web Audio: one shared context for all tiles ------------------------
    const audioCtxRef = useRef(null);
    const [audioContext, setAudioContext] = useState(null);

    // Local participant identity — declared before any effect that depends on it.
    const myIdentity = liveRoom?.localParticipant?.identity ?? participantName;

    useEffect(() => {
        participantsRef.current = participants;
    }, [participants]);

    /** Append a transcript line to the on-screen transcript. @param {string} line */
    const addLine = useCallback((line) => {
        setTranscriptLines((prev) => [...prev, line]);
    }, []);

    /**
     * Rebuild the participant list from the room (local first, then remotes).
     * @param {import("livekit-client").Room} room - The connected room to read from.
     */
    const refreshParticipants = useCallback((room) => {
        const all = [
            { participant: room.localParticipant, isLocal: true },
            ...[...room.remoteParticipants.values()].map((p) => ({
                participant: p,
                isLocal: false,
            })),
        ];
        setParticipants(all);
    }, []);

    // --- Focus mode helpers (declared in dependency order) ------------------

    /**
     * Broadcast a JSON message over the LiveKit data channel.
     * @param {object} obj - Message payload (encoded to JSON bytes).
     * @param {import("livekit-client").DataPublishOptions} [options] - Defaults to reliable delivery.
     */
    const publishData = useCallback((obj, options) => {
        const lp = roomRef.current?.localParticipant;
        if (!lp) return;
        lp.publishData(encodeData(obj), options ?? { reliable: true });
    }, []);

    /** Cancel the pending focus silence-timeout, if one is armed. */
    const clearFocusTimer = useCallback(() => {
        if (focusTimerRef.current) {
            clearTimeout(focusTimerRef.current);
            focusTimerRef.current = null;
        }
    }, []);

    /**
     * Exit focus mode locally and, optionally, notify the partner.
     * @param {boolean} broadcast - When true, send a `focus-end` to the former pair.
     */
    const endFocus = useCallback((broadcast) => {
        const prev = focusRef.current;
        clearFocusTimer();
        focusRef.current = null;
        setFocus(null);
        if (broadcast && prev) {
            publishData({ type: "focus-end", speaker: prev.speaker, target: prev.target });
        }
    }, [clearFocusTimer, publishData]);

    /** (Re)start the {@link FOCUS_TIMEOUT_MS} silence timer; auto-ends focus for both sides. */
    const armFocusTimeout = useCallback(() => {
        clearFocusTimer();
        // On auto-timeout, tell the partner too so both sides exit together.
        focusTimerRef.current = setTimeout(() => endFocus(true), FOCUS_TIMEOUT_MS);
    }, [clearFocusTimer, endFocus]);

    /**
     * Enter focus mode for a pair and arm the silence timeout.
     * @param {Focus} next - The pair to focus on.
     */
    const startFocus = useCallback((next) => {
        focusRef.current = next;
        setFocus(next);
        armFocusTimeout();
    }, [armFocusTimeout]);

    /**
     * Reset the silence timer when a member of the focused pair speaks.
     * @param {string|undefined} identity - Identity of whoever just spoke.
     */
    const noteActivity = useCallback((identity) => {
        const f = focusRef.current;
        if (!f || !identity) return;
        if (identity === f.speaker || identity === f.target) armFocusTimeout();
    }, [armFocusTimeout]);

    /**
     * Speaker side: scan each of my final transcripts for another participant's
     * name. The first name mentioned starts focus mode with that person — the old
     * pair (if any) is released first, and the named person is told over the data
     * channel whom to keep loud.
     *
     * @param {string} text - The raw final transcript text just produced locally.
     */
    const handleLocalFinal = useCallback((text) => {
        const me = roomRef.current?.localParticipant?.identity;
        if (!me) return;

        noteActivity(me); // my own speech counts as activity for the timer

        const others = participantsRef.current.filter((p) => !p.isLocal);
        for (const { participant } of others) {
            if (participant.identity !== me && transcriptMentions(text, participant.identity)) {
                const prev = focusRef.current;
                const next = { speaker: me, target: participant.identity };
                // If this replaces a different pair, release the old partner.
                if (prev && (prev.speaker !== next.speaker || prev.target !== next.target)) {
                    publishData({ type: "focus-end", speaker: prev.speaker, target: prev.target });
                }
                startFocus(next);
                // Notify the named person, telling them who to keep at full volume.
                publishData(
                    { type: "focus", speaker: me, target: participant.identity },
                    { reliable: true, destinationIdentities: [participant.identity] }
                );
                break; // first name mentioned wins
            }
        }
    }, [noteActivity, startFocus, publishData]);

    /**
     * Handle all inbound data-channel messages: append remote transcript lines,
     * and react to `focus` / `focus-end` coordination from other participants.
     *
     * @param {{type: string, line?: string, speaker?: string, target?: string}} data
     *        Decoded message payload.
     * @param {import("livekit-client").RemoteParticipant} [participant] - The sender.
     */
    const handleData = useCallback((data, participant) => {
        const myId = roomRef.current?.localParticipant?.identity;

        if (data.type === "transcript" && data.line) {
            addLine(data.line);
            noteActivity(participant?.identity); // the other person speaking resets the timer
        } else if (data.type === "focus") {
            // I'm the named person -> keep the speaker loud, dim everyone else.
            if (data.target === myId) {
                startFocus({ speaker: data.speaker, target: data.target });
            }
        } else if (data.type === "focus-end") {
            const f = focusRef.current;
            if (f && (f.speaker === data.speaker && f.target === data.target)) {
                endFocus(false); // clear locally; don't echo back
            }
        }
    }, [addLine, noteActivity, startFocus, endFocus]);

    useLocalTranscription(
        connectionState === "connected",
        liveRoom,
        participantName,
        roomName,
        addLine,
        handleLocalFinal
    );
    useDataChannel(liveRoom, handleData);

    // --- Create / tear down the shared AudioContext -------------------------
    useEffect(() => {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        audioCtxRef.current = ctx;
        setAudioContext(ctx);
        return () => { ctx.close().catch(() => {}); };
    }, []);

    // Browsers start AudioContexts suspended until a user gesture; resume on any.
    useEffect(() => {
        if (!audioContext) return;
        const resume = () => {
            if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
        };
        resume();
        window.addEventListener("click", resume);
        window.addEventListener("keydown", resume);
        return () => {
            window.removeEventListener("click", resume);
            window.removeEventListener("keydown", resume);
        };
    }, [audioContext]);

    // Clear any pending focus timer on unmount.
    useEffect(() => () => clearFocusTimer(), [clearFocusTimer]);

    // Press "t" to exit focus mode (ignored while typing in an input/textarea).
    useEffect(() => {
        const onKeyDown = (e) => {
            if (e.key !== "t" && e.key !== "T") return;
            const el = e.target;
            const tag = el?.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
            if (focusRef.current) endFocus(true);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [endFocus]);

    useEffect(() => {
        if (showTranscript) {
            transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
        }
    }, [transcriptLines, showTranscript]);

    useEffect(() => {
        const room = new LiveKitRoom({
            adaptiveStream: true,
            dynacast: true,
            audioCaptureDefaults: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
            },
        });

        roomRef.current = room;
        setLiveRoom(room);

        room.on(RoomEvent.ConnectionStateChanged, (state) => setConnectionState(state));
        room.on(RoomEvent.ParticipantConnected,    () => refreshParticipants(room));
        room.on(RoomEvent.ParticipantDisconnected, (p) => {
            refreshParticipants(room);
            // Focus ends immediately if either member of the pair leaves.
            const f = focusRef.current;
            if (f && p && (p.identity === f.speaker || p.identity === f.target)) {
                endFocus(false);
            }
        });
        room.on(RoomEvent.TrackSubscribed,         () => refreshParticipants(room));
        room.on(RoomEvent.TrackUnsubscribed,       () => refreshParticipants(room));
        room.on(RoomEvent.LocalTrackPublished,     () => refreshParticipants(room));
        room.on(RoomEvent.ActiveSpeakersChanged,   () => refreshParticipants(room));

        async function connect() {
            try {
                await room.connect(livekitUrl, token);
                await room.localParticipant.setMicrophoneEnabled(true);
                refreshParticipants(room);
            } catch (err) {
                console.error("Connection error:", err);
                setConnectionState("failed");
            }
        }

        connect();
        return () => room.disconnect();
    }, [token, livekitUrl, refreshParticipants, endFocus]);

    /**
     * Toggle the local microphone on/off, resuming the audio context first so the
     * toggle also counts as the user gesture browsers require.
     * @returns {Promise<void>}
     */
    async function toggleMute() {
        const room = roomRef.current;
        if (!room) return;
        audioCtxRef.current?.resume?.().catch?.(() => {});
        const isEnabled = room.localParticipant.isMicrophoneEnabled;
        await room.localParticipant.setMicrophoneEnabled(!isEnabled);
        setIsMuted(isEnabled);
    }

    /**
     * Disconnect from the room and notify the parent to return to the lobby.
     * @returns {Promise<void>}
     */
    async function handleLeave() {
        if (roomRef.current) await roomRef.current.disconnect();
        onLeave();
    }

    const isConnected = connectionState === "connected";
    const isConnecting = connectionState === "connecting" || connectionState === "reconnecting";
    const focusOther = focus ? (focus.speaker === myIdentity ? focus.target : focus.speaker) : null;
    const iAmSpeaker = focus ? focus.speaker === myIdentity : false;

    const stateLabel = {
        connecting:   "Connecting…",
        connected:    roomName,
        reconnecting: "Reconnecting…",
        failed:       "Connection failed",
        disconnected: "Disconnected",
    }[connectionState] ?? connectionState;

    return (
        <div className="room">

            {/* ── Header ── */}
            <header className="room-header">
                <div className="room-identity">
                    <div className="room-brand">
                        <svg width="20" height="20" viewBox="0 0 36 36" fill="none" aria-hidden="true">
                            <rect x="4" y="14" width="3" height="8" rx="1.5" fill="currentColor" opacity="0.4"/>
                            <rect x="10" y="9" width="3" height="18" rx="1.5" fill="currentColor" opacity="0.6"/>
                            <rect x="16" y="4" width="3" height="28" rx="1.5" fill="currentColor"/>
                            <rect x="22" y="9" width="3" height="18" rx="1.5" fill="currentColor" opacity="0.6"/>
                            <rect x="28" y="14" width="3" height="8" rx="1.5" fill="currentColor" opacity="0.4"/>
                        </svg>
                        <span className="room-brand-name">Clarion</span>
                    </div>

                    <div className="room-divider" aria-hidden="true" />

                    <div className="room-status">
                        <span
                            className={`status-dot ${
                                isConnected ? "dot-connected"
                                    : isConnecting ? "dot-connecting"
                                        : "dot-error"
                            }`}
                            aria-hidden="true"
                        />
                        <span className="room-name-label">{stateLabel}</span>
                        {isConnected && (
                            <span className="participant-count">
                                {participants.length} {participants.length === 1 ? "person" : "people"}
                            </span>
                        )}
                    </div>
                </div>

                <button className="btn-leave" onClick={handleLeave} aria-label="Leave voice room">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                        <path d="M5 2H2a1 1 0 00-1 1v8a1 1 0 001 1h3M9 10l3-3-3-3M13 7H5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    Leave
                </button>
            </header>

            {/* ── Focus mode banner ── */}
            {focus && (
                <div className="focus-banner" role="status">
                    <span className="focus-banner-dot" aria-hidden="true" />
                    <span className="focus-banner-text">
                        {iAmSpeaker ? (
                            <>Focus mode with <strong>{focusOther}</strong></>
                        ) : (
                            <><strong>{focusOther}</strong> started focus mode with you</>
                        )}
                    </span>
                    <button
                        className="focus-banner-cancel"
                        onClick={() => endFocus(true)}
                        aria-label="Cancel focus mode"
                    >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                        </svg>
                        Cancel
                    </button>
                </div>
            )}

            {/* ── Main area ── */}
            <main className="room-main">

                {/* Participant grid */}
                <div className="participant-grid">
                    {participants.length === 0 && isConnecting && (
                        <div className="grid-placeholder">
                            <div className="connecting-pulse" aria-hidden="true" />
                            <p>Joining room…</p>
                        </div>
                    )}
                    {participants.map(({ participant, isLocal }) => (
                        <ParticipantTile
                            key={participant.identity}
                            participant={participant}
                            isLocal={isLocal}
                            isMuted={isLocal ? isMuted : false}
                            audioContext={audioContext}
                            volume={isLocal ? 1 : volumeForParticipant(participant.identity, focus, myIdentity)}
                        />
                    ))}
                </div>

                {/* Transcript panel */}
                {showTranscript && (
                    <aside className="transcript-panel" aria-label="Live transcript">
                        <div className="transcript-header">
                            <div className="transcript-title">
                                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                                    <path d="M2 3h10M2 6h7M2 9h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                                </svg>
                                Live Transcript
                            </div>
                            <span className="transcript-hint">
                                Saved as <code>{roomName}.txt</code>
                            </span>
                        </div>
                        <div className="transcript-body">
                            {transcriptLines.length === 0 ? (
                                <p className="transcript-empty">Waiting for speech…</p>
                            ) : (
                                transcriptLines.map((line, i) => {
                                    // Parse the line to highlight speaker name
                                    const match = line.match(/^\[(.+?)\] (.+?): (.+)$/);
                                    if (match) {
                                        const [, ts, speaker, text] = match;
                                        const time = new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
                                        return (
                                            <div key={i} className="transcript-line">
                                                <span className="transcript-time">{time}</span>
                                                <span className="transcript-speaker">{speaker}</span>
                                                <span className="transcript-text">{text}</span>
                                            </div>
                                        );
                                    }
                                    return <div key={i} className="transcript-line transcript-raw">{line}</div>;
                                })
                            )}
                            <div ref={transcriptEndRef} />
                        </div>
                    </aside>
                )}
            </main>

            {/* ── Controls bar ── */}
            <footer className="controls">
                <button
                    className={`btn-control btn-mute ${isMuted ? "control-active" : ""}`}
                    onClick={toggleMute}
                    aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
                    aria-pressed={isMuted}
                >
                    {isMuted ? (
                        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                            <path d="M9 1a3 3 0 013 3v4a3 3 0 01-6 0V4a3 3 0 013-3z" stroke="currentColor" strokeWidth="1.5"/>
                            <path d="M3 8a6 6 0 0012 0M9 14v3M6 17h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                            <path d="M2 2l14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                        </svg>
                    ) : (
                        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                            <path d="M9 1a3 3 0 013 3v4a3 3 0 01-6 0V4a3 3 0 013-3z" stroke="currentColor" strokeWidth="1.5"/>
                            <path d="M3 8a6 6 0 0012 0M9 14v3M6 17h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                        </svg>
                    )}
                    <span>{isMuted ? "Unmute" : "Mute"}</span>
                </button>

                {/*<button*/}
                {/*    className={`btn-control btn-transcript ${showTranscript ? "control-active" : ""}`}*/}
                {/*    onClick={() => setShowTranscript((v) => !v)}*/}
                {/*    aria-label={showTranscript ? "Hide transcript" : "Show transcript"}*/}
                {/*    aria-pressed={showTranscript}*/}
                {/*>*/}
                {/*    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">*/}
                {/*        <rect x="2" y="3" width="14" height="12" rx="2" stroke="currentColor" strokeWidth="1.5"/>*/}
                {/*        <path d="M5 7h8M5 10h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>*/}
                {/*    </svg>*/}
                {/*    <span>Transcript</span>*/}
                {/*    {transcriptLines.length > 0 && (*/}
                {/*        <span className="transcript-badge">{transcriptLines.length}</span>*/}
                {/*    )}*/}
                {/*</button>*/}
            </footer>
        </div>
    );
}