import { useCallback, useEffect, useRef, useState } from 'react';
import {
  dismissLearnedPreference,
  getLearnedPreferences,
  type LearnedPreference,
} from '$lib/commands/memory';
import { Input } from '../../../ui';

export function LearnedHabits({ enabled }: { enabled: boolean }) {
  const [habits, setHabits] = useState<LearnedPreference[]>([]);
  const [search, setSearch] = useState('');
  const query = search.trim();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const revision = useRef(0);

  const load = useCallback(async () => {
    const request = ++revision.current;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const records = await getLearnedPreferences(query);
      if (request === revision.current) setHabits(records);
    } catch {
      if (request === revision.current) setError('暂时无法读取习惯记录，请重试。');
    } finally {
      if (request === revision.current) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    setHabits([]);
    setError(null);
    setNotice(null);
    setLoading(true);
    const timer = query ? window.setTimeout(() => void load(), 200) : undefined;
    if (!query) void load();
    return () => {
      window.clearTimeout(timer);
      revision.current += 1;
    };
  }, [load, query]);

  const dismiss = async (habit: LearnedPreference) => {
    const request = ++revision.current;
    setBusyId(habit.id);
    setError(null);
    setNotice(null);
    try {
      await dismissLearnedPreference(habit.id);
      if (request === revision.current) {
        setHabits((current) => current.filter((item) => item.id !== habit.id));
        setNotice('已停止把这条习惯作为回应参考。');
      }
    } catch {
      if (request === revision.current) setError('未能停止沿用，请重试。');
    } finally {
      if (request === revision.current) setBusyId(null);
    }
  };

  return (
    <div className="evolution-proposals">
      <div className="evolution-proposals-header">
        <div>
          <h4>交流偏好与习惯</h4>
          <p>这里的记录来自平时聊天。你可以随时停止沿用。</p>
        </div>
        <button className="btn btn-ghost btn-sm" aria-label="刷新习惯" onClick={() => void load()} disabled={loading || busyId !== null}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>
      <Input type="search" aria-label="搜索全部习惯" placeholder="搜索全部习惯"
        value={search} onChange={(event) => setSearch(event.target.value)} disabled={busyId !== null} />
      {error && <p className="proposal-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!loading && !error && habits.length === 0 && (
        <p className="proposal-empty">
          {query ? '没有找到匹配的习惯。' : enabled
            ? '暂时没有可显示的习惯记录。自然聊天就好，不必逐条填写。'
            : '暂时没有可显示的习惯记录；偏好学习已暂停。'}
        </p>
      )}
      <div className="personality-habit-list" role="list" aria-label={query ? '习惯搜索结果' : '近期习惯记录'} aria-busy={loading}>
        {habits.map((habit) => (
          <div className="personality-habit" role="listitem" key={habit.id}>
            <p>{habit.content}</p>
            <div className="proposal-meta">
              <span>{!enabled ? '已暂停沿用' : habit.ready ? '可作为回应参考' : '还在了解'}</span>
              <span>{!habit.explicit ? '观察到的习惯' : habit.sourceCreatedAt == null
                ? '已保存的偏好 · 原话未核实'
                : `你在 ${new Date(habit.sourceCreatedAt * 1000).toLocaleDateString()} 说过`}</span>
            </div>
              <button
                className="btn btn-ghost btn-sm"
                aria-label={`不再沿用：${habit.content}`}
                onClick={() => void dismiss(habit)}
                disabled={loading || busyId !== null}
              >
                {busyId === habit.id ? '正在停止...' : '不再沿用'}
              </button>
          </div>
        ))}
      </div>
    </div>
  );
}
