import { useState } from 'react';

interface PasswordSelectorProps {
  password: string;
  onChange: (password: string) => void;
  disabled: boolean;
}

export function PasswordSelector({ password, onChange, disabled }: PasswordSelectorProps) {
  const [enabled, setEnabled] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const handleToggle = () => {
    if (enabled) {
      setEnabled(false);
      onChange('');
      setConfirmPassword('');
    } else {
      setEnabled(true);
    }
  };

  const handlePasswordChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(e.target.value);
  };

  const isMismatch = password && confirmPassword && password !== confirmPassword;
  const isTooShort = password && password.length < 8;

  return (
    <div className="rounded-lg border border-gray-200 bg-white shadow-sm overflow-hidden animate-in fade-in">
      <button
        type="button"
        onClick={handleToggle}
        disabled={disabled && !enabled}
        className="w-full flex items-center justify-between px-4 py-3 bg-gray-50 hover:bg-gray-100 transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50"
      >
        <div className="flex items-center gap-2">
          <svg className="h-4 w-4 text-gray-500" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" />
          </svg>
          <span className="text-sm font-medium text-gray-700">Password Protection</span>
        </div>
        <span className="text-sm text-gray-500">
          {enabled ? (disabled ? 'Enabled' : 'Remove') : 'Add Password'}
        </span>
      </button>

      {enabled && (
        <div className="px-4 py-4 space-y-4 border-t border-gray-200">
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                Password (min 8 chars)
              </label>
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={handlePasswordChange}
                disabled={disabled}
                placeholder="Enter password..."
                className="block w-full sm:text-sm border-gray-300 rounded-md shadow-sm focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-50 disabled:text-gray-500"
              />
              {isTooShort && (
                <p className="mt-1 text-xs text-red-600">Password is too short.</p>
              )}
            </div>
            
            {!disabled && (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Confirm Password
                </label>
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password..."
                  className={`block w-full sm:text-sm rounded-md shadow-sm focus:ring-blue-500 focus:border-blue-500 ${isMismatch ? 'border-red-300' : 'border-gray-300'}`}
                />
                {isMismatch && (
                  <p className="mt-1 text-xs text-red-600">Passwords do not match.</p>
                )}
              </div>
            )}
          </div>
          
          {!disabled && (
            <div className="flex items-center">
              <input
                id="show-password"
                type="checkbox"
                checked={showPassword}
                onChange={(e) => setShowPassword(e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <label htmlFor="show-password" className="ml-2 block text-sm text-gray-900">
                Show password
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
