/**
 * Utility functions for parsing tar streams from Docker containers
 */

import * as tar from 'tar';

/**
 * Parse a tar buffer and extract the content of a specific file
 *
 * @param tarBuffer Buffer containing tar archive data
 * @param targetPath Path to the file to extract (e.g., 'var/lib/dpkg/status')
 * @returns File content as string, or null if not found
 */
export async function parseTarStream(
  tarBuffer: Buffer,
  targetPath: string,
): Promise<string | null> {
  const normalizedPath = targetPath.startsWith('/') ? targetPath.substring(1) : targetPath;
  const basename = targetPath.split('/').pop() || targetPath;
  let content: string | null = null;

  // tar 8 awaits onEntry and skips unread bodies automatically. It is not a
  // Node Writable stream, and entries no longer expose on()/resume().
  await tar.list({
    input: tarBuffer,
    onEntry: async (entry) => {
      if (content !== null || entry.path.includes('..')) return;
      if (entry.path === normalizedPath || entry.path === targetPath || entry.path === basename) {
        content = Buffer.from(await entry.bytes()).toString('utf-8');
      }
    },
  });
  return content;
}
