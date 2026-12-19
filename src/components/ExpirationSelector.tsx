import { EXPIRATION_OPTIONS } from '../config/app';
import type { ExpirationValue } from '../config/app';

interface ExpirationSelectorProps {
  value: ExpirationValue;
  onChange: (value: ExpirationValue) => void;
  disabled?: boolean;
}

export function ExpirationSelector({ value, onChange, disabled }: ExpirationSelectorProps) {
  return (
    <div className="flex items-center gap-2">
      <label htmlFor="expiration" className="text-sm font-medium text-gray-600 whitespace-nowrap">
        Expires in:
      </label>
      <select
        id="expiration"
        value={value}
        onChange={(e) => onChange(e.target.value as ExpirationValue)}
        disabled={disabled}
        className="form-select w-full sm:w-40 h-[38px] pl-3 pr-8"
      >
        {EXPIRATION_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
