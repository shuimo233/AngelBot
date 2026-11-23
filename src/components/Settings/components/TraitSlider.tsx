import { useId } from 'react';
import type { TraitName } from '$types';
import { TRAIT_LABELS } from '$lib/presets';

interface TraitSliderProps {
  name: TraitName;
  value: number;
  onChange: (value: number) => void;
}

export function TraitSlider({ name, value, onChange }: TraitSliderProps) {
  const id = useId();
  const labels = TRAIT_LABELS[name];
  const magnitude = Math.abs(value);
  const direction = value < 0 ? labels.left : labels.right;
  const description = magnitude === 0 ? '不额外偏向'
    : `${magnitude === 1 ? '略偏向' : magnitude >= 4 ? '明显偏向' : '偏向'}${direction}`;

  return (
    <div className="trait-slider">
      <div className="trait-slider-heading">
        <label className="trait-slider-title" htmlFor={id}>{labels.title}</label>
        <span className="trait-slider-current">{description}</span>
      </div>
      <div className="trait-slider-track-wrapper">
        <input
          id={id}
          type="range"
          aria-describedby={`${id}-directions`}
          aria-valuetext={`${description}（${value > 0 ? '+' : ''}${value}）`}
          min="-5"
          max="5"
          step="1"
          value={value}
          onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
          className="trait-slider-input"
        />
        <div className="trait-slider-markers" aria-hidden="true">
          {[-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map((v) => (
            <span key={v} className={`marker ${v === 0 ? 'zero' : ''} ${v === value ? 'active' : ''}`} />
          ))}
        </div>
      </div>
      <div className="trait-slider-labels" aria-hidden="true">
        <span className="trait-label-left">{labels.left}</span>
        <span className="trait-label-right">{labels.right}</span>
      </div>
      <span id={`${id}-directions`} hidden>{`向左偏向${labels.left}，向右偏向${labels.right}。`}</span>
    </div>
  );
}
