import { useState, useEffect } from 'react';

interface PasswordSelectorProps {
  password: string;
  onChange: (password: string) => void;
  disabled: boolean;
}

export function PasswordSelector({ password, onChange, disabled }: PasswordSelectorProps) {
  const [isEnabled, setIsEnabled] = useState(password.length > 0);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    if (password.length === 0) {
      setIsEnabled(false);
      setConfirmPassword('');
    } else {
      setIsEnabled(true);
    }
  }, [password]);

  const handleToggle = (e: React.ChangeEvent<HTMLInputElement>) => {
    const checked = e.target.checked;
    setIsEnabled(checked);
    if (!checked) {
      onChange('');
      setConfirmPassword('');
    }
  };

  const handlePasswordChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(e.target.value);
  };

  const isMismatch = password && confirmPassword && password !== confirmPassword;
  const isTooShort = password && password.length < 8;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center">
        <input
          id="enable-password"
          type="checkbox"
          checked={isEnabled}
          onChange={handleToggle}
          disabled={disabled}
          className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 transition-colors"
        />
        <label htmlFor="enable-password" className="ml-2 block text-sm font-medium text-gray-700 cursor-pointer">
          Set a password (optional)
        </label>
      </div>

      {isEnabled && (
        <div className="flex flex-col gap-2 pl-6">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="w-full sm:w-48">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={handlePasswordChange}
                disabled={disabled}
                placeholder="Password (min 8 chars)"
                className="block w-full text-sm rounded-md border border-gray-200 px-3 py-1.5 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-500 shadow-sm"
                autoFocus
              />
            </div>
            
            {!disabled && (
              <div className="w-full sm:w-48">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Confirm password"
                  className={`block w-full text-sm rounded-md border px-3 py-1.5 focus:outline-none focus:ring-1 shadow-sm ${
                    isMismatch 
                      ? 'border-red-300 focus:border-red-500 focus:ring-red-500' 
                      : 'border-gray-200 focus:border-blue-500 focus:ring-blue-500'
                  }`}
                />
              </div>
            )}
          </div>
          
          {(isTooShort || isMismatch) && (
            <div className="flex flex-col gap-0.5">
              {isTooShort && <p className="text-xs text-red-600">Password must be at least 8 characters.</p>}
              {isMismatch && <p className="text-xs text-red-600">Passwords do not match.</p>}
            </div>
          )}

          {!disabled && (
            <div className="flex items-center mt-1">
              <input
                id="show-password"
                type="checkbox"
                checked={showPassword}
                onChange={(e) => setShowPassword(e.target.checked)}
                className="h-3 w-3 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <label htmlFor="show-password" className="ml-1.5 block text-xs text-gray-500 cursor-pointer">
                Show password
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
