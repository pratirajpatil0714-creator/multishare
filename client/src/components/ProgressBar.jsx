/** Accessible progress bar. Meaning is carried by text, never by colour alone. */
export default function ProgressBar({ value = 0, label, tone = 'accent', indeterminate = false }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div
      className={`bar bar-${tone}${indeterminate ? ' bar-ind' : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : pct}
    >
      <div className="bar-fill" style={{ width: indeterminate ? '40%' : `${pct}%` }} />
    </div>
  );
}
