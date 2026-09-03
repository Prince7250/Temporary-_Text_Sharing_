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
        className="rounded-md border border-gray-300 bg-white py-1.5 pl-3 pr-8 text-sm text-gray-800 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer transition-colors"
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
