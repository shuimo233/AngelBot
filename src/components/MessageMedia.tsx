import { useState } from 'react';
import type { Element, ElementContent } from 'hast';
import type { Root, Paragraph } from 'mdast';
import { Dialog, IconButton } from '../ui';
import { ImageViewer, type PreviewImage } from './ImageViewer';
import './MessageMedia.css';

// Join only contiguous, image-only paragraphs. Leave lists, links and captions in place.
export function joinImageParagraphs() {
  return (tree: Root) => {
    let previous: Paragraph | undefined;
    tree.children = tree.children.filter(node => {
      if (node.type !== 'paragraph' || !node.children.some(c => c.type === 'image') ||
        !node.children.every(c => (c.type === 'image' && webUrl(c.url)) || c.type === 'break' ||
          (c.type === 'text' && !c.value.trim()))) {
        previous = undefined;
        return true;
      }
      if (!previous) { previous = node; return true; }
      previous.children.push(...node.children);
      return false;
    });
  };
}

function webUrl(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function imageGroup(nodes: ElementContent[]) {
  const images: PreviewImage[] = [];
  for (const item of nodes) {
    if ((item.type === 'text' && !item.value.trim()) || (item.type === 'element' && item.tagName === 'br')) continue;
    if (item.type !== 'element' || item.tagName !== 'img' || !webUrl(item.properties.src)) return null;
    images.push({ src: String(item.properties.src), alt: String(item.properties.alt ?? '') });
  }
  return images.length ? images : null;
}

export function InlinePicture({ src, alt = '' }: { src?: string; alt?: string }) {
  const [failed, setFailed] = useState<string>();
  if (!src || src === failed || (/^https?:/i.test(src) && !webUrl(src))) return <span className="message-image-error">
    <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="m3 14 5-5 6 7m-3-4 2-2 4 4"/><circle cx="13" cy="7" r=".8"/></svg>
    图片未能加载{alt && ' · ' + alt}
  </span>;
  return <img src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(src)} />;
}

function PictureTile({ image, onOpen }: { image: PreviewImage; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <InlinePicture alt={image.alt} />;
  return <button className="message-picture" type="button" onClick={onOpen}
    aria-haspopup="dialog" aria-label={image.alt ? '查看大图 ' + image.alt : '查看大图'}>
    <span className="message-picture-frame">
      <img src={image.src} alt={image.alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      <svg className="message-picture-zoom" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 9V4h5m2 0h5v5m0 2v5h-5m-2 0H4v-5"/></svg>
    </span>
    {image.alt && <span className="message-picture-caption" title={image.alt}>{image.alt}</span>}
  </button>;
}

export function PictureGroup({ images }: { images: PreviewImage[] }) {
  // A streaming reply can append another picture while its first preview is open.
  const [selected, setSelected] = useState<{ images: PreviewImage[]; index: number }>();
  return <div className="message-media-grid" data-arrangement={images.length === 1 ? 'single' : images.length === 3 ? 'trio' : 'paired'}>
    {images.map((image, index) =>
      <PictureTile key={index + ':' + image.src} image={image} onOpen={() => setSelected({ images, index })} />)}
    {selected && <ImageViewer images={selected.images} initialIndex={selected.index} onClose={() => setSelected(undefined)} />}
  </div>;
}

// Add playback only for a standalone, plainly labelled direct media link.
export function playableLink(node: Element) {
  const link = node.children[0];
  if (node.children.length !== 1 || link?.type !== 'element' || link.tagName !== 'a'
    || link.children.length !== 1 || link.children[0].type !== 'text') return null;
  const url = webUrl(link.properties.href);
  if (!url) return null;
  const kind = /\.(?:mp4|webm|m4v)$/i.test(url.pathname) ? 'video'
    : /\.(?:mp3|wav|ogg|m4a|flac)$/i.test(url.pathname) ? 'audio' : null;
  if (!kind) return null;
  const raw = link.children[0].value;
  const title = raw && raw !== link.properties.href ? raw : url.pathname.split('/').pop()!;
  return { kind, url, title } as const;
}

type Playable = NonNullable<ReturnType<typeof playableLink>>;

export function MediaLink({ media: { kind, url, title } }: { media: Playable }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const video = kind === 'video';
  const Media = video ? 'video' : 'audio';
  const format = video ? '视频' : '音频';
  return <div className="message-media-link">
    <button type="button" aria-label={'播放' + format + ' ' + title} aria-haspopup="dialog"
      onClick={() => { setError(false); setOpen(true); }}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6.7 4.7a.7.7 0 0 1 1.1-.6l8.1 5.3a.7.7 0 0 1 0 1.2l-8.1 5.3a.7.7 0 0 1-1.1-.6Z"/></svg>
      <span>{title}<small>{format} · {url.host}</small></span>
    </button>
    <a href={url.href} title="打开原链接" aria-label={'打开原链接 ' + title} target="_blank" rel="noreferrer noopener">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4H4v12h12v-4M9 11l7-7m-6 0h6v6" /></svg>
    </a>
    {open && <Dialog open title={title} className={'media-dialog media-dialog--' + kind} onClose={() => setOpen(false)}
      headerActions={<IconButton size="small" label="关闭" onClick={() => setOpen(false)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
      </IconButton>}>
      {error ? <p role="status">暂时无法播放，可关闭后打开原链接。</p>
        : <Media aria-label={title} controls autoPlay playsInline src={url.href} onError={() => setError(true)} />}
    </Dialog>}
  </div>;
}
