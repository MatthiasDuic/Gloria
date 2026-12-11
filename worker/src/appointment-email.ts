const APPOINTMENT_EMAIL_PATTERN = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])(?![\p{L}\p{N}-]|\.[\p{L}\p{N}-])/iu;

export function isAppointmentEmailDeclined(text: string): boolean {
  return /^(?:nein|ne|nö|no|lieber nicht|möchte ich nicht|will ich nicht|keine e-?mail|ohne e-?mail)(?=$|[\s.,!?])/i.test(text.trim())
    || /\b(?:möchte|moechte|will)\s+ich\s+keine?\s+e-?mail\b/i.test(text)
    || /\bkeine\s+e-?mail-adresse\b/i.test(text)
    || /(?:^|\s)(?:überspringen|ueberspringen)\b/i.test(text);
}

export function extractAppointmentEmail(text: string): string | undefined {
  text = text.normalize("NFC");
  const direct = text.match(APPOINTMENT_EMAIL_PATTERN);
  if (direct) return direct[0].toLowerCase();

  const spoken = text.toLowerCase()
    .replace(/\s*\b(klammeraffe|at|aett?)\b\s*/g, "@")
    .replace(/\s*\b(punkt|dot)\b\s*/g, ".")
    .replace(/\s*\b(bindestrich|minus|dash)\b\s*/g, "-")
    .replace(/\s*\b(unterstrich|underscore)\b\s*/g, "_")
    .replace(/[<>()[\],;:"']/g, " ")
    .replace(/\s+([@._+-])\s+/g, "$1")
    .replace(/\s*@\s*/g, "@")
    .replace(/\b(?:[a-z0-9]\s+)+[a-z0-9]\b/g, (letters) => letters.replace(/\s+/g, ""));
  return spoken.match(APPOINTMENT_EMAIL_PATTERN)?.[0];
}
