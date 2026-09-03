import { EXPIRATION_OPTIONS, DEFAULT_EXPIRATION } from '../config/app';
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
        Expires:
      </label>
      <select
        id="expiration"
        value={value}
        onChange={(e) => onChange(e.target.value as ExpirationValue)}
        disabled={disabled}
        className="rounded border-transparent bg-transparent py-1 pl-2 pr-7 text-sm font-medium text-gray-800 hover:bg-gray-200 focus:bg-gray-100 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer transition-colors"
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
