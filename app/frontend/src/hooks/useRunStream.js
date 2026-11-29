import { useEffect, useRef, useState } from "react";

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "requires_verification",
]);

/**
 * Subscribe to real-time SSE run events with automatic Last-Event-ID sequence replay.
 */
export function useRunStream(runId) {
  const [events, setEvents] = useState([]);
  const [runStatus, setRunStatus] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState(null);
  const lastSeqRef = useRef(0);
  const seenIdsRef = useRef(new Set());

  useEffect(() => {
    setEvents([]);
    setRunStatus(null);
    setError(null);
    lastSeqRef.current = 0;
    seenIdsRef.current = new Set();

    if (!runId) return undefined;

    let closed = false;
    let source = null;
    let retryTimer = null;

    const connect = () => {
      if (closed) return;
      const url = `/api/agent/runs/${encodeURIComponent(runId)}/events?since=${lastSeqRef.current}`;
      source = new EventSource(url);

      source.onopen = () => {
        if (!closed) {
          setIsConnected(true);
          setError(null);
        }
      };

      const handleEvent = (raw) => {
        if (closed || !raw?.data) return;
        try {
          const parsed = JSON.parse(raw.data);
          const seq = Number(parsed.sequence || raw.lastEventId || 0);
          if (seq > lastSeqRef.current) lastSeqRef.current = seq;
          const key = parsed.id || `${seq}:${parsed.type}`;
          if (seenIdsRef.current.has(key)) return;
          seenIdsRef.current.add(key);

          setEvents((prev) => [...prev, parsed]);
          const nextStatus = parsed.data?.status;
          if (nextStatus) {
            setRunStatus(nextStatus);
            if (TERMINAL_STATUSES.has(nextStatus)) {
              closed = true;
              source?.close();
              setIsConnected(false);
            }
          }
        } catch (_) {}
      };

      const eventTypes = [
        "run:created",
        "run:status",
        "run:completed",
        "run:failed",
        "run:cancelled",
        "session:created",
        "turn:start",
        "turn:delta",
        "reasoning:delta",
        "tool:call:requested",
        "tool:call:executing",
        "tool:call:result",
        "tool:call:error",
        "approval:requested",
        "turn:end",
        "session:completed",
        "session:cancelled",
        "session:error",
      ];
      eventTypes.forEach((t) => source.addEventListener(t, handleEvent));
      source.onmessage = handleEvent;

      source.onerror = () => {
        if (closed) return;
        setIsConnected(false);
        source?.close();
        setError("Event stream disconnected; reconnecting...");
        retryTimer = setTimeout(connect, 2000);
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      source?.close();
      setIsConnected(false);
    };
  }, [runId]);

  return { events, runStatus, isConnected, error, lastSequence: lastSeqRef.current };
}

export default useRunStream;
