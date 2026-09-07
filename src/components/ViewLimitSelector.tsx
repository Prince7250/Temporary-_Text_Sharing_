import { VIEW_LIMIT_OPTIONS } from '../config/app';
import type { ViewLimitValue } from '../config/app';

interface ViewLimitSelectorProps {
  value: ViewLimitValue;
  onChange: (value: ViewLimitValue) => void;
  disabled?: boolean;
}

export function ViewLimitSelector({ value, onChange, disabled }: ViewLimitSelectorProps) {
  // Convert null to 'null' for the DOM select value, then parse back in onChange
  const selectValue = value === null ? 'unlimited' : value.toString();

  return (
    <div className="flex items-center gap-2">
      <label htmlFor="viewLimit" className="text-sm font-medium text-gray-600 whitespace-nowrap">
        View limit:
      </label>
      <select
        id="viewLimit"
        value={selectValue}
        onChange={(e) => {
          const val = e.target.value;
          onChange(val === 'unlimited' ? null : parseInt(val, 10) as ViewLimitValue);
        }}
        disabled={disabled}
        className="block w-full sm:w-[240px] h-[38px] bg-white pl-3 pr-8 text-sm font-medium text-gray-900 border border-[#d9dee7] focus:border-blue-500 focus:ring-1 focus:ring-blue-500 cursor-pointer hover:bg-gray-50 rounded-md transition-colors"
      >
        {VIEW_LIMIT_OPTIONS.map((option) => (
          <option key={option.value === null ? 'unlimited' : option.value} value={option.value === null ? 'unlimited' : option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
