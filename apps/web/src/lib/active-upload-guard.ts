/**
 * Tracks whether a client-side video upload is actively running in this tab so
 * navigation links, sign-out buttons, and other destructive in-app actions can
 * warn the user before cancelling the upload.
 */

let activeUploadCount = 0;

export function beginActiveUpload(): () => void {
  activeUploadCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeUploadCount = Math.max(0, activeUploadCount - 1);
  };
}

export function isActiveUploadInProgress(): boolean {
  return activeUploadCount > 0;
}

export function confirmCancelActiveUpload(actionDescription: string): boolean {
  if (!isActiveUploadInProgress()) return true;
  if (typeof window === "undefined") return true;
  return window.confirm(
    `Your video is still uploading. ${actionDescription} will pause the upload before it finishes. Continue anyway?`,
  );
}

export const DURING_UPLOAD_NOTICE =
  "Keep this tab open and your device on and connected until the upload finishes.";

export const DURING_UPLOAD_MOBILE_NOTICE =
  "Keep your screen on and stay in this app while uploading.";

export const UPLOAD_COMPLETE_QUEUED_NOTICE =
  "Upload complete. You can close this page; we'll keep processing your video.";
