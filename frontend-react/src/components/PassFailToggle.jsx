import { Check, Minus, X } from 'lucide-react';

const OPTIONS = [
  { value: 'pass', label: 'Pass', Icon: Check, on: 'border-emerald-500 bg-emerald-600/25 text-emerald-200' },
  { value: 'fail', label: 'Fail', Icon: X, on: 'border-red-500 bg-red-600/25 text-red-200' },
  { value: 'na', label: 'N/A', Icon: Minus, on: 'border-gray-400 bg-gray-500/25 text-gray-100' },
];

/**
 * Large three-way Pass / Fail / N/A buttons for checklist items. One tap with
 * a glove instead of opening a dropdown. Tapping the selected option again
 * clears it back to "not answered".
 */
export default function PassFailToggle({ value, onChange, disabled = false, labelledBy }) {
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid grid-cols-3 gap-2">
      {OPTIONS.map(({ value: option, label, Icon, on }) => {
        const selected = value === option;
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(selected ? '' : option)}
            className={`inline-flex min-h-12 items-center justify-center gap-1.5 rounded-lg border-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
              selected
                ? on
                : 'border-[var(--border-strong)] bg-[var(--surface-inset)] text-gray-300 hover:border-gray-400'
            }`}
          >
            <Icon className="h-4 w-4" aria-hidden />
            {label}
          </button>
        );
      })}
    </div>
  );
}
