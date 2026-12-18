import { useState } from 'react';

interface PasswordSelectorProps {
  password: string;
  onChange: (password: string) => void;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  confirmation: string;
  onConfirmationChange: (confirmation: string) => void;
  disabled: boolean;
}

export function PasswordSelector({ password, onChange, enabled, onEnabledChange, confirmation, onConfirmationChange, disabled }: PasswordSelectorProps) {
  const [showPassword, setShowPassword] = useState(false);

  const handleToggle = (e: React.ChangeEvent<HTMLInputElement>) => {
    const checked = e.target.checked;
    onEnabledChange(checked);
    if (!checked) {
      onChange('');
      onConfirmationChange('');
      setShowPassword(false);
    }
  };

  const handlePasswordChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(e.target.value);
  };

  const isMismatch = confirmation.length > 0 && password !== confirmation;
  const isTooShort = password.length > 0 && password.length < 8;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center">
        <input
          id="enable-password"
          type="checkbox"
          checked={enabled}
          onChange={handleToggle}
          disabled={disabled}
          className="form-checkbox"
        />
        <label htmlFor="enable-password" className="ml-2 block text-sm font-medium text-gray-700 cursor-pointer">
          Set a password (optional)
        </label>
      </div>

      {enabled && (
        <div className="flex flex-col gap-2 pl-6">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="w-full sm:w-48">
              <label htmlFor="paste-password" className="block text-xs font-medium text-gray-600 mb-1">Password</label>
              <input
                id="paste-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={handlePasswordChange}
                disabled={disabled}
                placeholder="Password (min 8 chars)"
                className="form-input text-sm px-3 py-1.5"
                aria-invalid={isTooShort || undefined}
                aria-describedby={isTooShort ? 'paste-password-error' : undefined}
              />
            </div>
            
            {!disabled && (
              <div className="w-full sm:w-48">
                <label htmlFor="paste-password-confirm" className="block text-xs font-medium text-gray-600 mb-1">Confirm password</label>
                <input
                  id="paste-password-confirm"
                  type={showPassword ? 'text' : 'password'}
                  value={confirmation}
                  onChange={(e) => onConfirmationChange(e.target.value)}
                  placeholder="Confirm password"
                  aria-invalid={isMismatch || undefined}
                  aria-describedby={isMismatch ? 'paste-password-mismatch' : undefined}
                  className={`form-input text-sm px-3 py-1.5 ${
                    isMismatch 
                      ? '!border-red-300 focus:!border-red-500 focus:!ring-red-500' 
                      : ''
                  }`}
                />
              </div>
            )}
          </div>
          
          {(isTooShort || isMismatch) && (
            <div className="flex flex-col gap-0.5">
              {isTooShort && <p id="paste-password-error" className="text-xs text-red-600">Password must be at least 8 characters.</p>}
              {isMismatch && <p id="paste-password-mismatch" className="text-xs text-red-600">Passwords do not match.</p>}
            </div>
          )}

          {!disabled && (
            <div className="flex items-center mt-1">
              <input
                id="show-password"
                type="checkbox"
                checked={showPassword}
                onChange={(e) => setShowPassword(e.target.checked)}
                className="form-checkbox h-3 w-3"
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
