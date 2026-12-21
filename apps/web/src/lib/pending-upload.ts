let pendingUploadFile: File | null = null;

export function setPendingUploadFile(file: File | null): void {
  pendingUploadFile = file;
}

export function consumePendingUploadFile(): File | null {
  const file = pendingUploadFile;
  pendingUploadFile = null;
  return file;
}
