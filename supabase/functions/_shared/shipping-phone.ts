// A recipient phone for the courier. International carriers (FedEx) refuse a
// parcel without one, and we reach the customer on WhatsApp, so the number
// must carry its country code: "+" then at least 7 digits. Same rule as the
// measurements page and the shipping form.
export function isValidShippingPhone(value: string | null | undefined): boolean {
  const v = (value ?? "").trim();
  return /^\+[\d\s().-]{6,30}$/.test(v) && v.replace(/\D/g, "").length >= 7;
}
