/**
 * Unit tests for analyze-repo tool (deterministic version)
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { ToolContext } from '@/mcp/context';

// Mock the validation library to bypass path validation in tests
jest.mock('@/lib/validation', () => ({
  validatePath: jest.fn().mockImplementation(async (pathStr: string, options: any) => {
    // Always return success with the path for tests
    return { ok: true, value: pathStr };
  }),
  validateImageName: jest.fn().mockImplementation((name: string) => ({ ok: true, value: name })),
  validateK8sName: jest.fn().mockImplementation((name: string) => ({ ok: true, value: name })),
  validateNamespace: jest.fn().mockImplementation((ns: string) => ({ ok: true, value: ns })),
}));

// Mock dependencies - fs/promises
jest.mock('node:fs/promises', () => ({
  stat: jest.fn(),
  readdir: jest.fn(),
  readFile: jest.fn(),
}));

// Mock node:fs to support 'import { promises as fs } from node:fs'
jest.mock('node:fs', () => ({
  promises: {
    stat: jest.fn(),
    readdir: jest.fn(),
    readFile: jest.fn(),
  },
}));

// Import the mocked fs after setting up the mock
import { promises as fs } from 'node:fs';
import analyzeTool from '@/tools/analyze-repo/tool';
import {
  parsePackageJson,
  parsePomXml,
  parseGradle,
  parsePythonConfig,
  parseCargoToml,
  parseCsProj,
  parseGoMod,
} from '@/tools/analyze-repo/parsers';

describe('repository parser error causes', () => {
  it.each([
    ['package.json', parsePackageJson],
    ['pom.xml', parsePomXml],
    ['build.gradle', parseGradle],
    ['requirements.txt', parsePythonConfig],
    ['Cargo.toml', parseCargoToml],
    ['app.csproj', parseCsProj],
    ['go.mod', parseGoMod],
  ] as const)('preserves the original error when reading %s fails', async (fileName, parse) => {
    const cause = new Error('Permission denied');
    jest.mocked(fs.readFile).mockRejectedValueOnce(cause);

    await expect(parse(fileName)).rejects.toMatchObject({
      message: expect.stringContaining('Failed to parse'),
      cause,
    });
  });
});

describe('Maven deployment artifacts', () => {
  it.each([
    ['<packaging>war</packaging><build><finalName>orders</finalName></build>', 'orders.war', 'war'],
    ['<packaging>war</packaging>', 'orders-1.0.war', 'war'],
    ['', 'orders-1.0.jar', 'jar'],
    ['<build><finalName>service</finalName></build>', 'service.jar', 'jar'],
    [
      `<packaging>war</packaging><build><plugins><plugin><artifactId>maven-war-plugin</artifactId>
        <configuration><classifier>global</classifier></configuration>
        <executions><execution><id>default-war</id><configuration><classifier>web</classifier></configuration></execution></executions>
      </plugin></plugins></build>`,
      'orders-1.0-web.war',
      'war',
    ],
    ['<packaging>pom</packaging><modules><module>web</module></modules>', undefined, 'pom'],
    [
      '<packaging>war</packaging><build><finalName>${release.name}</finalName></build>',
      undefined,
      'war',
    ],
  ])('respects packaging and finalName: %s', async (settings, entryPoint, packaging) => {
    jest
      .mocked(fs.readFile)
      .mockResolvedValueOnce(
        `<project><artifactId>orders</artifactId><version>1.0</version>${settings}</project>`,
      );

    const parsed = await parsePomXml('/test/pom.xml');

    expect(parsed.entryPoint).toBe(entryPoint);
    expect(parsed.packaging).toBe(packaging);
  });

  it('uses the declared parent version and project coordinates in finalName', async () => {
    jest.mocked(fs.readFile).mockResolvedValueOnce(`
      <project>
        <parent><artifactId>parent</artifactId><version>2.0</version></parent>
        <artifactId>orders</artifactId><packaging>war</packaging>
        <properties><maven.compiler.release>8</maven.compiler.release></properties>
        <build><finalName>\${project.artifactId}-\${project.version}</finalName></build>
      </project>`);

    await expect(parsePomXml('/test/pom.xml')).resolves.toMatchObject({
      packaging: 'war',
      entryPoint: 'orders-2.0.war',
      languageVersion: '8',
    });
  });

  it.each([
    ['<target.java>${jdk}</target.java><jdk>17</jdk>', '17'],
    ['', '11'],
    ['<target.java>${maven.compiler.release}</target.java>', '11'],
  ])(
    'resolves a local compiler release or uses a literal fallback: %s',
    async (properties, expected) => {
      jest.mocked(fs.readFile).mockResolvedValueOnce(`<project><properties>
      <maven.compiler.release>\${target.java}</maven.compiler.release>
      <maven.compiler.source>11</maven.compiler.source>${properties}</properties></project>`);
      expect((await parsePomXml('/test/pom.xml')).languageVersion).toBe(expected);
    },
  );

  it('omits Java version when all compiler properties are unresolved', async () => {
    jest
      .mocked(fs.readFile)
      .mockResolvedValueOnce(
        '<project><properties><java.version>${parent.jdk}</java.version></properties></project>',
      );
    expect((await parsePomXml('/test/pom.xml')).languageVersion).toBeUndefined();
  });

  it.each([
    ['web', '', '', '', 'web'],
    ['web', '', 'local', '', 'local'],
    ['web', 'managed-execution', 'local', '', 'managed-execution'],
    ['web', 'managed-execution', 'local', 'local-execution', 'local-execution'],
  ])(
    'merges managed WAR classifier and default-war execution (%s, %s, %s, %s)',
    async (managed, managedExec, local, localExec, expected) => {
      const plugins = (
        classifier: string,
        execution: string,
      ) => `<plugins><plugin><artifactId>maven-war-plugin</artifactId>
      <configuration><classifier>${classifier}</classifier></configuration>
      ${execution ? `<executions><execution><id>default-war</id><configuration><classifier>${execution}</classifier></configuration></execution></executions>` : ''}
      </plugin></plugins>`;
      jest.mocked(fs.readFile)
        .mockResolvedValueOnce(`<project><artifactId>orders</artifactId><version>1.0</version><packaging>war</packaging>
      <build><pluginManagement>${plugins(managed, managedExec)}</pluginManagement>${local ? plugins(local, localExec) : ''}</build></project>`);
      expect((await parsePomXml('/test/pom.xml')).entryPoint).toBe(`orders-1.0-${expected}.war`);
    },
  );
});

describe('analyze-repo tool (v4.0.0 - deterministic)', () => {
  let mockContext: ToolContext;

  beforeEach(() => {
    jest.clearAllMocks();

    mockContext = {
      logger: {
        info: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
      },
    } as unknown as ToolContext;
  });

  describe('Deterministic parsing', () => {
    it('should parse Node.js project with package.json', async () => {
      // Mock filesystem operations for both node:fs and node:fs/promises
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
            { name: 'src', isDirectory: () => true, isFile: () => false },
            { name: 'README.md', isDirectory: () => false, isFile: () => true },
          ]);
        }
        if (dirPath.includes('/test/repo/src')) {
          return Promise.resolve([
            { name: 'index.js', isDirectory: () => false, isFile: () => true },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('package.json')) {
          return Promise.resolve(
            JSON.stringify({
              name: 'test-app',
              version: '1.0.0',
              dependencies: { express: '^4.18.0' },
              scripts: { start: 'node index.js' },
              engines: { node: '18.x' },
            }),
          );
        }
        return Promise.reject(new Error('File not found'));
      });

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.modules).toHaveLength(1);
        expect(result.value.modules?.[0].name).toBe('repo');
        expect(result.value.modules?.[0].frameworks?.[0]?.name).toBe('express');
        expect(result.value.modules?.[0].buildSystems?.[0]?.languageVersion).toBe('18.x');
        expect(result.value.modules?.[0].ports).toContain(3000);
        expect(result.value.modules?.[0].buildSystems?.[0]?.type).toBe('npm');
        expect(result.value.isMonorepo).toBe(false);
      }
    });

    it('should parse Java Maven project with pom.xml', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'pom.xml', isDirectory: () => false, isFile: () => true },
            { name: 'src', isDirectory: () => true, isFile: () => false },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('pom.xml')) {
          return Promise.resolve(`<?xml version="1.0"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <artifactId>test-service</artifactId>
  <version>1.0.0</version>
  <properties>
    <java.version>17</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
  </dependencies>
</project>`);
        }
        return Promise.reject(new Error('File not found'));
      });

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.modules).toHaveLength(1);
        expect(result.value.modules?.[0].language).toBe('java');
        expect(result.value.modules?.[0].frameworks?.[0]?.name).toBe('spring-boot');
        expect(result.value.modules?.[0].buildSystems?.[0]?.languageVersion).toBe('17');
        expect(result.value.modules?.[0].ports).toContain(8080);
        expect(result.value.modules?.[0].buildSystems?.[0]?.type).toBe('maven');
        expect(result.value.modules?.[0].packaging).toBe('jar');
        expect(result.value.modules?.[0].entryPoint).toBe('test-service-1.0.0.jar');
      }
    });

    it('should detect monorepo with multiple config files', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'api', isDirectory: () => true, isFile: () => false },
            { name: 'worker', isDirectory: () => true, isFile: () => false },
          ]);
        }
        if (dirPath.includes('/test/repo/api')) {
          return Promise.resolve([
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
            { name: 'src', isDirectory: () => true, isFile: () => false },
          ]);
        }
        if (dirPath.includes('/test/repo/worker')) {
          return Promise.resolve([
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
            { name: 'src', isDirectory: () => true, isFile: () => false },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('api/package.json')) {
          return Promise.resolve(
            JSON.stringify({
              name: 'api',
              dependencies: { express: '^4.0.0' },
            }),
          );
        }
        if (filePath.includes('worker/package.json')) {
          return Promise.resolve(
            JSON.stringify({
              name: 'worker',
              dependencies: { amqplib: '^0.10.0' },
            }),
          );
        }
        return Promise.reject(new Error('File not found'));
      });

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.modules.length).toBeGreaterThan(1);
        expect(result.value.isMonorepo).toBe(true);
      }
    });
  });

  describe('Legacy mode with pre-provided modules', () => {
    it('should use pre-provided modules without AI analysis', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      (fs.stat as jest.Mock).mockImplementation(statMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
          modules: [
            {
              name: 'my-service',
              modulePath: '/test/repo',
              language: 'java',
            },
          ],
        },
        mockContext,
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.modules).toHaveLength(1);
        expect(result.value.modules?.[0].name).toBe('my-service');
      }
    });
  });

  describe('Error handling', () => {
    it('should fail if path is not a directory', async () => {
      // Mock validation to fail for this test
      const { validatePath } = await import('@/lib/validation');
      (validatePath as jest.Mock).mockResolvedValueOnce({
        ok: false,
        error: 'Path is not a directory: /test/file.txt',
        guidance: {
          message: 'Path is not a directory: /test/file.txt',
          hint: 'The specified path exists but is a file, not a directory',
        },
      });

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/file.txt',
        },
        mockContext,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('not a directory');
      }
    });

    it('should fail if no modules detected in repository', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        return Promise.resolve([
          { name: 'README.md', isDirectory: () => false, isFile: () => true },
          { name: 'LICENSE', isDirectory: () => false, isFile: () => true },
        ]);
      });
      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('No modules detected');
      }
    });

    it('should fail if repository does not exist', async () => {
      // Mock validation to fail for this test
      const { validatePath } = await import('@/lib/validation');
      (validatePath as jest.Mock).mockResolvedValueOnce({
        ok: false,
        error: 'Path does not exist: /nonexistent/repo',
        guidance: {
          message: 'Path does not exist: /nonexistent/repo',
          hint: 'The specified path could not be found on the filesystem',
        },
      });

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/nonexistent/repo',
        },
        mockContext,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('does not exist');
      }
    });

    it('should handle permission errors when reading repository', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockRejectedValue(new Error('EACCES: permission denied'));
      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/restricted',
        },
        mockContext,
      );

      // The tool should handle permission errors gracefully
      // Since scanDirectory catches errors, this should still return
      // but might result in empty modules detection
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('No modules detected');
      }
    });

    it('should handle malformed package.json files', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'package.json', isDirectory: () => false, isFile: () => true },
            { name: 'src', isDirectory: () => true, isFile: () => false },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('package.json')) {
          return Promise.resolve('{ invalid json content');
        }
        return Promise.reject(new Error('File not found'));
      });

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      // Tool should handle malformed JSON gracefully
      // Parser will fail to extract info, but analysis continues
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('No modules detected');
      }
    });

    it('should handle unreadable config files', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'pom.xml', isDirectory: () => false, isFile: () => true },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockRejectedValue(new Error('EACCES: permission denied'));

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      // Tool should continue even if config files can't be read
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('No modules detected');
      }
    });

    it('should handle empty repository path', async () => {
      const result = await analyzeTool.handler(
        {
          repositoryPath: '',
        },
        mockContext,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeTruthy();
      }
    });

    it('should handle invalid pre-provided modules', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      (fs.stat as jest.Mock).mockImplementation(statMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
          modules: [
            {
              name: '', // Invalid: empty name
              modulePath: '/test/repo',
              language: 'java',
            },
          ],
        },
        mockContext,
      );

      // Tool should handle invalid module data
      expect(result).toBeDefined();
    });

    it('should handle corrupted XML in pom.xml', async () => {
      const statMock = jest.fn().mockResolvedValue({
        isDirectory: () => true,
        isFile: () => false,
      });
      const readdirMock = jest.fn().mockImplementation((dirPath: string) => {
        if (dirPath === '/test/repo') {
          return Promise.resolve([
            { name: 'pom.xml', isDirectory: () => false, isFile: () => true },
          ]);
        }
        return Promise.resolve([]);
      });
      const readFileMock = jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('pom.xml')) {
          return Promise.resolve('<project><unclosed>');
        }
        return Promise.reject(new Error('File not found'));
      });

      (fs.stat as jest.Mock).mockImplementation(statMock);
      (fs.readdir as jest.Mock).mockImplementation(readdirMock);
      (fs.readFile as jest.Mock).mockImplementation(readFileMock);

      const result = await analyzeTool.handler(
        {
          repositoryPath: '/test/repo',
        },
        mockContext,
      );

      // Tool should handle corrupted XML gracefully
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('No modules detected');
      }
    });
  });

  describe('Metadata', () => {
    it('should have correct metadata for v4.0.0 deterministic version', () => {
      expect(analyzeTool.version).toBe('4.0.0');
      expect(analyzeTool.metadata.knowledgeEnhanced).toBe(false);
    });
  });
});
