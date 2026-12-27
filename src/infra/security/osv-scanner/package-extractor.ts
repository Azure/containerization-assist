// Extract packages from Docker image filesystems (Maven, Debian, Alpine)

import type { Logger } from 'pino';
import type Dockerode from 'dockerode';
import type { IncomingHttpHeaders } from 'node:http';
import { extractErrorMessage } from '@/lib/errors';
import { Success, type Result } from '@/types';
import { ScannerErrors } from '../scanner-common';
import type { ExtractedPackage } from './maven/types';
import { parseMavenPackages } from './maven/pom-parser';
import { parseDebianPackages } from './debian/dpkg-parser';
import { parseAlpinePackages } from './alpine/apk-parser';
import { parseTarStream } from './tar-utils';

const MAVEN_MANIFEST_PATHS = [
  '/pom.xml',
  '/app/pom.xml',
  '/usr/src/app/pom.xml',
  '/workspace/pom.xml',
  '/home/app/pom.xml',
];

const DEBIAN_STATUS_PATH = '/var/lib/dpkg/status';
const OS_RELEASE_PATH = '/etc/os-release';
const VENDOR_OS_RELEASE_PATH = '/usr/lib/os-release';
const ALPINE_INSTALLED_PATH = '/lib/apk/db/installed';
const ALPINE_RELEASE_PATH = '/etc/alpine-release';

const MAX_ARCHIVE_SIZE_BYTES = 20 * 1024 * 1024;

function isArchiveNotFound(error: unknown): boolean {
  return error instanceof Error && 'statusCode' in error && error.statusCode === 404;
}

/**
 * Read the distribution ID and version without treating ID_LIKE as an advisory ecosystem.
 */
