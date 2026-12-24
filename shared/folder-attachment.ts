export const folderAttachmentMaxFiles = 200;
export const folderAttachmentMaxBytes = 25 * 1024 * 1024;
export const folderManifestMaxBytes = 256 * 1024;
export const folderBundleMaxBytes = folderAttachmentMaxBytes + folderManifestMaxBytes + 4;
export type FolderEntry = { path: string; size: number };
