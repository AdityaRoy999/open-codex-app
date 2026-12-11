import { File } from 'expo-file-system';
export async function attachmentBase64(uri: string) {
  const file = new File(uri);
  if (file.size > 20 * 1024 * 1024) throw new Error('Choose an attachment smaller than 20 MB.');
  return file.base64();
}
