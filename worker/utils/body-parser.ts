export async function readJsonBody<T>(request: Request, maxSize: number): Promise<T> {
  if (!request.body) {
    throw new Error('Empty body');
  }

  const reader = request.body.getReader();
  let receivedLength = 0;
  const chunks: Uint8Array[] = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      receivedLength += value.length;
      if (receivedLength > maxSize) {
        // Cancel the stream reading safely to prevent further data processing
        reader.cancel('Payload too large');
        throw new Error('Payload too large');
      }
      chunks.push(value);
    }
  }

  const allChunks = new Uint8Array(receivedLength);
  let position = 0;
  for (const chunk of chunks) {
    allChunks.set(chunk, position);
    position += chunk.length;
  }

  const text = new TextDecoder('utf-8').decode(allChunks);
  return JSON.parse(text) as T;
}
