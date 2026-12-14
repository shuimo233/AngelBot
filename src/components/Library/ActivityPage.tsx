import { useEffect, useState } from 'react';
import { getActivity, type ActivityEntry } from '$lib/commands/activity';

const kindLabel: Record<ActivityEntry['kind'], string> = { task_result: '任务结果', memory_change: '记忆变更' };

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(timestamp * 1000));
}

export function ActivityPage() {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    setError(null); setLoading(true);
    getActivity().then((items) => { if (!disposed) setEntries(items); })
      .catch(() => { if (!disposed) setError('暂时无法读取使用记录。'); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [attempt]);
  if (loading) return <p role="status">正在读取使用记录…</p>;
  if (error) return <div className="library-activity-error" role="alert"><p>{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>重新加载</button></div>;
  if (!entries.length) return <p className="library-activity-empty">暂时没有使用记录</p>;
  return <ol className="library-activity-list" aria-label="使用记录">{entries.map((entry) => <li key={entry.id} className="library-activity-entry">
    <span className={`library-activity-kind ${entry.kind}`}>{kindLabel[entry.kind]}</span>
    <div><strong>{entry.title}</strong>{entry.detail && <span>{entry.detail}</span>}</div>
    <time dateTime={new Date(entry.occurred_at * 1000).toISOString()}>{formatTime(entry.occurred_at)}</time>
  </li>)}</ol>;
}
