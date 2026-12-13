import { forwardRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";

type AuthInputProps = InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  passwordToggle?: boolean;
  trailing?: ReactNode;
  /** Right-aligned on the label row, e.g. the "Forgot password?" link next to "Password". */
  labelAside?: ReactNode;
};

export const AuthInput = forwardRef<HTMLInputElement, AuthInputProps>(function AuthInput(
  { label, passwordToggle = false, trailing, labelAside, className, type, id, ...props },
  ref,
) {
  const [revealed, setRevealed] = useState(false);
  const inputId = id ?? props.name;
  const resolvedType = passwordToggle ? (revealed ? "text" : "password") : type;
  const labelEl = (
    <label htmlFor={inputId} className="mw-auth-field__label">
      {label}
    </label>
  );

  return (
    <div className="mw-auth-field">
      {labelAside ? (
        <div className="mw-auth-field__label-row">
          {labelEl}
          {labelAside}
        </div>
      ) : (
        labelEl
      )}
      <div className="mw-auth-field__control">
        <input
          ref={ref}
          id={inputId}
          type={resolvedType}
          className={cn("mw-auth-input", passwordToggle && "mw-auth-input--password", className)}
          {...props}
        />
        {passwordToggle ? (
          <button
            type="button"
            className="mw-auth-input__toggle"
            onClick={() => setRevealed((v) => !v)}
            aria-label={revealed ? "Hide password" : "Show password"}
            tabIndex={-1}
          >
            {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        ) : null}
        {trailing}
      </div>
    </div>
  );
});
