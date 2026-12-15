import { useState } from 'react';

const minute = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const exact = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', hourCycle: 'h23',
});

// Persisted messages use Unix seconds. Pending messages use Date.now().
const milliseconds = (value: number) => value < 10_000_000_000 ? value * 1000 : value;

export function MessageTime({ timestamp, previous, fromUser }: {
  timestamp: number;
  previous?: number;
  fromUser: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const at = milliseconds(timestamp);
  const repeated = previous !== undefined && Math.floor(milliseconds(previous) / 60_000) === Math.floor(at / 60_000);
  const detail = exact.format(at);
  return (
    <button type="button" className="message-time" data-repeat={repeated || undefined}
      title={detail} aria-expanded={expanded} aria-label={`消息时间 · ${detail}`}
      onClick={() => setExpanded(!expanded)}
      onKeyDown={event => { if (event.key === 'Escape') setExpanded(false); }}>
      <time dateTime={new Date(at).toISOString()}>
        {expanded ? detail : repeated
          ? <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16"
              fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
              <circle cx="8" cy="8" r="5.8"/><path d="M8 4.6v3.7l2.4 1.4"/>
            </svg>
          : <>{fromUser && '你 · '}{minute.format(at)}</>}
      </time>
    </button>
  );
}
