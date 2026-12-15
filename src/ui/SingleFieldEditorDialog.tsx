import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, IconButton } from './Button';
import { Dialog } from './Dialog';
import { TextField } from './Fields';
import './SingleFieldEditorDialog.css';

export interface SingleFieldEditorDialogProps {
  open: boolean;
  title: string;
  label: string;
  initialValue: string;
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
  maxLength?: number;
  className?: string;
  extraFields?: (disabled: boolean) => ReactNode;
  extraFieldsChanged?: boolean;
}

export function SingleFieldEditorDialog({ open, ...props }: SingleFieldEditorDialogProps) {
  return open ? <Editor {...props} /> : null;
}

function Editor({ title, label, initialValue, onSave, onClose, maxLength, className = '', extraFields, extraFieldsChanged = false }: Omit<SingleFieldEditorDialogProps, 'open'>) {
  const initial = useRef(initialValue);
  const field = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const continueButton = useRef<HTMLButtonElement>(null);
  const saveInFlight = useRef(false);
  const [draft, setDraft] = useState(initialValue);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);

  const changed = extraFieldsChanged || draft !== initial.current;
  const canSave = changed && draft.trim().length > 0;

  useLayoutEffect(() => {
    if (confirmClose) continueButton.current?.focus({ preventScroll: true });
  }, [confirmClose]);

  function continueEditing() {
    setConfirmClose(false);
    field.current?.focus({ preventScroll: true });
  }

  function close() {
    if (saveInFlight.current) return;
    if (confirmClose) continueEditing();
    else if (changed) setConfirmClose(true);
    else onClose();
  }

  async function save() {
    if (saveInFlight.current || !canSave) return;
    saveInFlight.current = true;
    setSaving(true);
    setError('');
    if (confirmClose) continueEditing();

    try {
      await onSave(draft);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : '';
      setError(message || '保存失败，请重试。');
      field.current?.focus({ preventScroll: true });
      return;
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
    onClose();
  }

  const saveAction = (
    <Button size="small" variant="primary" busy={saving} disabled={!canSave}
      aria-keyshortcuts="Control+S" onClick={() => void save()}>
      {saving ? '正在保存' : '保存'}
    </Button>
  );

  return (
    <Dialog open title={title} onClose={close} initialFocusSelector="textarea"
      className={`ui-single-field-editor ui-morning ${className}`.trim()}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !event.ctrlKey || event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        void save();
      }}
      headerActions={
        <div className="ui-single-field-editor-actions">
          {!confirmClose && saveAction}
          <IconButton size="small" label="关闭" disabled={saving} onClick={close}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </IconButton>
        </div>
      }>
      {extraFields?.(saving || confirmClose)}
      <TextField ref={field} multiline rows={4} label={label} wrapperClassName="ui-single-field-editor-content"
        value={draft} maxLength={maxLength} readOnly={saving || confirmClose} error={error}
        onChange={event => { setDraft(event.target.value); setError(''); }} />
      {confirmClose && (
        <div className="ui-single-field-editor-confirm" role="group" aria-label="关闭编辑选项">
          <p role="status">还有未保存的修改。</p>
          <div className="ui-single-field-editor-actions">
            <Button ref={continueButton} size="small" variant="ghost" onClick={continueEditing}>继续编辑</Button>
            <Button size="small" variant="danger" onClick={onClose}>舍弃</Button>
            {saveAction}
          </div>
        </div>
      )}
    </Dialog>
  );
}
