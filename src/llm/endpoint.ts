// The Anthropic SDK appends /v1/messages itself. Accept either spelling of
// the base URL in saved settings and use the same root for probes and runs.
export function providerRoot(baseUrl: string, protocol?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return protocol === "anthropic" ? base.replace(/\/v1$/, "") : base;
}
