export async function attachmentBase64(uri: string): Promise<string> {
  const response = await fetch(uri);
  if (!response.ok) throw new Error('Could not read the selected attachment.');
  const blob = await response.blob();
  if (blob.size > 20 * 1024 * 1024) throw new Error('Choose an attachment smaller than 20 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected attachment.'));
    reader.onload = () => resolve(String(reader.result).split(',').slice(1).join(','));
    reader.readAsDataURL(blob);
  });
}
