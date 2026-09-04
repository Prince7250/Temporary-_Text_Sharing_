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
        Expire in:
      </label>
      <select
        id="expiration"
        value={value}
        onChange={(e) => onChange(e.target.value as ExpirationValue)}
        disabled={disabled}
        className="bg-transparent py-1.5 pl-2 pr-7 text-sm font-medium text-gray-900 border-none focus:ring-0 cursor-pointer hover:bg-gray-50 rounded-md transition-colors"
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
