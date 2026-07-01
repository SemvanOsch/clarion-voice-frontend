import { useEffect, useRef, useState } from "react";
import { ParticipantEvent, Track } from "livekit-client";

/**
 * Visual tile for a single room participant, plus the audio plumbing for remote
 * participants.
 *
 * For remote participants the tile routes the incoming microphone track through a
 * dedicated Web Audio {@link GainNode} (`source -> gain -> destination`) so this
 * participant's volume can be adjusted independently of everyone else — this is
 * what powers "focus mode". The `<audio>` element is kept attached but muted: it
 * only exists to keep the WebRTC pipeline flowing, because feeding the graph from
 * a remote `MediaStream` element source is unreliable in Chromium.
 *
 * The tile also reflects live state — speaking, muted/listening — via LiveKit
 * participant events, and renders the participant's initials, name and status.
 *
 * @param {Object} props
 * @param {import("livekit-client").Participant} props.participant
 *        The LiveKit participant (local or remote) this tile represents.
 * @param {boolean} props.isLocal - True when this tile is the local user.
 * @param {boolean} props.isMuted - Mute state for the local user (ignored for remote tiles).
 * @param {AudioContext|null} props.audioContext
 *        Shared audio context used to build the per-participant gain graph.
 * @param {number} [props.volume=1] - Output gain (0..1) for this participant's audio.
 * @returns {JSX.Element} The participant tile.
 */
export function ParticipantTile({ participant, isLocal, isMuted, audioContext, volume = 1 }) {
    const [isSpeaking, setIsSpeaking] = useState(false);
    const [micEnabled, setMicEnabled] = useState(true);
    const audioRef = useRef(null);
    const gainRef = useRef(null);
    const sourceRef = useRef(null);

    // Route this participant's remote audio through a per-participant GainNode
    // so its volume can be changed without affecting what anyone else hears.
    //
    // NOTE: we feed the Web Audio graph from the track's MediaStream rather than
    // from the <audio> element. createMediaElementSource() on an element whose
    // srcObject is a remote WebRTC stream is unreliable (silent) in Chromium, so
    // the element is kept attached-but-muted purely as a keep-alive "pump" while
    // the audible path runs source -> gain -> destination.
    useEffect(() => {
        if (isLocal || !audioContext) return;

        const gain = audioContext.createGain();
        gain.gain.value = volume;
        gain.connect(audioContext.destination);
        gainRef.current = gain;

        /**
         * Wire a microphone track into the audio graph: attach it (muted) to the
         * keep-alive element and (re)build the `MediaStreamSource -> gain` path.
         * @param {import("livekit-client").Track} track - The microphone track to route.
         */
        function connectTrack(track) {
            if (!track) return;

            // Keep the WebRTC pipeline flowing, but silent on the element itself.
            if (audioRef.current) {
                track.attach(audioRef.current);
                audioRef.current.muted = true;
            }

            // (Re)build the Web Audio source for this track.
            if (sourceRef.current) {
                try { sourceRef.current.disconnect(); } catch { /* noop */ }
                sourceRef.current = null;
            }
            if (track.mediaStreamTrack) {
                const stream = new MediaStream([track.mediaStreamTrack]);
                const source = audioContext.createMediaStreamSource(stream);
                source.connect(gain);
                sourceRef.current = source;
            }

            if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
        }

        /** Connect the participant's current microphone publication, if any. */
        function attachAudio() {
            const publication = participant.getTrackPublication(Track.Source.Microphone);
            if (publication?.track) connectTrack(publication.track);
        }

        /** Tear down the audio source and clear the keep-alive element. */
        function detachAudio() {
            if (sourceRef.current) {
                try { sourceRef.current.disconnect(); } catch { /* noop */ }
                sourceRef.current = null;
            }
            if (audioRef.current) audioRef.current.srcObject = null;
        }

        attachAudio();
        participant.on(ParticipantEvent.TrackSubscribed, attachAudio);
        participant.on(ParticipantEvent.TrackUnsubscribed, detachAudio);

        return () => {
            participant.off(ParticipantEvent.TrackSubscribed, attachAudio);
            participant.off(ParticipantEvent.TrackUnsubscribed, detachAudio);
            detachAudio();
            try { gain.disconnect(); } catch { /* noop */ }
            gainRef.current = null;
        };
    }, [participant, isLocal, audioContext]);

    // Apply volume changes to this participant's GainNode (short ramp avoids clicks).
    useEffect(() => {
        const gain = gainRef.current;
        if (!gain || !audioContext) return;
        const v = typeof volume === "number" ? volume : 1;
        console.log(`[gain] ${participant.identity} → ${v}`);
        gain.gain.setTargetAtTime(v, audioContext.currentTime, 0.05);
    }, [volume, audioContext]);

    // Subscribe to speaking / mute events so the tile's status stays in sync.
    useEffect(() => {
        /** @param {boolean} speaking - Whether the participant is currently speaking. */
        function onSpeaking(speaking) { setIsSpeaking(speaking); }
        function onTrackMuted()   { setMicEnabled(false); setIsSpeaking(false); }
        function onTrackUnmuted() { setMicEnabled(true); }

        participant.on(ParticipantEvent.IsSpeakingChanged, onSpeaking);
        participant.on(ParticipantEvent.TrackMuted, onTrackMuted);
        participant.on(ParticipantEvent.TrackUnmuted, onTrackUnmuted);

        return () => {
            participant.off(ParticipantEvent.IsSpeakingChanged, onSpeaking);
            participant.off(ParticipantEvent.TrackMuted, onTrackMuted);
            participant.off(ParticipantEvent.TrackUnmuted, onTrackUnmuted);
        };
    }, [participant]);

    useEffect(() => {
        if (isLocal) setMicEnabled(!isMuted);
    }, [isMuted, isLocal]);

    // Up to two uppercase initials derived from the participant's identity,
    // e.g. "alex_jones" -> "AJ".
    const initials = participant.identity
        .split(/[\s_-]/)
        .map((w) => w[0]?.toUpperCase() ?? "")
        .join("")
        .slice(0, 2);

    const statusLabel = !micEnabled
        ? "Muted"
        : isSpeaking
            ? "Speaking"
            : "Listening";

    return (
        <div
            className={[
                "participant-tile",
                isSpeaking ? "speaking" : "",
                !micEnabled ? "muted" : "",
            ]
                .filter(Boolean)
                .join(" ")}
            aria-label={`${participant.identity}${isLocal ? " (you)" : ""} — ${statusLabel}`}
        >
            {!isLocal && <audio ref={audioRef} autoPlay playsInline />}

            <div className="participant-avatar">
                <span className="participant-initials">{initials}</span>
                {isSpeaking && (
                    <>
                        <div className="speaking-ring ring-1" aria-hidden="true" />
                        <div className="speaking-ring ring-2" aria-hidden="true" />
                    </>
                )}
            </div>

            <div className="participant-info">
                <div className="participant-name">
                    {participant.identity}
                    {isLocal && <span className="you-badge">you</span>}
                </div>
                <div className="participant-status">
                    <span
                        className={`status-indicator ${
                            !micEnabled ? "status-muted" : isSpeaking ? "status-speaking" : "status-listening"
                        }`}
                        aria-hidden="true"
                    />
                    {statusLabel}
                </div>
            </div>
        </div>
    );
}