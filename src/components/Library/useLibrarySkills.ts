import { useCallback, useEffect, useRef, useState } from 'react';
import { getSkills, setSkillEnabled, type SkillManifest } from '$lib/commands/skill';

/** The slot and the catalogue share a single read of the installed index. */
export function useLibrarySkills() {
  const [items, setItems] = useState<SkillManifest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState<string | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true); setError('');
    try {
      const list = await getSkills();
      if (current === generation.current) setItems(list);
    } catch {
      if (current === generation.current) setError('无法加载已添加的技能。');
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void refresh(); return () => { generation.current++; }; }, [refresh]);
  async function toggle(skill: SkillManifest) {
    const enabled = skill.enabled === false;
    setSaving(skill.id); setSaveError('');
    try {
      await setSkillEnabled(skill.id, enabled);
      setItems(list => list.map(item => item.id === skill.id ? { ...item, enabled } : item));
    } catch {
      setSaveError('未能保存技能开关，请重试。');
    } finally {
      setSaving(null);
    }
  }
  return { items, loading, error, saveError, saving, toggle, refresh };
}
