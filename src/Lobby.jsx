import { useState } from "react";

/** Base URL of the backend that mints LiveKit access tokens. */
const TOKEN_SERVER_URL = import.meta.env.VITE_TOKEN_SERVER_URL || "http://localhost:3001";
/** WebSocket URL of the LiveKit server clients connect to. */
const LIVEKIT_URL = import.meta.env.VITE_LIVEKIT_URL || "wss://your-project.livekit.cloud";

/**
 * Entry screen where the user picks a display name and a room, then requests an
 * access token from the token server.
 *
 * On a successful join the component calls `onJoin` with a fully-formed session
 * object; the parent ({@link App}) uses that to switch to the room screen. While
 * the token request is in flight a loading state is shown, and any failure is
 * surfaced inline as an error banner.
 *
 * @param {Object} props
 * @param {(session: import("./App.jsx").Session) => void} props.onJoin
 *        Called with the session (token, room name, participant name, LiveKit URL)
 *        once a token has been obtained.
 * @returns {JSX.Element} The lobby form UI.
 */
export function Lobby({ onJoin }) {
  const [roomName, setRoomName] = useState("");
  const [participantName, setParticipantName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  /**
   * Form submit handler: validates the inputs, POSTs them to the token server,
   * and forwards the resulting session to `onJoin`. Toggles the loading flag and
   * records any error message for display.
   *
   * @param {import("react").FormEvent<HTMLFormElement>} e - The form submit event.
   * @returns {Promise<void>}
   */
  async function handleJoin(e) {
    e.preventDefault();
    if (!roomName.trim() || !participantName.trim()) return;

    setLoading(true);
    setError("");

    try {
      const res = await fetch(`${TOKEN_SERVER_URL}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomName: roomName.trim(),
          participantName: participantName.trim(),
        }),
      });

      if (!res.ok) throw new Error(await res.text());

      const { token } = await res.json();
      onJoin({
        token,
        roomName: roomName.trim(),
        participantName: participantName.trim(),
        livekitUrl: LIVEKIT_URL,
      });
    } catch (err) {
      setError(err.message || "Failed to join room");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="lobby">
      {/* Ambient background grid */}
      <div className="lobby-bg" aria-hidden="true">
        <div className="bg-grid" />
        <div className="bg-glow" />
      </div>

      <div className="lobby-card">
        {/* Wordmark */}
        <div className="lobby-brand">
          <div className="brand-icon" aria-hidden="true">
            <svg width="36" height="36" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="4" y="14" width="3" height="8" rx="1.5" fill="currentColor" opacity="0.4"/>
              <rect x="10" y="9" width="3" height="18" rx="1.5" fill="currentColor" opacity="0.6"/>
              <rect x="16" y="4" width="3" height="28" rx="1.5" fill="currentColor"/>
              <rect x="22" y="9" width="3" height="18" rx="1.5" fill="currentColor" opacity="0.6"/>
              <rect x="28" y="14" width="3" height="8" rx="1.5" fill="currentColor" opacity="0.4"/>
            </svg>
          </div>
          <div className="brand-text">
            <span className="brand-name">Clarion</span>
            <span className="brand-tag">Voice</span>
          </div>
        </div>

        <div className="lobby-headline">
          <h1>Hear what matters.</h1>
          <p>Smart voice chat that amplifies the people speaking directly to you.</p>
        </div>

        <form className="lobby-form" onSubmit={handleJoin}>
          <div className="field">
            <label htmlFor="name">Your name</label>
            <input
              id="name"
              type="text"
              placeholder="e.g. Alex"
              value={participantName}
              onChange={(e) => setParticipantName(e.target.value)}
              maxLength={32}
              required
              autoComplete="nickname"
            />
          </div>

          <div className="field">
            <label htmlFor="room">Room</label>
            <input
              id="room"
              type="text"
              placeholder="e.g. team-ranked"
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
              maxLength={64}
              required
              autoComplete="off"
            />
            <span className="hint">Anyone using the same room name joins together.</span>
          </div>

          {error && (
            <div className="error-banner" role="alert">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/>
                <path d="M8 5v3.5M8 11h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
              {error}
            </div>
          )}

          <button type="submit" className="btn-join" disabled={loading}>
            {loading ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Connecting…
              </>
            ) : (
              <>
                Join Room
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </>
            )}
          </button>

          <p className="consent-note">
            By joining you accept that your voice will be transscribed
          </p>
        </form>

        <p className="lobby-footer">
          Audio is prioritized in real time - no setup needed.
        </p>
      </div>
    </div>
  );
}
