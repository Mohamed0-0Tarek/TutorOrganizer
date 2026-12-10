import { describe, expect, it } from "vitest";
import { normalizeDigits, telPhone, whatsappPhone } from "@/domain/phone";

describe("phone normalization", () => {
  it("converts Arabic-Indic and Persian digits to ASCII", () => {
    expect(normalizeDigits("٠١٠٠ ١٢٣ ٤٥٦٧")).toBe("0100 123 4567");
    expect(normalizeDigits("۰۱۲۳۴۵۶۷۸۹")).toBe("0123456789");
  });

  it("formats Egyptian local and prefixed numbers for wa.me", () => {
    expect(whatsappPhone("01001234567")).toBe("201001234567");
    expect(whatsappPhone("٠١١-٢٣٤٥-٦٧٨٩")).toBe("201123456789");
    expect(whatsappPhone("(012) 345 6789")).toBe("20123456789");
    expect(whatsappPhone("+20 155 123 4567")).toBe("201551234567");
    expect(whatsappPhone("0020 100 123 4567")).toBe("201001234567");
    expect(whatsappPhone("00٢٠ ١٠٠ ١٢٣ ٤٥٦٧")).toBe("201001234567");
  });

  it("preserves non-Egyptian international numbers for wa.me", () => {
    expect(whatsappPhone("+44 7700 900123")).toBe("447700900123");
    expect(whatsappPhone("0044 7700 900123")).toBe("447700900123");
  });

  it("handles empty or non-digit phone strings safely", () => {
    expect(whatsappPhone(undefined)).toBe("");
    expect(whatsappPhone("   ")).toBe("");
    expect(telPhone(undefined)).toBe("");
    expect(telPhone("+20 (100) 123-4567")).toBe("+201001234567");
    expect(telPhone("٠١٠٠ ١٢٣ ٤٥٦٧")).toBe("01001234567");
  });
});
