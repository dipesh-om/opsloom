import { CheckCircle2Icon, ClockIcon, MinusCircleIcon, TriangleAlertIcon, XCircleIcon } from "lucide-react";

/** Post-action result text colour by status: role tokens only. */
export const RESULT_STYLE = { passed: "text-success-foreground", failed: "text-danger-foreground", warned: "text-warning-foreground", skipped: "text-muted-foreground", queued: "text-muted-foreground" } as const;

/** Icon by status, so the result never relies on colour alone. */
export const RESULT_ICON = { passed: CheckCircle2Icon, failed: XCircleIcon, warned: TriangleAlertIcon, skipped: MinusCircleIcon, queued: ClockIcon } as const;
