import { useContext, useId } from 'react';
import { TactileControls } from './TactileControls';

export function RadioChoices<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const name = useId();
  const raised = useContext(TactileControls);
  return (
    <div className={raised ? 'ui-radio-choices ui-key-group' : 'ui-radio-choices'} role="radiogroup" aria-label={label}>
      {options.map(option => (
        <label className={raised ? 'ui-radio-choice ui-key' : 'ui-radio-choice'} key={option.value}>
          <input type="radio" name={name} value={option.value} checked={option.value === value}
            onChange={() => onChange(option.value)} />
          <span className={raised ? 'ui-key-face' : undefined}>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
