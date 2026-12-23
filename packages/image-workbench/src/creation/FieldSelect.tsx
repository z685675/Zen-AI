import { useTranslation } from 'react-i18next'

export function FieldSelect({
  label,
  value,
  options,
  onChange,
  disabled,
  className = 'field'
}: {
  label: string
  value: string
  options: Array<{ value: string; label: string }>
  onChange: (value: string) => void
  disabled?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const unavailable = value && !options.some((option) => option.value === value)
  return (
    <label className={className}>
      <span>{label}</span>
      <select
        aria-label={label}
        value={value}
        disabled={disabled || !options.length}
        onChange={(event) => onChange(event.target.value)}>
        {unavailable && (
          <option value={value} disabled>
            {t('unsupportedValue', { value })}
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  )
}
