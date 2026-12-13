import type { ReactNode } from "react";

type AuthFieldGroupProps = {
  label: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
  /** Right-aligned on the label row, e.g. the "Forgot password?" link next to "Password". */
  labelAside?: ReactNode;
};

export function AuthFieldGroup({ label, htmlFor, children, className, labelAside }: AuthFieldGroupProps) {
  const labelEl = (
    <label htmlFor={htmlFor} className="caretip-auth-label">
      {label}
    </label>
  );
  return (
    <div className={className ?? "caretip-auth-field-group"}>
      {labelAside ? (
        <div className="caretip-auth-label-row">
          {labelEl}
          {labelAside}
        </div>
      ) : (
        labelEl
      )}
      {children}
    </div>
  );
}
