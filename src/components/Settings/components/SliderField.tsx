import { useContext, type CSSProperties, type InputHTMLAttributes } from 'react';
import { TactileControls } from '../../../ui';

type SliderProps = Pick<InputHTMLAttributes<HTMLInputElement>,
  'id' | 'className' | 'aria-describedby' | 'aria-valuetext' | 'disabled'> & {
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
};

export function SliderField({ min, max, value, onChange, className = '', ...props }: SliderProps) {
  const tactile = useContext(TactileControls);
  const fill = (value - min) * 100 / (max - min);
  return <input {...props} type="range" min={min} max={max} step={1} value={value}
    className={tactile ? `settings-range ${className}`.trim() : className}
    style={{ '--range-fill': `${fill}%` } as CSSProperties}
    onChange={event => onChange(event.currentTarget.valueAsNumber)} />;
}
