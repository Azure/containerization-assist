# WHY-NOT-MCR: the Maven build image includes the required Maven/JDK toolchain.
FROM maven:3.9-eclipse-temurin-8@sha256:0f402712b7a469189cfea5ec69cdcadcb32b22aaf1ea62777ab925c3d8470175 AS build
WORKDIR /src
COPY pom.xml ./
COPY src ./src
RUN mvn -B -ntp package \
    && mkdir -p /out/demo \
    && cd /out/demo \
    && jar -xf /src/target/demo.war

# WHY-NOT-MCR: this javax.servlet WAR needs external Tomcat 9.
FROM tomcat:9.0-jdk8-temurin@sha256:66e45a9ceea1445f08cdab9e6a8a0b880a24c86dd29f292b1e7f659a42745799
LABEL com.azure.containerizationassist.createdby="containerization-assist"
RUN groupadd --gid 10001 app \
    && useradd --uid 10001 --gid app --no-create-home app \
    && chown -R app:app /usr/local/tomcat/temp /usr/local/tomcat/work /usr/local/tomcat/logs
COPY --from=build --chown=10001:10001 /out/demo /usr/local/tomcat/webapps/demo
ENV CATALINA_OPTS="-XX:+UseContainerSupport -XX:MaxRAMPercentage=60.0"
EXPOSE 8080
USER 10001:10001
CMD ["catalina.sh", "run"]
