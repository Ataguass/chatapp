const mediaLimits = {
  "image/jpeg": 10, "image/png": 10, "image/webp": 10, "video/mp4": 50,
  "audio/mpeg": 20, "audio/wav": 20, "application/pdf": 25,
} as const;

export const maxRecoverableFile = 10 * 1024 ** 2;

export function mediaSelectionError(file: Pick<File, "type" | "size">, context: "message" | "story") {
  if (!Object.hasOwn(mediaLimits, file.type) || (context === "story" && !/^(image\/|video\/mp4$)/.test(file.type))) {
    return context === "story" ? "Choose a JPEG, PNG or WebP photo or MP4 video." : "Choose a JPEG, PNG, WebP, MP4, MP3, WAV or PDF file.";
  }
  if (!file.size) return "This file is empty.";
  const limit = mediaLimits[file.type as keyof typeof mediaLimits];
  return file.size > limit * 1024 ** 2 ? `This file exceeds the ${limit} MiB limit for its type.` : null;
}

const identifier = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const mediaPath = new RegExp(`^/v1/(?:conversations/${identifier}/attachments/${identifier}|stories/${identifier}/media)$`, "i");

export function privateMediaUrl(path: string) {
  return mediaPath.test(path) ? "/api/backend" + path.slice(3) : null;
}

export type AttachmentFingerprint = { name: string; type: string; size: number; sha256: string };

export async function fingerprintFile(file: File): Promise<AttachmentFingerprint | undefined> {
  if (file.size <= 0 || file.size > maxRecoverableFile) return undefined;
  try {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    return { name: file.name, type: file.type, size: file.size,
      sha256: [...bytes].map(value => value.toString(16).padStart(2, "0")).join("") };
  } catch { return undefined; }
}

export async function matchesAttachment(file: File, previous?: AttachmentFingerprint) {
  if (!previous || previous.name !== file.name || previous.type !== file.type || previous.size !== file.size) return false;
  return (await fingerprintFile(file))?.sha256 === previous.sha256;
}

export function storyCaptionHeader(text: string) {
  const caption = text.trim();
  return /^[\x20-\x7e]*$/.test(caption) ? caption : null;
}

export function formatMediaSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${Math.round(size / 1024)} KB`;
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
}