async function detectOSRelease(
  container: Dockerode.Container,
  releasePath: string,
  logger: Logger,
): Promise<{ id?: string; version?: string } | null> {
  try {
    const stream: NodeJS.ReadableStream & { headers?: IncomingHttpHeaders } =
      await container.getArchive({ path: releasePath });
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }

    const buffer = Buffer.concat(chunks);
    const content = await parseTarStream(buffer, releasePath);
    if (content === null) return null;

    // Docker archives symlinks; its stat header identifies the resolved target.
    if (content === '' && releasePath === OS_RELEASE_PATH) {
      const statHeader = stream.headers?.['x-docker-container-path-stat'];
      if (typeof statHeader === 'string') {
        const stat: unknown = JSON.parse(Buffer.from(statHeader, 'base64').toString('utf-8'));
        if (
          stat &&
          typeof stat === 'object' &&
          'linkTarget' in stat &&
          stat.linkTarget === VENDOR_OS_RELEASE_PATH
        ) {
          return (await detectOSRelease(container, VENDOR_OS_RELEASE_PATH, logger)) ?? {};
        }
      }
    }

    const release: { id?: string; version?: string } = {};
    for (const line of content.split('\n')) {
      const match = line.trim().match(/^(ID|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([^\s"']*))$/);
      if (!match) continue;
      const value = match[2] ?? match[3] ?? match[4];
      if (value !== undefined) {
        if (match[1] === 'ID') release.id = value;
        else release.version = value;
      }
    }

    return release;
  } catch (error) {
    if (!isArchiveNotFound(error)) throw error;
    logger.debug({ error, path: releasePath }, 'Could not detect OS release');
    return null;
  }
}

/**
 * Helper to detect Alpine release version from /etc/alpine-release
 */
async function detectAlpineRelease(
  container: Dockerode.Container,
  logger: Logger,
): Promise<string | null> {
  try {
    const stream = await container.getArchive({ path: ALPINE_RELEASE_PATH });
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }

    const buffer = Buffer.concat(chunks);
    const content = await parseTarStream(buffer, ALPINE_RELEASE_PATH);
    if (!content) return null;

    // /etc/alpine-release contains version like "3.18.4"
    // Extract major.minor (e.g., "3.18")
    const versionMatch = content.trim().match(/^(\d+\.\d+)/);
    if (versionMatch?.[1]) {
      return versionMatch[1];
    }

    return null;
  } catch (error) {
    if (!isArchiveNotFound(error)) throw error;
    logger.debug({ error }, 'Could not detect Alpine release');
    return null;
  }
}

export async function extractPackagesFromImage(
  docker: Dockerode,
  imageId: string,
  logger: Logger,
): Promise<Result<ExtractedPackage[]>> {
  const packages: ExtractedPackage[] = [];

  try {
    const image = docker.getImage(imageId);
    const inspectData = await image.inspect();

    logger.debug({ imageId, layers: inspectData.RootFS?.Layers?.length }, 'Inspecting image');

    const container = await docker.createContainer({
      Image: imageId,
      AttachStdout: false,
      AttachStderr: false,
    });

    try {
      const osRelease =
        (await detectOSRelease(container, OS_RELEASE_PATH, logger)) ??
        (await detectOSRelease(container, VENDOR_OS_RELEASE_PATH, logger));
      if (osRelease && !osRelease.id) {
        return ScannerErrors.coverageUnavailable('OSV', imageId, 'OS release metadata has no ID');
      }
      if (osRelease?.id && osRelease.id !== 'debian' && osRelease.id !== 'alpine') {
        return ScannerErrors.coverageUnavailable(
          'OSV',
          imageId,
          `OS packages for ${osRelease.id} ${osRelease.version ?? '(unknown release)'} are not supported by this OSV scanner integration`,
        );
      }
      logger.debug({ osRelease }, 'Detected OS release');

      const alpineRelease =
        (await detectAlpineRelease(container, logger)) ??
        (osRelease?.id === 'alpine' ? osRelease.version?.match(/^(\d+\.\d+)/)?.[1] : null);
      if (alpineRelease) {
        logger.debug({ release: alpineRelease }, 'Detected Alpine release');
      }

      // A dpkg database alone does not establish that the distribution is Debian.
      try {
        const stream = await container.getArchive({ path: DEBIAN_STATUS_PATH });
        const chunks: Buffer[] = [];
        let totalSize = 0;

        for await (const chunk of stream) {
          const chunkBuffer = chunk as Buffer;
          totalSize += chunkBuffer.length;

          if (totalSize > MAX_ARCHIVE_SIZE_BYTES) {
            logger.warn(
              { path: DEBIAN_STATUS_PATH, size: totalSize },
              'Archive exceeds size limit',
            );
            for await (const _ of stream) {
              // Drain stream
            }
            break;
          }

          chunks.push(chunkBuffer);
        }

        if (osRelease?.id !== 'debian') {
          return ScannerErrors.coverageUnavailable(
            'OSV',
            imageId,
            'Cannot map dpkg packages to Debian without ID=debian in OS release metadata',
          );
        }
        const debianRelease = osRelease.version?.trim();
        if (!debianRelease) {
          return ScannerErrors.coverageUnavailable(
            'OSV',
            imageId,
            'Cannot map dpkg packages to a Debian release without a non-empty VERSION_ID in OS release metadata',
          );
        }

        if (totalSize <= MAX_ARCHIVE_SIZE_BYTES) {
          const buffer = Buffer.concat(chunks);
          const extracted = await parseDebianPackages(
            buffer,
            DEBIAN_STATUS_PATH,
            logger,
            debianRelease,
          );
          packages.push(...extracted);
          logger.info({ count: extracted.length }, 'Extracted Debian packages');
        }
      } catch (error) {
        if (!isArchiveNotFound(error)) throw error;
        logger.debug({ path: DEBIAN_STATUS_PATH }, 'Debian status file not found');
      }
      if (osRelease?.id === 'debian' && packages.length === 0) {
        return ScannerErrors.coverageUnavailable(
          'OSV',
          imageId,
          'No Debian packages could be extracted from /var/lib/dpkg/status',
        );
      }

      // Extract Alpine packages (try regardless of release detection)
      try {
        const stream = await container.getArchive({ path: ALPINE_INSTALLED_PATH });
        const chunks: Buffer[] = [];
        let totalSize = 0;

        for await (const chunk of stream) {
          const chunkBuffer = chunk as Buffer;
          totalSize += chunkBuffer.length;

          if (totalSize > MAX_ARCHIVE_SIZE_BYTES) {
            logger.warn(
              { path: ALPINE_INSTALLED_PATH, size: totalSize },
              'Archive exceeds size limit',
            );
            for await (const _ of stream) {
              // Drain stream
            }
            break;
          }

          chunks.push(chunkBuffer);
        }

        if ((osRelease?.id && osRelease.id !== 'alpine') || !alpineRelease) {
          return ScannerErrors.coverageUnavailable(
            'OSV',
            imageId,
            'Cannot map APK packages to a known Alpine release',
          );
        }

        if (totalSize <= MAX_ARCHIVE_SIZE_BYTES) {
          const buffer = Buffer.concat(chunks);
          const extracted = await parseAlpinePackages(
            buffer,
            ALPINE_INSTALLED_PATH,
            logger,
            alpineRelease,
          );
          packages.push(...extracted);
          logger.info({ count: extracted.length }, 'Extracted Alpine packages');
        }
      } catch (error) {
        if (!isArchiveNotFound(error)) throw error;
        logger.debug({ path: ALPINE_INSTALLED_PATH }, 'Alpine installed file not found');
      }
      if (
        (osRelease?.id === 'alpine' || alpineRelease) &&
        !packages.some((pkg) => pkg.ecosystem.startsWith('Alpine:'))
      ) {
        return ScannerErrors.coverageUnavailable(
          'OSV',
          imageId,
          'No Alpine packages could be extracted from /lib/apk/db/installed',
        );
      }

      // Extract Maven packages
      for (const manifestPath of MAVEN_MANIFEST_PATHS) {
        try {
          const stream = await container.getArchive({ path: manifestPath });
          const chunks: Buffer[] = [];
          let totalSize = 0;

          for await (const chunk of stream) {
            const chunkBuffer = chunk as Buffer;
            totalSize += chunkBuffer.length;

            if (totalSize > MAX_ARCHIVE_SIZE_BYTES) {
              logger.warn({ path: manifestPath, size: totalSize }, 'Archive exceeds size limit');
              for await (const _ of stream) {
                // Drain stream
              }
              break;
            }

            chunks.push(chunkBuffer);
          }

          if (totalSize <= MAX_ARCHIVE_SIZE_BYTES) {
            const buffer = Buffer.concat(chunks);
            const extracted = await parseMavenPackages(buffer, manifestPath, logger);
            packages.push(...extracted);
          }
        } catch {
          logger.debug({ path: manifestPath }, 'pom.xml not found');
        }
      }
    } finally {
      try {
        await container.remove();
      } catch (cleanupErr) {
        logger.warn({ error: extractErrorMessage(cleanupErr) }, 'Failed to cleanup container');
      }
    }

    logger.info({ packageCount: packages.length }, 'Extracted all packages');
    return Success(packages);
  } catch (error) {
    logger.error({ error: extractErrorMessage(error) }, 'Failed to inspect image');
    throw error;
  }
}
