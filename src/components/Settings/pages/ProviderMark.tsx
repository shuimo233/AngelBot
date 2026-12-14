import type { ApiProvider } from '$types';
import { useThemeStore } from '$stores/theme';

type Brand = Exclude<ApiProvider, 'custom'>;
const initials: Record<Brand, string> = {
  anthropic: 'AN', azure: 'AZ', deepseek: 'DS', doubao: 'DB', google: 'G', groq: 'GQ',
  minimax: 'MM', mistral: 'M', moonshot: 'K', ollama: 'OL', openai: 'OA', openrouter: 'OR',
  qwen: 'Q', siliconflow: 'SF', together: 'T', xai: 'X', zhipu: 'Z',
};

declare const __ANGELBOT_DESKTOP_MARKS__: Record<string, string>;
const local = typeof __ANGELBOT_DESKTOP_MARKS__ === 'undefined' ? {} : __ANGELBOT_DESKTOP_MARKS__;

function localMark(provider: Brand, dark: boolean) {
  return (dark && local[provider + '-dark']) || local[provider];
}

function monogram(provider: Brand, dark: boolean) {
  const ink = dark ? '#a3b9d1' : '#526b88';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${ink}"><rect width="24" height="24" rx="5" opacity=".12"/><text x="12" y="16.5" font-family="Arial,sans-serif" font-size="12" font-weight="bold" text-anchor="middle">${initials[provider]}</text></svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

export function ProviderMark({ provider }: { provider: ApiProvider }) {
  const isDark = useThemeStore(state => state.resolvedTheme === 'dark');
  const artwork = provider === 'custom' ? undefined : localMark(provider, isDark);
  return <span className="provider-mark" data-mark={provider} data-artwork={artwork ? '' : undefined} aria-hidden="true">
    {provider === 'custom' ? (
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
        strokeLinecap="round" strokeLinejoin="round">
        <path d="m6 6-4 4 4 4m8-8 4 4-4 4M12 3 8 17" />
      </svg>
    ) : (
      <img src={artwork ?? monogram(provider, isDark)} alt="" draggable={false} />
    )}
  </span>;
}
