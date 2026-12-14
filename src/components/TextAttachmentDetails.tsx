import { useId, useState } from 'react';
import type { TextAttachment } from '$types';
import { textAttachmentBytes } from '$lib/text-attachments';
import { Button, Dialog, IconButton } from '../ui';
import './TextAttachmentDetails.css';

const extractionNotes: Record<string, string> = {
  docx: 'DOCX 只读取正文和表格文字，不含图片、页眉页脚或版式。复杂域与修订暂不支持。',
  xlsx: 'XLSX 读取保存的原始单元格值，不按日期、百分比或货币格式换算，不含图表或样式。公式及隐藏内容暂不支持。',
  pdf: 'PDF 按页提取文字，扫描件需先 OCR。',
};

function describeFile(name: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';
  const format = extension === 'docx' ? 'DOCX 正文文字'
    : extension === 'xlsx' ? 'XLSX 单元格值'
    : extension === 'pdf' ? 'PDF 文字层'
    : extension === 'md' ? 'Markdown 文本'
    : extension ? extension.toUpperCase() + ' 文本' : '文本快照';
  const icon: keyof typeof glyphs = ['xlsx', 'csv', 'tsv'].includes(extension) ? 'table'
    : ['json', 'yaml', 'yml'].includes(extension) ? 'code'
    : extension === 'pdf' ? 'pdf' : 'text';
  return { format, icon, note: extractionNotes[extension] };
}

const glyphs = {
  table: 'M7 11h10v8H7zM7 15h10m-6-4v8',
  code: 'm10 12-3 3 3 3m4-6 3 3-3 3',
  pdf: 'M7 19c4-3 6-9 4-9s1 8 6 7c1-2-6-2-10 2Z',
  text: 'M8 11h8m-8 4h8m-8 4h5',
};

function CopyAttachment({ text }: { text: string }) {
  const [label, setLabel] = useState('复制原文');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setLabel('已复制');
    } catch {
      setLabel('复制失败，重试');
    }
  }
  return <Button size="small" variant="ghost" aria-label="复制原文" onClick={() => void copy()}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8" y="8" width="12" height="13" rx="2" /><path d="M15 5V3H4v13h1" />
    </svg>
    <span aria-live="polite">{label}</span>
  </Button>;
}

/** Show the immutable text snapshot only. Never reopen a local source file. */
export function TextAttachmentDetails({ file, draft = false }: { file: TextAttachment; draft?: boolean }) {
  const [preview, setPreview] = useState<TextAttachment | null>(null);
  const metaId = useId();
  const noteId = useId();
  const { format, icon, note } = describeFile(file.name);
  const bytes = textAttachmentBytes(file.text);
  const size = bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB';
  return <>
    <button type="button" className="text-attachment-details" data-icon={icon}
      title={'预览附件 ' + file.name} aria-label={'预览附件 ' + file.name}
      aria-describedby={metaId} aria-haspopup="dialog" onClick={() => setPreview(file)}>
      <svg className="text-attachment-icon" viewBox="0 0 24 26" aria-hidden="true">
        <path d="M5 2h9l6 6v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" />
        <path d="M14 2v5a1 1 0 0 0 1 1h5" />
        <path d={glyphs[icon]} />
      </svg>
      <span className="text-attachment-copy">
        <span className="text-attachment-name" dir="auto">{file.name}</span>
        <span id={metaId} className="text-attachment-meta" title={'文字快照 ' + bytes + ' B'}>
          {format} · {size}{file.referenceOnly && !draft && ' · 按需读取'}
        </span>
      </span>
    </button>
    <Dialog open={preview === file} title={file.name} className="text-attachment-preview ui-morning"
      onClose={() => setPreview(null)} initialFocusSelector="pre" headerActions={
        <div className="text-attachment-preview-actions">
          <CopyAttachment text={file.text} />
          <IconButton label="关闭" size="small" onClick={() => setPreview(null)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </IconButton>
        </div>
      }>
      <div id={noteId} className="text-attachment-details__note">
        <span>{format} · 只读快照 · {bytes} B{file.referenceOnly && ' · 按需读取'}</span>
        {note && <p>{note}</p>}
      </div>
      <pre tabIndex={0} aria-label={'附件文字 ' + file.name} aria-describedby={noteId}>{file.text}</pre>
    </Dialog>
  </>;
}
