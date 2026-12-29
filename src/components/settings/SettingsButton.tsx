import React from 'react';

// One button language for the settings dialog, so sections don't drift in height or disabled opacity.
// `regular` for a setting's own action, `compact` for actions nested in smaller containers.
type SettingsButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'warning';
type SettingsButtonSize = 'regular' | 'compact';

const BASE =
  'inline-flex items-center justify-center font-medium border rounded-lg transition-colors ' +
  'noa-press disabled:opacity-40 disabled:pointer-events-none';

const SIZES: Record<SettingsButtonSize, string> = {
  regular: 'gap-item h-8 px-group text-sm',
  compact: 'gap-bond h-7 px-item text-xs',
};

const VARIANTS: Record<SettingsButtonVariant, string> = {
  primary: 'bg-accent text-white border-transparent hover:opacity-90',
  secondary: 'bg-wash text-ink border-transparent hover:bg-wash-strong',
  // Transparent border (not none) keeps it the same height as its siblings.
  ghost: 'bg-transparent text-ink-solid border-transparent hover:bg-wash hover:text-ink',
  danger: 'bg-transparent text-danger border-danger hover:bg-danger-wash',
  warning: 'bg-warning-fill text-white border-transparent hover:opacity-90',
};

export function settingsButtonClass({
  variant = 'secondary',
  size = 'regular',
  className = '',
}: { variant?: SettingsButtonVariant; size?: SettingsButtonSize; className?: string } = {}): string {
  return `${BASE} ${SIZES[size]} ${VARIANTS[variant]}${className ? ` ${className}` : ''}`;
}

interface SettingsButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: SettingsButtonVariant;
  size?: SettingsButtonSize;
}

export default function SettingsButton({
  variant,
  size,
  className,
  type = 'button',
  ...props
}: SettingsButtonProps) {
  return <button type={type} className={settingsButtonClass({ variant, size, className })} {...props} />;
}
