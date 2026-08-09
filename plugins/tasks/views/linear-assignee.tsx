import { useState } from "react";
import type { Task } from "../shared/contract.js";
import { cn } from "@bb/shared-ui/lib/utils";

type Assignee = NonNullable<NonNullable<Task["linearSource"]>["assignee"]>;

/** Only permit remote HTTPS images. The contract validates URL syntax, while
 * this UI boundary deliberately rejects credentials and non-HTTPS schemes. */
export function safeLinearAvatarUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function LinearAssignee({
  assignee,
  compact = false,
  className,
}: {
  assignee: Assignee | null;
  compact?: boolean;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (assignee === null)
    return <span className={cn("text-muted-foreground", className)}>Unassigned</span>;
  const avatarUrl = safeLinearAvatarUrl(assignee.avatarUrl);
  const showImage = avatarUrl !== null && avatarUrl !== failedUrl;
  const label = assignee.displayName || assignee.name;
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)} title={label}>
      <span className="relative flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full bg-secondary text-2xs font-medium text-muted-foreground">
        {showImage ? (
          <img
            src={avatarUrl}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            className="absolute inset-0 size-full object-cover"
            onError={() => setFailedUrl(avatarUrl)}
          />
        ) : (
          <span aria-hidden>{assignee.initials || label.slice(0, 2)}</span>
        )}
      </span>
      <span className={cn("truncate", compact && "sr-only @xl:not-sr-only")}>{label}</span>
    </span>
  );
}
