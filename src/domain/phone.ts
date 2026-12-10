const ARABIC_INDIC = /[\u0660-\u0669]/g;
const EXTENDED_ARABIC_INDIC = /[\u06F0-\u06F9]/g;

/** Convert Arabic-Indic and Persian digits to ASCII 0-9. */
export function normalizeDigits(value: string): string {
  return value
    .replace(ARABIC_INDIC, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(EXTENDED_ARABIC_INDIC, (ch) => String(ch.charCodeAt(0) - 0x06f0));
}

/** Normalize a phone number for `tel:` links, keeping a leading `+` if present. */
export function telPhone(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = normalizeDigits(raw).trim();
  const hasPlus = normalized.startsWith("+");
  const digits = normalized.replace(/\D/g, "");
  if (!digits) return "";
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Normalize a phone number for `https://wa.me/<digits>`.
 *
 * WhatsApp requires international digits with no `+` or `00` prefix.
 * Egyptian local numbers (`010…`, `011…`, `012…`, `015…`, `02…`) get `20`
 * prepended instead of the leading `0`.
 */
export function whatsappPhone(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = normalizeDigits(raw).trim();
  const hasPlus = normalized.startsWith("+");
  let digits = normalized.replace(/\D/g, "");
  if (!digits) return "";

  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (!hasPlus && digits.startsWith("0")) {
    digits = `20${digits.slice(1)}`;
  }

  return digits;
}
