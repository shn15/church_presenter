let pendingLaunchFile: File | null = null;

export function setPendingLaunchFile(file: File | null): void {
  pendingLaunchFile = file;
}

export function consumePendingLaunchFile(): File | null {
  const file = pendingLaunchFile;
  pendingLaunchFile = null;
  return file;
}
