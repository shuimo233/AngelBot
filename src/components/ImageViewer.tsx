import { useState } from 'react';
import { Dialog, IconButton } from '../ui';
import './ImageViewer.css';

export interface PreviewImage {
  src: string;
  alt: string;
}

export function ImageViewer({ images, initialIndex = 0, onClose }: {
  images: readonly PreviewImage[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [original, setOriginal] = useState(false);
  const [failed, setFailed] = useState<string>();
  const selected = images[index] ?? images[0];
  if (!selected) return null;
  const position = images[index] ? index : 0;
  const { src, alt } = selected;
  const series = images.length > 1;
  const broken = failed === src;
  function step(delta: number) {
    setOriginal(false);
    setIndex((position + delta + images.length) % images.length);
  }
  const label = alt || '图片预览';

  return <Dialog open className="image-viewer" overlayClassName="image-viewer-overlay"
    title={<span aria-live="polite" title={label}>{label}</span>}
    onClose={onClose} initialFocusSelector=".image-viewer-close"
    onKeyDown={event => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !series) return;
      if (original && event.target === event.currentTarget.querySelector('.image-viewer-stage')) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        step(event.key === 'ArrowLeft' ? -1 : 1);
      }
    }}
    headerActions={<div className="image-viewer-actions">
      {series && <>
        <IconButton size="small" label="上一张" onClick={() => step(-1)}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12.5 4-6 6 6 6" /></svg></IconButton>
        <span className="image-viewer-count" aria-live="polite">{position + 1} / {images.length}</span>
        <IconButton size="small" label="下一张" onClick={() => step(1)}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 4 6 6-6 6" /></svg></IconButton>
      </>}
      <IconButton size="small" label={original ? '适应窗口' : '原始尺寸'} disabled={broken}
        onClick={() => setOriginal(!original)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.8"/><path d="m13 13 4 4M6 8.5h5"/>{!original && <path d="M8.5 6v5"/>}</svg>
      </IconButton>
      <IconButton className="image-viewer-close" size="small" label="关闭" onClick={onClose}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
      </IconButton>
    </div>}>
    <div className="image-viewer-stage" tabIndex={original ? 0 : -1}
      role="region" aria-label="图片内容" data-original={original}>
      {broken ? <span role="status">图片未能加载</span> :
        <img key={src} src={src} alt={alt} referrerPolicy="no-referrer"
          onError={() => { setFailed(src); setOriginal(false); }} />}
    </div>
  </Dialog>;
}
