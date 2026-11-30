import { useMemo } from 'react';
import { MessageMarkdown } from './MessageMarkdown';
import './DocumentReadingPreview.css';

export function documentPreviewKind(path: string) {
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  if (/\.html?$/i.test(path)) return 'html';
  return null;
}

const readingTags = new Set((
  'article section main header footer nav aside div span p h1 h2 h3 h4 h5 h6 address blockquote ' +
  'ul ol li dl dt dd pre code kbd samp var br wbr hr strong b em i u s small sub sup mark time ' +
  'table caption colgroup col thead tbody tfoot tr th td figure figcaption abbr cite q a style'
).split(' '));
const readingAttributes = new Set('id class style lang dir title colspan rowspan scope span start reversed value'.split(' '));

function staticHtml(content: string) {
  // Template contents belong to an inert document. Resources must never be
  // fetched while parsing, before the frame's content policy takes effect.
  const template = document.createElement('template');
  template.innerHTML = content;
  for (const element of template.content.querySelectorAll('*')) {
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !readingTags.has(element.localName)) {
      if (element.localName === 'img') element.replaceWith(element.getAttribute('alt') || '');
      else element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      if (!readingAttributes.has(attribute.name)) element.removeAttribute(attribute.name);
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>:root{color-scheme:light dark}body{margin:1rem;font:normal 14px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}body>:first-child{margin-top:0}h1{font-size:1.4em}h2{font-size:1.2em}h3{font-size:1.1em}table{border-collapse:collapse}td,th{padding:.35em .65em;border:1px solid color-mix(in srgb,currentColor 22%,transparent)}pre{overflow:auto}</style>
</head><body>${template.innerHTML}</body></html>`;
}

function HtmlReadingPreview({ content }: { content: string }) {
  const source = useMemo(() => staticHtml(content), [content]);
  return <iframe className="document-html-preview" title="HTML 阅读预览" sandbox="" referrerPolicy="no-referrer" srcDoc={source} />;
}

export function DocumentReadingPreview({ path, content, allowWorkspaceLinks = true }: {
  path: string; content: string; allowWorkspaceLinks?: boolean;
}) {
  if (documentPreviewKind(path) === 'html') return <HtmlReadingPreview content={content} />;
  return <div className="file-preview-markdown" aria-label="Markdown 阅读预览">
    <MessageMarkdown content={content} filePreview allowWorkspaceLinks={allowWorkspaceLinks} />
  </div>;
}
