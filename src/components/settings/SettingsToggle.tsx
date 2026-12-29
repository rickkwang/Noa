interface SettingsToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}

export default function SettingsToggle({ checked, onChange, label }: SettingsToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      // Switch: 36×20 track, 2px transparent border as the inset, 16px white knob with a soft lift.
      className={`relative h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors ${checked ? 'bg-accent' : 'bg-wash-heavy'}`}
    >
      <span className={`block h-4 w-4 rounded-full bg-white shadow-raised transition-transform ${checked ? 'translate-x-4' : 'translate-x-0'}`} />
    </button>
  );
}
