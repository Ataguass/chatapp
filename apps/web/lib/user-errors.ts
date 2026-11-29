export function authError(code: string) {
  const messages: Record<string, string> = {
    invalid_credentials: "That username and password don't match.",
    username_taken: "That username is already taken.",
    auth_rate_limited: "Too many attempts. Wait a few minutes and try again.",
    auth_temporarily_unavailable: "Sign-in is temporarily unavailable. Try again shortly.",
    invalid_username: "Use 3–32 letters, numbers, or underscores.",
    invalid_password: "Choose a password with at least 12 characters.",
    invalid_display_name: "Enter a display name of up to 100 characters.",
    conversation_closed: "This chat is read-only because the other account was deleted.",
    conversation_access_denied: "You no longer have access to this conversation.",
    messaging_blocked: "Messaging is unavailable in this chat.",
    reply_target_not_found: "That message is no longer available. Cancel the reply and try again.",
    attachment_too_large: "This file exceeds the upload limit for its type.",
    media_quota_exceeded: "This account has reached its media storage limit.",
    unsupported_media_type: "Choose an image, MP4 video, MP3/WAV audio file, or PDF.",
    media_signature_mismatch: "The file contents don't match the selected file type.",
    service_unavailable: "The chat service is unavailable right now.",
  };
  return messages[code] ?? "We couldn't complete that request. Check your details and try again.";
}
