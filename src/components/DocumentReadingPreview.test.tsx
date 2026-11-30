import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DocumentReadingPreview } from './DocumentReadingPreview';

describe('DocumentReadingPreview', () => {
  it('retains readable document content while disabling navigation, network and form controls', () => {
    const source = '<link rel="stylesheet" href="theme.css"><main><a href="notes.html">参考</a><img src="chart.png" alt="图表"><form><input></form><p class="summary">本周进展</p></main>';
    render(<DocumentReadingPreview path="report.htm" content={source} />);
    const frame = screen.getByTitle('HTML 阅读预览');
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame).not.toHaveAttribute('src');
    const document = new DOMParser().parseFromString(frame.getAttribute('srcdoc')!, 'text/html');
    expect(document.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'");
    expect(document.querySelector('main')?.textContent).toBe('参考图表本周进展');
    expect(document.querySelector('main .summary')).not.toBeNull();
    expect(document.querySelector('link,[href],img,form,input,iframe')).toBeNull();
  });
});
