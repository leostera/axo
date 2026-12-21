/** A label as a service name: lowercase letters, digits and `_`, not starting with a digit. */
export function serviceName(label: string): string {
  const name = label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
  if (!name) return "mac";
  return /^[0-9]/.test(name) ? `mac_${name}` : name;
}
