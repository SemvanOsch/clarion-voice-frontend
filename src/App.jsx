import { useState } from "react";
import { Lobby } from "./Lobby.jsx";
import { Room } from "./Room.jsx";
import "./styles.css";

/**
 * @typedef {Object} Session
 * @property {string} token          - LiveKit access token returned by the token server.
 * @property {string} roomName       - Name of the room the user joined.
 * @property {string} participantName - Display name of the local participant.
 * @property {string} livekitUrl     - WebSocket URL of the LiveKit server to connect to.
 */

/**
 * Application root.
 *
 * Acts as a simple two-screen router: it renders the {@link Lobby} until the
 * user has obtained a session, then swaps to the {@link Room}. The session is
 * the single piece of top-level state; clearing it returns the user to the lobby.
 *
 * @returns {JSX.Element} The lobby screen, or the room screen once a session exists.
 */
export default function App() {
  const [session, setSession] = useState(null);

  return (
    <div className="app">
      {!session ? (
        <Lobby onJoin={setSession} />
      ) : (
        <Room session={session} onLeave={() => setSession(null)} />
      )}
    </div>
  );
}
