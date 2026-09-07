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
        className="block w-full sm:w-40 h-[38px] bg-white pl-3 pr-8 text-sm font-medium text-gray-900 border border-[#d9dee7] focus:border-blue-500 focus:ring-1 focus:ring-blue-500 cursor-pointer hover:bg-gray-50 rounded-md transition-colors"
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
