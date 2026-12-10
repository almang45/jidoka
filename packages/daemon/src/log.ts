export type LogLevel = "debug" | "info" | "warn" | "error";

/** One JSON object per line on stderr so supervisors and log shippers can parse daemon output. */
export function logEvent(
  level: LogLevel,
  component: string,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, component, event, ...fields })}\n`
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function errorCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}
