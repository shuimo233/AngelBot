import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { imageGroup, InlinePicture, joinImageParagraphs, MediaLink, PictureGroup, playableLink } from './MessageMedia';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { createContext, useContext, useState, type ReactNode } from 'react';

/** Local citations grant no host access; the active session resolves the path. */
export function workspaceFilePathFromHref(href?: string): string | null {
  if (!href) return null;
  try {
    const parsed = new URL(href);
    if (parsed.protocol !== 'angelbot-file:' || parsed.host || parsed.search || parsed.hash
      || parsed.pathname.startsWith('/')) return null;
    const path = decodeURIComponent(parsed.pathname);
    if (!path || /[\\:\x00-\x1f\x7f]/.test(path)) return null;
    if (path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) return null;
    return path;
  } catch {
    return null;
  }
}

export function workspaceFilePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const encoded = value.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    return workspaceFilePathFromHref(`angelbot-file:${encoded}`);
  } catch {
    return null;
  }
}

export function locateWorkspaceFile(path: string, origin?: HTMLButtonElement) {
  (origin ?? window).dispatchEvent(new CustomEvent('angelbot:locate-file', { bubbles: true, detail: { path } }));
}

export function WorkspaceFileLink({ path, id, description, children }: { path: string; id?: string; description?: string; children: ReactNode }) {
  return <button id={id} type="button" className="message-file-link"
    title={`在工作台中定位 ${path}`} aria-label={`在工作台中定位 ${path}`} aria-description={description}
    onClick={event => locateWorkspaceFile(path, event.currentTarget)}>{children}</button>;
}

type MarkdownOptions = {
  filePreview?: boolean;
  allowWorkspaceLinks?: boolean;
  deliveredFiles?: readonly { path: string; buttonId: string }[];
};
const MarkdownContext = createContext<MarkdownOptions>({});

function CodeBlock({ language, source }: { language: string; source: string }) {
  const [feedback, setFeedback] = useState<{ source: string; label: string }>();
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(source);
      setFeedback({ source, label: '已复制' });
    } catch {
      setFeedback({ source, label: '复制失败，重试' });
    }
  }
  return <div className="message-code">
    <div className="message-code-toolbar"><span>{language}</span>
      <button type="button" aria-label="复制代码" onClick={() => void copyCode()}>
        <span aria-live="polite">{feedback?.source === source ? feedback.label : '复制'}</span>
      </button>
    </div>
    {language
      ? <SyntaxHighlighter language={language} useInlineStyles={false} tabIndex={0}>{source}</SyntaxHighlighter>
      : <pre tabIndex={0}><code>{source}</code></pre>}
  </div>;
}

// React uses these functions as component types. Keep them stable across chat
// updates so the user's pointer, text selection and keyboard focus stay put.
const markdownComponents: Components = {
  pre: function MarkdownPre({ node, children }) {
    const { filePreview } = useContext(MarkdownContext);
    const code = node?.children[0];
    if (!filePreview && code?.type === 'element' && code.tagName === 'code') {
      const classes = code.properties.className;
      const language = Array.isArray(classes) && classes.map(String).find(name => name.startsWith('language-'));
      const source = code.children[0];
      if (source?.type === 'text') {
        return <CodeBlock language={language ? language.slice(9) : ''} source={language ? source.value.replace(/\n$/, '') : source.value} />;
      }
    }
    return <pre>{children}</pre>;
  },
  p: function MarkdownParagraph({ node, children }) {
    const { filePreview, allowWorkspaceLinks } = useContext(MarkdownContext);
    if (!filePreview && node) {
      const images = imageGroup(node.children);
      if (images) return <PictureGroup images={images} />;
      const media = playableLink(node);
      if (media) return <MediaLink key={media.url.href} media={media} />;
      const image = node.children[0];
      if (allowWorkspaceLinks && node.children.length === 1 && image?.type === 'element' && image.tagName === 'img') {
        const path = workspaceFilePathFromHref(String(image.properties.src));
        if (path) return <p><WorkspaceFileLink path={path}>{String(image.properties.alt || path)}</WorkspaceFileLink></p>;
      }
    }
    return <p>{children}</p>;
  },
  img: ({ src, alt }) => <InlinePicture src={typeof src === 'string' && !workspaceFilePathFromHref(src) ? src : undefined} alt={alt} />,
  table: function MarkdownTable({ children }) {
    const { filePreview } = useContext(MarkdownContext);
    return <div className={filePreview ? 'file-preview-table' : 'message-table'} role="region" aria-label="表格" tabIndex={0}>
      <table>{children}</table>
    </div>;
  },
  a: function MarkdownLink({ href, children, node: _node, ...props }) {
    const { filePreview, allowWorkspaceLinks, deliveredFiles } = useContext(MarkdownContext);
    const path = workspaceFilePathFromHref(href);
    if (!path) return filePreview ? <span>{children}</span> : <a href={href} {...props}>{children}</a>;
    if (!allowWorkspaceLinks) return <span>{children}</span>;
    const delivered = deliveredFiles?.find(file => file.path === path);
    if (delivered) return <label htmlFor={delivered.buttonId} className="reply-file-reference" title={path}>{children}</label>;
    return <WorkspaceFileLink path={path}>{children}</WorkspaceFileLink>;
  },
};
const previewComponents: Components = {
  ...markdownComponents,
  // Opening a local document preview must not fetch embedded resources.
  img: ({ alt }) => <span>{alt ? `图片：${alt}` : '图片'}</span>,
};

/** One rendering contract for both live segments and persisted messages. */
export function MessageMarkdown({ content, filePreview = false, allowWorkspaceLinks = true, deliveredFiles }: MarkdownOptions & { content: string }) {
  return <MarkdownContext.Provider value={{ filePreview, allowWorkspaceLinks, deliveredFiles }}>
    <ReactMarkdown
      remarkPlugins={filePreview ? [remarkGfm] : [remarkGfm, joinImageParagraphs]}
      urlTransform={(url) => workspaceFilePathFromHref(url) ? url : defaultUrlTransform(url)}
      components={filePreview ? previewComponents : markdownComponents}
    >
      {content}
    </ReactMarkdown>
  </MarkdownContext.Provider>;
}
