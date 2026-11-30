import { useId, useState } from 'react';
import type { TextAttachment } from '$types';
import { textAttachmentBytes } from '$lib/text-attachments';
import './TextAttachmentDetails.css';

/** The exact immutable snapshot, before sending or when reading history. */
const extractionNotes: Record<string, string> = {
  docx: 'DOCX 只读取正文和表格文字，不含图片、页眉页脚或版式；复杂域与修订暂不支持。',
  xlsx: 'XLSX 读取保存的原始单元格值，不按日期、百分比或货币格式换算，不含图表或样式；公式及隐藏内容暂不支持。',
  pdf: 'PDF 按页提取文字，扫描件需先 OCR。',
};

export function TextAttachmentDetails({ file, draft = false }: { file: TextAttachment; draft?: boolean }) {
  const [expanded, setExpanded] = useState<TextAttachment | null>(null);
  const noteId = useId();
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  const kind = extension === 'docx' ? 'DOCX 正文文字'
    : extension === 'xlsx' ? 'XLSX 单元格值'
    : extension === 'pdf' ? 'PDF 文字层' : '文本快照';
  return (
    <details className="text-attachment-details" open={expanded === file}
      onToggle={(event) => setExpanded(event.currentTarget.open ? file : null)}>
      <summary><span title={file.name}>{file.name}</span><small>{textAttachmentBytes(file.text)} B · {kind}</small></summary>
      {draft && <p className="text-attachment-details__note" id={noteId}>
        这是只读文字快照。{extractionNotes[extension]}
      </p>}
      <pre tabIndex={0} aria-label={`附件文字 ${file.name}`} aria-describedby={draft ? noteId : undefined}>{file.text}</pre>
    </details>
  );
}
