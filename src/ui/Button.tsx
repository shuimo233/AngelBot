import { forwardRef, useContext, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from 'react';
import { TactileControls } from './TactileControls';
import { createPortal } from 'react-dom';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'normal' | 'small';
  /** Keeps the button's label visible while preventing duplicate actions. */
  busy?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = 'secondary',
  size = 'normal',
  busy = false,
  disabled,
  type = 'button',
  className = '',
  children,
  ...props
}, ref) {
  const raised = useContext(TactileControls) && variant !== 'ghost' && !className.includes('ui-icon-button');
  return (
    <button
      {...props}
      ref={ref}
      type={type}
      className={`ui-button ui-button--${variant} ui-button--${size} ${raised ? 'ui-key ' : ''}${className}`.trim()}
      disabled={disabled || busy}
      aria-busy={busy || props['aria-busy']}
    >
      {raised ? <span className="ui-key-face">{children}</span> : children}
    </button>
  );
});

export interface IconButtonProps extends ButtonProps {
  /** The action's accessible name; never rely on an icon or tooltip alone. */
  label: string;
  /** Shows a floating label on hover/focus and an inline label on touch screens. */
  tooltip?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton({
  label,
  tooltip,
  variant = 'ghost',
  className = '',
  title,
  children,
  ...props
}, ref) {
  const ActionButton = tooltip ? HintedButton : Button;
  return (
    <ActionButton
      {...props}
      ref={ref}
      variant={variant}
      className={`ui-icon-button ${tooltip ? 'ui-icon-button--hinted ' : ''}${className}`.trim()}
      aria-label={label}
      title={title ?? label}
    >
      <span aria-hidden="true" className="ui-icon-button-glyph">{children}</span>
      {tooltip && <span aria-hidden="true" className="ui-icon-button-touch-label">{label}</span>}
    </ActionButton>
  );
});

// A pointer entering an adjacent action takes priority over the previous keyboard hint.
let closeVisibleIconHint: (() => void) | undefined;

const HintedButton = forwardRef<HTMLButtonElement, ButtonProps>(function HintedButton({
  title, children, onFocus, onBlur, onPointerEnter, onPointerLeave, onClick, ...props
}, ref) {
  const hintId = useId();
  const hint = useRef<HTMLSpanElement>(null);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const visible = !!anchor && !props.busy && !props.disabled;

  useLayoutEffect(() => {
    const element = hint.current;
    if (!visible || !anchor || !element) return;
    const close = () => setAnchor(null);
    closeVisibleIconHint?.();
    closeVisibleIconHint = close;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
      const inset = 4;
      const above = rect.top >= height + inset;
      element.dataset.side = above ? 'above' : 'below';
      const left = rect.left + (rect.width - width) / 2;
      element.style.left = `${Math.max(inset, Math.min(left, window.innerWidth - width - inset))}px`;
      element.style.top = `${Math.max(inset, Math.min(above ? rect.top - height : rect.bottom, window.innerHeight - height - inset))}px`;
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    place();
    window.addEventListener('keydown', dismiss, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('keydown', dismiss, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', place);
      if (closeVisibleIconHint === close) closeVisibleIconHint = undefined;
    };
  }, [anchor, visible, title]);

  const description = [props['aria-describedby'], visible && title !== props['aria-label'] && hintId].filter(Boolean).join(' ');
  return <>
    <Button {...props} ref={ref} title={props.disabled || props.busy ? title : undefined} aria-describedby={description || undefined}
      onFocus={event => {
        if (event.currentTarget.matches(':focus-visible')) setAnchor(event.currentTarget);
        onFocus?.(event);
      }}
      onBlur={event => { setAnchor(null); onBlur?.(event); }}
      onPointerEnter={event => {
        if (event.pointerType !== 'touch') setAnchor(event.currentTarget);
        onPointerEnter?.(event);
      }}
      onPointerLeave={event => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && hint.current?.contains(next)) && !event.currentTarget.matches(':focus-visible')) setAnchor(null);
        onPointerLeave?.(event);
      }}
      onClick={event => { setAnchor(null); onClick?.(event); }}
    >{children}</Button>
    {visible && createPortal(
      <span ref={hint} id={hintId} role="tooltip" className="ui-icon-tooltip"
        onPointerLeave={event => {
          if (!(event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) && !anchor.matches(':focus-visible')) setAnchor(null);
        }}>
        <span>{title}</span>
      </span>, document.body)}
  </>;
});
