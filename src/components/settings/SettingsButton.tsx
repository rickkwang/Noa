import React from 'react';

// One button language for the settings dialog, so sections don't drift in height or disabled opacity.
// `regular` for a setting's own action, `compact` for actions nested in smaller containers.
type SettingsButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'warning';
type SettingsButtonSize = 'regular' | 'compact';

const BASE =
  'inline-flex items-center justify-center font-medium border rounded-lg transition-colors ' +
  'noa-press disabled:opacity-60 disabled:pointer-events-none';

const SIZES: Record<SettingsButtonSize, string> = {
  regular: 'gap-2 h-8 px-3.5 text-sm',
  compact: 'gap-1.5 h-7 px-2.5 text-xs',
};

const VARIANTS: Record<SettingsButtonVariant, string> = {
  primary: 'bg-[var(--accent-color,#CC7D5E)] text-white border-transparent hover:opacity-90',
  secondary: 'bg-[var(--settings-field-bg)] text-[var(--text-primary,#2D2D2B)] border-transparent hover:bg-[var(--settings-fill-active)]',
  // Transparent border (not none) keeps it the same height as its siblings.
  ghost: 'bg-transparent text-[var(--settings-text-secondary)] border-transparent hover:bg-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_5%,transparent)] hover:text-[var(--text-primary,#2D2D2B)]',
  danger: 'bg-transparent text-[#C24444] border-[#C24444] hover:bg-[#C24444]/10',
  warning: 'bg-[#EC9A3C] text-white border-transparent hover:opacity-90',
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
