import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '@/lib/logger';
import { loadRegoPolicy } from '@/config/policy-rego';
import * as knowledgeLoader from '@/knowledge/loader';
import { createToolContext } from '@/mcp/context';
import {
  formatAnalyzeRepoNarrative,
  formatDockerfilePlanNarrative,
} from '@/mcp/formatters/natural-language-formatters';
import { resultFormatters } from '@/sdk/formatters';
import analyzeRepo from '@/tools/analyze-repo/tool';
import { analyzeRepoSchema, type ModuleInfo } from '@/tools/analyze-repo/schema';
import generateDockerfile from '@/tools/generate-dockerfile/tool';
import {
  generateDockerfileSchema,
  type DockerfilePlan,
  type GenerateDockerfileParams,
} from '@/tools/generate-dockerfile/schema';

describe('Maven analysis to Dockerfile planning', () => {
  const context = createToolContext(createLogger({ level: 'silent' }));
  const fixtures = path.resolve('test/fixtures/legacy-java');
  let repositoryPath: string;

  beforeEach(async () => {
    repositoryPath = await fs.mkdtemp(path.join(tmpdir(), 'ca-maven-packaging-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(repositoryPath, { recursive: true, force: true });
  });

  async function analyzeModules(): Promise<ModuleInfo[]> {
    const result = await analyzeRepo.handler({ repositoryPath }, context);
    if (!result.ok) throw new Error(result.error);
    // Exercise the public schema used when callers forward pre-analyzed modules.
    const parsed = analyzeRepoSchema.parse({
      repositoryPath,
      modules: JSON.parse(JSON.stringify(result.value.modules)),
    });
    if (!parsed.modules) throw new Error('Expected analyzed modules');
    return parsed.modules;
  }

  async function planFromAnalysis(): Promise<{
    module: ModuleInfo;
    params: GenerateDockerfileParams;
    plan: DockerfilePlan;
  }> {
    const [module] = await analyzeModules();
    if (!module) throw new Error('Expected a Maven module');
    const params = generateDockerfileSchema.parse({
      repositoryPath,
      modulePath: module.modulePath,
      language: module.language,
      languageVersion: module.buildSystems?.[0]?.languageVersion,
      framework: module.frameworks?.[0]?.name,
      detectedDependencies: module.dependencies,
      packaging: module.packaging,
      entryPoint: module.entryPoint,
      environment: 'production',
      targetPlatform: 'linux/amd64',
    });
    const result = await generateDockerfile.handler(params, context);
    if (!result.ok) throw new Error(result.error);
    return { module, params, plan: result.value };
  }

  it.each([false, true])(
    'preserves a traditional WAR runtime (existing Dockerfile: %s)',
    async (existing) => {
      await fs.copyFile(
        path.join(fixtures, 'spring-mvc-war/pom.xml'),
        path.join(repositoryPath, 'pom.xml'),
      );
      if (existing) {
        await fs.writeFile(
          path.join(repositoryPath, 'Dockerfile'),
          'FROM tomcat:9-jdk8\nCOPY target/legacy-app.war /usr/local/tomcat/webapps/legacy-app.war\nCMD ["catalina.sh", "run"]\n',
        );
      }

      const { module, params, plan } = await planFromAnalysis();

      expect(module).toMatchObject({
        language: 'java',
        packaging: 'war',
        entryPoint: 'legacy-app.war',
        buildSystems: [{ type: 'maven', languageVersion: '1.8' }],
      });
      expect(params.detectedDependencies).toContain('javax.servlet:javax.servlet-api');
      expect(plan.recommendations.baseImages).toEqual([]);
      expect(plan.recommendations.bestPractices).toContainEqual(
        expect.objectContaining({
          category: 'runtime',
          recommendation: expect.stringContaining('Tomcat 9'),
        }),
      );
      for (const prose of [
        formatDockerfilePlanNarrative(plan),
        resultFormatters.generateDockerfile(plan),
      ]) {
        expect(prose).toContain('legacy-app.war');
        expect(prose).toContain('compatible external application server');
        expect(prose).not.toMatch(/1\.8-azurelinux|Java 25|1\.8-jdk-alpine/);
      }
      expect(plan.repositoryInfo).toMatchObject({
        packaging: 'war',
        entryPoint: module.entryPoint,
      });
      expect(plan.nextAction.action).toBe(existing ? 'update-files' : 'create-files');
      expect(plan.nextAction.instruction).toContain('legacy-app.war');
      expect(plan.nextAction.instruction).toContain('compatible external application server');
      expect(plan.nextAction.instruction).toContain('javax.servlet versus jakarta.servlet');
      expect(plan.nextAction.instruction).toContain(
        'Plain Tomcat does not supply full Java EE services',
      );
      expect(plan.nextAction.instruction).toContain('rather than upgrading');
      expect(plan.nextAction.instruction).toContain('context path');
      expect(plan.nextAction.instruction).toContain('catalina.sh run');
      expect(plan.nextAction.instruction).toContain('writable work/temp/log');
      expect(plan.nextAction.instruction).toContain('ownership matching the runtime user');
      if (existing) {
        expect(plan.existingDockerfile?.analysis.baseImages).toEqual(['tomcat:9-jdk8']);
      }
    },
  );

  it.each([
    ['web', 'orders-web.war'],
    ['-web', 'orders-web.war'],
    ['${deployment.flavor}', undefined],
  ])(
    'reports WAR packaging in public analysis prose with classifier %s',
    async (classifier, filename) => {
      await fs.writeFile(
        path.join(repositoryPath, 'pom.xml'),
        `<project><artifactId>orders</artifactId><version>1.0</version><packaging>war</packaging>
      <build><finalName>orders</finalName><plugins><plugin><artifactId>maven-war-plugin</artifactId>
      <configuration><classifier>${classifier}</classifier></configuration></plugin></plugins></build></project>`,
      );
      const result = await analyzeRepo.handler({ repositoryPath }, context);
      if (!result.ok) throw new Error(result.error);
      expect(result.value.modules?.[0]?.entryPoint).toBe(filename);
      for (const prose of [
        formatAnalyzeRepoNarrative(result.value),
        resultFormatters.analyzeRepo(result.value),
      ]) {
        expect(prose).toContain('Packaging: war');
        if (filename) expect(prose).toContain(filename);
        else expect(prose).not.toContain('Entry Point:');
      }
    },
  );

  it('retains Jakarta API and Java requirements instead of prescribing a javax runtime', async () => {
    await fs.writeFile(
      path.join(repositoryPath, 'pom.xml'),
      `
      <project>
        <artifactId>jakarta-app</artifactId><version>1.0</version><packaging>war</packaging>
        <properties><maven.compiler.release>17</maven.compiler.release></properties>
        <dependencies><dependency>
          <groupId>jakarta.servlet</groupId><artifactId>jakarta.servlet-api</artifactId>
          <version>6.0.0</version><scope>provided</scope>
        </dependency></dependencies>
      </project>`,
    );

    const { module, params, plan } = await planFromAnalysis();

    expect(module.entryPoint).toBe('jakarta-app-1.0.war');
    expect(params.languageVersion).toBe('17');
    expect(params.detectedDependencies).toEqual(['jakarta.servlet:jakarta.servlet-api']);
    expect(plan.repositoryInfo.packaging).toBe('war');
    expect(plan.nextAction.instruction).toContain('Jakarta WARs need a compatible Jakarta server');
    expect(plan.nextAction.instruction).toContain(
      'Use java -jar only when executable WAR support is confirmed',
    );
  });

  it('exposes WAR packaging when finalName cannot be resolved', async () => {
    await fs.writeFile(
      path.join(repositoryPath, 'pom.xml'),
      '<project><artifactId>orders</artifactId><packaging>war</packaging><build><finalName>${release.name}</finalName></build></project>',
    );
    const result = await analyzeRepo.handler({ repositoryPath }, context);
    if (!result.ok) throw new Error(result.error);
    expect(formatAnalyzeRepoNarrative(result.value)).toContain('Packaging: war');
    expect(formatAnalyzeRepoNarrative(result.value)).not.toContain('Entry Point:');
  });

  it('defers image policy validation for a WAR with no selected runtime', async () => {
    const logger = createLogger({ level: 'silent' });
    const policy = await loadRegoPolicy(path.resolve('policies/base-images.rego'), logger);
    if (!policy.ok) throw new Error(policy.error);
    try {
      const actual = await policy.value.evaluate('FROM tomcat:9-jdk8');
      expect(actual.violations).toContainEqual(
        expect.objectContaining({ rule: 'require-microsoft-images' }),
      );
      const result = await generateDockerfile.handler(
        {
          repositoryPath,
          language: 'java',
          packaging: 'war',
          environment: 'production',
          targetPlatform: 'linux/amd64',
        },
        createToolContext(logger, { policy: policy.value }),
      );
      if (!result.ok) throw new Error(result.error);
      expect(result.value.policyValidation).toBeUndefined();
      expect(result.value.policyValidationDeferred).toContain('No concrete base image');
      for (const prose of [
        formatDockerfilePlanNarrative(result.value),
        resultFormatters.generateDockerfile(result.value),
      ]) {
        expect(prose).toMatch(/policy validation[^\n]*deferred/i);
      }
    } finally {
      policy.value.close();
    }
  });

  it('keeps Spring Boot layer extraction exclusive to JAR plans', async () => {
    // Exercise the real pack entry regardless of its position in the top-N matches.
    const entries = knowledgeLoader
      .loadKnowledgeData()
      .entries.filter((entry) => entry.id === 'spring-boot-layers');
    expect(entries).toHaveLength(1);
    jest.spyOn(knowledgeLoader, 'loadKnowledgeData').mockReturnValue({ entries });
    const pom = await fs.readFile(path.join(fixtures, 'spring-boot-rest-api/pom.xml'), 'utf8');
    await fs.writeFile(
      path.join(repositoryPath, 'pom.xml'),
      pom.replace('<packaging>jar</packaging>', '<packaging>war</packaging>'),
    );
    const { plan, params } = await planFromAnalysis();
    expect(params.framework).toBe('spring-boot');
    expect(JSON.stringify(plan.recommendations)).not.toMatch(
      /spring-boot-layers|jarmode=layertools/,
    );
    const jar = await generateDockerfile.handler(
      { ...params, packaging: 'jar', entryPoint: 'app.jar' },
      context,
    );
    if (!jar.ok) throw new Error(jar.error);
    expect(JSON.stringify(jar.value.recommendations)).toContain('spring-boot-layers');
  });

  it('preserves existing executable-JAR planning when packaging is supplied', async () => {
    await fs.copyFile(
      path.join(fixtures, 'spring-boot-rest-api/pom.xml'),
      path.join(repositoryPath, 'pom.xml'),
    );
    const { module, params, plan } = await planFromAnalysis();
    const legacy = await generateDockerfile.handler(
      { ...params, packaging: undefined, entryPoint: undefined },
      context,
    );
    if (!legacy.ok) throw new Error(legacy.error);

    expect(module).toMatchObject({ packaging: 'jar', entryPoint: 'spring-boot-rest-api.jar' });
    expect(plan.nextAction).toEqual(legacy.value.nextAction);
    expect(plan.recommendations).toEqual(legacy.value.recommendations);
    expect(plan.repositoryInfo.frameworks).toEqual([{ name: 'spring-boot' }]);
  });

  it('keeps an aggregator distinct from its deployable WAR module', async () => {
    await fs.writeFile(
      path.join(repositoryPath, 'pom.xml'),
      `
      <project><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>
        <modules><module>web</module></modules>
      </project>`,
    );
    await fs.mkdir(path.join(repositoryPath, 'web'));
    await fs.copyFile(
      path.join(fixtures, 'spring-mvc-war/pom.xml'),
      path.join(repositoryPath, 'web/pom.xml'),
    );

    const modules = await analyzeModules();

    expect(modules).toHaveLength(2);
    const aggregator = modules.find((module) => module.modulePath === repositoryPath);
    expect(aggregator).toMatchObject({ packaging: 'pom' });
    expect(aggregator?.entryPoint).toBeUndefined();
    const result = await generateDockerfile.handler(
      generateDockerfileSchema.parse({
        repositoryPath,
        modulePath: aggregator?.modulePath,
        packaging: aggregator?.packaging,
        environment: 'production',
        targetPlatform: 'linux/amd64',
      }),
      context,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Select a deployable module'),
    });
    expect(modules.find((module) => module.packaging === 'war')?.entryPoint).toBe('legacy-app.war');
  });
});
