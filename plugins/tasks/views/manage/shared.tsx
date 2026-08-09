import { Icon } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  COLOR_PALETTE,
  DEFAULT_COLOR,
  PROJECT_PREFIX_PATTERN,
  derivePrefix,
} from "../../shared/project-metadata.js";

export { COLOR_PALETTE, DEFAULT_COLOR, PROJECT_PREFIX_PATTERN, derivePrefix };

/** Friendly copy for raw RPC failures (the store surfaces SQLite messages). */
export function describeCreateProjectError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("UNIQUE") && message.includes("prefix")) {
    return "That prefix is already used by another project.";
  }
  return message;
}

export function ColorSwatchPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (color: string) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Color"
      className="flex flex-wrap gap-1.5"
    >
      {COLOR_PALETTE.map((swatch) => (
        <button
          key={swatch.value}
          type="button"
          role="radio"
          aria-checked={value === swatch.value}
          aria-label={swatch.label}
          title={swatch.label}
          onClick={() => onChange(swatch.value)}
          className={cn(
            "size-5 rounded-md",
            value === swatch.value &&
              "ring-2 ring-ring ring-offset-2 ring-offset-background",
          )}
          style={{ backgroundColor: swatch.value }}
        />
      ))}
    </div>
  );
}

/** Compact labeled checkbox (no checkbox component is vendored yet). */
export function CheckboxField({
  checked,
  onCheckedChange,
  label,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground"
    >
      <span
        className={cn(
          "flex size-3.5 items-center justify-center rounded-sm border",
          checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-input",
        )}
      >
        {checked ? <Icon name="Check" className="size-3" /> : null}
      </span>
      {label}
    </button>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
